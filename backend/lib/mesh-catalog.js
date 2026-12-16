import fs from 'node:fs';
import path from 'node:path';
import { sha256Hex } from './mesh-crypto.js';
import { childPath, hasSafeParent } from './safe-path.js';
import {
  VIDEO_EXTENSIONS,
  findPrimaryVideoInTorrent,
  findPrimaryVideoInFolder,
  estimateDuration,
  probeMediaAsync,
} from './playability.js';

const SUBTITLE_EXTENSIONS = new Set(['.srt', '.vtt', '.ass', '.ssa']);

const MIME_BY_EXT = {
  '.mkv': 'video/x-matroska',
  '.mp4': 'video/mp4',
  '.m4v': 'video/x-m4v',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.avi': 'video/x-msvideo',
  '.ts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
  '.flv': 'video/x-flv',
  '.wmv': 'video/x-ms-wmv',
  '.ogv': 'video/ogg',
  '.srt': 'application/x-subrip; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
  '.ass': 'text/plain; charset=utf-8',
  '.ssa': 'text/plain; charset=utf-8',
};

export function mimeForFile(fileName) {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

export function extractMediaTags(name) {
  const title = String(name || '');
  const tags = [];
  let resolution = '';
  if (/(?:^|[^a-z0-9])(2160p|4k|uhd)(?:$|[^a-z0-9])/i.test(title)) resolution = '4K';
  else if (/(?:^|[^a-z0-9])(1080[pi]|full[\s._-]?hd|fhd)(?:$|[^a-z0-9])/i.test(title)) resolution = '1080p';
  else if (/(?:^|[^a-z0-9])720p(?:$|[^a-z0-9])/i.test(title)) resolution = '720p';
  else if (/(?:^|[^a-z0-9])(480p|576p)(?:$|[^a-z0-9])/i.test(title)) resolution = 'SD';

  if (resolution) tags.push(resolution);
  if (/(?:^|[^a-z0-9])(remux|bdremux|uhd[\s._-]*remux)(?:$|[^a-z0-9])/i.test(title)) tags.push('Remux');
  else if (/(?:^|[^a-z0-9])(blu[\s._-]*ray|bdrip|brrip)(?:$|[^a-z0-9])/i.test(title)) tags.push('BluRay');
  else if (/(?:^|[^a-z0-9])(web[\s._-]*dl|webrip)(?:$|[^a-z0-9])/i.test(title)) tags.push('WEB-DL');
  if (/(?:^|[^a-z0-9])(dolby[\s._-]*vision|dovi|dv)(?:$|[^a-z0-9])/i.test(title)) tags.push('DV');
  else if (/(?:^|[^a-z0-9])(hdr|hdr10|hdr10\+)(?:$|[^a-z0-9])/i.test(title)) tags.push('HDR');
  if (/(?:^|[^a-z0-9])(hevc|x265|h[\s._-]*265)(?:$|[^a-z0-9])/i.test(title)) tags.push('HEVC');
  else if (/(?:^|[^a-z0-9])(av1)(?:$|[^a-z0-9])/i.test(title)) tags.push('AV1');

  return { resolution, tags: tags.slice(0, 4) };
}

function findSidecarSubtitles(videoFullPath, rootDir) {
  const subs = [];
  try {
    const dir = path.dirname(videoFullPath);
    if (!hasSafeParent(rootDir, videoFullPath)) return subs;
    const baseStem = path.basename(videoFullPath, path.extname(videoFullPath)).toLowerCase();

    const scanDir = (targetDir, depth = 0) => {
      if (depth > 1 || !fs.existsSync(targetDir)) return;
      const entries = fs.readdirSync(targetDir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(targetDir, entry.name);
        if (entry.isDirectory() && depth === 0 && /^(subs?|subtitles?)$/i.test(entry.name)) {
          scanDir(full, 1);
          continue;
        }
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (!SUBTITLE_EXTENSIONS.has(ext)) continue;
        const stem = path.basename(entry.name, ext).toLowerCase();
        // Match subtitles sharing the video stem or residing inside a dedicated Subs/ directory
        if (depth === 1 || stem === baseStem || stem.startsWith(`${baseStem}.`) || entries.length <= 8) {
          if (hasSafeParent(rootDir, full)) {
            subs.push({
              index: subs.length,
              name: entry.name,
              ext,
              fullPath: full,
            });
          }
        }
        if (subs.length >= 12) return;
      }
    };

    scanDir(dir, 0);
  } catch {}
  return subs;
}

export class MeshCatalog {
  constructor({ downloadDir, getClient, getFolderScanner, resumeStore }) {
    this.downloadDir = path.resolve(downloadDir);
    this.getClient = getClient;
    this.getFolderScanner = getFolderScanner;
    this.resumeStore = resumeStore;
    this._resolvedById = new Map();
  }

  _makeItemId(key) {
    return sha256Hex(key).slice(0, 24);
  }

  buildCatalog() {
    const items = [];
    const seenPaths = new Set();
    const resolved = new Map();
    const client = typeof this.getClient === 'function' ? this.getClient() : null;
    const scanner = typeof this.getFolderScanner === 'function' ? this.getFolderScanner() : null;

    // 1. Active & seeding torrents
    if (client && Array.isArray(client.torrents)) {
      for (const t of client.torrents) {
        if (!t || t.destroyed || t._deleting || !t.ready) continue;
        const primary = findPrimaryVideoInTorrent(t, this.downloadDir);
        if (!primary?.fullPath || !fs.existsSync(primary.fullPath)) continue;
        const baseDir = path.resolve(t.path || this.downloadDir);
        if (!hasSafeParent(baseDir, primary.fullPath)) continue;

        let stat;
        try {
          stat = fs.statSync(primary.fullPath);
        } catch {
          continue;
        }
        const totalSize = Number(primary.length) || stat.size;
        if (totalSize <= 0) continue;

        const itemId = this._makeItemId(`torrent:${t.infoHash}:${primary.name}`);
        seenPaths.add(primary.fullPath);
        probeMediaAsync(primary.fullPath);

        const duration = estimateDuration(totalSize);
        const bitrateBps = duration > 0 ? Math.round((totalSize * 8) / duration) : 8_000_000;
        const subtitles = findSidecarSubtitles(primary.fullPath, baseDir);
        const { resolution, tags } = extractMediaTags(t.name || primary.name);
        const resume = this.resumeStore?.get(itemId) || this.resumeStore?.findByTitle(primary.name) || null;

        const record = {
          itemId,
          infoHash: t.infoHash,
          title: t.name || primary.name,
          fileName: primary.name,
          ext: path.extname(primary.name).toLowerCase(),
          mimeType: mimeForFile(primary.name),
          size: totalSize,
          sizeOnDisk: stat.size,
          progress: typeof t.progress === 'number' ? t.progress : (t.done ? 1 : 0),
          done: Boolean(t.done),
          isActiveDownload: !t.done && !t.paused && !t._pausedManually,
          duration,
          bitrateBps,
          resolution,
          tags,
          subtitles: subtitles.map((s) => ({ index: s.index, name: s.name, ext: s.ext })),
          mtime: stat.mtimeMs,
          resumePositionSec: resume?.positionSec || 0,
          resumeProgress: resume?.progressRatio || 0,
        };

        items.push(record);
        resolved.set(itemId, {
          ...record,
          filePath: primary.fullPath,
          baseDir,
          torrent: t,
          subtitleFiles: subtitles,
        });
      }
    }

    // 2. Completed / standalone files in DOWNLOAD_DIR
    if (scanner) {
      try {
        const scanned = scanner.scan();
        for (const folderItem of scanned.items || []) {
          const primary = findPrimaryVideoInFolder(folderItem);
          if (!primary?.fullPath || !fs.existsSync(primary.fullPath)) continue;
          if (seenPaths.has(primary.fullPath)) continue;
          if (!hasSafeParent(this.downloadDir, primary.fullPath)) continue;

          let stat;
          try {
            stat = fs.statSync(primary.fullPath);
          } catch {
            continue;
          }
          if (stat.size <= 0) continue;

          const ext = path.extname(primary.name).toLowerCase();
          if (!VIDEO_EXTENSIONS.has(ext)) continue;

          const itemId = this._makeItemId(`folder:${folderItem.name}:${primary.name}`);
          seenPaths.add(primary.fullPath);
          probeMediaAsync(primary.fullPath);

          const duration = estimateDuration(stat.size);
          const bitrateBps = duration > 0 ? Math.round((stat.size * 8) / duration) : 8_000_000;
          const subtitles = findSidecarSubtitles(primary.fullPath, this.downloadDir);
          const { resolution, tags } = extractMediaTags(folderItem.name || primary.name);
          const isRecoverable = folderItem.status === 'recoverable';
          const resume = this.resumeStore?.get(itemId) || this.resumeStore?.findByTitle(primary.name) || null;

          const record = {
            itemId,
            infoHash: folderItem.recoverable?.infoHash || null,
            title: folderItem.name || primary.name,
            fileName: primary.name,
            ext,
            mimeType: mimeForFile(primary.name),
            size: stat.size,
            sizeOnDisk: stat.size,
            progress: isRecoverable && folderItem.recoverable ? (folderItem.recoverable.estimatedProgress / 100) : 1,
            done: !isRecoverable,
            isActiveDownload: false,
            duration,
            bitrateBps,
            resolution,
            tags,
            subtitles: subtitles.map((s) => ({ index: s.index, name: s.name, ext: s.ext })),
            mtime: stat.mtimeMs,
            resumePositionSec: resume?.positionSec || 0,
            resumeProgress: resume?.progressRatio || 0,
          };

          items.push(record);
          resolved.set(itemId, {
            ...record,
            filePath: primary.fullPath,
            baseDir: this.downloadDir,
            torrent: null,
            subtitleFiles: subtitles,
          });
        }
      } catch (err) {
        console.warn('[mesh-catalog] Folder scan error:', err.message);
      }
    }

    items.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
    this._resolvedById = resolved;
    return items;
  }

  resolveItem(itemId) {
    let entry = this._resolvedById.get(itemId);
    if (!entry) {
      this.buildCatalog();
      entry = this._resolvedById.get(itemId);
    }
    if (!entry || !entry.filePath) return null;
    // Re-verify path stays safely inside allowed root
    const rel = path.relative(entry.baseDir, entry.filePath);
    const verified = childPath(entry.baseDir, rel);
    if (!verified || !hasSafeParent(entry.baseDir, verified) || !fs.existsSync(verified)) {
      return null;
    }
    return { ...entry, filePath: verified };
  }
}
