import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';

import { MeshIdentityStore, parsePairingInput } from '../lib/mesh-identity.js';
import { MeshCatalog } from '../lib/mesh-catalog.js';
import { MeshPeerServer } from '../lib/mesh-server.js';
import { MeshP2pUdp } from '../lib/mesh-p2p-udp.js';
import { MeshClient } from '../lib/mesh-client.js';
import { MeshStreamProxyManager } from '../lib/mesh-stream-proxy.js';
import { MeshTransferManager } from '../lib/mesh-transfer.js';
import { FolderScanner } from '../lib/scanner.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

test('P2P UDP: Zero-LAN, zero-relay pairing + 2 MB VLC proxy stream & copy under 10% UDP packet loss', async () => {
  const dirA = makeTempDir('svorrent-udp-a-');
  const dlA = path.join(dirA, 'downloads');
  const dirB = makeTempDir('svorrent-udp-b-');
  const dlB = path.join(dirB, 'downloads');
  fs.mkdirSync(dlA, { recursive: true });
  fs.mkdirSync(dlB, { recursive: true });

  const movieName = 'Arrival.2016.1080p.BluRay.mkv';
  const movieBuf = crypto.randomBytes(2 * 1024 * 1024);
  const expectedHash = sha256(movieBuf);
  fs.writeFileSync(path.join(dlA, movieName), movieBuf);

  const idA = new MeshIdentityStore(dirA, { deviceName: 'Home Mac', platform: 'macos' });
  const idB = new MeshIdentityStore(dirB, { deviceName: '5G Phone', platform: 'android' });
  const mockArchive = { getAll: () => [], findMatchForDiskItem: () => null };

  const scannerA = new FolderScanner(dlA, () => ({ torrents: [] }), () => mockArchive);
  const catalogA = new MeshCatalog({ downloadDir: dlA, getClient: () => ({ torrents: [] }), getFolderScanner: () => scannerA });
  // Note: serverA is NOT started on any TCP port! All traffic MUST go over Svorrent-RUDP!
  const serverA = new MeshPeerServer({ identityStore: idA, catalog: catalogA, preferredPort: 0 });

  const udpA = new MeshP2pUdp({
    identityStore: idA,
    peerServer: serverA,
    preferredPort: 0,
    bindHost: '127.0.0.1',
    disablePublicRendezvous: true,
    simulateDropRate: 0.10, // Drop 10% of response UDP packets to prove selective NACK recovery!
  });
  const udpB = new MeshP2pUdp({
    identityStore: idB,
    peerServer: null,
    preferredPort: 0,
    bindHost: '127.0.0.1',
    disablePublicRendezvous: true,
  });

  const udpPortA = await udpA.start();
  await udpB.start();

  const clientB = new MeshClient({
    identityStore: idB,
    getP2pUdp: () => udpB,
  });

  let proxyPort = 0;
  const proxyB = new MeshStreamProxyManager({ dataDir: dirB, meshClient: clientB, getLocalApiPort: () => proxyPort });
  const transfersB = new MeshTransferManager({ downloadDir: dlB, meshClient: clientB });

  const appB = express();
  appB.get('/api/mesh/proxy/:sessionId/:filename', (req, res) => proxyB.handleProxyMediaRequest(req, res));
  const proxyServer = await new Promise((resolve) => {
    const s = appB.listen(0, '127.0.0.1', () => resolve(s));
  });
  proxyPort = proxyServer.address().port;

  try {
    // 1. Pair using unreachable LAN IP + real public UDP endpoint (simulating 5G <-> Wi-Fi)
    const pairSession = idA.createPairingSession(51590, {
      extraAddresses: ['127.0.0.1:1'], // Immediately refused LAN port -> forces P2P UDP!
      publicUdpAddress: `127.0.0.1:${udpPortA}`,
    });
    const parsed = parsePairingInput(pairSession.code);
    assert.equal(parsed.publicUdpAddress, `127.0.0.1:${udpPortA}`);
    // Clear real local LAN addresses so LAN cannot accidentally connect either
    parsed.lanAddresses = ['127.0.0.1:1'];

    const paired = await clientB.pairWithPayload(parsed);
    assert.equal(paired.deviceId, idA.state.deviceId);
    assert.equal(clientB.getCachedRoute(idA.state.deviceId)?.transport, 'p2p');
    assert.ok(idA.getPeer(idB.state.deviceId));

    // 2. Fetch catalog over encrypted P2P UDP
    const cat = await clientB.fetchCatalog(idA.state.deviceId);
    assert.equal(cat.route.transport, 'p2p');
    assert.equal(cat.items.length, 1);

    // 3. Stream full 2 MB movie through VLC localhost proxy over P2P UDP with 10% packet drops!
    const snap = await proxyB.prepareStream({
      deviceId: idA.state.deviceId,
      deviceName: 'Home Mac',
      item: cat.items[0],
      quality: 'original',
    });
    assert.equal(snap.transport, 'p2p');

    const res = await fetch(snap.localUrl);
    assert.equal(res.status, 200);
    const streamedBuf = Buffer.from(await res.arrayBuffer());
    assert.equal(sha256(streamedBuf), expectedHash);
    proxyB.closeSession(snap.sessionId);

    // 4. Copy full 2 MB movie locally over P2P UDP under 10% packet loss
    const tx = transfersB.startTransfer({
      deviceId: idA.state.deviceId,
      deviceName: 'Home Mac',
      item: cat.items[0],
    });
    const deadline = Date.now() + 20_000;
    let finalTx;
    while (Date.now() < deadline) {
      finalTx = transfersB.listTransfers().find((t) => t.transferId === tx.transferId);
      if (finalTx && finalTx.status !== 'downloading') break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(finalTx.status, 'completed');
    assert.equal(sha256(fs.readFileSync(path.join(dlB, movieName))), expectedHash);
  } finally {
    proxyB.closeAll();
    proxyServer.close();
    udpA.stop();
    udpB.stop();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});
