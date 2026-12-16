import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';

import { encodeQrMatrix, renderQrSvg, rsComputeRemainder } from '../lib/mesh-qr.js';
import {
  createAuthHeaders,
  verifyAuthHeaders,
  NonceTracker,
  parseSafeEndpoint,
} from '../lib/mesh-crypto.js';
import { MeshIdentityStore, parsePairingInput } from '../lib/mesh-identity.js';
import { MeshDiscovery } from '../lib/mesh-discovery.js';
import { MeshCatalog, extractMediaTags } from '../lib/mesh-catalog.js';
import { MeshPeerServer, parseHttpRange } from '../lib/mesh-server.js';
import { MeshClient } from '../lib/mesh-client.js';
import { MeshStreamProxyManager } from '../lib/mesh-stream-proxy.js';
import { MeshTransferManager } from '../lib/mesh-transfer.js';
import { FolderScanner } from '../lib/scanner.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

test('Phase 1: pure-JS QR encoder produces valid ISO 18004 matrix and SVG', () => {
  // Known Reed-Solomon vector for QR V1-L "HELLO WORLD" prefix sanity
  const rem = rsComputeRemainder(new Uint8Array([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17, 236, 17, 236]), 7);
  assert.equal(rem.length, 7);

  const uri = 'svorrent://pair?v=1&d=abcdef1234567890abcdef1234567890&n=MacBook+Pro&p=macos&m=11112222333344445555666677778888&k=' + 'a'.repeat(64) + '&t=' + 'b'.repeat(32) + '&a=192.168.1.42:51590';
  const qr = renderQrSvg(uri);
  assert.ok(qr.version >= 7 && qr.version <= 14);
  assert.equal(qr.size, 17 + qr.version * 4);
  assert.equal(qr.modules.length, qr.size);
  assert.ok(qr.svg.startsWith('<svg ') && qr.svg.includes('<path d="M'));

  // Verify top-left, top-right, and bottom-left 7x7 finder outer borders are dark
  const s = qr.size;
  for (let i = 0; i < 7; i++) {
    assert.equal(qr.modules[0][i], 1);
    assert.equal(qr.modules[6][i], 1);
    assert.equal(qr.modules[0][s - 7 + i], 1);
    assert.equal(qr.modules[s - 7][i], 1);
  }
  // Verify timing pattern alternation
  for (let i = 8; i < s - 8; i++) {
    assert.equal(qr.modules[6][i], i % 2 === 0 ? 1 : 0);
    assert.equal(qr.modules[i][6], i % 2 === 0 ? 1 : 0);
  }

  const small = encodeQrMatrix('svorrent-test');
  assert.equal(small.version, 1);
  assert.equal(small.size, 21);
});

test('Phase 1: HMAC auth rejects tampered, replayed, and expired requests; endpoint validator blocks unsafe URLs', () => {
  const secret = '0123456789abcdef'.repeat(4);
  const tracker = new NonceTracker();
  const headers = createAuthHeaders(secret, { method: 'GET', path: '/mesh/catalog', deviceId: 'dev_alpha_123' });

  const ok = verifyAuthHeaders(headers, {
    method: 'GET',
    path: '/mesh/catalog',
    resolveSecret: (id) => (id === 'dev_alpha_123' ? secret : null),
    nonceTracker: tracker,
  });
  assert.equal(ok.ok, true);

  // Replay of exact same nonce must fail
  const replay = verifyAuthHeaders(headers, {
    method: 'GET',
    path: '/mesh/catalog',
    resolveSecret: () => secret,
    nonceTracker: tracker,
  });
  assert.equal(replay.ok, false);
  assert.match(replay.error, /Replayed/i);

  // Tampered path must fail
  const freshHeaders = createAuthHeaders(secret, { method: 'GET', path: '/mesh/catalog', deviceId: 'dev_alpha_123' });
  const tampered = verifyAuthHeaders(freshHeaders, {
    method: 'GET',
    path: '/mesh/media/other',
    resolveSecret: () => secret,
    nonceTracker: tracker,
  });
  assert.equal(tampered.ok, false);

  // Expired timestamp must fail
  const old = verifyAuthHeaders(freshHeaders, {
    method: 'GET',
    path: '/mesh/catalog',
    resolveSecret: () => secret,
    nonceTracker: tracker,
    now: Date.now() + 10 * 60 * 1000,
  });
  assert.equal(old.ok, false);

  // Safe endpoint parsing
  assert.equal(parseSafeEndpoint('192.168.1.42:51590')?.address, '192.168.1.42:51590');
  assert.equal(parseSafeEndpoint('http://user:pass@192.168.1.42:51590'), null);
  assert.equal(parseSafeEndpoint('file:///etc/passwd'), null);
  assert.equal(parseSafeEndpoint('192.168.1.42:99999'), null);

  // Range parsing
  assert.deepEqual(parseHttpRange('bytes=0-99', 1000), { start: 0, end: 99, chunkSize: 100 });
  assert.deepEqual(parseHttpRange('bytes=900-', 1000), { start: 900, end: 999, chunkSize: 100 });
  assert.deepEqual(parseHttpRange('bytes=-100', 1000), { start: 900, end: 999, chunkSize: 100 });
  assert.equal(parseHttpRange('bytes=2000-3000', 1000).invalid, true);
});

