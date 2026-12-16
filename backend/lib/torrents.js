// Input and lifecycle helpers shared by initial downloads and archive recovery.
export function cleanMagnet(source) {
  if (source instanceof Uint8Array) return source;
  if (typeof source !== 'string') throw new Error('A magnet URI or torrent file is required');
  let value = source.trim();
  // Decode a URL-encoded whole URI only. Decoding an ordinary magnet would
  // turn escaped ampersands inside display names and tracker URLs into fields.
  if (/^magnet%3a/i.test(value)) value = decodeURIComponent(value);
  if (/^(?:[a-f0-9]{40}|[a-z2-7]{32})$/i.test(value)) value = `magnet:?xt=urn:btih:${value}`;
  if (!/^magnet:\?/i.test(value)) throw new Error('Invalid magnet URI');
  const params = new URLSearchParams(value.slice(value.indexOf('?') + 1));
  const rawXt = params.get('xt') || '';
  const normalizedXt = /^urn:btih:3a[a-f0-9]{40}$/i.test(rawXt)
    ? `urn:btih:${rawXt.slice(-40)}`
    : rawXt;
  if (!/^urn:btih:(?:[a-f0-9]{40}|[a-z2-7]{32})$/i.test(normalizedXt)) {
    throw new Error('Invalid torrent info hash');
  }
  // Deduplicate xt parameters (e.g. BitSearch emits both uppercase and lowercase xt)
  // and drop malformed tracker entries such as tr=DHT.
  const cleaned = new URLSearchParams();
  cleaned.set('xt', normalizedXt);
  const seenTrackers = new Set();
  for (const [key, val] of params.entries()) {
    if (key === 'xt') continue;
    if (key === 'tr') {
      const tr = val.trim();
      if (!/^(?:udp|https?|wss?):\/\/[^\s]+$/i.test(tr)) continue;
      if (seenTrackers.has(tr)) continue;
      seenTrackers.add(tr);
      cleaned.append('tr', tr);
      continue;
    }
    cleaned.append(key, val);
  }
  return `magnet:?${cleaned.toString().replace(/xt=urn%3Abtih%3A/gi, 'xt=urn:btih:')}`;
}

export function extractInfoHash(source) {
  if (typeof source !== 'string') return null;
  const xt = new URLSearchParams(source.slice(source.indexOf('?') + 1)).get('xt') || '';
  const hash = xt.slice('urn:btih:'.length);
  if (/^[a-f0-9]{40}$/i.test(hash)) return hash.toLowerCase();
  if (!/^[a-z2-7]{32}$/i.test(hash)) return null;
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const character of hash.toUpperCase()) {
    value = (value << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 255);
    }
  }
  return Buffer.from(bytes).toString('hex');
}

export function waitForInfoHash(torrent) {
  if (torrent.destroyed) return Promise.reject(new Error('Torrent was destroyed before initialization'));
  if (torrent.infoHash) return Promise.resolve(torrent);
  return new Promise((resolve, reject) => {
    const finish = (error) => {
      torrent.removeListener('infoHash', ready);
      torrent.removeListener('error', failed);
      torrent.removeListener('close', closed);
      if (error) reject(error);
      else resolve(torrent);
    };
    const ready = () => finish();
    const failed = (error) => finish(error);
    const closed = () => finish(new Error('Torrent closed before initialization'));
    torrent.once('infoHash', ready);
    torrent.once('error', failed);
    torrent.once('close', closed);
  });
}

export function ensureWireSpeedHook(wire) {
  if (!wire || wire._realDownloadSpeed || typeof wire.downloadSpeed !== 'function') return;
  const realFn = wire.downloadSpeed.bind(wire);
  wire._realDownloadSpeed = realFn;
  wire._pipelineBoostCalls = 0;
  wire.downloadSpeed = function (...args) {
    if (args.length > 0) {
      return realFn(...args);
    }
    const raw = realFn() || 0;
    if (wire._pipelineBoostCalls > 0) {
      const isMinLookup = wire._pipelineBoostCalls === 2;
      wire._pipelineBoostCalls--;

      // Once a peer has proven genuinely slow (< 8 KB/s after delivering >= 64 KB),
      // avoid inflating its pipeline to 18 blocks and stalling frontier pieces.
      if (raw > 0 && raw < 8 * 1024 && (wire.downloaded || 0) >= 64 * 1024) {
        return Math.max(raw * 2, 32 * 1024);
      }

      // Guarantee at least 256 KB/s equivalent request pipeline (~18 blocks in flight)
      // and scale 2.5x with live peer throughput (up to 16 MB/s equivalent / peer reqq)
      // so high-RTT internet and gigabit peers never stall waiting for block ACKs.
      let boosted = Math.min(16 * 1024 * 1024, Math.max(raw * 2.5, 256 * 1024));

      // Keep minOutstandingRequests below a peer's advertised reqq cap (~60% watermark)
      // so WebTorrent batches refills instead of rescanning all pieces on every 16 KB block.
      const reqq = wire.peerExtendedHandshake?.reqq;
      if (isMinLookup && typeof reqq === 'number' && reqq > 4) {
        const maxMinBlocks = Math.max(2, Math.floor(reqq * 0.6));
        const maxMinSpeed = Math.max(32 * 1024, (maxMinBlocks - 2) * 16384 * 2);
        boosted = Math.min(boosted, maxMinSpeed);
      }
      return boosted;
    }
    return raw;
  };
}

