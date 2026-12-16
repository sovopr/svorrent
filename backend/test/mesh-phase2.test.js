import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';

import { encryptEnvelope, decryptEnvelope } from '../lib/mesh-crypto.js';
import { buildStunBindingRequest, parseStunBindingResponse } from '../lib/mesh-stun.js';
import { MeshIdentityStore } from '../lib/mesh-identity.js';
import { MeshCatalog } from '../lib/mesh-catalog.js';
import { MeshPeerServer } from '../lib/mesh-server.js';
import { MeshRelayServer, MeshRelayClient } from '../lib/mesh-relay.js';
import { MeshClient } from '../lib/mesh-client.js';
import { MeshStreamProxyManager, computeStreamPlan } from '../lib/mesh-stream-proxy.js';
import { FolderScanner } from '../lib/scanner.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

test('Phase 2: AES-256-GCM relay envelopes hide plaintext and reject 1-bit tampering or wrong AAD', () => {
  const secret = 'f'.repeat(64);
  const plain = Buffer.from('SecretMovie.2026.4K.Remux.mkv — sensitive payload');
  const frame = encryptEnvelope(secret, plain, 'devA:devB:req1:req');

  assert.equal(frame.includes('SecretMovie'), false);
  const decrypted = decryptEnvelope(secret, frame, 'devA:devB:req1:req');
  assert.deepEqual(decrypted, plain);

  // Wrong AAD fails auth tag
  assert.throws(() => decryptEnvelope(secret, frame, 'devA:devC:req1:req'));

  // Flip 1 bit in ciphertext fails auth tag
  const tampered = Buffer.from(frame);
  tampered[tampered.length - 1] ^= 0x01;
  assert.throws(() => decryptEnvelope(secret, tampered, 'devA:devB:req1:req'));
});

test('Phase 2: RFC 5389 STUN XOR-MAPPED-ADDRESS and MAPPED-ADDRESS parser works accurately', () => {
  const { txId } = buildStunBindingRequest();
  // Construct synthetic STUN Binding Success response with XOR-MAPPED-ADDRESS 203.0.113.42:51590
  const resp = Buffer.alloc(32);
  resp.writeUInt16BE(0x0101, 0); // Binding Success
  resp.writeUInt16BE(12, 2);     // Message length
  resp.writeUInt32BE(0x2112a442, 4);
  txId.copy(resp, 8);
  resp.writeUInt16BE(0x0020, 20); // XOR-MAPPED-ADDRESS
  resp.writeUInt16BE(8, 22);
  resp[24] = 0x00;
  resp[25] = 0x01; // IPv4
  resp.writeUInt16BE(51590 ^ 0x2112, 26);
  resp[28] = 203 ^ 0x21;
  resp[29] = 0 ^ 0x12;
  resp[30] = 113 ^ 0xa4;
  resp[31] = 42 ^ 0x42;

  const parsed = parseStunBindingResponse(resp, txId);
  assert.deepEqual(parsed, { ip: '203.0.113.42', port: 51590 });
});

