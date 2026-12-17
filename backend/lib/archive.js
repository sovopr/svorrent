// Persistent Torrent Archive Manager
// Maintains an archive of metadata and .torrent files in ~/.svorrent/archive
// so that any download left halfway on disk can be automatically identified
// and resumed with 1 click, even if session.json was cleared or corrupted.

import fs from 'node:fs';
import path from 'node:path';

const isInfoHash = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value);

function writeAtomic(file, content) {
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, content);
  fs.renameSync(temporary, file);
}

export class TorrentArchive {
  constructor(dataDir) {
    this.archiveDir = path.resolve(dataDir, 'archive');
    this._allCache = null;
    this._metaSigByHash = new Map();
    if (!fs.existsSync(this.archiveDir)) {
      fs.mkdirSync(this.archiveDir, { recursive: true });
    }
  }

  // Save torrent metadata & .torrent file into archive
  save(torrent) {
    if (!torrent || !isInfoHash(torrent.infoHash)) return;
    const infoHash = torrent.infoHash.toLowerCase();

    const files = (torrent.files || []).map((f) => ({
      name: f.name,
      path: f.path,
      length: f.length,
    }));
    const stableMeta = {
      infoHash,
      name: torrent.name || 'Unknown',
      magnetURI: torrent.magnetURI,
      path: torrent.path,
      length: torrent.length || 0,
      pieceLength: torrent.pieceLength || 0,
      numPieces: torrent.pieces ? torrent.pieces.length : 0,
      files,
    };
    const metaSig = JSON.stringify(stableMeta);

    const jsonPath = path.join(this.archiveDir, `${infoHash}.json`);
    const torrentPath = path.join(this.archiveDir, `${infoHash}.torrent`);
    let changed = false;

    if (this._metaSigByHash.get(infoHash) !== metaSig || !fs.existsSync(jsonPath)) {
      const meta = { ...stableMeta, savedAt: Date.now() };
      try {
        writeAtomic(jsonPath, JSON.stringify(meta, null, 2));
        this._metaSigByHash.set(infoHash, metaSig);
        changed = true;
      } catch (err) {
        console.warn(`[archive] Failed to save meta for ${infoHash}:`, err.message);
      }
    }

    if (torrent.torrentFile && (torrent.ready || torrent.info) && !fs.existsSync(torrentPath)) {
      try {
        writeAtomic(torrentPath, torrent.torrentFile);
        changed = true;
      } catch (err) {
        console.warn(`[archive] Failed to save .torrent file for ${infoHash}:`, err.message);
      }
    }

    if (changed) {
      this._allCache = null;
    }
  }

  // List all archived torrent records
  getAll() {
    if (this._allCache) return this._allCache;
    try {
      const files = fs.readdirSync(this.archiveDir);
      const list = [];
      for (const file of files) {
        if (file.endsWith('.json')) {
          try {
            const content = fs.readFileSync(path.join(this.archiveDir, file), 'utf8');
            const parsed = JSON.parse(content);
            if (isInfoHash(parsed?.infoHash) && file === `${parsed.infoHash.toLowerCase()}.json`) {
              const hasTorrentFile = fs.existsSync(path.join(this.archiveDir, `${parsed.infoHash}.torrent`));
              list.push({ ...parsed, hasTorrentFile });
            }
          } catch {}
        }
      }
      this._allCache = list;
      return list;
    } catch {
      return [];
    }
  }

  // Get specific archived record
  get(infoHash) {
    if (!isInfoHash(infoHash)) return null;
    const normalizedHash = infoHash.toLowerCase();
    const root = path.resolve(this.archiveDir);
    const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    const jsonPath = path.resolve(root, `${normalizedHash}.json`);
    if (!jsonPath.startsWith(rootPrefix)) return null;
    if (!fs.existsSync(jsonPath)) return null;
    try {
      const content = fs.readFileSync(jsonPath, 'utf8');
      const parsed = JSON.parse(content);
      if (!isInfoHash(parsed?.infoHash) || parsed.infoHash.toLowerCase() !== normalizedHash) return null;
      const torrentPath = path.resolve(root, `${parsed.infoHash.toLowerCase()}.torrent`);
      let torrentBuffer = null;
      if (torrentPath.startsWith(rootPrefix) && fs.existsSync(torrentPath)) {
        torrentBuffer = fs.readFileSync(torrentPath);
      }
      return { ...parsed, torrentBuffer };
    } catch {
      return null;
    }
  }

  // Match a local file or directory name from disk to a known archived torrent
  findMatchForDiskItem(itemName) {
    if (!itemName) return null;
    const lowerItem = itemName.toLowerCase().trim();
    const all = this.getAll();

    for (const entry of all) {
      // 1. Direct match on torrent name
      if (entry.name && entry.name.toLowerCase().trim() === lowerItem) {
        return entry;
      }
      // 2. Direct match on any file inside the torrent
      if (Array.isArray(entry.files)) {
        for (const f of entry.files) {
          const fName = (f.name || '').toLowerCase().trim();
          const fPath = (f.path || '').toLowerCase().trim();
          if (fName === lowerItem || fPath === lowerItem || fPath.startsWith(`${lowerItem}/`)) {
            return entry;
          }
        }
      }
    }

    return null;
  }

  // Remove archive record
  remove(infoHash) {
    if (!isInfoHash(infoHash)) return;
    const h = infoHash.toLowerCase();
    const root = path.resolve(this.archiveDir);
    const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    const jsonPath = path.resolve(root, `${h}.json`);
    const torrentPath = path.resolve(root, `${h}.torrent`);
    if (jsonPath.startsWith(rootPrefix)) {
      try { fs.unlinkSync(jsonPath); } catch {}
    }
    if (torrentPath.startsWith(rootPrefix)) {
      try { fs.unlinkSync(torrentPath); } catch {}
    }
    this._metaSigByHash.delete(h);
    this._allCache = null;
  }
}