export function installSwarmPipelineAccelerator(torrent) {
  if (!torrent || torrent._pipelineAccelerated) return;
  torrent._pipelineAccelerated = true;

  if (typeof torrent._updateWire === 'function') {
    const origUpdateWire = torrent._updateWire;
    torrent._updateWire = function (wire) {
      if (wire && wire.type !== 'webSeed') {
        ensureWireSpeedHook(wire);
        wire._pipelineBoostCalls = 2;
      }
      try {
        return origUpdateWire.call(this, wire);
      } finally {
        if (wire) wire._pipelineBoostCalls = 0;
      }
    };
  }

  if (typeof torrent._request === 'function') {
    const origRequest = torrent._request;
    torrent._request = function (wire, index, hotswap) {
      const prev = wire ? (wire._pipelineBoostCalls || 0) : 0;
      if (wire && wire.type !== 'webSeed') {
        ensureWireSpeedHook(wire);
        wire._pipelineBoostCalls = 1;
      }
      try {
        return origRequest.call(this, wire, index, hotswap);
      } finally {
        if (wire) wire._pipelineBoostCalls = prev;
      }
    };
  }

  // WebTorrent's _hotswap releases internal piece reservations without sending a BitTorrent
  // CANCEL message to the slow wire, causing wasted duplicate block traffic. Send CANCEL and
  // deduplicate piece._cancellations so the replaced peer immediately stops sending those blocks.
  if (typeof torrent.on === 'function') {
    torrent.on('hotswap', (coldWire, _hotWire, index) => {
      if (!coldWire || coldWire.destroyed || typeof coldWire.cancel !== 'function' || !Array.isArray(coldWire.requests)) {
        return;
      }
      const toCancel = coldWire.requests.filter((req) => req && req.piece === index);
      if (toCancel.length === 0) return;
      for (const req of toCancel) {
        try {
          coldWire.cancel(index, req.offset, req.length);
        } catch {}
      }
      const piece = torrent.pieces?.[index];
      if (piece && Array.isArray(piece._cancellations) && piece._cancellations.length > 1) {
        piece._cancellations = Array.from(new Set(piece._cancellations));
      }
    });
  }

  // WebTorrent 3.x checks client.maxConns inside _drain(), ignoring per-torrent maxConns.
  // Enforce torrent.maxConns on completed seeding torrents so they do not starve active downloads.
  if (typeof torrent._drain === 'function') {
    const origDrain = torrent._drain;
    torrent._drain = function (...args) {
      if (
        this.done &&
        typeof this.maxConns === 'number' &&
        this.maxConns > 0 &&
        (this._numConns || 0) + (this._numPending || 0) >= this.maxConns
      ) {
        return;
      }
      return origDrain.apply(this, args);
    };
  }
}

export function updateCriticalFrontier(torrent, windowSize = 4) {
  if (!torrent || torrent.destroyed || !torrent.ready || !torrent.bitfield || !torrent.pieces?.length) return;
  if (!Array.isArray(torrent._critical)) return;

  const total = torrent.pieces.length;
  const startPiece = typeof torrent._primaryStartPiece === 'number' ? torrent._primaryStartPiece : 0;
  const endPiece = typeof torrent._primaryEndPiece === 'number' ? torrent._primaryEndPiece : (total - 1);

  const prevCursor = typeof torrent._frontierCursor === 'number' ? Math.max(startPiece, torrent._frontierCursor) : startPiece;
  let cursor = prevCursor;
  while (cursor <= endPiece && torrent.bitfield.get(cursor)) {
    torrent._critical[cursor] = false;
    cursor++;
  }
  torrent._frontierCursor = cursor;

  let marked = 0;
  for (let p = cursor; p <= endPiece && marked < windowSize; p++) {
    if (!torrent.bitfield.get(p)) {
      torrent._critical[p] = true;
      marked++;
    }
  }
}

/**
 * Maintains a sliding high-priority sequential lookahead window ahead of the
 * contiguous playback cursor while letting surplus peers pull rarest-first pieces
 * across the rest of the torrent for maximum swarm throughput.
 */
