// Lightweight pure-Node BEP-15 UDP batch tracker scraper.
// Verifies live seeder/leecher counts for search results in ~350-700ms with
// zero external dependencies, DNS caching, early-quorum cutoff, and TTL cache.

import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import crypto from 'node:crypto';
import net from 'node:net';

export const DEFAULT_SCRAPE_TRACKERS = [
  { url: 'udp://tracker.opentrackr.org:1337/announce', host: 'tracker.opentrackr.org', port: 1337 },
  { url: 'udp://open.stealth.si:80/announce', host: 'open.stealth.si', port: 80 },
  { url: 'udp://tracker.torrent.eu.org:451/announce', host: 'tracker.torrent.eu.org', port: 451 },
  { url: 'udp://open.demonii.com:1337/announce', host: 'open.demonii.com', port: 1337 },
];

const PROTOCOL_ID_HIGH = 0x00000417;
const PROTOCOL_ID_LOW = 0x27101980;
const ACTION_CONNECT = 0;
const ACTION_SCRAPE = 2;
const ACTION_ERROR = 3;

const MAX_HASHES_PER_PACKET = 50; // 16 + 50*20 = 1016 bytes (safe under 1500 MTU)
const DNS_CACHE_TTL_MS = 15 * 60 * 1000;
const SCRAPE_CACHE_TTL_MS = 3 * 60 * 1000;
const SCRAPE_CACHE_MAX_SIZE = 2000;
const MAX_SANE_SWARM_COUNT = 500_000;

const dnsCache = new Map(); // host -> { address, expiresAt }
const scrapeCache = new Map(); // infoHash -> { liveSeeds, livePeers, liveCompleted, trackersResponded, checkedAt }

export function clearScrapeCache() {
  scrapeCache.clear();
  dnsCache.clear();
}

export function isValidHexInfoHash(hash) {
  return typeof hash === 'string' && /^[a-f0-9]{40}$/i.test(hash.trim());
}

export function normalizeHexHashes(hashes, maxCount = MAX_HASHES_PER_PACKET) {
  const out = [];
  const seen = new Set();
  if (!Array.isArray(hashes)) return out;
  for (const raw of hashes) {
    if (!isValidHexInfoHash(raw)) continue;
    const h = raw.trim().toLowerCase();
    if (seen.has(h)) continue;
    seen.add(h);
    out.push(h);
    if (out.length >= maxCount) break;
  }
  return out;
}

export function buildConnectPacket(transactionId) {
  const buf = Buffer.alloc(16);
  buf.writeUInt32BE(PROTOCOL_ID_HIGH, 0);
  buf.writeUInt32BE(PROTOCOL_ID_LOW, 4);
  buf.writeUInt32BE(ACTION_CONNECT, 8);
  buf.writeUInt32BE(transactionId >>> 0, 12);
  return buf;
}

export function buildScrapePacket(connectionId, transactionId, hashes) {
  const buf = Buffer.alloc(16 + hashes.length * 20);
  connectionId.copy(buf, 0, 0, 8);
  buf.writeUInt32BE(ACTION_SCRAPE, 8);
  buf.writeUInt32BE(transactionId >>> 0, 12);
  for (let i = 0; i < hashes.length; i++) {
    Buffer.from(hashes[i], 'hex').copy(buf, 16 + i * 20);
  }
  return buf;
}

export function parseScrapeResponse(msg, expectedTransactionId, hashes) {
  if (!Buffer.isBuffer(msg) || msg.length < 8) return null;
  const action = msg.readUInt32BE(0);
  const txId = msg.readUInt32BE(4);
  if (txId !== (expectedTransactionId >>> 0)) return null;
  if (action === ACTION_ERROR) return null;
  if (action !== ACTION_SCRAPE) return null;

  const out = {};
  for (let i = 0; i < hashes.length; i++) {
    const off = 8 + i * 12;
    if (off + 12 > msg.length) break;
    const seeds = msg.readUInt32BE(off);
    const completed = msg.readUInt32BE(off + 4);
    const peers = msg.readUInt32BE(off + 8);
    out[hashes[i]] = {
      seeds: seeds <= MAX_SANE_SWARM_COUNT ? seeds : 0,
      completed: completed <= MAX_SANE_SWARM_COUNT ? completed : 0,
      peers: peers <= MAX_SANE_SWARM_COUNT ? peers : 0,
    };
  }
  return out;
}

