import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cleanMagnet,
  extractInfoHash,
  formatPeerAddr,
  installAggressivePeerDiscovery,
} from '../lib/torrents.js';

const hash = '0123456789abcdef0123456789abcdef01234567';

test('normalizes hashes and preserves encoded magnet fields', () => {
  assert.equal(cleanMagnet(hash), `magnet:?xt=urn:btih:${hash}`);
  const magnet = `magnet:?xt=urn:btih:${hash}&dn=A%26B&tr=udp%3A%2F%2Ftracker.example%2Fannounce`;
  assert.equal(new URLSearchParams(cleanMagnet(magnet).slice(8)).get('dn'), 'A&B');
  assert.equal(extractInfoHash(cleanMagnet(magnet)), hash);
});

test('rejects malformed info hashes', () => {
  assert.throws(() => cleanMagnet('magnet:?xt=urn:btih:invalid'), /Invalid torrent info hash/);
});

test('deduplicates xt parameters and drops invalid non-URL trackers like tr=DHT', () => {
  const dirty = `magnet:?xt=urn:btih:${hash.toUpperCase()}&xt=urn:btih:${hash}&dn=Test&tr=DHT&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce`;
  const cleaned = cleanMagnet(dirty);
  const params = new URLSearchParams(cleaned.slice(8));
  assert.equal(params.getAll('xt').length, 1);
  assert.deepEqual(params.getAll('tr'), ['udp://tracker.opentrackr.org:1337/announce']);
});

test('formatPeerAddr brackets IPv6 addresses and strips IPv4-mapped prefix cleanly', () => {
  assert.equal(formatPeerAddr('198.51.100.1', 51413), '198.51.100.1:51413');
  assert.equal(formatPeerAddr('::ffff:198.51.100.2', 6881), '198.51.100.2:6881');
  assert.equal(
    formatPeerAddr('2400:adcc:915:3400:18de:ce4b:22f3:de78', 50695),
    '[2400:adcc:915:3400:18de:ce4b:22f3:de78]:50695'
  );
  assert.equal(formatPeerAddr('', 6881), null);
});

test('installAggressivePeerDiscovery prioritizes PEX, bounds queue, bursts drain, and raises tracker numwant', () => {
  const dialed = [];
  const listeners = new Map();
  const torrent = {
    infoHash: hash,
    destroyed: false,
    paused: false,
    done: false,
    wires: [],
    _queue: [],
    _peers: new Map(),
    _numConns: 0,
    _numPending: 0,
    client: { maxConns: 180, utp: true },
    discovery: {
      tracker: {
        _defaultAnnounceOpts: (opts = {}) => ({ numwant: 50, ...opts }),
      },
    },
    once(ev, fn) {
      listeners.set(ev, fn);
    },
    _addPeer(addr, type, source) {
      const peer = {
        id: addr,
        addr,
        type: type === 'utp' ? 'utpOutgoing' : 'tcpOutgoing',
        source,
        retries: 0,
        connected: false,
        _handshakeDone: false,
        destroyed: false,
        destroy() {
          this.destroyed = true;
        },
      };
      this._peers.set(addr, peer);
      this._queue.push(peer);
      return peer;
    },
    _drain() {
      const p = this._queue.shift();
      if (!p) return;
      this._numPending++;
      dialed.push(p.addr);
    },
  };

  installAggressivePeerDiscovery(torrent, {
    client: torrent.client,
    numwant: 200,
    maxQueuedPeers: 5,
    maxDrainBurst: 4,
    disablePublicDiscovery: true,
  });

  // 1. Tracker numwant upgraded to 200
  assert.equal(torrent.discovery.tracker._defaultAnnounceOpts().numwant, 200);

  // 2. Add 6 tracker peers -> queue bounded at 5, then PEX peer promoted to front
  for (let i = 1; i <= 6; i++) {
    torrent._addPeer(`198.51.100.${i}:6881`, 'utp', 'tracker');
  }
  assert.equal(torrent._queue.length, 5);
  const pexPeer = torrent._addPeer('203.0.113.9:51413', 'utp', 'ut_pex');
  assert.equal(torrent._queue[0], pexPeer);
  assert.equal(torrent._queue.length, 5);

  // 3. uTP fast fallback sets retries = 3 on first failed connect attempt
  pexPeer.destroy(new Error('connect timeout'));
  assert.equal(pexPeer.retries, 3);

  // 4. Single _drain() bursts up to maxDrainBurst (4) peers at once
  torrent._drain();
  assert.equal(dialed.length, 4);
  assert.equal(dialed[0], '203.0.113.9:51413');

  // Cleanup internal intervals
  listeners.get('close')?.();
});

