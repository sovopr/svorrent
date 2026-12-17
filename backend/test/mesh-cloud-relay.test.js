import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { MeshManager } from '../lib/mesh-manager.js';
import { MeshCloudRelay, deriveCloudTopicHash } from '../lib/mesh-cloud-relay.js';
import { FolderScanner } from '../lib/scanner.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function encodeVarInt(n) {
  const out = [];
  let v = n;
  do {
    let b = v % 128;
    v = Math.floor(v / 128);
    if (v > 0) b |= 128;
    out.push(b);
  } while (v > 0);
  return Buffer.from(out);
}

function encodeMqttStr(s) {
  const b = Buffer.from(s, 'utf8');
  const h = Buffer.alloc(2);
  h.writeUInt16BE(b.length, 0);
  return Buffer.concat([h, b]);
}

// Minimal deterministic loopback MQTT 3.1.1 broker for offline CI tests (zero internet needed)
function startMockMqttBroker({ silentConnNums = null } = {}) {
  const clients = new Set();
  const seenPayloads = [];
  let totalConnections = 0;

  const server = net.createServer((sock) => {
    totalConnections++;
    const connNum = totalConnections;
    const client = { sock, subs: new Set(), buf: Buffer.alloc(0), connNum };
    clients.add(client);

    sock.on('data', (chunk) => {
      client.buf = Buffer.concat([client.buf, chunk]);
      while (client.buf.length >= 2) {
        let mult = 1;
        let remLen = 0;
        let idx = 1;
        let done = false;
        while (idx < client.buf.length && idx <= 5) {
          const b = client.buf[idx++];
          remLen += (b & 127) * mult;
          if ((b & 128) === 0) { done = true; break; }
          mult *= 128;
        }
        if (!done || client.buf.length < idx + remLen) break;

        const pktType = client.buf[0] >> 4;
        const body = client.buf.subarray(idx, idx + remLen);
        client.buf = client.buf.subarray(idx + remLen);

        if (pktType === 1) {
          // CONNECT -> CONNACK
          sock.write(Buffer.from([0x20, 0x02, 0x00, 0x00]));
        } else if (pktType === 8) {
          // SUBSCRIBE
          const pid = body.readUInt16BE(0);
          const tLen = body.readUInt16BE(2);
          const topic = body.subarray(4, 4 + tLen).toString('utf8');
          client.subs.add(topic);
          sock.write(Buffer.from([0x90, 0x03, (pid >> 8) & 0xff, pid & 0xff, 0x00]));
        } else if (pktType === 10) {
          // UNSUBSCRIBE
          const pid = body.readUInt16BE(0);
          const tLen = body.readUInt16BE(2);
          const topic = body.subarray(4, 4 + tLen).toString('utf8');
          client.subs.delete(topic);
          sock.write(Buffer.from([0xb0, 0x02, (pid >> 8) & 0xff, pid & 0xff]));
        } else if (pktType === 3) {
          // PUBLISH -> fan-out to subscribed clients
          const tLen = body.readUInt16BE(0);
          const topic = body.subarray(2, 2 + tLen).toString('utf8');
          const payload = body.subarray(2 + tLen);
          seenPayloads.push({ topic, size: payload.length, raw: Buffer.from(payload) });

          const outRem = Buffer.concat([encodeMqttStr(topic), payload]);
          const outPkt = Buffer.concat([Buffer.from([0x30]), encodeVarInt(outRem.length), outRem]);
          for (const target of clients) {
            if (target.subs.has(topic) && !target.sock.destroyed) {
              target.sock.write(outPkt);
            }
          }
        } else if (pktType === 12) {
          // PINGREQ -> PINGRESP (unless simulating half-open silent connection)
          if (!silentConnNums || !silentConnNums.has(connNum)) {
            sock.write(Buffer.from([0xd0, 0x00]));
          }
        }
      }
    });

    sock.on('close', () => clients.delete(client));
    sock.on('error', () => clients.delete(client));
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        seenPayloads,
        getConnectionCount: () => totalConnections,
        close: () => new Promise((r) => {
          for (const c of clients) c.sock.destroy();
          server.close(() => r());
        }),
      });
    });
  });
}

