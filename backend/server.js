import express from 'express';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
import net from 'node:net';
import dgram from 'node:dgram';
import { spawn, execFile } from 'node:child_process';
import WebTorrent from 'webtorrent';
import Wire from 'bittorrent-protocol';
import peerid from 'bittorrent-peerid';
import { createTrackerList } from './lib/trackers.js';
import { createSession } from './lib/session.js';
import { NetworkManager } from './lib/networks.js';
import { TorrentArchive } from './lib/archive.js';
import { DownloadHistory } from './lib/history.js';
import { FolderScanner } from './lib/scanner.js';
import { resolveDoH } from './lib/doh.js';
import {
  cleanMagnet,
  extractInfoHash,
  waitForInfoHash,
  setTorrentPaused,
  formatPeerAddr,
  installSwarmPipelineAccelerator,
  installAggressivePeerDiscovery,
  updateCriticalFrontier,
  updateStreamingWindow,
} from './lib/torrents.js';
import {
  findBestCandidateForTorrent,
  adoptBrowserDownload,
  closeStoreFiles,
  reopenTorrentStore,
} from './lib/browser-adoption.js';
import {
  getTorrentDiskPaths,
  checkTorrentFilesOnDisk,
  markTorrentHadFilesIfPresent,
  shouldSkipRestoredEntry,
  shouldRemoveActiveTorrentForMissingFiles,
  releaseStoreFileHandles,
  releaseStoreFileHandlesAsync,
} from './lib/reconcile.js';
import { createSettingsManager } from './lib/settings.js';
import { localAccess } from './lib/local-access.js';
import { createFallbackRateLimiter } from './lib/rate-limit.js';
import { childPath, hasSafeParent } from './lib/safe-path.js';
import geoip from 'geoip-lite';
import {
  assessTorrentPlayability,
  assessFolderItemPlayability,
  findPrimaryVideoInTorrent,
  findPrimaryVideoInFolder,
  launchMediaPlayer,
} from './lib/playability.js';
import { AutoUpdater } from './lib/updater.js';
import {
  searchFederated,
  searchTitleCatalog,
  isDirectTorrentQuery,
  resolveMagnet,
  discoverTorrents,
  registerDiscoverPoster,
  fetchRegisteredPoster,
  warmDiscoverCache,
  classifySearchResultHealth,
  rerankSearchResults,
} from './lib/indexer.js';
import { scrapeInfoHashesBatch, normalizeHexHashes } from './lib/tracker-scrape.js';
import { MeshManager } from './lib/mesh-manager.js';

function parseClientString(v) {
  if (!v) return 'Unknown';
  if (typeof v === 'string') return v.trim() || 'Unknown';
  if (Buffer.isBuffer(v)) return v.toString('utf8').trim() || 'Unknown';
  if (Array.isArray(v)) return Buffer.from(v).toString('utf8').trim() || 'Unknown';
  if (typeof v === 'object') {
    const vals = Object.values(v);
    if (vals.length > 0 && vals.every((n) => typeof n === 'number')) {
      return Buffer.from(vals).toString('utf8').trim() || 'Unknown';
    }
  }
  return String(v).trim() || 'Unknown';
}

// Pre-computed 8-bit popcount table for ultra-fast bitfield progress calculation
const BIT_COUNT_TABLE = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let count = 0;
  let n = i;
  while (n > 0) {
    count += n & 1;
    n >>= 1;
  }
  BIT_COUNT_TABLE[i] = count;
}

function computeWireProgress(wire, totalPieces) {
  if (!wire?.peerPieces || !totalPieces || totalPieces <= 0) return 0;

  // Ultra-fast path: read raw bitfield buffer using precomputed popcount table
  const buf = wire.peerPieces.buffer;
  if (buf && Buffer.isBuffer(buf)) {
    let count = 0;
    const len = buf.length;
    for (let i = 0; i < len; i++) {
      count += BIT_COUNT_TABLE[buf[i]];
    }
    return Math.min(100, Math.round((count / totalPieces) * 100));
  }

  // Fast sampling fallback for very large swarms
  if (totalPieces > 500) {
    const samples = 250;
    const step = totalPieces / samples;
    let have = 0;
    for (let i = 0; i < samples; i++) {
      if (wire.peerPieces.get(Math.floor(i * step))) have++;
    }
    return Math.round((have / samples) * 100);
  }

  let have = 0;
  for (let i = 0; i < totalPieces; i++) {
    if (wire.peerPieces.get(i)) have++;
  }
  return Math.round((have / totalPieces) * 100);
}

function getWireClientName(wire) {
  let rawClient = 'Unknown';
  if (wire?.peerExtendedHandshake?.v) {
    rawClient = wire.peerExtendedHandshake.v;
  } else if (wire?.peerId) {
    try {
      const parsed = peerid(wire.peerId);
      if (parsed?.client) {
        rawClient = `${parsed.client} ${parsed.version || ''}`.trim();
      }
    } catch {}
  }
  return parseClientString(rawClient);
}

function getPeerGeo(remoteIp) {
  if (!remoteIp || remoteIp === '127.0.0.1' || remoteIp.startsWith('10.') || remoteIp.startsWith('192.168.') || remoteIp.startsWith('172.16.')) {
    return { country: 'unknown', countryCode: '??', city: '', region: '', ll: null };
  }
  try {
    const lookup = geoip.lookup(remoteIp);
    if (lookup) {
      return {
        country: lookup.country ? lookup.country.toLowerCase() : 'unknown',
        countryCode: lookup.country || '??',
        city: lookup.city || '',
        region: lookup.region || '',
        ll: lookup.ll || null,
      };
    }
  } catch {}
  return { country: 'unknown', countryCode: '??', city: '', region: '', ll: null };
}

const app = express();
const port = process.env.PORT || 3001;
const host = '127.0.0.1';

// Default download folder: ~/Downloads/Svorrent
const DOWNLOAD_DIR = path.resolve(process.env.SVORRENT_DOWNLOAD_DIR || path.join(os.homedir(), 'Downloads', 'Svorrent'));
function ensureDownloadDir() {
  if (!fs.existsSync(DOWNLOAD_DIR)) {
    fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
  }
}

// App data (session, tracker cache) lives in ~/.svorrent
const DATA_DIR = path.resolve(process.env.SVORRENT_DATA_DIR || path.join(os.homedir(), '.svorrent'));
const disablePublicDiscovery = process.env.SVORRENT_DISABLE_PUBLIC_DISCOVERY === '1';
const TRACKERS = disablePublicDiscovery ? [] : createTrackerList(DATA_DIR);

// ---------------------------------------------------------------------------
// Torrent Engine Configuration
// ---------------------------------------------------------------------------

function isPortFree(testPort) {
  const tcp = new Promise((resolve) => {
    const srv = net.createServer().once('error', () => resolve(false));
    srv.listen(testPort, () => srv.close(() => resolve(true)));
  });
  const udp = new Promise((resolve) => {
    const sock = dgram.createSocket('udp4').once('error', () => resolve(false));
    sock.bind(testPort, () => sock.close(() => resolve(true)));
  });
  return Promise.all([tcp, udp]).then(([a, b]) => a && b);
}

async function pickPort(preferred) {
  for (let p = preferred; p < preferred + 10; p += 2) {
    if ((await isPortFree(p)) && (await isPortFree(p + 1))) return p;
  }
  return 0;
}

const TORRENT_PORT = await pickPort(Number(process.env.TORRENT_PORT) || 51413);
const limit = (v) => (v ? Number(v) * 1024 : -1);

const BASE_MAX_CONNS = Number(process.env.MAX_CONNS) || 180;

const client = new WebTorrent({
  secure: 1, // Protocol Encryption (PE) with plaintext fallback
  maxConns: BASE_MAX_CONNS,
  torrentPort: TORRENT_PORT,
  dhtPort: TORRENT_PORT ? TORRENT_PORT + 1 : 0,
  dht: !disablePublicDiscovery,
  // Enable uTP, NAT traversal (UPnP/NAT-PMP), LSD, and WebSeeds for full swarm reachability
  // on single-adapter setups; NetworkManager automatically switches outgoing peers to TCP
  // when 2+ adapters are actively bonded so per-interface socket striping stays exact.
  utp: !disablePublicDiscovery,
  webSeeds: !disablePublicDiscovery,
  lsd: !disablePublicDiscovery,
  natUpnp: !disablePublicDiscovery,
  natPmp: !disablePublicDiscovery,
  downloadLimit: limit(process.env.DOWNLOAD_LIMIT_KB),
  uploadLimit: limit(process.env.UPLOAD_LIMIT_KB),
  tracker: { announce: TRACKERS, wrtc: false }, // Disable WebRTC so all peers go through TCP/uTP sockets
});

client.on('error', (err) => console.error('[engine] client error:', err.message));
client.on('listening', () => {
  console.log(`[engine] listening on port ${client.torrentPort} (TCP/uTP), DHT on ${client.dhtPort}`);
});
if (!Wire.nativeRC4) {
  console.warn('[engine] Native RC4 unavailable; start with `npm start` (--openssl-legacy-provider) for max speed.');
}

const networkManager = new NetworkManager(() => client);
const archive = new TorrentArchive(DATA_DIR);
const downloadHistory = new DownloadHistory(DATA_DIR);
downloadHistory.seedFromArchive(archive);
const settingsManager = createSettingsManager(DATA_DIR);
const folderScanner = new FolderScanner(DOWNLOAD_DIR, () => client, () => archive);
const meshManager = new MeshManager({
  dataDir: DATA_DIR,
  downloadDir: DOWNLOAD_DIR,
  getClient: () => client,
  getFolderScanner: () => folderScanner,
  getLocalApiPort: () => Number(httpServer?.address?.()?.port || port),
  onTransferCompleted: () => {
    try { folderScanner.invalidateCache(); } catch {}
  },
  onRemoteDownload: async ({ magnet }) => {
    const torrent = await getOrAddTorrent(magnet, { path: DOWNLOAD_DIR });
    return { queued: true, infoHash: torrent.infoHash, name: torrent.name || 'Starting download...' };
  },
});

// ---------------------------------------------------------------------------
// Session Persistence & Archive
// ---------------------------------------------------------------------------