test('Phase 2: Intelligent bufferless WAN stream planner adapts to LAN, fast WAN, and slow WAN upload', () => {
  // 1. Local LAN -> instant direct-lan
  const lanPlan = computeStreamPlan({
    fileSize: 12 * 1024 * 1024 * 1024,
    mediaBitrateBps: 15_000_000,
    durationSec: 7200,
    probe: { transport: 'lan', bitsPerSec: 300_000_000, rttMs: 2, jitterRatio: 0.02 },
    requestedQuality: 'auto',
    hostSupportsTranscode: true,
  });
  assert.equal(lanPlan.mode, 'direct-lan');
  assert.equal(lanPlan.prebufferSeconds, 1);

  // 2. Fast jittery WAN -> parallel direct-buffered with smart pre-buffer cushion
  const fastWan = computeStreamPlan({
    fileSize: 8 * 1024 * 1024 * 1024,
    mediaBitrateBps: 10_000_000,
    durationSec: 6400,
    probe: { transport: 'relay', bitsPerSec: 25_000_000, rttMs: 180, jitterRatio: 0.4 },
    requestedQuality: 'auto',
    hostSupportsTranscode: true,
  });
  assert.equal(fastWan.mode, 'direct-buffered');
  assert.equal(fastWan.concurrency, 6);
  assert.ok(fastWan.prebufferBytes >= 10 * 1024 * 1024);

  // 3. Moderate WAN upload (8 Mbps) vs 4K Remux + Auto -> Auto-fits cleanly to 1080p High-Profile HLS
  const slowWanAuto = computeStreamPlan({
    fileSize: 60 * 1024 * 1024 * 1024,
    mediaBitrateBps: 65_000_000,
    durationSec: 7200,
    probe: { transport: 'relay', bitsPerSec: 8_000_000, rttMs: 120, jitterRatio: 0.15 },
    requestedQuality: 'auto',
    hostSupportsTranscode: true,
  });
  assert.equal(slowWanAuto.mode, 'hls-transcode');
  assert.equal(slowWanAuto.preset, '1080p');
  assert.ok(slowWanAuto.targetBitrateKbps >= 5000 && slowWanAuto.targetBitrateKbps <= 8000);

  // 3b. Slower Cloud link (3 Mbps) vs 4K Remux -> Auto-fits to crisp 720p instead of blurry 480p
  const cloudMidAuto = computeStreamPlan({
    fileSize: 40 * 1024 * 1024 * 1024,
    mediaBitrateBps: 45_000_000,
    durationSec: 7200,
    probe: { transport: 'cloud', bitsPerSec: 3_000_000, rttMs: 160, jitterRatio: 0.1 },
    requestedQuality: 'auto',
    hostSupportsTranscode: true,
  });
  assert.equal(cloudMidAuto.mode, 'hls-transcode');
  assert.equal(cloudMidAuto.preset, '720p');
  assert.ok(cloudMidAuto.targetBitrateKbps >= 1600 && cloudMidAuto.targetBitrateKbps <= 2400);

  // 4. Slow WAN + explicit Original -> direct-buffered with larger pre-buffer cushion
  const slowWanOriginal = computeStreamPlan({
    fileSize: 10 * 1024 * 1024 * 1024,
    mediaBitrateBps: 15_000_000,
    durationSec: 5400,
    probe: { transport: 'wan', bitsPerSec: 12_000_000, rttMs: 90, jitterRatio: 0.1 },
    requestedQuality: 'original',
    hostSupportsTranscode: true,
  });
  assert.equal(slowWanOriginal.mode, 'direct-buffered');
  assert.ok(slowWanOriginal.prebufferBytes >= 48 * 1024 * 1024);
});