test('Zero-config E2EE Cloud TLS Relay pairs, syncs, streams to VLC proxy, and copies with blind broker encryption', async () => {
  const broker = await startMockMqttBroker();
  const dirHost = tmpDir('sv-cloud-host-');
  const dlHost = path.join(dirHost, 'downloads');
  fs.mkdirSync(dlHost, { recursive: true });
  const dirClient = tmpDir('sv-cloud-client-');
  const dlClient = path.join(dirClient, 'downloads');
  fs.mkdirSync(dlClient, { recursive: true });

  const mediaBytes = crypto.randomBytes(600 * 1024); // 600 KB (exercises multi-chunk 96 KB framing!)
  const expectedHash = sha256(mediaBytes);
  fs.writeFileSync(path.join(dlHost, 'Dune.Part.Two.2024.1080p.mkv'), mediaBytes);

  const mockBrokers = [{ id: 'mock', host: '127.0.0.1', port: broker.port }];
  const plainConnect = ({ host, port }) => net.connect({ host, port });

  const mockArchive = { getAll: () => [], findMatchForDiskItem: () => null };
  const hostScanner = new FolderScanner(dlHost, () => ({ torrents: [] }), () => mockArchive);
  const host = new MeshManager({
    dataDir: dirHost,
    downloadDir: dlHost,
    getClient: () => null,
    getFolderScanner: () => hostScanner,
    preferredPort: 0,
    disableDiscovery: true,
    disableStun: true,
  });
  const client = new MeshManager({
    dataDir: dirClient,
    downloadDir: dlClient,
    getClient: () => null,
    getFolderScanner: () => null,
    preferredPort: 0,
    disableDiscovery: true,
    disableStun: true,
  });

  // Replace disabled cloudRelay instances with mock-broker-backed MeshCloudRelay
  host.cloudRelay = new MeshCloudRelay({
    identityStore: host.identityStore,
    peerServer: host.peerServer,
    brokers: mockBrokers,
    disabled: false,
    connectFn: plainConnect,
  });
  client.cloudRelay = new MeshCloudRelay({
    identityStore: client.identityStore,
    peerServer: client.peerServer,
    brokers: mockBrokers,
    disabled: false,
    connectFn: plainConnect,
  });

  let proxyApiServer = null;
  try {
    await host.start();
    // Stop host's LAN TCP listener so ALL traffic (pairing, catalog, stream, copy) MUST use Cloud E2EE Relay!
    await host.peerServer.stop();
    await client.start();
    assert.equal(deriveCloudTopicHash('pair', 'abc').length, 24);

    // Wait for both devices to connect to the mock broker
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(host.cloudRelay.isConnected(), true);
    assert.equal(client.cloudRelay.isConnected(), true);

    const app = express();
    app.get('/api/mesh/proxy/:sessionId/:filename', (req, res) => {
      client.streamProxy.handleProxyMediaRequest(req, res);
    });
    proxyApiServer = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const apiPort = proxyApiServer.address().port;
    client.getLocalApiPort = () => apiPort;
    client.streamProxy.getLocalApiPort = () => apiPort;

    // Host opens QR modal; simulate unreachable LAN IP so pairing MUST traverse Cloud E2EE Relay!
    const session = host.createPairingSession();
    const uri = new URL(session.uri.replace('svorrent://', 'http://localhost/'));
    uri.searchParams.set('a', '10.255.255.1:51590'); // Unreachable RFC1918 LAN
    uri.searchParams.delete('u'); // No P2P UDP
    const crossNetUri = `svorrent://pair?${uri.searchParams.toString()}`;

    await new Promise((r) => setTimeout(r, 150));

    // Pair purely over Cloud E2EE Relay
    const pairedHost = await client.pairWithCode(crossNetUri);
    assert.equal(pairedHost.deviceId, host.identityStore.state.deviceId);

    const status = await client.getStatus();
    const peerView = status.peers.find((p) => p.deviceId === pairedHost.deviceId);
    assert.equal(peerView.online, true);
    assert.equal(peerView.transport, 'cloud');
    assert.equal(peerView.items.length, 1);

    // Stream full 600 KB file over Cloud E2EE Relay into local VLC proxy
    const item = peerView.items[0];
    const stream = await client.startStream({
      deviceId: pairedHost.deviceId,
      itemId: item.itemId,
      quality: 'original',
      launchPlayer: false,
    });
    assert.equal(stream.transport, 'cloud');

    const vlcRes = await fetch(stream.localUrl);
    assert.equal(vlcRes.status, 200);
    const vlcBody = Buffer.from(await vlcRes.arrayBuffer());
    assert.equal(vlcBody.length, mediaBytes.length);
    assert.equal(sha256(vlcBody), expectedHash);

    // Verify broker remained 100% blind (never saw plaintext movie title or unencrypted metadata)
    for (const pkt of broker.seenPayloads) {
      assert.equal(pkt.raw.toString('latin1').includes('Dune.Part.Two'), false);
    }

    // Also verify resumable local file copy over Cloud E2EE Relay
    const tx = await client.startCopy({ deviceId: pairedHost.deviceId, itemId: item.itemId });
    for (let i = 0; i < 60; i++) {
      const cur = client.transfers.listTransfers().find((t) => t.transferId === tx.transferId);
      if (cur?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 80));
    }
    const copied = fs.readFileSync(path.join(dlClient, 'Dune.Part.Two.2024.1080p.mkv'));
    assert.equal(sha256(copied), expectedHash);
  } finally {
    if (proxyApiServer) await new Promise((r) => proxyApiServer.close(() => r()));
    await client.stop();
    await host.stop();
    await broker.close();
    fs.rmSync(dirHost, { recursive: true, force: true });
    fs.rmSync(dirClient, { recursive: true, force: true });
  }
});

