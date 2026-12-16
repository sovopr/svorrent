// Download session persistence.
//
// Saves every permanent download (with its .torrent metadata and verified
// piece bitfield) so that after a restart downloads resume instantly:
//   - no waiting for metadata from the swarm (the info dict is stored)
//   - no full re-hash of existing data (the bitfield is trusted, with
//     WebTorrent spot-checking a couple of pieces per file)

import fs from 'node:fs';
import path from 'node:path';

export function createSession(dataDir) {
  const file = path.join(dataDir, 'session.json');
  fs.mkdirSync(dataDir, { recursive: true });

  let cachedEntries = null;
  let lastWrittenJson = null;
  let asyncWriteChain = Promise.resolve();
  let pendingAsyncPayload = null;

  const load = () => {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const entries = JSON.parse(raw);
      if (Array.isArray(entries)) {
        cachedEntries = entries.filter((entry) => entry && typeof entry === 'object');
        lastWrittenJson = raw;
        return cachedEntries;
      }
      return null;
    } catch {
      return null;
    }
  };

  const buildPayload = (torrents) => {
    const existingMap = new Map();
    const currentOnDisk = cachedEntries !== null ? cachedEntries : (load() || []);
    for (const e of currentOnDisk) {
      if (typeof e.infoHash === 'string') existingMap.set(e.infoHash.toLowerCase(), e);
    }

    const entries = torrents
      .filter((t) => t._isPermanentDownload && t.infoHash && !t.destroyed && !t._deletedManually && !t._deleting)
      .map((t) => {
        const hashKey = (t.infoHash || '').toLowerCase();
        const existing = existingMap.get(hashKey);

        let bitfieldStr = null;
        if (t.ready && t.bitfield) {
          bitfieldStr = Buffer.from(t.bitfield.buffer.buffer, t.bitfield.buffer.byteOffset, t.bitfield.buffer.byteLength).toString('base64');
        } else if (t._savedBitfield) {
          bitfieldStr = t._savedBitfield;
        } else if (existing?.bitfield) {
          bitfieldStr = existing.bitfield;
        }

        let torrentFileStr = null;
        // WebTorrent sets a metadata-less stub torrentFile on magnet add before `ready`/`info`.
        // Only persist and cache torrentFile once metadata is actually present, and invalidate
        // the cached base64 string whenever WebTorrent replaces the torrentFile buffer reference.
        if (t.torrentFile && (t.ready || t.info)) {
          if (t._cachedTorrentFileRef !== t.torrentFile || !t._cachedTorrentFileBase64) {
            t._cachedTorrentFileRef = t.torrentFile;
            t._cachedTorrentFileBase64 = Buffer.from(t.torrentFile).toString('base64');
          }
          torrentFileStr = t._cachedTorrentFileBase64;
        } else if (t._savedTorrentFile) {
          torrentFileStr = t._savedTorrentFile;
        } else if (existing?.torrentFile) {
          torrentFileStr = existing.torrentFile;
        }

        const filePaths = (Array.isArray(t.files) && t.files.length > 0)
          ? t.files.map((f) => f?.path || f?.name).filter(Boolean)
          : (existing?.filePaths || []);
        const done = Boolean(t.done || t._restoredDone);
        const hadFilesOnDisk = Boolean(
          t._hadFilesOnDisk
          || t._restoredHadFilesOnDisk
          || done
          || existing?.hadFilesOnDisk
        );

        return {
          infoHash: t.infoHash,
          magnet: t.magnetURI || existing?.magnet,
          name: t.name || existing?.name,
          path: t.path || existing?.path,
          paused: !!t._pausedManually,
          addedAt: t._addedAt || existing?.addedAt || Date.now(),
          done,
          hadFilesOnDisk,
          filePaths,
          torrentFile: torrentFileStr,
          bitfield: bitfieldStr,
          knownPeers: t._knownPeers ? Array.from(t._knownPeers).slice(-100) : (existing?.knownPeers || []),
          adoptedFromBrowser: t._adoptedFromBrowser || existing?.adoptedFromBrowser || null,
        };
      });

    return { entries, json: JSON.stringify(entries) };
  };

  const save = (torrents) => {
    const { entries, json } = buildPayload(torrents);
    cachedEntries = entries;
    pendingAsyncPayload = null;
    if (json === lastWrittenJson) return false;

    // Write atomically so a crash mid-write never corrupts the session.
    const tmp = `${file}.tmp`;
    try {
      fs.writeFileSync(tmp, json);
      fs.renameSync(tmp, file);
      lastWrittenJson = json;
      return true;
    } catch (err) {
      console.warn('[session] save failed:', err.message);
      return false;
    }
  };

  const saveAsync = (torrents) => {
    const { entries, json } = buildPayload(torrents);
    cachedEntries = entries;
    if (json === lastWrittenJson) return Promise.resolve(false);

    pendingAsyncPayload = json;
    asyncWriteChain = asyncWriteChain.then(async () => {
      const payload = pendingAsyncPayload;
      pendingAsyncPayload = null;
      if (!payload || payload === lastWrittenJson) return false;
      const tmp = `${file}.tmp`;
      try {
        await fs.promises.writeFile(tmp, payload);
        await fs.promises.rename(tmp, file);
        lastWrittenJson = payload;
        return true;
      } catch (err) {
        console.warn('[session] async save failed:', err.message);
        return false;
      }
    });
    return asyncWriteChain;
  };

  return { load, save, saveAsync };
}
