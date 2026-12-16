import fs from 'node:fs';
import path from 'node:path';
import { randomHex } from './mesh-crypto.js';
import { childPath, hasSafeParent } from './safe-path.js';

const LAN_CHUNK_BYTES = 2 * 1024 * 1024;
const P2P_UDP_CHUNK_BYTES = 256 * 1024;

function sanitizeFileName(name) {
  const base = path.basename(String(name || 'media.mkv'))
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .trim();
  return base || 'media.mkv';
}

export class MeshTransferManager {
  constructor({ downloadDir, meshClient, onCompleted = null }) {
    this.downloadDir = path.resolve(downloadDir);
    this.meshClient = meshClient;
    this.onCompleted = onCompleted;
    this.transfers = new Map();
  }

  startTransfer({ deviceId, deviceName, item }) {
    const safeName = sanitizeFileName(item.fileName || item.title);
    const finalPath = childPath(this.downloadDir, safeName);
    if (!finalPath) throw new Error('Invalid destination filename');
    fs.mkdirSync(this.downloadDir, { recursive: true });
    if (!hasSafeParent(this.downloadDir, finalPath)) {
      throw new Error('Destination resolves outside download directory');
    }

    const partPath = `${finalPath}.svorrent-part`;
    const transferId = randomHex(10);
    const totalSize = Number(item.size) || 0;

    // Support resuming an interrupted copy from existing .svorrent-part file
    let existingBytes = 0;
    try {
      if (fs.existsSync(partPath)) {
        const stat = fs.statSync(partPath);
        if (stat.size > 0 && stat.size < totalSize) existingBytes = stat.size;
      }
    } catch {}

    const record = {
      transferId,
      deviceId,
      deviceName,
      itemId: item.itemId,
      title: item.title || safeName,
      fileName: safeName,
      totalBytes: totalSize,
      downloadedBytes: existingBytes,
      progress: totalSize > 0 ? existingBytes / totalSize : 0,
      speedBytesPerSec: 0,
      etaSec: 0,
      transport: 'resolving',
      status: 'downloading', // downloading | completed | cancelled | error
      error: null,
      finalPath,
      partPath,
      startedAt: Date.now(),
      completedAt: null,
      abortController: new AbortController(),
    };

    this.transfers.set(transferId, record);
    this._runTransfer(record, item).catch(() => {});
    return this._serialize(record);
  }

  async _runTransfer(record, item) {
    const fd = fs.openSync(record.partPath, record.downloadedBytes > 0 ? 'r+' : 'w+');
    try {
      let offset = record.downloadedBytes;
      const tStart = Date.now();
      let bytesSinceStart = 0;

      while (offset < record.totalBytes) {
        if (record.abortController.signal.aborted) {
          record.status = 'cancelled';
          return;
        }
        const route = this.meshClient.getCachedRoute?.(record.deviceId)
          || await this.meshClient.resolveBestRoute(record.deviceId);
        const step = route?.transport === 'cloud'
          ? 192 * 1024
          : (route?.transport === 'p2p' ? P2P_UDP_CHUNK_BYTES : LAN_CHUNK_BYTES);
        const end = Math.min(record.totalBytes - 1, offset + step - 1);
        const res = await this.meshClient.fetchRange(record.deviceId, record.itemId, offset, end, {
          signal: record.abortController.signal,
          timeoutMs: 25000,
        });
        fs.writeSync(fd, res.buffer, 0, res.buffer.length, offset);
        offset += res.buffer.length;
        bytesSinceStart += res.buffer.length;

        const elapsedSec = Math.max(0.05, (Date.now() - tStart) / 1000);
        record.downloadedBytes = offset;
        record.progress = record.totalBytes > 0 ? Math.min(1, offset / record.totalBytes) : 1;
        record.speedBytesPerSec = Math.round(bytesSinceStart / elapsedSec);
        record.etaSec = record.speedBytesPerSec > 0
          ? Math.ceil((record.totalBytes - offset) / record.speedBytesPerSec)
          : 0;
        record.transport = res.route?.transport || record.transport;
      }

      fs.closeSync(fd);
      fs.renameSync(record.partPath, record.finalPath);

      // Copy sidecar subtitles alongside the movie
      if (Array.isArray(item.subtitles)) {
        for (const sub of item.subtitles.slice(0, 6)) {
          try {
            const subRes = await this.meshClient.requestPeer(record.deviceId, {
              method: 'GET',
              path: `/mesh/media/${encodeURIComponent(item.itemId)}/subtitle/${sub.index}`,
              timeoutMs: 8000,
            });
            if (subRes.status === 200 && subRes.body.length > 0) {
              const subName = sanitizeFileName(sub.name);
              const subPath = childPath(this.downloadDir, subName);
              if (subPath && hasSafeParent(this.downloadDir, subPath)) {
                fs.writeFileSync(subPath, subRes.body);
              }
            }
          } catch {}
        }
      }

      record.status = 'completed';
      record.progress = 1;
      record.etaSec = 0;
      record.completedAt = Date.now();
      this.onCompleted?.(record);
    } catch (err) {
      try { fs.closeSync(fd); } catch {}
      if (record.abortController.signal.aborted) {
        record.status = 'cancelled';
      } else {
        record.status = 'error';
        record.error = err?.message || 'Transfer failed';
      }
    }
  }

  cancelTransfer(transferId, { removePart = false } = {}) {
    const rec = this.transfers.get(transferId);
    if (!rec) return false;
    rec.abortController.abort();
    rec.status = 'cancelled';
    if (removePart) {
      try {
        if (fs.existsSync(rec.partPath)) fs.unlinkSync(rec.partPath);
      } catch {}
    }
    return true;
  }

  listTransfers() {
    return Array.from(this.transfers.values())
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, 30)
      .map((r) => this._serialize(r));
  }

  _serialize(r) {
    return {
      transferId: r.transferId,
      deviceId: r.deviceId,
      deviceName: r.deviceName,
      itemId: r.itemId,
      title: r.title,
      fileName: r.fileName,
      totalBytes: r.totalBytes,
      downloadedBytes: r.downloadedBytes,
      progress: Number((r.progress || 0).toFixed(4)),
      speedBytesPerSec: r.speedBytesPerSec,
      etaSec: r.etaSec,
      transport: r.transport,
      status: r.status,
      error: r.error,
      startedAt: r.startedAt,
      completedAt: r.completedAt,
    };
  }
}