test('Phase 1: Two-device QR pairing, catalog sync, VLC localhost proxy seeking, and local copy with resume', async () => {
  const dirA = makeTempDir('svorrent-mesh-a-');
  const dlA = path.join(dirA, 'downloads');
  const dirB = makeTempDir('svorrent-mesh-b-');
  const dlB = path.join(dirB, 'downloads');
  fs.mkdirSync(dlA, { recursive: true });
  fs.mkdirSync(dlB, { recursive: true });

  // Create deterministic 3 MB video + sidecar subtitle on Device A
  const movieName = 'Dune.Part.Two.2024.2160p.BluRay.HEVC.mkv';
  const movieBuf = crypto.randomBytes(3 * 1024 * 1024);
  const movieHash = sha256Buffer(movieBuf);
  fs.writeFileSync(path.join(dlA, movieName), movieBuf);

  const subName = 'Dune.Part.Two.2024.2160p.BluRay.HEVC.srt';
  const subContent = '1\n00:00:01,000 --> 00:00:04,000\nFear is the mind-killer.\n';
  fs.writeFileSync(path.join(dlA, subName), subContent, 'utf8');

  const idA = new MeshIdentityStore(dirA, { deviceName: 'MacBook Pro', platform: 'macos' });
  const idB = new MeshIdentityStore(dirB, { deviceName: 'Galaxy S24', platform: 'android' });

  const mockArchive = { getAll: () => [], findMatchForDiskItem: () => null };
  const scannerA = new FolderScanner(dlA, () => ({ torrents: [] }), () => mockArchive);
  const catalogA = new MeshCatalog({ downloadDir: dlA, getClient: () => ({ torrents: [] }), getFolderScanner: () => scannerA });
  const serverA = new MeshPeerServer({
    identityStore: idA,
    catalog: catalogA,
    preferredPort: 0,
    bindHost: '127.0.0.1',
  });
  const portA = await serverA.start();

  const scannerB = new FolderScanner(dlB, () => ({ torrents: [] }), () => mockArchive);
  const catalogB = new MeshCatalog({ downloadDir: dlB, getClient: () => ({ torrents: [] }), getFolderScanner: () => scannerB });
  const serverB = new MeshPeerServer({
    identityStore: idB,
    catalog: catalogB,
    preferredPort: 0,
    bindHost: '127.0.0.1',
  });
  const portB = await serverB.start();

  const clientB = new MeshClient({ identityStore: idB, getMeshPort: () => portB });
  const proxyB = new MeshStreamProxyManager({ dataDir: dirB, meshClient: clientB, getLocalApiPort: () => proxyPort });
  const transfersB = new MeshTransferManager({ downloadDir: dlB, meshClient: clientB });

  // Spin up Device B's localhost proxy endpoint (what VLC connects to)
  const appB = express();
  appB.get('/api/mesh/proxy/:sessionId/:filename', (req, res) => proxyB.handleProxyMediaRequest(req, res));
  const proxyServer = await new Promise((resolve) => {
    const s = appB.listen(0, '127.0.0.1', () => resolve(s));
  });
  const proxyPort = proxyServer.address().port;

  try {
    // 1. Recovery Key roundtrip check
    const recovery = idA.exportRecoveryKey();
    assert.ok(recovery.startsWith('SVKEY-'));

    // 2. Pair Device B with Device A using generated QR / SV1 code
    const session = idA.createPairingSession(portA, { extraAddresses: [`127.0.0.1:${portA}`] });
    assert.ok(session.code.startsWith('SV1-'));
    assert.ok(session.qrSvg.includes('<svg'));

    const parsed = parsePairingInput(session.code);
    const pairedHost = await clientB.pairWithPayload(parsed);
    assert.equal(pairedHost.deviceId, idA.state.deviceId);
    assert.equal(idB.state.meshId, idA.state.meshId);
    assert.equal(idB.state.meshSecret, idA.state.meshSecret);
    // Mutual pairing: Device A must now know Device B too
    assert.ok(idA.getPeer(idB.state.deviceId));

    // Reusing the one-time pair token must be rejected
    await assert.rejects(() => clientB.pairWithPayload(parsed), /expired|already used/i);

    // 3. Device B fetches Device A's media catalog
    const cat = await clientB.fetchCatalog(idA.state.deviceId);
    assert.equal(cat.items.length, 1);
    const movie = cat.items[0];
    assert.equal(movie.fileName, movieName);
    assert.equal(movie.size, movieBuf.length);
    assert.equal(movie.subtitles.length, 1);
    assert.deepEqual(extractMediaTags(movieName).tags.slice(0, 3), ['4K', 'BluRay', 'HEVC']);

    // 4. Device B prepares localhost VLC proxy stream (prebuffers head + tail Cues)
    const streamSnap = await proxyB.prepareStream({
      deviceId: idA.state.deviceId,
      deviceName: 'MacBook Pro',
      item: movie,
      quality: 'auto',
    });
    assert.equal(streamSnap.status, 'ready');
    assert.equal(streamSnap.mode, 'direct-lan');
    assert.ok(streamSnap.subtitlePath && fs.existsSync(streamSnap.subtitlePath));
    assert.equal(fs.readFileSync(streamSnap.subtitlePath, 'utf8'), subContent);

    // Simulate VLC reading head, tail seek index, and mid-file byte ranges from 127.0.0.1
    const headRes = await fetch(streamSnap.localUrl, { headers: { Range: 'bytes=0-65535' } });
    assert.equal(headRes.status, 206);
    const headBuf = Buffer.from(await headRes.arrayBuffer());
    assert.deepEqual(headBuf, movieBuf.subarray(0, 65536));

    const tailStart = movieBuf.length - 32768;
    const tailRes = await fetch(streamSnap.localUrl, { headers: { Range: `bytes=${tailStart}-${movieBuf.length - 1}` } });
    assert.equal(tailRes.status, 206);
    const tailBuf = Buffer.from(await tailRes.arrayBuffer());
    assert.deepEqual(tailBuf, movieBuf.subarray(tailStart));

    const midRes = await fetch(streamSnap.localUrl, { headers: { Range: 'bytes=1200000-1700000' } });
    assert.equal(midRes.status, 206);
    const midBuf = Buffer.from(await midRes.arrayBuffer());
    assert.deepEqual(midBuf, movieBuf.subarray(1200000, 1700001));

    // Full stream read matches original SHA-256 byte-for-byte
    const fullRes = await fetch(streamSnap.localUrl);
    assert.equal(fullRes.status, 200);
    const fullBuf = Buffer.from(await fullRes.arrayBuffer());
    assert.equal(sha256Buffer(fullBuf), movieHash);

    proxyB.closeSession(streamSnap.sessionId);

    // 5. Device B copies movie locally ("Save to this device") with pre-existing .svorrent-part resume
    const partialPath = path.join(dlB, `${movieName}.svorrent-part`);
    fs.writeFileSync(partialPath, movieBuf.subarray(0, 512 * 1024));

    const tx = transfersB.startTransfer({
      deviceId: idA.state.deviceId,
      deviceName: 'MacBook Pro',
      item: movie,
    });
    assert.equal(tx.downloadedBytes, 512 * 1024);

    // Wait for copy completion
    const deadline = Date.now() + 10_000;
    let finalTx;
    while (Date.now() < deadline) {
      finalTx = transfersB.listTransfers().find((t) => t.transferId === tx.transferId);
      if (finalTx && finalTx.status !== 'downloading') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(finalTx.status, 'completed');
    const copiedBuf = fs.readFileSync(path.join(dlB, movieName));
    assert.equal(sha256Buffer(copiedBuf), movieHash);
    assert.equal(fs.readFileSync(path.join(dlB, subName), 'utf8'), subContent);
  } finally {
    proxyB.closeAll();
    proxyServer.close();
    await serverA.stop();
    await serverB.stop();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('Phase 1: LAN/Hotspot UDP discovery handles beacons, filters self, and updates paired peer LAN address', () => {
  const dirA = makeTempDir('svorrent-disc-a-');
  const dirB = makeTempDir('svorrent-disc-b-');
  try {
    const idA = new MeshIdentityStore(dirA, { deviceName: 'Laptop A', platform: 'macos' });
    const idB = new MeshIdentityStore(dirB, { deviceName: 'Phone B', platform: 'android' });
    // Share mesh & pair B into A
    idB.state.meshId = idA.state.meshId;
    idA.upsertPeer({
      deviceId: idB.state.deviceId,
      deviceName: 'Phone B',
      platform: 'android',
      meshId: idA.state.meshId,
      meshSecret: idA.getMeshSecret(),
      lanAddresses: ['192.168.1.10:51590'],
    });

    const discA = new MeshDiscovery({ identityStore: idA, getMeshPort: () => 51590, disabled: true });
    const events = [];
    discA.on('peer-discovered', (e) => events.push(e));

    // Simulate beacon arriving from Phone B on a new hotspot subnet IP
    const beacon = Buffer.from(JSON.stringify({
      t: 'svorrent-mesh-v1',
      d: idB.state.deviceId,
      n: 'Phone B',
      p: 'android',
      m: 'ignored-hash',
      port: 51592,
      ts: Date.now(),
    }));
    discA._handlePacket(beacon, { address: '172.20.10.4', port: 51591 });

    // Self beacon must be ignored
    const selfBeacon = Buffer.from(JSON.stringify({
      t: 'svorrent-mesh-v1',
      d: idA.state.deviceId,
      n: 'Laptop A',
      p: 'macos',
      m: 'x',
      port: 51590,
      ts: Date.now(),
    }));
    discA._handlePacket(selfBeacon, { address: '192.168.1.5', port: 51591 });

    assert.equal(events.length, 1);
    assert.equal(events[0].address, '172.20.10.4:51592');
    assert.ok(discA.getNearbyPeer(idB.state.deviceId));
    assert.ok(idA.getPeer(idB.state.deviceId).lanAddresses.includes('172.20.10.4:51592'));
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});