export function updateStreamingWindow(torrent, targetBufferBytes = 96 * 1024 * 1024) {
  if (!torrent || torrent.destroyed || !torrent.ready || !torrent.bitfield || !torrent.pieces?.length) return;
  if (typeof torrent._select !== 'function') return;

  const total = torrent.pieces.length;
  const startPiece = typeof torrent._primaryStartPiece === 'number' ? torrent._primaryStartPiece : 0;
  const endPiece = typeof torrent._primaryEndPiece === 'number' ? torrent._primaryEndPiece : (total - 1);
  if (startPiece > endPiece) return;

  let cursor = typeof torrent._frontierCursor === 'number' ? Math.max(startPiece, torrent._frontierCursor) : startPiece;
  while (cursor <= endPiece && torrent.bitfield.get(cursor)) {
    cursor++;
  }
  torrent._frontierCursor = cursor;

  if (cursor > endPiece) {
    if (torrent._streamingSelection && typeof torrent._deselect === 'function') {
      try {
        torrent._deselect(torrent._streamingSelection.from, torrent._streamingSelection.to, true);
      } catch {}
      torrent._streamingSelection = null;
    }
    return;
  }

  const pieceLength = Number(torrent.pieceLength) || 0;
  const windowPieces = pieceLength > 0
    ? Math.max(12, Math.min(48, Math.ceil(targetBufferBytes / pieceLength)))
    : 24;
  const nextFrom = cursor;
  const nextTo = Math.min(endPiece, cursor + windowPieces - 1);
  const prev = torrent._streamingSelection;
  const slideStep = Math.max(4, Math.floor(windowPieces / 4));

  if (prev && nextFrom >= prev.from && nextFrom < prev.from + slideStep && prev.to <= endPiece) {
    return;
  }

  if (prev && typeof torrent._deselect === 'function') {
    try {
      torrent._deselect(prev.from, prev.to, true);
    } catch {}
  }

  torrent._select(nextFrom, nextTo, 3, null, true);
  torrent._streamingSelection = { from: nextFrom, to: nextTo };
}

export function setTorrentPaused(torrent, paused) {
  torrent._pausedManually = paused;
  if (!torrent._knownPeers) torrent._knownPeers = new Set();

  if (paused) {
    // 1. Snapshot all active wires and known peers before tearing down
    if (torrent.wires) {
      for (const wire of torrent.wires) {
        if (wire.remoteAddress && wire.remotePort) {
          torrent._knownPeers.add(`${wire.remoteAddress}:${wire.remotePort}`);
        }
      }
    }
    if (torrent._peers) {
      for (const [id, peer] of torrent._peers.entries()) {
        const addr = peer.addr || (typeof id === 'string' && id.includes(':') ? id : null);
        if (addr) torrent._knownPeers.add(addr);
      }
    }

    torrent.pause();
    torrent._streamingSelection = null;
    if (torrent.ready && torrent.pieces?.length) {
      torrent.deselect(0, torrent.pieces.length - 1);
      if (torrent._selections && typeof torrent._selections.clear === 'function') {
        torrent._selections.clear();
      }
    }

    // Cleanly tear down all peers and connecting sockets to prevent socket queue deadlock
    if (torrent._peers) {
      for (const peer of Array.from(torrent._peers.values())) {
        try {
          if (peer.wire) peer.wire.destroy();
          if (peer.conn) peer.conn.destroy();
          if (typeof peer.destroy === 'function') peer.destroy();
        } catch {}
      }
      torrent._peers.clear();
    }
    for (const wire of [...(torrent.wires || [])]) {
      try { wire.destroy(); } catch {}
    }
    torrent._queue = [];
    torrent._numPending = 0;
  } else {
    torrent.resume();
    if (typeof torrent._applyPriorities === 'function') {
      torrent._applyPriorities();
    } else if (torrent.ready && torrent.pieces?.length) {
      torrent.select(0, torrent.pieces.length - 1);
    }

    // 1. Instant Peer Redial: immediately reconnect to known active peers
    if (torrent._knownPeers && torrent._knownPeers.size > 0) {
      for (const addr of torrent._knownPeers) {
        try { torrent.addPeer(addr); } catch {}
      }
    }

    // 2. Instant Tracker Announce: force all active trackers to announce immediately
    if (torrent.discovery?.tracker?._trackers) {
      try {
        const opts = torrent.discovery.tracker._defaultAnnounceOpts({ event: 'started' });
        for (const tr of torrent.discovery.tracker._trackers) {
          try { tr.announce(opts); } catch {}
        }
      } catch (err) {
        console.warn('[resume] tracker announce failed:', err.message);
      }
    }

    // 3. Instant DHT Lookup: query DHT immediately
    if (torrent.client?.dht && torrent.discovery) {
      try {
        if (typeof torrent.discovery._dhtAnnounce === 'function') {
          torrent.discovery._dhtAnnounce();
        }
        if (torrent.client?.dht?.lookup && torrent.infoHash) {
          torrent.client.dht.lookup(torrent.infoHash);
        }
      } catch (err) {
        console.warn('[resume] DHT query failed:', err.message);
      }
    }
  }
}
