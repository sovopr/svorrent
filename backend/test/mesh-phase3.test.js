import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import express from 'express';

import { MeshResumeStore } from '../lib/mesh-resume.js';
import { MeshTranscoder, findFfmpeg } from '../lib/mesh-transcode.js';
import { MeshManager } from '../lib/mesh-manager.js';
import { FolderScanner } from '../lib/scanner.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function hasWorkingFfmpeg() {
  try {
    execFileSync(findFfmpeg(), ['-version'], { stdio: 'ignore', timeout: 4000 });
    return true;
  } catch {
    return false;
  }
}

test('Phase 3: Cross-device resume store merges last-write-wins, matches by title, and resets near end credits', () => {
  const dir = makeTempDir('svorrent-resume-');
  try {
    const store = new MeshResumeStore(dir, {
      getLocalDevice: () => ({ deviceId: 'dev_mac', deviceName: 'MacBook Pro' }),
    });

    store.recordLocalProgress({
      itemKey: 'item_a',
      title: 'Blade.Runner.2049.2160p.mkv',
      positionSec: 1840,
      durationSec: 9800,
    });

    assert.equal(store.get('item_a').positionSec, 1840);
    assert.equal(store.findByTitle('Blade Runner 2049 2160p.mp4').positionSec, 1840);

    // Newer remote entry overrides local entry; older remote entry is ignored
    const now = Date.now();
    store.mergeRemote([
      {
        itemKey: 'item_a',
        title: 'Blade.Runner.2049.2160p.mkv',
        positionSec: 3600,
        durationSec: 9800,
        progressRatio: 0.367,
        updatedByDeviceId: 'dev_phone',
        updatedByDeviceName: 'Galaxy S24',
        updatedAt: now + 5000,
      },
      {
        itemKey: 'item_a',
        title: 'Blade.Runner.2049.2160p.mkv',
        positionSec: 120,
        durationSec: 9800,
        progressRatio: 0.012,
        updatedAt: now - 5000,
      },
    ]);
    assert.equal(store.get('item_a').positionSec, 3600);
    assert.equal(store.get('item_a').updatedByDeviceName, 'Galaxy S24');

    // Near end credits (>= 93%) resets positionSec to 0 and marks completed
    store.recordLocalProgress({
      itemKey: 'item_b',
      title: 'ShortFilm.mkv',
      positionSec: 950,
      durationSec: 1000,
    });
    assert.equal(store.get('item_b').positionSec, 0);
    assert.equal(store.get('item_b').completed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 3: Real hardware/software HLS VOD transcode + VLC proxy playlist/segment delivery + remote cast + resume sync', async (t) => {
  if (!hasWorkingFfmpeg()) {
    t.skip('ffmpeg not available in environment');
    return;
  }

  const dirA = makeTempDir('svorrent-p3-a-');
  const dlA = path.join(dirA, 'downloads');
  const dirB = makeTempDir('svorrent-p3-b-');
  const dlB = path.join(dirB, 'downloads');
  fs.mkdirSync(dlA, { recursive: true });
  fs.mkdirSync(dlB, { recursive: true });

  // Synthesize a genuine 6-second 720p H.264/AAC MP4 video using ffmpeg
  const sampleFile = path.join(dlA, 'Sample.Movie.2026.1080p.mp4');
  execFileSync(findFfmpeg(), [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc=duration=6:size=640x360:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest',
    '-y', sampleFile,
  ], { timeout: 15000 });

  const mockArchive = { getAll: () => [], findMatchForDiskItem: () => null };
  const launchedUrlsA = [];
  const launchedUrlsB = [];

  const scannerA = new FolderScanner(dlA, () => ({ torrents: [] }), () => mockArchive);
  const scannerB = new FolderScanner(dlB, () => ({ torrents: [] }), () => mockArchive);

  let proxyPortB = 0;
  const managerA = new MeshManager({
    dataDir: dirA,
    downloadDir: dlA,
    getClient: () => ({ torrents: [] }),
    getFolderScanner: () => scannerA,
    getLocalApiPort: () => 0,
    preferredPort: 0,
    disableDiscovery: true,
    disableStun: true,
    launchPlayerFn: (url, opts, cb) => {
      launchedUrlsA.push({ url, opts });
      cb(null, 'MockVLC');
    },
  });

  const managerB = new MeshManager({
    dataDir: dirB,
    downloadDir: dlB,
    getClient: () => ({ torrents: [] }),
    getFolderScanner: () => scannerB,
    getLocalApiPort: () => proxyPortB,
    preferredPort: 0,
    disableDiscovery: true,
    disableStun: true,
    launchPlayerFn: (url, opts, cb) => {
      launchedUrlsB.push({ url, opts });
      cb(null, 'MockVLC');
    },
  });

  const appB = express();
  appB.get('/api/mesh/proxy/:sessionId/hls/index.m3u8', (req, res) => managerB.streamProxy.handleProxyHlsPlaylist(req, res));
  appB.get('/api/mesh/proxy/:sessionId/hls/seg/:segIndex.ts', (req, res) => managerB.streamProxy.handleProxyHlsSegment(req, res));
  appB.get('/api/mesh/proxy/:sessionId/:filename', (req, res) => managerB.streamProxy.handleProxyMediaRequest(req, res));
  const srvB = await new Promise((resolve) => {
    const s = appB.listen(0, '127.0.0.1', () => resolve(s));
  });
  proxyPortB = srvB.address().port;

  try {
    const portA = await managerA.start();
    const portB = await managerB.start();

    // Verify transcoder capability detection
    const caps = await managerA.transcoder.getCapabilities();
    assert.equal(caps.available, true);
    assert.ok(caps.encoder);

    // Pair B -> A via loopback address
    const pairSession = managerA.identityStore.createPairingSession(portA, { extraAddresses: [`127.0.0.1:${portA}`] });
    await managerB.pairWithCode(pairSession.code);
    // Ensure A also knows B's loopback address for remote cast test
    managerA.identityStore.upsertPeer({
      deviceId: managerB.identityStore.state.deviceId,
      lanAddresses: [`127.0.0.1:${portB}`],
    });

    // Sync catalog on B
    const synced = await managerB.syncPeer(managerA.identityStore.state.deviceId);
    assert.equal(synced.online, true);
    assert.equal(synced.items.length, 1);
    const item = synced.items[0];

    // 1. Start a Phase 3 hardware-transcoded 480p HLS stream from A -> B's localhost proxy
    const stream = await managerB.startStream({
      deviceId: managerA.identityStore.state.deviceId,
      itemId: item.itemId,
      quality: '480p',
      launchPlayer: true,
    });
    assert.equal(stream.mode, 'hls-transcode');
    assert.equal(stream.player, 'MockVLC');
    assert.match(stream.localUrl, /\/hls\/index\.m3u8$/);
    assert.equal(launchedUrlsB.length, 1);

    // Fetch HLS VOD playlist as VLC would
    const plRes = await fetch(stream.localUrl);
    assert.equal(plRes.status, 200);
    const m3u8 = await plRes.text();
    assert.ok(m3u8.includes('#EXTM3U'));
    assert.ok(m3u8.includes('#EXT-X-ENDLIST'));
    assert.ok(m3u8.includes(`/api/mesh/proxy/${stream.sessionId}/hls/seg/0.ts`));
    assert.ok(m3u8.includes(`/api/mesh/proxy/${stream.sessionId}/hls/seg/1.ts`));

    // Fetch real transcoded MPEG-TS segment 0 and verify MPEG-TS sync byte (0x47)
    const seg0Res = await fetch(`http://127.0.0.1:${proxyPortB}/api/mesh/proxy/${stream.sessionId}/hls/seg/0.ts`);
    assert.equal(seg0Res.status, 200);
    const seg0Buf = Buffer.from(await seg0Res.arrayBuffer());
    assert.ok(seg0Buf.length > 4096);
    assert.equal(seg0Buf[0], 0x47); // Valid MPEG-TS packet sync byte

    // Fetch segment 1 (seek test)
    const seg1Res = await fetch(`http://127.0.0.1:${proxyPortB}/api/mesh/proxy/${stream.sessionId}/hls/seg/1.ts`);
    assert.equal(seg1Res.status, 200);
    const seg1Buf = Buffer.from(await seg1Res.arrayBuffer());
    assert.ok(seg1Buf.length > 1024);
    assert.equal(seg1Buf[0], 0x47);

    // 2. Record resume progress on B and sync back to A
    managerB.resumeStore.recordLocalProgress({
      itemKey: item.itemId,
      title: item.title,
      positionSec: 420,
      durationSec: 5400,
    });
    await managerB.syncPeer(managerA.identityStore.state.deviceId);
    // Allow async resume push to land
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(managerA.resumeStore.get(item.itemId)?.positionSec, 420);

    // 3. Remote Cast: Device A tells Device B to open & play A's movie in B's VLC!
    const castRes = await managerA.castToDevice({
      targetDeviceId: managerB.identityStore.state.deviceId,
      sourceDeviceId: managerA.identityStore.state.deviceId,
      itemId: item.itemId,
      quality: 'original',
    });
    assert.equal(castRes.ok, true);
    assert.equal(launchedUrlsB.length, 2);
    assert.equal(launchedUrlsB[1].opts.startTimeSec, 420);
  } finally {
    srvB.close();
    await managerA.stop();
    await managerB.stop();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('Remote download endpoint queues valid magnets from paired peers and rejects invalid input', async () => {
  const dirA = makeTempDir('svorrent-remdl-a-');
  const dirB = makeTempDir('svorrent-remdl-b-');
  const dlA = path.join(dirA, 'dl');
  const dlB = path.join(dirB, 'dl');
  fs.mkdirSync(dlA, { recursive: true });
  fs.mkdirSync(dlB, { recursive: true });

  const queued = [];
  const managerA = new MeshManager({
    dataDir: dirA,
    downloadDir: dlA,
    getFolderScanner: () => new FolderScanner(dlA, () => ({ torrents: [] }), () => ({})),
    getActiveTorrents: () => [],
    preferredPort: 0,
    disableDiscovery: true,
    disableStun: true,
    onRemoteDownload: async ({ callerDeviceId, magnet, title }) => {
      queued.push({ callerDeviceId, magnet, title });
      return { queued: true, infoHash: '0123456789abcdef0123456789abcdef01234567', name: title || 'Queued' };
    },
  });
  const managerB = new MeshManager({
    dataDir: dirB,
    downloadDir: dlB,
    getFolderScanner: () => new FolderScanner(dlB, () => ({ torrents: [] }), () => ({})),
    getActiveTorrents: () => [],
    preferredPort: 0,
    disableDiscovery: true,
    disableStun: true,
  });

  try {
    const portA = await managerA.start();
    await managerB.start();
    const pairSession = managerA.identityStore.createPairingSession(portA, { extraAddresses: [`127.0.0.1:${portA}`] });
    await managerB.pairWithCode(pairSession.code);

    const sampleMagnet = 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Sample+Movie';
    const okRes = await managerB.meshClient.requestPeer(managerA.identityStore.state.deviceId, {
      method: 'POST',
      path: '/mesh/remote/download',
      body: { magnet: sampleMagnet, title: 'Sample Movie' },
      timeoutMs: 8000,
    });
    assert.equal(okRes.status, 200);
    const okJson = JSON.parse(okRes.body.toString('utf8'));
    assert.equal(okJson.ok, true);
    assert.equal(okJson.queued, true);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].magnet, sampleMagnet);
    assert.equal(queued[0].callerDeviceId, managerB.identityStore.state.deviceId);

    const badRes = await managerB.meshClient.requestPeer(managerA.identityStore.state.deviceId, {
      method: 'POST',
      path: '/mesh/remote/download',
      body: { magnet: 'https://example.com/not-a-magnet' },
      timeoutMs: 8000,
    });
    assert.equal(badRes.status, 400);
    assert.equal(queued.length, 1);
  } finally {
    await managerA.stop();
    await managerB.stop();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('Zero-copy direct LAN/AWDL stream tokens mint safely, serve exact byte ranges, and reject invalid tokens', async () => {
  const dirA = makeTempDir('svorrent-direct-a-');
  const dirB = makeTempDir('svorrent-direct-b-');
  const dlA = path.join(dirA, 'dl');
  const dlB = path.join(dirB, 'dl');
  fs.mkdirSync(dlA, { recursive: true });
  fs.mkdirSync(dlB, { recursive: true });

  const mediaFile = path.join(dlA, 'Remux.Sample.2160p.mkv');
  const payload = Buffer.alloc(512 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;
  fs.writeFileSync(mediaFile, payload);

  const mockArchive = { getAll: () => [], findMatchForDiskItem: () => null };
  const managerA = new MeshManager({
    dataDir: dirA,
    downloadDir: dlA,
    getClient: () => ({ torrents: [] }),
    getFolderScanner: () => new FolderScanner(dlA, () => ({ torrents: [] }), () => mockArchive),
    preferredPort: 0,
    disableDiscovery: true,
    disableStun: true,
  });
  const managerB = new MeshManager({
    dataDir: dirB,
    downloadDir: dlB,
    getClient: () => ({ torrents: [] }),
    getFolderScanner: () => new FolderScanner(dlB, () => ({ torrents: [] }), () => mockArchive),
    preferredPort: 0,
    disableDiscovery: true,
    disableStun: true,
  });

  try {
    const portA = await managerA.start();
    await managerB.start();
    const pairSession = managerA.identityStore.createPairingSession(portA, { extraAddresses: [`127.0.0.1:${portA}`] });
    await managerB.pairWithCode(pairSession.code);

    const synced = await managerB.syncPeer(managerA.identityStore.state.deviceId);
    assert.equal(synced.items.length, 1);
    const item = synced.items[0];

    // Ping should advertise directToken capability
    const pingRes = await managerB.meshClient.requestPeer(managerA.identityStore.state.deviceId, {
      method: 'GET',
      path: '/mesh/ping',
      timeoutMs: 5000,
    });
    assert.equal(pingRes.status, 200);
    assert.equal(JSON.parse(pingRes.body.toString('utf8')).capabilities.directToken, true);

    // Mint a direct LAN/AWDL token for the real file
    const mintRes = await managerB.meshClient.requestPeer(managerA.identityStore.state.deviceId, {
      method: 'POST',
      path: '/mesh/direct/token',
      body: { itemId: item.itemId },
      timeoutMs: 5000,
    });
    assert.equal(mintRes.status, 200);
    const minted = JSON.parse(mintRes.body.toString('utf8'));
    assert.equal(minted.ok, true);
    assert.match(minted.token, /^[a-f0-9]{64}$/);
    assert.ok(minted.path.startsWith(`/mesh/direct/${minted.token}/`));

    // Native VLC-style HEAD + byte-range GET without HMAC headers (using the 256-bit local token)
    const directUrl = `http://127.0.0.1:${portA}${minted.path}`;
    const headRes = await fetch(directUrl, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(Number(headRes.headers.get('content-length')), payload.length);

    const rangeRes = await fetch(directUrl, { headers: { Range: 'bytes=65536-196607' } });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-range'), `bytes 65536-196607/${payload.length}`);
    const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
    assert.deepEqual(rangeBuf, payload.subarray(65536, 196608));

    // Invalid token must be rejected with 403
    const badTokenUrl = `http://127.0.0.1:${portA}/mesh/direct/${'a'.repeat(64)}/Remux.Sample.2160p.mkv`;
    const badRes = await fetch(badTokenUrl);
    assert.equal(badRes.status, 403);

    // Unknown itemId must return 404
    const missingRes = await managerB.meshClient.requestPeer(managerA.identityStore.state.deviceId, {
      method: 'POST',
      path: '/mesh/direct/token',
      body: { itemId: 'nonexistent_item_12345' },
      timeoutMs: 5000,
    });
    assert.equal(missingRes.status, 404);

    // Built-in Local LAN File Server (browseable HTML + direct 206 Range file + clean stop revocation)
    const lanShare = managerA.startLanShare();
    assert.equal(lanShare.active, true);
    assert.match(lanShare.token, /^[a-f0-9]{32}$/);
    const lanBase = `http://127.0.0.1:${portA}/mesh/lan/${lanShare.token}`;

    const indexRes = await fetch(`${lanBase}/`);
    assert.equal(indexRes.status, 200);
    const html = await indexRes.text();
    assert.ok(html.includes('Local Server'));
    assert.ok(html.includes('Remux'));
    assert.ok(html.includes('Open in VLC'));

    const lanFileRes = await fetch(`${lanBase}/file/${item.itemId}/Remux.Sample.2160p.mkv`, {
      headers: { Range: 'bytes=1024-8191' },
    });
    assert.equal(lanFileRes.status, 206);
    const lanFileBuf = Buffer.from(await lanFileRes.arrayBuffer());
    assert.deepEqual(lanFileBuf, payload.subarray(1024, 8192));

    managerA.stopLanShare();
    const stoppedRes = await fetch(`${lanBase}/`);
    assert.equal(stoppedRes.status, 403);
  } finally {
    await managerA.stop();
    await managerB.stop();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});