test('MeshCloudRelay PINGRESP watchdog tears down half-open silent socket and reconnects cleanly', async () => {
  const broker = await startMockMqttBroker({ silentConnNums: new Set([1]) });
  const secret = 'b'.repeat(64);
  const plainConnect = ({ host, port }) => net.connect({ host, port });
  const mockBrokers = [{ id: 'mock', host: '127.0.0.1', port: broker.port }];

  const mkStore = (deviceId) => ({
    state: { deviceId },
    getMeshSecret: () => secret,
    getPeers: () => [],
    resolvePeerSecret: () => secret,
  });

  const host = new MeshCloudRelay({
    identityStore: mkStore('host_watchdog_01'),
    brokers: mockBrokers,
    connectFn: plainConnect,
    pingIntervalMs: 120,
    pongTimeoutMs: 80,
    watchdogIntervalMs: 40,
    maxIdleMs: 5000,
    peerServer: {
      handleVirtualRequest: async () => ({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({ ok: true })),
      }),
    },
  });
  const client = new MeshCloudRelay({
    identityStore: mkStore('client_watchdog_02'),
    brokers: mockBrokers,
    connectFn: plainConnect,
    pingIntervalMs: 120,
    pongTimeoutMs: 80,
    watchdogIntervalMs: 40,
    maxIdleMs: 5000,
  });

  try {
    host.start();
    client.start();
    const deadline = Date.now() + 3000;
    while (broker.getConnectionCount() < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(broker.getConnectionCount() >= 3, `Expected watchdog reconnect, got ${broker.getConnectionCount()} connections`);
    await host._waitForAnyBroker(2000);
    await client._waitForAnyBroker(2000);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(host.isConnected(), true);
    assert.equal(client.isConnected(), true);

    const res = await client.requestPeer({
      targetDeviceId: 'host_watchdog_01',
      secret,
      path: '/mesh/ping',
      timeoutMs: 3000,
    });
    assert.equal(res.status, 200);
  } finally {
    client.stop();
    host.stop();
    await broker.close();
  }
});