test('Phase 2: End-to-end WAN streaming via blind E2EE relay + seamless mid-stream LAN->Relay failover', async () => {
  const dirA = makeTempDir('svorrent-p2-a-');
  const dlA = path.join(dirA, 'downloads');
  const dirB = makeTempDir('svorrent-p2-b-');
  fs.mkdirSync(dlA, { recursive: true });

  const movieName = 'Interstellar.2014.1080p.BluRay.mkv';
  const movieBuf = crypto.randomBytes(3 * 1024 * 1024);
  const movieHash = sha256Buffer(movieBuf);
  fs.writeFileSync(path.join(dlA, movieName), movieBuf);

  // Observe every raw frame transiting the relay server to verify zero plaintext leaks!
  const observedFrames = [];
  const relayServer = new MeshRelayServer({
    port: 0,
    host: '127.0.0.1',
    onFrameObserved: (f) => observedFrames.push(f),
  });
  const relayPort = await relayServer.start();
  const relayUrl = `http://127.0.0.1:${relayPort}`;

  const idA = new MeshIdentityStore(dirA, { deviceName: 'Home Mac', platform: 'macos' });
  const idB = new MeshIdentityStore(dirB, { deviceName: 'Travel Phone', platform: 'android' });

  // Share mesh identity & relay URL (simulating previously paired devices)
  idB.state.meshId = idA.state.meshId;
  idB.state.meshSecret = idA.state.meshSecret;
  idA.setRemoteConfig({ relayUrl });
  idB.setRemoteConfig({ relayUrl });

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

  // Pair both devices in each other's store (Device B knows Device A's LAN port AND Relay URL)
  idA.upsertPeer({
    deviceId: idB.state.deviceId,
    deviceName: 'Travel Phone',
    platform: 'android',
    meshId: idA.state.meshId,
    meshSecret: idA.state.meshSecret,
    relayUrl,
  });
  idB.upsertPeer({
    deviceId: idA.state.deviceId,
    deviceName: 'Home Mac',
    platform: 'macos',
    meshId: idA.state.meshId,
    meshSecret: idA.state.meshSecret,
    lanAddresses: [`127.0.0.1:${portA}`],
    relayUrl,
  });

  const relayClientA = new MeshRelayClient({ identityStore: idA, peerServer: serverA });
  const relayClientB = new MeshRelayClient({ identityStore: idB, peerServer: null });
  relayClientA.start();
  relayClientB.start();

  // Give long-pollers a brief moment to register on relay
  await new Promise((r) => setTimeout(r, 150));

  const clientB = new MeshClient({
    identityStore: idB,
    getRelayClient: () => relayClientB,
  });

  const appB = express();
  const proxyB = new MeshStreamProxyManager({ dataDir: dirB, meshClient: clientB, getLocalApiPort: () => proxyPort });
  appB.get('/api/mesh/proxy/:sessionId/:filename', (req, res) => proxyB.handleProxyMediaRequest(req, res));
  const proxyServer = await new Promise((resolve) => {
    const s = appB.listen(0, '127.0.0.1', () => resolve(s));
  });
  const proxyPort = proxyServer.address().port;

  try {
    // Verify relay presence sees Home Mac online
    const online = await relayClientB.refreshPresence();
    assert.ok(online.includes(idA.state.deviceId));

    // Step A: Fetch catalog over LAN first, then start stream
    const cat = await clientB.fetchCatalog(idA.state.deviceId);
    assert.equal(cat.route.transport, 'lan');
    assert.equal(cat.items.length, 1);

    // Step B: Kill Device A's LAN listener to force PURE WAN E2EE RELAY path!
    await serverA.stop();
    clientB.invalidateRoute(idA.state.deviceId);

    const streamSnap = await proxyB.prepareStream({
      deviceId: idA.state.deviceId,
      deviceName: 'Home Mac',
      item: cat.items[0],
      quality: 'original',
    });
    assert.equal(streamSnap.transport, 'relay');
    assert.equal(streamSnap.mode, 'direct-buffered');

    // Simulated VLC streams the entire 3 MB movie via 127.0.0.1 over the E2EE Relay
    const fullRes = await fetch(streamSnap.localUrl);
    assert.equal(fullRes.status, 200);
    const receivedBuf = Buffer.from(await fullRes.arrayBuffer());
    assert.equal(sha256Buffer(receivedBuf), movieHash);

    // Verify relay observed encrypted frames and NEVER saw plaintext filename or raw video bytes
    assert.ok(observedFrames.length >= 4);
    const videoSnippet = movieBuf.subarray(1024, 1088);
    for (const f of observedFrames) {
      assert.equal(f.payload.includes('Interstellar'), false);
      assert.equal(f.payload.includes(videoSnippet), false);
    }

    proxyB.closeSession(streamSnap.sessionId);

    // Step C: Mid-stream seamless LAN -> E2EE Relay failover test!
    // Restart Device A's LAN listener so stream starts on LAN
    const newPortA = await serverA.start();
    idB.state.peers[0].lanAddresses = [`127.0.0.1:${newPortA}`];
    clientB.invalidateRoute(idA.state.deviceId);

    const failoverSnap = await proxyB.prepareStream({
      deviceId: idA.state.deviceId,
      deviceName: 'Home Mac',
      item: cat.items[0],
      quality: 'original',
    });
    assert.equal(failoverSnap.transport, 'lan');

    // VLC reads first 256 KB over LAN
    const part1Res = await fetch(failoverSnap.localUrl, { headers: { Range: 'bytes=0-262143' } });
    assert.equal(part1Res.status, 206);
    const part1Buf = Buffer.from(await part1Res.arrayBuffer());
    assert.deepEqual(part1Buf, movieBuf.subarray(0, 262144));

    // NOW abruptly sever LAN mid-stream and ensure the remaining chunk is NOT already in disk cache
    // (simulating a multi-GB movie whose tail chunks haven't been read-ahead yet)
    await serverA.stop();
    const sess = proxyB.getSession(failoverSnap.sessionId);
    const tailChunk = sess.totalChunks - 1;
    // Wait for any in-flight LAN read-ahead to settle, then clear tail chunk so it MUST fetch over Relay
    await Promise.allSettled(Array.from(sess.inFlight.values()));
    sess.downloaded[tailChunk] = 0;

    // VLC continues reading the rest of the movie seamlessly through the same 127.0.0.1 URL!
    const part2Res = await fetch(failoverSnap.localUrl, { headers: { Range: `bytes=262144-${movieBuf.length - 1}` } });
    assert.equal(part2Res.status, 206);
    const part2Buf = Buffer.from(await part2Res.arrayBuffer());
    assert.equal(sha256Buffer(Buffer.concat([part1Buf, part2Buf])), movieHash);
    assert.equal(sess.activeTransport, 'relay');

    proxyB.closeSession(failoverSnap.sessionId);
  } finally {
    proxyB.closeAll();
    proxyServer.close();
    relayClientA.stop();
    relayClientB.stop();
    await serverA.stop();
    await relayServer.stop();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});
