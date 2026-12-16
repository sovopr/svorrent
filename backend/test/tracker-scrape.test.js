import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import test from 'node:test';
import {
  buildConnectPacket,
  buildScrapePacket,
  clearScrapeCache,
  normalizeHexHashes,
  parseScrapeResponse,
  scrapeInfoHashesBatch,
} from '../lib/tracker-scrape.js';

function startMockUdpTracker(recordsByHash, { silent = false } = {}) {
  return new Promise((resolve, reject) => {
    const server = dgram.createSocket('udp4');
    let requests = 0;
    server.on('error', reject);
    server.on('message', (msg, rinfo) => {
      if (silent || msg.length < 16) return;
      const action = msg.readUInt32BE(8);
      const txId = msg.readUInt32BE(12);
      if (action === 0) {
        const res = Buffer.alloc(16);
        res.writeUInt32BE(0, 0);
        res.writeUInt32BE(txId, 4);
        Buffer.from('0102030405060708', 'hex').copy(res, 8);
        server.send(res, rinfo.port, rinfo.address);
      } else if (action === 2) {
        requests++;
        const count = Math.floor((msg.length - 16) / 20);
        const res = Buffer.alloc(8 + count * 12);
        res.writeUInt32BE(2, 0);
        res.writeUInt32BE(txId, 4);
        for (let i = 0; i < count; i++) {
          const hash = msg.subarray(16 + i * 20, 16 + (i + 1) * 20).toString('hex');
          const rec = recordsByHash[hash] || { seeds: 0, completed: 0, peers: 0 };
          const off = 8 + i * 12;
          res.writeUInt32BE(rec.seeds >>> 0, off);
          res.writeUInt32BE((rec.completed || 0) >>> 0, off + 4);
          res.writeUInt32BE(rec.peers >>> 0, off + 8);
        }
        server.send(res, rinfo.port, rinfo.address);
      }
    });
    server.bind(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        tracker: { url: `udp://127.0.0.1:${addr.port}/announce`, host: '127.0.0.1', port: addr.port },
        getRequests: () => requests,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('BEP-15 packet builders and response parser validate transaction IDs and counts', () => {
  const h1 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const h2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const conn = buildConnectPacket(0x12345678);
  assert.equal(conn.length, 16);
  assert.equal(conn.readUInt32BE(8), 0);
  assert.equal(conn.readUInt32BE(12), 0x12345678);

  const scrape = buildScrapePacket(Buffer.from('1122334455667788', 'hex'), 0x87654321, [h1, h2]);
  assert.equal(scrape.length, 16 + 40);
  assert.equal(scrape.readUInt32BE(8), 2);

  const resp = Buffer.alloc(8 + 24);
  resp.writeUInt32BE(2, 0);
  resp.writeUInt32BE(0x87654321, 4);
  resp.writeUInt32BE(120, 8);
  resp.writeUInt32BE(500, 12);
  resp.writeUInt32BE(34, 16);
  resp.writeUInt32BE(9999999, 20); // exceeds ceiling -> clamped to 0
  resp.writeUInt32BE(0, 24);
  resp.writeUInt32BE(3, 28);

  const parsed = parseScrapeResponse(resp, 0x87654321, [h1, h2]);
  assert.deepEqual(parsed[h1], { seeds: 120, completed: 500, peers: 34 });
  assert.deepEqual(parsed[h2], { seeds: 0, completed: 0, peers: 3 });

  // Wrong transaction ID rejected
  assert.equal(parseScrapeResponse(resp, 0x11111111, [h1, h2]), null);
});

test('normalizeHexHashes deduplicates, lowercases, and rejects invalid hashes', () => {
  const valid = 'ABCDEF0123456789ABCDEF0123456789ABCDEF01';
  const out = normalizeHexHashes([valid, valid.toLowerCase(), 'not-a-hash', '', null]);
  assert.deepEqual(out, [valid.toLowerCase()]);
});

test('scrapeInfoHashesBatch merges max live counts across trackers, skips silent ones via quorum, and caches results', async () => {
  clearScrapeCache();
  const hHealthy = '1111111111111111111111111111111111111111';
  const hDead = '2222222222222222222222222222222222222222';

  const t1 = await startMockUdpTracker({
    [hHealthy]: { seeds: 42, completed: 100, peers: 19 },
    [hDead]: { seeds: 0, completed: 5, peers: 0 },
  });
  const t2 = await startMockUdpTracker({
    [hHealthy]: { seeds: 85, completed: 200, peers: 11 },
    [hDead]: { seeds: 0, completed: 2, peers: 0 },
  });
  const tSilent = await startMockUdpTracker({}, { silent: true });

  try {
    const start = Date.now();
    const map1 = await scrapeInfoHashesBatch([hHealthy, hDead], {
      trackers: [t1.tracker, t2.tracker, tSilent.tracker],
      timeoutMs: 1200,
      quorumGraceMs: 80,
      useCache: true,
    });
    const elapsed = Date.now() - start;

    assert.ok(elapsed < 800, `Quorum should return before silent tracker full timeout (${elapsed}ms)`);
    assert.equal(map1.get(hHealthy).liveSeeds, 85);
    assert.equal(map1.get(hHealthy).livePeers, 19);
    assert.equal(map1.get(hHealthy).trackersResponded, 2);
    assert.equal(map1.get(hDead).liveSeeds, 0);
    assert.equal(map1.get(hDead).livePeers, 0);
    assert.equal(t1.getRequests(), 1);
    assert.equal(t2.getRequests(), 1);

    // Second call hits cache without touching UDP sockets again
    const map2 = await scrapeInfoHashesBatch([hHealthy, hDead], {
      trackers: [t1.tracker, t2.tracker, tSilent.tracker],
      timeoutMs: 500,
      useCache: true,
    });
    assert.equal(map2.get(hHealthy).liveSeeds, 85);
    assert.equal(t1.getRequests(), 1);
    assert.equal(t2.getRequests(), 1);
  } finally {
    await Promise.all([t1.close(), t2.close(), tSilent.close()]);
    clearScrapeCache();
  }
});