const session = createSession(DATA_DIR);
let shuttingDown = false;
let restoringSession = true;
const saveSession = ({ sync = false } = {}) => {
  if (shuttingDown || restoringSession) return;
  if (sync) {
    session.save(client.torrents);
  } else {
    session.saveAsync(client.torrents).catch(() => {});
  }
  if (client.torrents) {
    for (const t of client.torrents) {
      if (t.ready && t._isPermanentDownload && !t.destroyed && !t._deletedManually && !t._archivedSaved) {
        archive.save(t);
        t._archivedSaved = true;
      }
    }
  }
};

function pauseTorrentAndReleaseHandles(torrent) {
  if (!torrent || torrent.destroyed) return Promise.resolve(false);
  torrent._activeSince = null;
  setTorrentPaused(torrent, true);
  return releaseStoreFileHandlesAsync(torrent);
}

function removeDeletedTorrent(torrent) {
  if (!torrent || torrent.destroyed || torrent._deleting) return Promise.resolve();
  torrent._deletedManually = true;
  torrent._deleting = true;
  console.log(`[reconcile] Files deleted manually on disk, removing torrent: ${torrent.name || torrent.infoHash}`);

  if (torrent._doneReleaseTimer) {
    clearTimeout(torrent._doneReleaseTimer);
    torrent._doneReleaseTimer = null;
  }

  if (torrent.infoHash) {
    archive.remove(torrent.infoHash);
  }

  pauseTorrentAndReleaseHandles(torrent);
  try {
    folderScanner?.invalidateCache();
  } catch {}
  saveSession({ sync: true });

  return new Promise((resolve) => {
    try {
      torrent.destroy({ destroyStore: false }, () => {
        try {
          folderScanner?.invalidateCache();
        } catch {}
        saveSession({ sync: true });
        resolve();
      });
    } catch {
      resolve();
    }
  });
}

function reconcileDeletedDownloads() {
  if (shuttingDown || restoringSession || !client?.torrents) return 0;
  let removed = 0;
  for (const t of [...client.torrents]) {
    if (shouldRemoveActiveTorrentForMissingFiles(t, DOWNLOAD_DIR)) {
      removeDeletedTorrent(t);
      removed++;
    }
  }
  return removed;
}

function releaseIdleStoreHandles() {
  if (shuttingDown || !client?.torrents) return;
  for (const t of client.torrents) {
    if (t.destroyed || t._deleting || t._deletedManually) continue;
    if (!t._storeMayHaveOpenHandles) continue;
    const isPaused = Boolean(t._pausedManually || t.paused);
    const isIdleSeeding = Boolean(t.done && (t.uploadSpeed || 0) === 0);
    if (isPaused || isIdleSeeding) {
      releaseStoreFileHandles(t);
    }
  }
}

let downloadDirWatcher = null;
let downloadDirWatchTimer = null;

function stopDownloadDirWatcher() {
  if (downloadDirWatchTimer) {
    clearTimeout(downloadDirWatchTimer);
    downloadDirWatchTimer = null;
  }
  if (downloadDirWatcher) {
    try {
      downloadDirWatcher.close();
    } catch {}
    downloadDirWatcher = null;
  }
}

function startDownloadDirWatcher() {
  stopDownloadDirWatcher();
  if (shuttingDown || !DOWNLOAD_DIR || !fs.existsSync(DOWNLOAD_DIR)) return;

  const onFsEvent = (eventType) => {
    if (shuttingDown) return;
    // Active piece writes emit continuous 'change' events; only invalidate/reconcile on
    // 'rename' (file create, move, or delete). The 3s interval still acts as a safety net.
    if (eventType === 'change') return;
    if (downloadDirWatchTimer) clearTimeout(downloadDirWatchTimer);
    downloadDirWatchTimer = setTimeout(() => {
      downloadDirWatchTimer = null;
      try {
        folderScanner?.invalidateCache();
      } catch {}
      reconcileDeletedDownloads();
    }, 200).unref();
  };

  try {
    downloadDirWatcher = fs.watch(DOWNLOAD_DIR, { persistent: false, recursive: true }, onFsEvent);
  } catch {
    try {
      downloadDirWatcher = fs.watch(DOWNLOAD_DIR, { persistent: false }, onFsEvent);
    } catch {
      downloadDirWatcher = null;
      return;
    }
  }

  downloadDirWatcher.on('error', () => {
    stopDownloadDirWatcher();
  });
}

let saveSessionTimer = null;
const scheduleSaveSession = (delay = 5000) => {
  if (shuttingDown || saveSessionTimer) return;
  saveSessionTimer = setTimeout(() => {
    saveSessionTimer = null;
    saveSession();
  }, delay);
  saveSessionTimer.unref?.();
};

let sessionTickCount = 0;
const sessionInterval = setInterval(() => {
  sessionTickCount++;
  reconcileDeletedDownloads();
  releaseIdleStoreHandles();
  if (sessionTickCount % 5 === 0) {
    saveSession();
  }
}, 3 * 1000).unref();

setTimeout(() => {
  startDownloadDirWatcher();
}, 0).unref();

async function restoreSession() {
  let entries = session.load();
  let restoredFromArchive = false;
  if (entries === null) {
    const archived = archive.getAll();
    if (archived && archived.length > 0) {
      restoredFromArchive = true;
      console.log(`[session] Restoring ${archived.length} torrent(s) from persistent archive...`);
      entries = archived.map((a) => ({
        infoHash: a.infoHash,
        magnet: a.magnetURI,
        name: a.name,
        path: a.path || DOWNLOAD_DIR,
        files: a.files,
        paused: false,
        addedAt: a.savedAt,
        torrentFile: archive.get(a.infoHash)?.torrentBuffer?.toString('base64'),
      }));
    }
  }
  if (!entries || !entries.length) return;

  let skippedDeletedCount = 0;
  const reconciledEntries = [];
  for (const entry of entries) {
    const archiveRecord = entry?.infoHash ? archive.get(entry.infoHash) : null;
    if (shouldSkipRestoredEntry(entry, archiveRecord, DOWNLOAD_DIR, { fromArchive: restoredFromArchive })) {
      console.log(`[reconcile] Skipping restored torrent (files deleted from disk): ${entry.name || entry.infoHash}`);
      if (entry.infoHash) archive.remove(entry.infoHash);
      skippedDeletedCount++;
      continue;
    }
    const diskState = checkTorrentFilesOnDisk(entry, DOWNLOAD_DIR, fs.existsSync, archiveRecord);
    reconciledEntries.push({
      ...entry,
      _diskAnyPresent: diskState.anyPresent,
    });
  }
  entries = reconciledEntries;

  if (!entries.length) {
    if (skippedDeletedCount > 0) session.save([]);
    return;
  }

  console.log(`[session] Restoring ${entries.length} torrent(s) from persistent state...`);
  if (skippedDeletedCount > 0) {
    setTimeout(() => {
      saveSession();
    }, 200).unref();
  }

  for (const entry of entries) {
    if (shuttingDown) break;
    try {
      const source = entry.torrentFile
        ? Buffer.from(entry.torrentFile, 'base64')
        : (entry.magnet ? enrichMagnetWithTrackers(entry.magnet) : null);

      if (!source) continue;

      const addOpts = {
        path: entry.path || DOWNLOAD_DIR,
        paused: !!entry.paused,
        storeCacheSlots: 64,
      };
      if (entry.bitfield) {
        try {
          addOpts.bitfield = Buffer.from(entry.bitfield, 'base64');
        } catch {}
      }

      if (await client.get(source)) continue;
      const torrent = client.add(source, addOpts);
      if (torrent) {
        torrent._isPermanentDownload = true;
        torrent._restoredHadFilesOnDisk = Boolean(entry._diskAnyPresent || entry.hadFilesOnDisk);
        if (entry._diskAnyPresent) {
          torrent._hadFilesOnDisk = true;
        }
        if (entry.done) {
          torrent._restoredDone = true;
        }
        if (entry.bitfield) {
          torrent._savedBitfield = entry.bitfield;
        }
        torrent._addedAt = entry.addedAt || Date.now();
        if (entry.bitfield) torrent._savedBitfield = entry.bitfield;
        if (entry.torrentFile) torrent._savedTorrentFile = entry.torrentFile;
        if (entry.paused) {
          torrent._pausedManually = true;
        }
        if (Array.isArray(entry.knownPeers) && entry.knownPeers.length > 0) {
          torrent._knownPeers = new Set(entry.knownPeers);
        }
        if (entry.adoptedFromBrowser) {
          torrent._adoptedFromBrowser = entry.adoptedFromBrowser;
        }
        setupTorrentHooks(torrent);
      }
    } catch (err) {
      console.warn(`[session] Failed to restore ${entry.name || entry.infoHash}:`, err.message);
    }
  }

  if (client.torrents) {
    downloadHistory.seedFromTorrents(client.torrents);
  }
}

// Process lifecycle guards
process.on('uncaughtException', (err) => console.error('Uncaught Exception:', err.message));
process.on('unhandledRejection', (reason) => console.error('Unhandled Rejection:', reason));

async function shutdownCleanup() {
  if (shuttingDown) return;
  console.log('\nSvorrent shutting down — saving session state...');
  saveSession({ sync: true });
  shuttingDown = true;
  clearInterval(sessionInterval);
  clearTimeout(saveSessionTimer);
  networkManager.destroy();
  try {
    await meshManager.stop();
  } catch {}
  httpServer.close();
  const deadline = setTimeout(() => process.exit(1), 10000);
  deadline.unref();
  try {
    await new Promise((resolve) => client.destroy(resolve));
  } catch {}
  process.exit(process.exitCode || 0);
}
process.on('SIGINT', () => {
  console.log('[server] received SIGINT');
  shutdownCleanup();
});
process.on('SIGTERM', () => {
  console.log('[server] received SIGTERM');
  shutdownCleanup();
});

// This daemon can read and delete local files. Do not expose it to the LAN or
// permit an arbitrary website to call its unauthenticated API through a browser.
app.use(localAccess);
app.use(express.json());