async function resolveTrackerIpv4(host) {
  if (net.isIPv4(host)) return host;
  const now = Date.now();
  const cached = dnsCache.get(host);
  if (cached && cached.expiresAt > now) return cached.address;
  const { address } = await dns.lookup(host, { family: 4 });
  dnsCache.set(host, { address, expiresAt: now + DNS_CACHE_TTL_MS });
  return address;
}

export async function scrapeUdpTracker(tracker, hashes, { timeoutMs = 1100, signal } = {}) {
  if (!tracker?.host || !tracker?.port || !Array.isArray(hashes) || hashes.length === 0) {
    return { ok: false, tracker: tracker?.url || tracker?.host || '', counts: null };
  }
  if (signal?.aborted) {
    return { ok: false, tracker: tracker.url || tracker.host, counts: null };
  }

  let address;
  try {
    address = await resolveTrackerIpv4(tracker.host);
  } catch {
    return { ok: false, tracker: tracker.url || tracker.host, counts: null };
  }
  if (signal?.aborted) {
    return { ok: false, tracker: tracker.url || tracker.host, counts: null };
  }

  return new Promise((resolve) => {
    let sock;
    try {
      sock = dgram.createSocket('udp4');
    } catch {
      resolve({ ok: false, tracker: tracker.url || tracker.host, counts: null });
      return;
    }

    let settled = false;
    const finish = (ok, counts = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      try {
        sock.close();
      } catch {}
      resolve({ ok, tracker: tracker.url || tracker.host, counts });
    };

    const onAbort = () => finish(false, null);
    if (signal) {
      if (signal.aborted) {
        finish(false, null);
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => finish(false, null), Math.max(100, timeoutMs));
    timer.unref?.();

    const connectTx = crypto.randomInt(0, 0x7fffffff);
    let scrapeTx = null;

    sock.on('error', () => finish(false, null));
    sock.on('message', (msg) => {
      if (settled || !Buffer.isBuffer(msg) || msg.length < 8) return;
      const action = msg.readUInt32BE(0);
      const txId = msg.readUInt32BE(4);

      if (scrapeTx === null && action === ACTION_CONNECT && txId === connectTx && msg.length >= 16) {
        const connectionId = msg.subarray(8, 16);
        scrapeTx = crypto.randomInt(0, 0x7fffffff);
        const packet = buildScrapePacket(connectionId, scrapeTx, hashes);
        sock.send(packet, tracker.port, address, (err) => {
          if (err) finish(false, null);
        });
        return;
      }

      if (scrapeTx !== null && txId === scrapeTx) {
        const parsed = parseScrapeResponse(msg, scrapeTx, hashes);
        finish(Boolean(parsed), parsed);
      }
    });

    const connectPacket = buildConnectPacket(connectTx);
    sock.send(connectPacket, tracker.port, address, (err) => {
      if (err) finish(false, null);
    });
  });
}

function writeCacheEntry(hash, entry) {
  if (scrapeCache.size >= SCRAPE_CACHE_MAX_SIZE) {
    const now = Date.now();
    for (const [k, v] of scrapeCache.entries()) {
      if (now - v.checkedAt >= SCRAPE_CACHE_TTL_MS) scrapeCache.delete(k);
    }
    if (scrapeCache.size >= SCRAPE_CACHE_MAX_SIZE) {
      const oldestKey = scrapeCache.keys().next().value;
      if (oldestKey !== undefined) scrapeCache.delete(oldestKey);
    }
  }
  scrapeCache.set(hash, entry);
}

/**
 * Batch-scrapes up to 50 infoHashes across public UDP trackers in parallel.
 * Returns a Map<infoHash, { liveSeeds, livePeers, liveCompleted, trackersResponded, checkedAt }>.
 * Uses an in-memory TTL cache and early-quorum cutoff so typical searches verify in ~450-650ms.
 */
export async function scrapeInfoHashesBatch(
  rawHashes,
  {
    trackers = DEFAULT_SCRAPE_TRACKERS,
    timeoutMs = 1100,
    quorumGraceMs = 220,
    useCache = true,
    signal,
  } = {},
) {
  const hashes = normalizeHexHashes(rawHashes, MAX_HASHES_PER_PACKET);
  const results = new Map();
  if (hashes.length === 0) return results;

  const now = Date.now();
  const uncached = [];
  for (const h of hashes) {
    if (useCache) {
      const hit = scrapeCache.get(h);
      if (hit && now - hit.checkedAt < SCRAPE_CACHE_TTL_MS) {
        results.set(h, { ...hit });
        continue;
      }
    }
    uncached.push(h);
  }

  if (uncached.length === 0 || !Array.isArray(trackers) || trackers.length === 0) {
    return results;
  }

  const batchController = new AbortController();
  const forwardAbort = () => batchController.abort();
  if (signal) {
    if (signal.aborted) return results;
    signal.addEventListener('abort', forwardAbort, { once: true });
  }

  const quorumTarget = Math.min(trackers.length, Math.max(1, trackers.length - 1));
  const responses = [];
  let completedCount = 0;
  let okCount = 0;
  let graceTimer = null;

  try {
    await new Promise((resolve) => {
      let resolved = false;
      const done = () => {
        if (resolved) return;
        resolved = true;
        clearTimeout(hardTimer);
        clearTimeout(graceTimer);
        batchController.abort();
        resolve();
      };

      const hardTimer = setTimeout(done, Math.max(150, timeoutMs));
      hardTimer.unref?.();

      if (signal) {
        signal.addEventListener('abort', done, { once: true });
      }

      for (const tracker of trackers) {
        scrapeUdpTracker(tracker, uncached, {
          timeoutMs,
          signal: batchController.signal,
        })
          .then((res) => {
            completedCount++;
            if (res.ok && res.counts) {
              okCount++;
              responses.push(res);
            }
            if (completedCount >= trackers.length) {
              done();
            } else if (okCount >= quorumTarget && !graceTimer) {
              graceTimer = setTimeout(done, Math.max(50, quorumGraceMs));
              graceTimer.unref?.();
            }
          })
          .catch(() => {
            completedCount++;
            if (completedCount >= trackers.length) done();
          });
      }
    });
  } finally {
    if (signal) {
      signal.removeEventListener('abort', forwardAbort);
    }
  }

  const checkedAt = Date.now();
  const trackersResponded = responses.length;
  if (trackersResponded === 0) {
    return results;
  }

  for (const h of uncached) {
    let liveSeeds = 0;
    let livePeers = 0;
    let liveCompleted = 0;
    let hashResponders = 0;
    for (const res of responses) {
      const stats = res.counts?.[h];
      if (!stats) continue;
      hashResponders++;
      if (stats.seeds > liveSeeds) liveSeeds = stats.seeds;
      if (stats.peers > livePeers) livePeers = stats.peers;
      if (stats.completed > liveCompleted) liveCompleted = stats.completed;
    }
    if (hashResponders > 0) {
      const entry = {
        liveSeeds,
        livePeers,
        liveCompleted,
        trackersResponded: hashResponders,
        checkedAt,
      };
      results.set(h, entry);
      if (useCache) writeCacheEntry(h, entry);
    }
  }

  return results;
}