test('AP-isolated LAN UDP beacons do not poison cached Cloud E2EE route or fake Nearby Wi-Fi', async () => {
  const broker = await startMockMqttBroker();
  const dirHost = tmpDir('sv-ap-host-');
  const dirClient = tmpDir('sv-ap-client-');
  const mockBrokers = [{ id: 'mock', host: '127.0.0.1', port: broker.port }];
  const plainConnect = ({ host, port }) => net.connect({ host, port });

  const host = new MeshManager({
    dataDir: dirHost,
    downloadDir: dirHost,
    getClient: () => null,
    getFolderScanner: () => null,
    preferredPort: 0,
    disableDiscovery: true,
    disableStun: true,
  });
  const client = new MeshManager({
    dataDir: dirClient,
    downloadDir: dirClient,
    getClient: () => null,
    getFolderScanner: () => null,
    preferredPort: 0,
    disableDiscovery: true,
    disableStun: true,
  });

  host.cloudRelay = new MeshCloudRelay({
    identityStore: host.identityStore,
    peerServer: host.peerServer,
    brokers: mockBrokers,
    disabled: false,
    connectFn: plainConnect,
  });
  client.cloudRelay = new MeshCloudRelay({
    identityStore: client.identityStore,
    peerServer: client.peerServer,
    brokers: mockBrokers,
    disabled: false,
    connectFn: plainConnect,
  });

  try {
    await host.start();
    await host.peerServer.stop();
    await client.start();
    await new Promise((r) => setTimeout(r, 200));

    const session = host.createPairingSession();
    const uri = new URL(session.uri.replace('svorrent://', 'http://localhost/'));
    uri.searchParams.set('a', '127.0.0.1:1'); // Immediately refused TCP simulating blocked LAN
    uri.searchParams.delete('u');
    await new Promise((r) => setTimeout(r, 150));

    const paired = await client.pairWithCode(`svorrent://pair?${uri.searchParams.toString()}`);
    // Simulate Campus Wi-Fi UDP discovery beacon still arriving from a TCP-blocked LAN address
    const blockedAddr = '127.0.0.1:1';
    client.discovery.getNearbyPeer = (id) => (
      id === paired.deviceId ? { deviceId: id, address: blockedAddr, transport: 'lan' } : null
    );
    client.discovery.getNearbyPeers = () => [{ deviceId: paired.deviceId, address: blockedAddr, transport: 'lan' }];

    // First forced route resolution discovers LAN TCP is blocked and falls back to Cloud E2EE
    const route1 = await client.meshClient.resolveBestRoute(paired.deviceId, { forceRefresh: true });
    assert.equal(route1.transport, 'cloud');
    assert.equal(client.meshClient.isLanAddressBlocked(paired.deviceId, blockedAddr), true);

    // Second resolution MUST return the cached Cloud route immediately (not re-probe dead LAN!)
    const t0 = Date.now();
    const route2 = await client.meshClient.resolveBestRoute(paired.deviceId, { forceRefresh: false });
    assert.equal(route2.transport, 'cloud');
    assert.ok(Date.now() - t0 < 100, 'Expected cached Cloud route without re-probing blocked LAN');

    // Status MUST report verified Cloud E2EE instead of faking Nearby Wi-Fi 2 ms
    const status = await client.getStatus();
    const peerView = status.peers.find((p) => p.deviceId === paired.deviceId);
    assert.equal(peerView.online, true);
    assert.equal(peerView.transport, 'cloud');
  } finally {
    await client.stop();
    await host.stop();
    await broker.close();
    fs.rmSync(dirHost, { recursive: true, force: true });
    fs.rmSync(dirClient, { recursive: true, force: true });
  }
});