let osActionLimiter = createFallbackRateLimiter({ windowMs: 60 * 1000, limit: 30 });
let spaFallbackLimiter = createFallbackRateLimiter({ windowMs: 60 * 1000, limit: 300 });
try {
  const { rateLimit } = await import('express-rate-limit');
  osActionLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 30,
    standardHeaders: true,
    legacyHeaders: false,
  });
  spaFallbackLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 300,
    standardHeaders: true,
    legacyHeaders: false,
  });
} catch {}

app.get('/api/health', (_req, res) => {
  res.json({ app: 'svorrent', status: 'ok' });
});

app.get('/api/config', (_req, res) => {
  const home = os.homedir();
  const downloadDir = DOWNLOAD_DIR.startsWith(`${home}${path.sep}`)
    ? `~${DOWNLOAD_DIR.slice(home.length)}`
    : DOWNLOAD_DIR;
  res.json({ downloadDir, settings: settingsManager.get() });
});

app.get('/api/settings', (_req, res) => {
  res.json(settingsManager.get());
});

app.post('/api/settings', async (req, res) => {
  const { autoStopSeeding } = req.body || {};
  const updated = settingsManager.update({
    ...(typeof autoStopSeeding === 'boolean' ? { autoStopSeeding } : {}),
  });

  if (updated.autoStopSeeding && client?.torrents) {
    const releases = [];
    for (const t of client.torrents) {
      if (t.done && !t.destroyed && !t._pausedManually) {
        releases.push(pauseTorrentAndReleaseHandles(t));
      }
    }
    await Promise.all(releases);
    saveSession();
  }

  res.json(updated);
});

app.post('/api/torrents/stop-all-seeding', async (_req, res) => {
  let count = 0;
  if (client?.torrents) {
    const releases = [];
    for (const t of client.torrents) {
      if (t.done && !t.destroyed && !t._pausedManually) {
        releases.push(pauseTorrentAndReleaseHandles(t));
        count++;
      }
    }
    await Promise.all(releases);
    saveSession();
  }
  res.json({ success: true, count });
});

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const pkg = require('./package.json');
const currentVersion = pkg.version || '0.0.0';
let currentCommit = null;
try {
  currentCommit = JSON.parse(fs.readFileSync(path.join(__dirname, 'build-info.json'), 'utf8')).commit;
  if (!/^[0-9a-f]{40}$/i.test(currentCommit)) currentCommit = null;
} catch {}
if (!currentCommit) {
  try {
    const { execFileSync } = require('node:child_process');
    const gitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: __dirname, encoding: 'utf8', timeout: 2000 }).trim();
    if (/^[0-9a-f]{40}$/i.test(gitSha)) currentCommit = gitSha.toLowerCase();
  } catch {}
}

const autoUpdater = new AutoUpdater({
  currentVersion,
  currentCommit,
  repo: 'sovopr/svorrent',
});
if (!disablePublicDiscovery && !process.env.PORT && !process.env.SVORRENT_NO_AUTO_UPDATE) {
  autoUpdater.start();
}

app.get('/api/updater/status', (_req, res) => {
  res.json(autoUpdater.getStatus());
});

app.post('/api/updater/check', async (_req, res) => {
  const status = await autoUpdater.checkForUpdates();
  res.json(status);
});

app.post('/api/updater/restart', async (_req, res) => {
  try {
    const result = await autoUpdater.applyUpdate();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function enrichMagnetWithTrackers(magnetURI) {
  if (typeof magnetURI !== 'string' || !magnetURI.startsWith('magnet:?')) return magnetURI;
  const existing = new Set();
  for (const match of magnetURI.matchAll(/(?:^|&)tr=([^&]*)/g)) {
    try {
      existing.add(decodeURIComponent(match[1]));
    } catch {
      existing.add(match[1]);
    }
  }
  const additions = TRACKERS
    .filter((tr) => !existing.has(tr))
    .slice(0, 12)
    .map((tr) => `tr=${encodeURIComponent(tr)}`);
  return additions.length > 0 ? `${magnetURI}&${additions.join('&')}` : magnetURI;
}

function normalizeTrackerKey(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

function attachDiscoveryTelemetry(torrent) {
  if (!torrent || torrent.destroyed || !torrent.discovery) return;
  if (!torrent._trackerStats) torrent._trackerStats = new Map();

  if (torrent._discoveryHookedFor !== torrent.discovery) {
    torrent._discoveryHookedFor = torrent.discovery;
    torrent.discovery.on('peer', (peer) => {
      if (typeof peer === 'string' && peer.includes(':')) {
        if (!torrent._knownPeers) torrent._knownPeers = new Set();
        const before = torrent._knownPeers.size;
        if (before < 250) {
          torrent._knownPeers.add(peer);
        }
        if (torrent._knownPeers.size > before || before >= 250) {
          torrent._discoveredTotal = Math.max(torrent._knownPeers.size, (torrent._discoveredTotal || 0) + 1);
        }
      }
    });
  }

  const trackerClient = torrent.discovery.tracker;
  if (trackerClient && torrent._trackerHookedFor !== trackerClient) {
    torrent._trackerHookedFor = trackerClient;
    trackerClient.on('update', (data) => {
      if (!data || !data.announce) return;
      const key = normalizeTrackerKey(data.announce);
      if (!key) return;
      torrent._trackerStats.set(key, {
        url: data.announce,
        status: 'Working',
        seeds: Number.isFinite(Number(data.complete)) ? Math.max(0, Number(data.complete)) : 0,
        peers: Number.isFinite(Number(data.incomplete)) ? Math.max(0, Number(data.incomplete)) : 0,
        lastUpdate: Date.now(),
        error: null,
      });
    });
    trackerClient.on('warning', (err) => {
      const msg = err?.message ? String(err.message) : '';
      if (!msg) return;
      // Match tracker URL embedded in warning message when present (e.g. "tracker.opentrackr.org")
      const announces = Array.isArray(torrent.announce) ? torrent.announce : [];
      for (const announceUrl of announces) {
        try {
          const parsed = new URL(announceUrl);
          if (msg.includes(announceUrl) || (parsed.hostname && msg.includes(parsed.hostname))) {
            const key = normalizeTrackerKey(announceUrl);
            const prev = torrent._trackerStats.get(key);
            if (!prev || prev.status !== 'Working') {
              torrent._trackerStats.set(key, {
                url: announceUrl,
                status: 'Unreachable',
                seeds: prev?.seeds ?? null,
                peers: prev?.peers ?? null,
                lastUpdate: Date.now(),
                error: msg.slice(0, 120),
              });
            }
          }
        } catch {}
      }
    });
  }
}

function getTorrentSwarmDiagnostics(torrent) {
  if (!torrent || torrent.destroyed) return null;
  attachDiscoveryTelemetry(torrent);

  const isPaused = !!(torrent.paused || torrent._pausedManually);
  const connectedPeers = torrent.wires ? torrent.wires.length : 0;
  let connectingPeers = 0;
  if (torrent._peers && typeof torrent._peers.values === 'function') {
    for (const peer of torrent._peers.values()) {
      if (peer && !peer.connected && !peer.destroyed) connectingPeers++;
    }
  }
  const discoveredPeers = Math.max(
    torrent._discoveredTotal || 0,
    torrent._knownPeers?.size || 0,
    torrent._peers?.size || 0,
    connectedPeers,
  );

  let trackersWorking = 0;
  let trackerSeeds = null;
  let trackerPeers = null;
  if (torrent._trackerStats) {
    for (const entry of torrent._trackerStats.values()) {
      if (entry.status === 'Working') {
        trackersWorking++;
        if (entry.seeds !== null && (trackerSeeds === null || entry.seeds > trackerSeeds)) {
          trackerSeeds = entry.seeds;
        }
        if (entry.peers !== null && (trackerPeers === null || entry.peers > trackerPeers)) {
          trackerPeers = entry.peers;
        }
      }
    }
  }

  const trackersTotal = Array.isArray(torrent.announce) ? torrent.announce.length : 0;
  const dhtNodes = client.dht?._rpc?.nodes?.toArray?.()?.length ?? client.dht?._rpc?.nodes?.length ?? 0;

  let waitingSeconds = 0;
  if (!isPaused && !torrent.done && connectedPeers === 0) {
    const refTs = torrent._lastWireAt || torrent._activeSince || torrent._addedAt || Date.now();
    waitingSeconds = Math.max(0, Math.floor((Date.now() - refTs) / 1000));
  }

  const confirmedZeroSeeds = trackersWorking >= 2 && trackerSeeds === 0;
  const likelyDead = !isPaused && !torrent.done && connectedPeers === 0 && (
    waitingSeconds >= 25 || (confirmedZeroSeeds && waitingSeconds >= 12)
  );

  return {
    discoveredPeers,
    connectingPeers,
    trackerSeeds,
    trackerPeers,
    trackersWorking,
    trackersTotal,
    dhtNodes,
    waitingSeconds,
    confirmedZeroSeeds,
    likelyDead,
  };
}

function setupTorrentHooks(torrent) {
  if (!torrent || torrent._hooksConfigured) return;
  torrent._hooksConfigured = true;
  if (!torrent._activeSince && !torrent._pausedManually && !torrent.paused) {
    torrent._activeSince = Date.now();
  }

  installSwarmPipelineAccelerator(torrent);
  installAggressivePeerDiscovery(torrent, { client, disablePublicDiscovery });

  torrent.on('error', (err) => {
    console.error(`[torrent error] [${torrent.name || torrent.infoHash}]:`, err.message);
  });

  torrent.on('download', () => {
    if (!torrent._storeMayHaveOpenHandles) torrent._storeMayHaveOpenHandles = true;
    if (!torrent._hadFilesOnDisk) {
      const now = Date.now();
      if (!torrent._lastDiskCheckAt || (now - torrent._lastDiskCheckAt) >= 2000) {
        torrent._lastDiskCheckAt = now;
        markTorrentHadFilesIfPresent(torrent, DOWNLOAD_DIR);
      }
    }
  });

  torrent.on('upload', () => {
    if (!torrent._storeMayHaveOpenHandles) torrent._storeMayHaveOpenHandles = true;
  });

  // Track active wires for interface attribution and fast peer redial on resume.
  // Let WebTorrent's BEP 3 rechoker and _updateWireInterest handle choking/interest
  // instead of blindly unchoking all wires and flooding asymmetric uplinks.
  torrent.on('wire', (wire) => {
    networkManager.trackWire(torrent, wire);
    if (torrent._pausedManually || torrent.paused) {
      wire.destroy();
      return;
    }
    torrent._lastWireAt = Date.now();
    if (!torrent._storeMayHaveOpenHandles) torrent._storeMayHaveOpenHandles = true;
    const peerAddr = formatPeerAddr(wire.remoteAddress, wire.remotePort);
    if (peerAddr) {
      if (!torrent._knownPeers) torrent._knownPeers = new Set();
      if (torrent._knownPeers.size < 250) {
        torrent._knownPeers.add(peerAddr);
      }
    }
  });

  attachDiscoveryTelemetry(torrent);
  torrent.once('infoHash', () => {
    attachDiscoveryTelemetry(torrent);
    queueMicrotask(() => attachDiscoveryTelemetry(torrent));
  });
  torrent.once('trackerAnnounce', () => attachDiscoveryTelemetry(torrent));

  const applyPriorities = () => {
    if (!torrent.pieces || torrent.pieces.length === 0) return;
    const lastPiece = torrent.pieces.length - 1;
    const primary = findPrimaryVideoInTorrent(torrent, torrent.path || DOWNLOAD_DIR);

    // 1. Full torrent rarest-first baseline so idle/partial peers always contribute swarm throughput
    torrent.select(0, lastPiece, 0);

    let fileStart = 0;
    let fileEnd = lastPiece;
    if (primary?.file && typeof primary.file._startPiece === 'number') {
      fileStart = primary.file._startPiece;
      fileEnd = primary.file._endPiece;
    }
    torrent._primaryStartPiece = fileStart;
    torrent._primaryEndPiece = fileEnd;

    const headCount = Math.min(20, fileEnd - fileStart);
    const isMp4 = primary?.name
      ? ['.mp4', '.m4v', '.mov'].includes(path.extname(primary.name).toLowerCase())
      : false;
    const tailCount = Math.min(isMp4 ? 15 : 5, fileEnd - fileStart);
    const tailStart = Math.max(fileStart, fileEnd - tailCount);

    // 2. High-priority stream selections for instant VLC playability:
    // MP4 moov tail (priority 6) + container header head (priority 5) + sliding lookahead (priority 3)
    if (typeof torrent._select === 'function') {
      torrent._select(tailStart, fileEnd, isMp4 ? 6 : 3, null, true);
      torrent._select(fileStart, fileStart + headCount, 5, null, true);
    }

    if (typeof torrent.critical === 'function') {
      if (isMp4) {
        torrent.critical(tailStart, fileEnd);
      }
      torrent.critical(fileStart, Math.min(fileEnd, fileStart + Math.min(4, headCount)));
    }

    updateStreamingWindow(torrent);
    updateCriticalFrontier(torrent, 4);
  };
  torrent._applyPriorities = applyPriorities;

  const onReady = () => {
    // Hybrid strategy: rarest-first base selection maximizes swarm throughput & tit-for-tat,
    // while high-priority head/tail + sliding lookahead selections keep VLC playback smooth.
    torrent.strategy = 'rarest';
    if (torrent.done) {
      torrent.maxConns = 15;
    }
    if (torrent._pausedManually || torrent.paused) {
      setTorrentPaused(torrent, true);
      saveSession({ sync: true });
      return;
    }
    applyPriorities();

    // Automatic seamless adoption:
    // If torrent was just added and has not downloaded much (< 5%), check if user has an existing partial browser download
    if (torrent.progress < 0.05 && !torrent.done && !torrent._adoptingBrowser && !torrent._adoptedFromBrowser) {
      try {
        const candidate = findBestCandidateForTorrent(torrent, {
          downloadDir: torrent.path || DOWNLOAD_DIR,
        });
        if (candidate && candidate.size > 5 * 1024 * 1024) {
          console.log(`[browser-adoption] Seamlessly adopting ${candidate.browser} download (${(candidate.size / (1024 * 1024 * 1024)).toFixed(2)} GB, ${candidate.percent}%) into torrent ${torrent.name || torrent.infoHash}`);
          torrent._adoptingBrowser = true;
          adoptBrowserDownload(torrent, candidate, {
            downloadDir: torrent.path || DOWNLOAD_DIR,
            mode: 'auto',
          }).then(() => {
            torrent._adoptingBrowser = false;
            torrent._adoptedFromBrowser = {
              browser: candidate.browser,
              size: candidate.size,
              verifiedBytes: torrent.downloaded || 0,
              percent: candidate.percent,
            };
            console.log(`[browser-adoption] Successfully adopted ${candidate.browser} download: ${(torrent.downloaded / (1024 * 1024 * 1024)).toFixed(2)} GB verified (${(torrent.progress * 100).toFixed(1)}%)`);
            applyPriorities();
            archive.save(torrent);
            saveSession();
          }).catch((err) => {
            torrent._adoptingBrowser = false;
            console.error(`[browser-adoption] Auto-adoption error:`, err.message);
          });
        }
      } catch (err) {
        console.warn(`[browser-adoption] Candidate detection error:`, err.message);
      }
    }

    markTorrentHadFilesIfPresent(torrent, DOWNLOAD_DIR);
    if (torrent.done || torrent.progress === 1) {
      downloadHistory.record(torrent);
    }
    if (!torrent.destroyed && !torrent._deletedManually) {
      archive.save(torrent);
      torrent._archivedSaved = true;
    }
    saveSession();
    if (torrent.done || torrent._pausedManually || torrent.paused) {
      releaseStoreFileHandles(torrent);
    }
  };

  if (torrent.ready) {
    onReady();
  } else {
    torrent.once('ready', onReady);
  }

  torrent.on('verified', () => {
    torrent._storeMayHaveOpenHandles = true;
    if (!torrent._hadFilesOnDisk) {
      markTorrentHadFilesIfPresent(torrent, DOWNLOAD_DIR);
    }
    updateCriticalFrontier(torrent, 4);
    updateStreamingWindow(torrent);
    scheduleSaveSession(5000);
  });

  torrent.on('done', () => {
    console.log(`[torrent done] Download completed: ${torrent.name || torrent.infoHash}`);
    if (torrent._deletedManually || torrent._deleting || torrent.destroyed) return;
    markTorrentHadFilesIfPresent(torrent, DOWNLOAD_DIR);
    downloadHistory.record(torrent);
    archive.save(torrent);
    torrent._archivedSaved = true;
    if (settingsManager.get().autoStopSeeding) {
      console.log(`[torrent done] autoStopSeeding enabled - stopping seeding for: ${torrent.name || torrent.infoHash}`);
      pauseTorrentAndReleaseHandles(torrent);
    } else {
      torrent.maxConns = 15;
      if (torrent._doneReleaseTimer) clearTimeout(torrent._doneReleaseTimer);
      torrent._doneReleaseTimer = setTimeout(() => {
        torrent._doneReleaseTimer = null;
        if (!torrent.destroyed && !torrent._deletedManually && (torrent.uploadSpeed || 0) === 0) {
          releaseStoreFileHandles(torrent);
        }
      }, 400).unref();
    }
    saveSession({ sync: true });
  });
}

let addQueue = Promise.resolve();
function getOrAddTorrent(source, opts = {}) {
  // Serialise lookup + initialization: infoHash is assigned asynchronously,
  // so concurrent requests could otherwise create a doomed duplicate torrent.
  const pending = addQueue.then(() => addTorrent(source, opts));
  addQueue = pending.catch(() => {});
  return pending;
}

async function addTorrent(magnetURI, opts = {}) {
  if (shuttingDown) throw new Error('Server is shutting down');
  magnetURI = cleanMagnet(magnetURI);
  const targetInfoHash = extractInfoHash(magnetURI);
  magnetURI = enrichMagnetWithTrackers(magnetURI);
  let torrent = targetInfoHash ? await client.get(targetInfoHash) : await client.get(magnetURI);

  if (!torrent) {
    ensureDownloadDir();
    const addOpts = { path: opts.path || DOWNLOAD_DIR, storeCacheSlots: 64 };

    if (opts.bitfield) {
      addOpts.bitfield = opts.bitfield;
    } else if (targetInfoHash) {
      try {
        const savedEntries = session.load() || [];
        const existing = savedEntries.find((e) => e.infoHash?.toLowerCase() === targetInfoHash.toLowerCase());
        if (existing?.bitfield) {
          addOpts.bitfield = Buffer.from(existing.bitfield, 'base64');
        }
      } catch {}
    }

    try {
      torrent = client.add(magnetURI, addOpts);
    } catch (addErr) {
      console.warn('client.add error:', addErr.message);
      if (targetInfoHash) torrent = await client.get(targetInfoHash);
    }

    if (!torrent && targetInfoHash) {
      torrent = await client.get(targetInfoHash);
    }

    if (torrent) {
      torrent._isPermanentDownload = true;
      torrent._addedAt = Date.now();
      if (addOpts.bitfield) {
        torrent._savedBitfield = Buffer.isBuffer(addOpts.bitfield) ? addOpts.bitfield.toString('base64') : addOpts.bitfield;
      }
      setupTorrentHooks(torrent);
      await waitForInfoHash(torrent);
    }
  } else {
    torrent._isPermanentDownload = true;
    setupTorrentHooks(torrent);
  }
  if (!torrent) throw new Error('Failed to add torrent');
  browserCandidateCache.delete(torrent.infoHash);
  saveSession({ sync: true });
  folderScanner.invalidateCache();
  return torrent;
}

// ---------------------------------------------------------------------------
// API Routes
// ---------------------------------------------------------------------------

// 1. Search federated indexers with bounded provider timeouts and deduplication
function enrichSearchResults(results, { query = '' } = {}) {
  const completedHashes = new Set();
  if (client && client.torrents) {
    for (const t of client.torrents) {
      if (t.infoHash && (t.done || t.progress === 1)) {
        completedHashes.add(t.infoHash.toLowerCase());
      }
    }
  }

  return results.map((rawItem) => {
    const item = rawItem.health ? rawItem : classifySearchResultHealth(rawItem, null, { query });
    const hash = (item.infoHash || extractInfoHash(item.magnet) || '').toLowerCase();
    const isDownloaded = Boolean(
      (hash && completedHashes.has(hash)) ||
      downloadHistory.has(hash, item.title, item.size)
    );
    return {
      ...item,
      infoHash: hash,
      downloaded: isDownloaded,
    };
  });
}

// 1. Search Torrents across multiple providers with live UDP tracker verification
app.get('/api/search', async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 256) : '';
  if (!query) {
    return res.status(400).json({ error: 'Search query is required' });
  }

  try {
    const rawLimit = req.query.limit ? parseInt(req.query.limit, 10) : undefined;
    const searchLimit = Number.isInteger(rawLimit) && rawLimit > 0 ? rawLimit : undefined;
    const shouldVerify = !disablePublicDiscovery && req.query.verify !== '0';

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 4200);

    let results = await searchFederated(query, {
      bitSearchPages: 2,
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (shouldVerify && results.length > 0) {
      try {
        const candidateHashes = normalizeHexHashes(
          results.map((r) => r.infoHash || extractInfoHash(r.magnet) || ''),
          50,
        );
        if (candidateHashes.length > 0) {
          const liveMap = await scrapeInfoHashesBatch(candidateHashes, {
            timeoutMs: 1100,
            quorumGraceMs: 220,
          });
          if (liveMap.size > 0) {
            results = results.map((item) => {
              const hash = (item.infoHash || extractInfoHash(item.magnet) || '').toLowerCase();
              const liveStats = hash ? liveMap.get(hash) || null : null;
              return classifySearchResultHealth(item, liveStats, { query });
            });
            results = rerankSearchResults(results, query);
          }
        }
      } catch (verifyErr) {
        console.warn('[search] live tracker verify skipped:', verifyErr.message);
      }
    }

    // Strip dead (0 live seeders) and fake/malware torrents directly so users only see active releases.
    results = results.filter((item) => item.risk !== 'malware' && item.health !== 'malware' && item.health !== 'dead');

    if (searchLimit) {
      results = results.slice(0, searchLimit);
    }

    res.json(enrichSearchResults(results, { query }));
  } catch (error) {
    console.error('Search error:', error);
    res.status(500).json({ error: 'Failed to search torrents' });
  }
});

// 1a. On-demand batch live tracker verification for additional search pages / Discover items
app.post('/api/search/verify', async (req, res) => {
  const rawHashes = Array.isArray(req.body?.hashes) ? req.body.hashes : [];
  const hashes = normalizeHexHashes(rawHashes, 50);
  if (hashes.length === 0 || disablePublicDiscovery) {
    return res.json({ verified: {} });
  }
  try {
    const liveMap = await scrapeInfoHashesBatch(hashes, {
      timeoutMs: 1400,
      quorumGraceMs: 220,
    });
    res.json({ verified: Object.fromEntries(liveMap) });
  } catch (err) {
    console.warn('[search:verify] error:', err.message);
    res.json({ verified: {} });
  }
});

// 1aa. Movie / TV title poster lookup (step 1 before showing torrents for a specific title)
app.get('/api/search/titles', async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (!query) {
    return res.status(400).json({ error: 'Search query is required' });
  }
  if (disablePublicDiscovery || isDirectTorrentQuery(query)) {
    return res.json({ titles: [], direct: true });
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 3500);
  try {
    const rawTitles = await searchTitleCatalog(query, { limit: 12, signal: controller.signal });
    clearTimeout(timeoutId);
    const titles = rawTitles.map((card) => {
      const posterId = registerDiscoverPoster(card.poster);
      return {
        ...card,
        poster: posterId ? `/api/discover/poster?id=${posterId}` : '',
      };
    });
    res.json({ titles, direct: false });
  } catch (err) {
    clearTimeout(timeoutId);
    console.warn('[search:titles] error:', err.message);
    res.json({ titles: [], direct: false });
  }
});

// 1b. Discover trending movies, TV & anime releases
app.get('/api/discover', async (req, res) => {
  try {
    const category = typeof req.query.category === 'string' ? req.query.category : 'movies';
    const window = typeof req.query.window === 'string' ? req.query.window : '7D';
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';

    if (disablePublicDiscovery) {
      return res.json({
        category: String(category).toLowerCase(),
        window: String(window).toUpperCase(),
        spotlight: [],
        torrents: [],
      });
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 9000);

    const payload = await discoverTorrents({ category, window, forceRefresh, signal: controller.signal });
    clearTimeout(timeoutId);

    const spotlight = (Array.isArray(payload.spotlight) ? payload.spotlight : []).map((card) => {
      const posterId = registerDiscoverPoster(card.poster);
      return {
        ...card,
        poster: posterId ? `/api/discover/poster?id=${posterId}` : '',
      };
    });

    const enrichedTrending = enrichSearchResults(payload.torrents)
      .filter((item) => item.risk !== 'malware' && item.health !== 'malware' && item.health !== 'dead');

    res.json({
      category: payload.category,
      window: payload.window,
      spotlight,
      torrents: enrichedTrending,
    });
  } catch (error) {
    console.error('Discover error:', error);
    res.status(500).json({ error: 'Failed to load trending torrents' });
  }
});

// 1c. Cached Discover poster proxy (server-registered CDN tokens only)
app.get('/api/discover/poster', async (req, res) => {
  const id = typeof req.query.id === 'string' && /^[a-f0-9]{24}$/.test(req.query.id) ? req.query.id : '';
  if (!id) {
    return res.status(400).end();
  }

  const controller = new AbortController();
  req.on('close', () => controller.abort());

  try {
    const result = await fetchRegisteredPoster(id, { signal: controller.signal });
    if (!result) {
      return res.status(404).end();
    }
    res.setHeader('Content-Type', result.contentType);
    res.setHeader('Cache-Control', 'public, max-age=1800');
    return res.send(result.buffer);
  } catch {
    return res.status(404).end();
  }
});

app.get('/api/history', (_req, res) => {
  res.json({
    hashes: downloadHistory.getHashes(),
    items: downloadHistory.getAll(),
  });
});

app.get('/api/search/doh-check', async (req, res) => {
  const testHost = req.query.host || 'thepiratebay.org';
  const ip = await resolveDoH(testHost);
  res.json({
    host: testHost,
    resolvedIp: ip,
    dohActive: !!ip,
  });
});

// 2. Resolve magnet link
app.get('/api/magnet', async (req, res) => {
  const { provider, desc, link, magnet, title } = req.query;

  if (typeof magnet === 'string' && magnet.startsWith('magnet:?xt=urn:btih:')) {
    return res.json({ magnet });
  }

  try {
    const safeProvider = typeof provider === 'string' ? provider : '';
    const safeDesc = typeof desc === 'string' ? desc : '';
    const safeLink = typeof link === 'string' ? link : '';
    const safeTitle = typeof title === 'string' ? title : '';
    const resolvedMagnet = await resolveMagnet({ provider: safeProvider, desc: safeDesc, link: safeLink, title: safeTitle });
    if (!resolvedMagnet) {
      return res.status(404).json({ error: 'Magnet link could not be found' });
    }
    res.json({ magnet: resolvedMagnet });
  } catch (err) {
    console.error('Magnet resolution error:', err);
    res.status(500).json({ error: 'Failed to resolve magnet: ' + err.message });
  }
});

// 3. Add & start download to disk
app.post('/api/torrent/download', async (req, res) => {
  let { magnet, provider, desc, link, infoHash, title } = req.body;

  if (!magnet && (desc || link)) {
    try {
      magnet = await resolveMagnet({ provider, desc, link });
    } catch (err) {
      return res.status(400).json({ error: 'Failed to resolve magnet: ' + err.message });
    }
  }

  if (!magnet && infoHash) {
    const historical = downloadHistory.get(infoHash);
    if (historical?.magnetURI) {
      magnet = historical.magnetURI;
    } else {
      magnet = `magnet:?xt=urn:btih:${String(infoHash).toLowerCase()}${title ? `&dn=${encodeURIComponent(title)}` : ''}`;
    }
  }

  if (!magnet) {
    return res.status(400).json({ error: 'Magnet URI is required' });
  }

  try {
    const torrent = await getOrAddTorrent(magnet, { path: DOWNLOAD_DIR });
    res.json({
      success: true,
      infoHash: torrent.infoHash,
      name: torrent.name || 'Starting download...',
      downloadDir: DOWNLOAD_DIR,
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to start download: ' + err.message });
  }
});

const browserCandidateCache = new Map(); // infoHash -> { candidate, checkedAt }
const BROWSER_CANDIDATE_CACHE_TTL_MS = 10000;

function getCachedBrowserCandidate(torrent) {
  if (!torrent || torrent._adoptedFromBrowser || torrent.done || !torrent.infoHash) return null;
  const now = Date.now();
  const cached = browserCandidateCache.get(torrent.infoHash);
  if (cached && (now - cached.checkedAt) < BROWSER_CANDIDATE_CACHE_TTL_MS) {
    return cached.candidate;
  }
  const candidate = findBestCandidateForTorrent(torrent, { downloadDir: torrent.path || DOWNLOAD_DIR });
  browserCandidateCache.set(torrent.infoHash, { candidate, checkedAt: now });
  if (browserCandidateCache.size > 200) {
    browserCandidateCache.delete(browserCandidateCache.keys().next().value);
  }
  return candidate;
}

// 4. List all downloads (active torrents + files directly in the downloads folder)
app.get('/api/torrents', (req, res) => {
  reconcileDeletedDownloads();
  const activeHashes = new Set();
  const list = client.torrents
    .filter((t) => !t.destroyed && !t._deletedManually && !t._deleting)
    .map((t) => {
      activeHashes.add(t.infoHash);
    const largestFile = t.files && t.files.length > 0
      ? t.files.reduce((a, b) => (a.length > b.length ? a : b))
      : null;

    const isPaused = !!(t.paused || t._pausedManually);
    const playability = assessTorrentPlayability(t, DOWNLOAD_DIR);
    const candidate = getCachedBrowserCandidate(t);

    return {
      infoHash: t.infoHash,
      magnet: t.magnetURI,
      name: t.name || 'Loading metadata...',
      ready: !!t.ready,
      paused: isPaused,
      done: !!t.done,
      progress: t.progress || 0,
      downloadSpeed: isPaused ? 0 : (t.downloadSpeed || 0),
      uploadSpeed: isPaused ? 0 : (t.uploadSpeed || 0),
      numPeers: isPaused ? 0 : (t.numPeers || 0),
      downloaded: t.downloaded || 0,
      uploaded: t.uploaded || 0,
      length: t.length || (largestFile ? largestFile.length : 0),
      path: t.path || DOWNLOAD_DIR,
      timeRemaining: isPaused ? Infinity : (t.timeRemaining || 0),
      fileName: largestFile ? largestFile.name : null,
      filesCount: t.files ? t.files.length : 0,
      isFolderFile: false,
      playability,
      browserCandidate: candidate ? {
        browser: candidate.browser,
        type: candidate.type,
        name: candidate.name,
        size: candidate.size,
        percent: candidate.percent,
      } : null,
      adoptingBrowser: !!t._adoptingBrowser,
      adoptedFromBrowser: t._adoptedFromBrowser || null,
      swarm: getTorrentSwarmDiagnostics(t),
    };
  });

  // Directly include files present in the download folder if not already active
  try {
    const folderInfo = folderScanner.scan();
    const orphanItems = (folderInfo.items || []).filter((item) => item.status !== 'active');

    for (const item of orphanItems) {
      const isRecoverable = item.status === 'recoverable';
      const id = isRecoverable && item.recoverable?.infoHash
        ? item.recoverable.infoHash
        : `local-${Buffer.from(item.name).toString('hex')}`;

      if (activeHashes.has(id)) continue;

      const totalLen = isRecoverable && item.recoverable?.totalLength
        ? item.recoverable.totalLength
        : item.sizeOnDisk;
      const progress = isRecoverable && item.recoverable
        ? (item.recoverable.estimatedProgress / 100)
        : 1;

      const playability = assessFolderItemPlayability(item);

      list.push({
        infoHash: id,
        magnet: isRecoverable ? item.recoverable.magnetURI : null,
        name: item.name,
        ready: true,
        paused: isRecoverable, // Incomplete items appear paused/ready-to-resume
        done: !isRecoverable,  // Fully present items appear completed
        progress,
        downloadSpeed: 0,
        uploadSpeed: 0,
        numPeers: 0,
        downloaded: item.sizeOnDisk,
        length: totalLen,
        path: item.absolutePath,
        timeRemaining: 0,
        fileName: item.name,
        filesCount: item.innerFileCount || 1,
        isFolderFile: true,
        isRecoverable,
        folderItemName: item.name,
        recoverable: item.recoverable || null,
        mtime: item.mtime,
        playability,
      });
    }
  } catch (e) {
    console.warn('[server] Error scanning local folder for /api/torrents:', e.message);
  }

  res.json(list);
});

// 5. Details inspector (files, peers, piece map, trackers)
app.get('/api/torrent/:id/nerd-stats', async (req, res) => {
  const torrent = await client.get(req.params.id);
  if (!torrent) {
    return res.status(404).json({ error: 'Torrent not found' });
  }

  const peers = (torrent.wires || []).map((wire) => {
    const clientName = getWireClientName(wire);
    const peerProgress = computeWireProgress(wire, torrent.pieces?.length || 0);
    const iface = networkManager.getWireInterface(wire);
    const remoteIp = wire.remoteAddress || '127.0.0.1';
    const geo = getPeerGeo(remoteIp);

    return {
      ip: remoteIp,
      port: wire.remotePort || 0,
      client: clientName,
      type: wire.type || 'tcp',
      downloadSpeed: typeof wire.downloadSpeed === 'function' ? wire.downloadSpeed() : 0,
      uploadSpeed: typeof wire.uploadSpeed === 'function' ? wire.uploadSpeed() : 0,
      downloaded: wire.downloaded || 0,
      uploaded: wire.uploaded || 0,
      choked: !!wire.peerChoking,
      interested: !!wire.peerInterested,
      progress: peerProgress,
      networkInterface: iface ? iface.name : null,
      networkDevice: iface ? iface.device : null,
      geo,
    };
  });

  let pieceStats = {
    total: torrent.pieces ? torrent.pieces.length : 0,
    pieceLength: torrent.pieceLength || 0,
    verified: 0,
    grid: [],
  };

  if (torrent.pieces && torrent.bitfield) {
    const total = torrent.pieces.length;
    let verifiedCount = 0;
    for (let i = 0; i < total; i++) {
      if (torrent.bitfield.get(i)) verifiedCount++;
    }

    const blocksCount = Math.min(total, 240);
    const step = total / blocksCount;
    const grid = [];
    for (let i = 0; i < blocksCount; i++) {
      const pieceIdx = Math.floor(i * step);
      const isDone = torrent.bitfield.get(pieceIdx);
      const isDownloading = !isDone && torrent.pieces[pieceIdx] && torrent.pieces[pieceIdx].missing < torrent.pieces[pieceIdx].length;
      grid.push(isDone ? 2 : isDownloading ? 1 : 0);
    }

    const tailPiecesStatus = [];
    if (torrent.bitfield && total > 0) {
      for (let p = Math.max(0, total - 15); p < total; p++) {
        tailPiecesStatus.push({ piece: p, verified: !!torrent.bitfield.get(p) });
      }
    }

    pieceStats = {
      total,
      pieceLength: torrent.pieceLength,
      verified: verifiedCount,
      tailPieces: tailPiecesStatus,
      selections: (torrent._selections?._items || []).map((s) => ({ from: s.from, to: s.to, priority: s.priority, isStream: !!s.isStreamSelection })),
      grid,
    };
  }

  const swarm = getTorrentSwarmDiagnostics(torrent);
  const announceUrls = torrent.announce || [];
  const trackerList = announceUrls.map((url) => {
    const stats = torrent._trackerStats?.get(normalizeTrackerKey(url));
    if (stats) {
      return {
        url,
        status: stats.status,
        seeds: stats.seeds,
        peers: stats.peers,
        ...(stats.error ? { error: stats.error } : {}),
      };
    }
    return {
      url,
      status: torrent.paused || torrent._pausedManually ? 'Paused' : 'Announcing',
      seeds: null,
      peers: null,
    };
  });

  const dhtNodes = swarm?.dhtNodes ?? 0;

  const files = (torrent.files || []).map((f) => ({
    name: f.name,
    path: f.path,
    absolutePath: path.join(torrent.path || DOWNLOAD_DIR, f.path),
    length: f.length,
    downloaded: f.downloaded || 0,
    progress: f.progress || 0,
  }));

  const isPaused = !!(torrent.paused || torrent._pausedManually);
  res.json({
    infoHash: torrent.infoHash,
    name: torrent.name || 'Resolving metadata...',
    ready: !!torrent.ready,
    done: !!torrent.done,
    paused: isPaused,
    progress: torrent.progress || 0,
    downloadSpeed: isPaused ? 0 : (torrent.downloadSpeed || 0),
    uploadSpeed: isPaused ? 0 : (torrent.uploadSpeed || 0),
    numPeers: isPaused ? 0 : (torrent.numPeers || 0),
    downloaded: torrent.downloaded || 0,
    uploaded: torrent.uploaded || 0,
    length: torrent.length || 0,
    downloadDir: torrent.path || DOWNLOAD_DIR,
    timeRemaining: isPaused ? Infinity : (torrent.timeRemaining || 0),
    peers,
    pieces: pieceStats,
    trackers: trackerList,
    dhtNodes,
    swarm,
    files,
  });
});

// 5b. Swarm intelligence & peer geolocation map aggregation
app.get('/api/swarm', (req, res) => {
  const { id } = req.query;
  let torrents = client.torrents || [];
  if (id) {
    torrents = torrents.filter((t) => t.infoHash === id.toLowerCase());
  }

  const allPeers = [];
  const countryMap = new Map();
  const interfaceMap = new Map();

  for (const t of torrents) {
    if (!t.wires) continue;
    for (const wire of t.wires) {
      const remoteIp = wire.remoteAddress || '127.0.0.1';
      const geo = getPeerGeo(remoteIp);
      const iface = networkManager.getWireInterface(wire);
      const ifaceName = iface ? iface.name : 'Default';
      const ifaceDevice = iface ? iface.device : 'en0';
      const ifaceType = iface ? iface.type : 'wifi';

      const clientStr = getWireClientName(wire);
      const downSpeed = typeof wire.downloadSpeed === 'function' ? wire.downloadSpeed() : 0;
      const upSpeed = typeof wire.uploadSpeed === 'function' ? wire.uploadSpeed() : 0;
      const peerProgress = computeWireProgress(wire, t.pieces?.length || 0);

      const peerItem = {
        ip: remoteIp,
        port: wire.remotePort || 0,
        client: clientStr,
        protocol: wire._utp ? 'uTP' : (wire.type === 'webrtc' ? 'WebRTC' : 'TCP'),
        geo,
        networkInterface: ifaceName,
        networkDevice: ifaceDevice,
        networkType: ifaceType,
        downloadSpeed: downSpeed,
        uploadSpeed: upSpeed,
        downloaded: wire.downloaded || 0,
        uploaded: wire.uploaded || 0,
        progress: peerProgress,
        choked: !!wire.peerChoking,
        interested: !!wire.peerInterested,
        torrentHash: t.infoHash,
        torrentName: t.name || 'Unknown',
      };

      allPeers.push(peerItem);

      // Aggregate country
      const cCode = geo.countryCode;
      if (cCode && cCode !== '??') {
        if (!countryMap.has(cCode)) {
          countryMap.set(cCode, {
            code: cCode,
            iso: geo.country,
            city: geo.city,
            count: 0,
            downSpeed: 0,
            upSpeed: 0,
          });
        }
        const c = countryMap.get(cCode);
        c.count++;
        c.downSpeed += downSpeed;
        c.upSpeed += upSpeed;
      }

      // Aggregate interface
      if (!interfaceMap.has(ifaceDevice)) {
        interfaceMap.set(ifaceDevice, {
          device: ifaceDevice,
          name: ifaceName,
          type: ifaceType,
          count: 0,
          downSpeed: 0,
        });
      }
      const im = interfaceMap.get(ifaceDevice);
      im.count++;
      im.downSpeed += downSpeed;
    }
  }

  const countries = Array.from(countryMap.values()).sort((a, b) => b.count - a.count);
  const interfaces = Array.from(interfaceMap.values());

  // Piece completion and swarm availability telemetry
  let pieceTelemetry = null;
  const targetTorrent = id ? torrents.find((t) => t.infoHash === id.toLowerCase()) : (torrents[0] || null);
  if (targetTorrent && targetTorrent.pieces && targetTorrent.bitfield) {
    const totalPieces = targetTorrent.pieces.length;
    let verifiedCount = 0;
    for (let i = 0; i < totalPieces; i++) {
      if (targetTorrent.bitfield.get(i)) verifiedCount++;
    }

    const blocksCount = Math.min(totalPieces, 140);
    const step = totalPieces / blocksCount;
    const piecesGrid = [];
    const availability = [];
    const numWires = targetTorrent.wires ? targetTorrent.wires.length : 0;

    for (let i = 0; i < blocksCount; i++) {
      const pieceIdx = Math.floor(i * step);
      const isDone = targetTorrent.bitfield.get(pieceIdx);
      const isDownloading = !isDone && targetTorrent.pieces[pieceIdx] && targetTorrent.pieces[pieceIdx].missing < targetTorrent.pieces[pieceIdx].length;
      piecesGrid.push(isDone ? 2 : isDownloading ? 1 : 0);

      let peersWithPiece = 0;
      if (targetTorrent.wires) {
        for (const w of targetTorrent.wires) {
          if (w.peerPieces?.get(pieceIdx)) peersWithPiece++;
        }
      }
      availability.push(numWires > 0 ? Math.min(100, Math.round((peersWithPiece / numWires) * 100)) : 0);
    }

    let streamingCursor = totalPieces;
    for (let i = 0; i < totalPieces; i++) {
      if (!targetTorrent.bitfield.get(i)) {
        streamingCursor = i;
        break;
      }
    }

    pieceTelemetry = {
      totalPieces,
      pieceLength: targetTorrent.pieceLength || 0,
      verifiedPieces: verifiedCount,
      progressPercent: Math.min(100, Math.round((verifiedCount / totalPieces) * 100)),
      streamingCursorPiece: streamingCursor,
      streamingCursorPercent: totalPieces > 0 ? Math.round((streamingCursor / totalPieces) * 100) : 0,
      piecesGrid,
      availability,
    };
  }

  res.json({
    peers: allPeers,
    summary: {
      totalPeers: allPeers.length,
      countriesCount: countries.length,
      countries,
      interfaces,
    },
    pieceTelemetry,
  });
});

// 6. Pause torrent
app.post('/api/torrent/:id/pause', async (req, res) => {
  const torrent = await client.get(req.params.id);
  if (!torrent) return res.status(404).json({ error: 'Torrent not found' });

  await pauseTorrentAndReleaseHandles(torrent);

  saveSession({ sync: true });
  res.json({ success: true, paused: true });
});

// 7. Resume torrent
app.post('/api/torrent/:id/resume', async (req, res) => {
  const torrent = await client.get(req.params.id);
  if (!torrent) return res.status(404).json({ error: 'Torrent not found' });

  torrent._activeSince = Date.now();
  torrent._lastWireAt = null;
  setTorrentPaused(torrent, false);

  saveSession({ sync: true });
  res.json({ success: true, paused: false });
});

// 8. Delete torrent
app.post('/api/torrent/:id/delete', async (req, res) => {
  const torrent = await client.get(req.params.id);
  if (!torrent) return res.status(404).json({ error: 'Torrent not found' });
  const { deleteFiles } = req.body;
  torrent._deleting = true;
  if (deleteFiles) {
    torrent._deletedManually = true;
  }
  await pauseTorrentAndReleaseHandles(torrent);

  const torrentName = torrent.name;
  const basePath = torrent.path ? torrent.path : DOWNLOAD_DIR;
  const targetPath = torrentName ? childPath(basePath, torrentName) : null;
  const filePaths = (torrent.files || []).map((f) => childPath(basePath, f.path));

  if (deleteFiles && ((torrentName && !targetPath) ||
      (!targetPath && filePaths.length === 0) || filePaths.some((fp) => !fp))) {
    return res.status(400).json({ error: 'Torrent contains an unsafe file path' });
  }
  if (deleteFiles && [targetPath, ...filePaths].some((fp) => fp && fs.existsSync(fp) &&
      !hasSafeParent(basePath, fp))) {
    return res.status(400).json({ error: 'Torrent file resolves outside its download folder' });
  }

  if (deleteFiles) {
    archive.remove(req.params.id);
  }

  torrent.destroy({ destroyStore: false }, () => {
    if (deleteFiles) {
      try {
        if (targetPath && fs.existsSync(targetPath)) {
          fs.rmSync(targetPath, { recursive: true, force: true });
        } else {
          for (const fp of filePaths) {
            if (fs.existsSync(fp)) {
              fs.rmSync(fp, { recursive: true, force: true });
            }
          }
        }
      } catch (err) {
        console.warn('[delete] Failed to remove files from disk:', err.message);
      }
      folderScanner.invalidateCache();
    }
    browserCandidateCache.delete(req.params.id);
    saveSession({ sync: true });
    res.json({ success: true, deleted: true, filesDeleted: !!deleteFiles });
  });
});

// 9. Reveal in Finder / File Explorer
app.post('/api/torrent/:id/open-finder', osActionLimiter, async (req, res) => {
  const torrent = await client.get(req.params.id);
  ensureDownloadDir();

  let targetFile = null;
  let basePath = DOWNLOAD_DIR;

  if (torrent) {
    const configuredPath = torrent.path ? torrent.path : DOWNLOAD_DIR;
    basePath = fs.existsSync(configuredPath) ? configuredPath : DOWNLOAD_DIR;
    const largestFile = torrent.files?.length
      ? torrent.files.reduce((a, b) => (a.length > b.length ? a : b))
      : null;
    const candidateFile = largestFile?.path ? childPath(basePath, largestFile.path) : null;
    targetFile = candidateFile && fs.existsSync(candidateFile) ? candidateFile : null;
  } else if (req.params.id && req.params.id !== 'root') {
    const candidate = childPath(DOWNLOAD_DIR, req.params.id);
    if (candidate && fs.existsSync(candidate)) {
      targetFile = candidate;
    }
  }

  let openSettled = false;
  const onOpen = (err) => {
    if (openSettled) return;
    openSettled = true;
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true, path: targetFile || basePath });
  };

  if (process.platform === 'darwin') {
    return spawn('open', targetFile ? ['-R', targetFile] : [basePath]).on('error', onOpen).on('close', (code) => {
      if (code !== 0) return onOpen(new Error('Finder could not open the download location'));
      onOpen(null);
    });
  }
  if (process.platform === 'win32') {
    const explorerArgs = targetFile ? [`/select,${targetFile}`] : [basePath];
    return execFile('explorer.exe', explorerArgs, onOpen);
  }

  execFile('xdg-open', [basePath], onOpen);
});

// 10. Play Video in VLC / Default Media Player
app.post('/api/torrent/:id/play', osActionLimiter, async (req, res) => {
  try {
    const torrent = await client.get(req.params.id);
    let targetPath = null;
    let targetName = null;

    if (torrent) {
      const primary = findPrimaryVideoInTorrent(torrent, DOWNLOAD_DIR);
      if (primary?.fullPath && fs.existsSync(primary.fullPath)) {
        targetPath = primary.fullPath;
        targetName = primary.name;
      }
    } else {
      const folderInfo = folderScanner.scan();
      const item = (folderInfo.items || []).find((it) => {
        const isRec = it.status === 'recoverable';
        const itId = isRec && it.recoverable?.infoHash
          ? it.recoverable.infoHash
          : `local-${Buffer.from(it.name).toString('hex')}`;
        return itId === req.params.id || it.name === req.params.id;
      });

      if (item) {
        const primary = findPrimaryVideoInFolder(item);
        if (primary?.fullPath && fs.existsSync(primary.fullPath)) {
          targetPath = primary.fullPath;
          targetName = primary.name;
        }
      }
    }

    if (!targetPath) {
      return res.status(404).json({ error: 'Playable media file not found on disk' });
    }

    launchMediaPlayer(targetPath, (err, player) => {
      if (err) {
        console.error('[server] Error launching media player:', err.message);
        return res.status(500).json({ error: err.message });
      }
      res.json({ success: true, player, file: targetName, path: targetPath });
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Network Aggregation & Multi-Interface Bonding (Inspired by Plexo)
// ---------------------------------------------------------------------------

app.get('/api/networks', async (req, res) => {
  if (req.query.rescan) {
    const snap = await networkManager.rescan();
    return res.json(snap);
  }
  res.json(networkManager.getSnapshot());
});

app.post('/api/networks/:id/toggle', (req, res) => {
  const { id } = req.params;
  const { enabled } = req.body;
  networkManager.toggleInterface(id, !!enabled);
  res.json({ success: true, ...networkManager.getSnapshot() });
});

// ---------------------------------------------------------------------------
// Personal Device Mesh (Cross-Device QR Pairing, LAN/WAN Streaming & Copy)
// ---------------------------------------------------------------------------

app.get('/api/mesh/status', async (_req, res) => {
  try {
    const status = await meshManager.getStatus();
    res.json(status);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/mesh/sync', async (_req, res) => {
  try {
    await meshManager.syncAllPeers();
    const status = await meshManager.getStatus();
    res.json({ success: true, ...status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/mesh/pair/create', (_req, res) => {
  try {
    const session = meshManager.createPairingSession();
    res.json({ success: true, ...session });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/mesh/pair/connect', async (req, res) => {
  try {
    const peer = await meshManager.pairWithCode(req.body?.code || '');
    const status = await meshManager.getStatus();
    res.json({ success: true, peer, ...status });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/mesh/device/rename', async (req, res) => {
  try {
    const deviceName = meshManager.renameDevice(req.body?.name || '');
    res.json({ success: true, deviceName });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/mesh/config', (req, res) => {
  try {
    const config = meshManager.updateRemoteConfig({
      relayUrl: req.body?.relayUrl,
      remoteEndpoint: req.body?.remoteEndpoint,
    });
    res.json({ success: true, ...config });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/mesh/recovery-key', (_req, res) => {
  try {
    res.json({ recoveryKey: meshManager.exportRecoveryKey() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/mesh/recovery-key/import', async (req, res) => {
  try {
    const imported = meshManager.importRecoveryKey(req.body?.recoveryKey || '');
    const status = await meshManager.getStatus();
    res.json({ success: true, ...imported, ...status });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/mesh/peer/:id/unpair', async (req, res) => {
  try {
    const removed = meshManager.unpairDevice(req.params.id);
    const status = await meshManager.getStatus();
    res.json({ success: true, removed, ...status });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/mesh/peer/:id/sync', async (req, res) => {
  try {
    const result = await meshManager.syncPeer(req.params.id);
    const status = await meshManager.getStatus();
    res.json({ success: true, syncResult: result, ...status });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/mesh/stream/start', async (req, res) => {
  try {
    const stream = await meshManager.startStream({
      deviceId: req.body?.deviceId,
      itemId: req.body?.itemId,
      quality: req.body?.quality || 'auto',
      launchPlayer: req.body?.launchPlayer !== false,
      startTimeSec: Number(req.body?.startTimeSec) || 0,
      forceLocal: Boolean(req.body?.forceLocal),
    });
    res.json({ success: true, stream });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/mesh/stream/:sessionId/stop', (req, res) => {
  const closed = meshManager.streamProxy.closeSession(req.params.sessionId);
  res.json({ success: true, closed });
});

app.get('/api/mesh/proxy/:sessionId/hls/index.m3u8', (req, res) => {
  meshManager.streamProxy.handleProxyHlsPlaylist(req, res);
});

app.get('/api/mesh/proxy/:sessionId/hls/seg/:segIndex.ts', (req, res) => {
  meshManager.streamProxy.handleProxyHlsSegment(req, res);
});

app.get('/api/mesh/proxy/:sessionId/:filename', (req, res) => {
  meshManager.streamProxy.handleProxyMediaRequest(req, res);
});

app.head('/api/mesh/proxy/:sessionId/:filename', (req, res) => {
  meshManager.streamProxy.handleProxyMediaRequest(req, res);
});

app.post('/api/mesh/copy/start', async (req, res) => {
  try {
    const transfer = await meshManager.startCopy({
      deviceId: req.body?.deviceId,
      itemId: req.body?.itemId,
    });
    res.json({ success: true, transfer });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/mesh/copy/:transferId/cancel', (req, res) => {
  const cancelled = meshManager.transfers.cancelTransfer(req.params.transferId, {
    removePart: Boolean(req.body?.removePart),
  });
  res.json({ success: true, cancelled });
});

app.post('/api/mesh/cast', async (req, res) => {
  try {
    const result = await meshManager.castToDevice({
      targetDeviceId: req.body?.targetDeviceId,
      sourceDeviceId: req.body?.sourceDeviceId,
      itemId: req.body?.itemId,
      quality: req.body?.quality || 'auto',
      startTimeSec: Number(req.body?.startTimeSec) || 0,
    });
    res.json({ success: true, result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Local Download Folder Inspection & Halfway Download Recovery
// ---------------------------------------------------------------------------

// 1. Get on-disk folder files & halfway downloads status
app.get('/api/folder-files', (req, res) => {
  res.json(folderScanner.scan());
});

// 2. Resume halfway or untracked download
app.post('/api/folder-files/resume', async (req, res) => {
  const { infoHash, magnet } = req.body;

  try {
    let source = magnet;
    let targetPath = DOWNLOAD_DIR;

    if (infoHash) {
      const archived = archive.get(infoHash);
      if (archived) {
        source = archived.torrentBuffer || archived.magnetURI || `magnet:?xt=urn:btih:${infoHash}`;
        if (archived.path) targetPath = archived.path;
      } else {
        source = `magnet:?xt=urn:btih:${infoHash}`;
      }
    }

    if (!source) {
      return res.status(400).json({ error: 'infoHash or magnet is required to resume download' });
    }

    const torrent = await getOrAddTorrent(source, { path: targetPath });
    if (!torrent) {
      return res.status(500).json({ error: 'Failed to add torrent to client' });
    }

    torrent._isPermanentDownload = true;
    setTorrentPaused(torrent, false);

    // Trigger local files verification if already ready
    if (torrent.ready && typeof torrent.rescanFiles === 'function') {
      try { torrent.rescanFiles(); } catch {}
    }

    saveSession();
    res.json({
      success: true,
      resumed: true,
      infoHash: torrent.infoHash,
      name: torrent.name || 'Resolving metadata...',
    });
  } catch (err) {
    console.error('[resume error]:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// 3. Delete unwanted file or directory from DOWNLOAD_DIR
app.post('/api/folder-files/delete', async (req, res) => {
  const { name } = req.body;
  try {
    const targetPath = childPath(DOWNLOAD_DIR, name);
    if (targetPath && Array.isArray(client?.torrents)) {
      const matchingTorrents = client.torrents.filter((t) => {
        if (!t || t.destroyed || t._deleting) return false;
        const { targetPaths } = getTorrentDiskPaths(t, DOWNLOAD_DIR);
        return targetPaths.some((p) => p === targetPath || p.startsWith(targetPath + path.sep));
      });
      for (const t of matchingTorrents) {
        await removeDeletedTorrent(t);
      }
    }
    const result = folderScanner.deleteItem(name);
    const archiveMatch = archive.findMatchForDiskItem(name);
    if (archiveMatch?.infoHash) {
      archive.remove(archiveMatch.infoHash);
    }
    reconcileDeletedDownloads();
    res.json(result);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// 4. Force recheck existing torrent files on disk
app.post('/api/torrent/:id/recheck', async (req, res) => {
  const torrent = await client.get(req.params.id);
  if (!torrent) return res.status(404).json({ error: 'Torrent not found' });

  await closeStoreFiles(torrent);
  reopenTorrentStore(torrent);

  if (typeof torrent.rescanFiles === 'function') {
    torrent.rescanFiles((err) => {
      if (err) return res.status(500).json({ error: err.message });
      saveSession();
      res.json({
        success: true,
        progress: torrent.progress || 0,
        downloaded: torrent.downloaded || 0,
      });
    });
  } else {
    res.json({ success: true, progress: torrent.progress || 0 });
  }
});

// 5. Adopt matching browser download (Safari, Chrome, Firefox, etc.)
app.post('/api/torrent/:id/adopt-download', async (req, res) => {
  const torrent = await client.get(req.params.id);
  if (!torrent) return res.status(404).json({ error: 'Torrent not found' });

  const candidate = findBestCandidateForTorrent(torrent, {
    downloadDir: torrent.path || DOWNLOAD_DIR,
  });

  if (!candidate) {
    return res.status(400).json({ error: 'No compatible browser download found in Downloads directory' });
  }

  try {
    torrent._adoptingBrowser = true;
    const result = await adoptBrowserDownload(torrent, candidate, {
      downloadDir: torrent.path || DOWNLOAD_DIR,
      mode: req.body?.mode || 'auto',
    });
    torrent._adoptingBrowser = false;
    torrent._adoptedFromBrowser = {
      browser: candidate.browser,
      size: candidate.size,
      verifiedBytes: torrent.downloaded || 0,
      percent: candidate.percent,
    };
    if (typeof torrent._applyPriorities === 'function') {
      torrent._applyPriorities();
    }
    archive.save(torrent);
    torrent._archivedSaved = true;
    browserCandidateCache.delete(torrent.infoHash);
    saveSession({ sync: true });
    res.json({
      success: true,
      adopted: {
        browser: candidate.browser,
        size: candidate.size,
        percent: candidate.percent,
      },
      progress: torrent.progress || 0,
      downloaded: torrent.downloaded || 0,
      method: result.method,
    });
  } catch (err) {
    torrent._adoptingBrowser = false;
    res.status(500).json({ error: `Adoption failed: ${err.message}` });
  }
});

// ---------------------------------------------------------------------------
// Static Web App Serving
// ---------------------------------------------------------------------------
const frontendDistCandidates = [
  path.resolve(__dirname, '../frontend/dist'),
  path.resolve(__dirname, 'frontend/dist'),
  path.resolve(__dirname, '../dist'),
  path.resolve(__dirname, './dist')
];
const frontendDist = frontendDistCandidates.find((d) => fs.existsSync(d));
if (frontendDist) {
  app.use(express.static(frontendDist));
  app.use(spaFallbackLimiter, (req, res, next) => {
    if (req.method === 'GET' && !req.path.startsWith('/api')) {
      return res.sendFile(path.join(frontendDist, 'index.html'));
    }
    next();
  });
}

// ---------------------------------------------------------------------------
// Server Initialization
// ---------------------------------------------------------------------------

const httpServer = app.listen(port, host, () => {
  console.log(`Svorrent API running on http://localhost:${port}`);
  console.log(`Native downloads directory: ${DOWNLOAD_DIR}`);
  meshManager.start()
    .then((meshPort) => console.log(`[mesh] Device mesh listening on port ${meshPort}`))
    .catch((err) => console.warn('[mesh] Failed to start device mesh:', err.message));
  restoreSession().catch((err) => console.error('[session] restore error:', err.message)).finally(() => {
    restoringSession = false;
    saveSession();
  });
  if (!disablePublicDiscovery) {
    setTimeout(() => {
      warmDiscoverCache().catch((err) => console.warn('[discover] warm error:', err.message));
    }, 300).unref();
    setInterval(() => {
      warmDiscoverCache().catch((err) => console.warn('[discover] periodic warm error:', err.message));
    }, 10 * 60 * 1000).unref();
  }
});
httpServer.on('error', (err) => {
  console.error('[server] HTTP listener failed:', err.message);
  process.exitCode = 1;
  shutdownCleanup();
});
