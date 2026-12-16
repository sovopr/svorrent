import http from 'node:http';
import https from 'node:https';
import {
  randomHex,
  meshHash,
  isSafeMeshId,
  encryptEnvelope,
  decryptEnvelope,
  parseSafeEndpoint,
} from './mesh-crypto.js';

const MAX_RELAY_FRAME_BYTES = 4 * 1024 * 1024; // 4 MB encrypted chunk cap
const POLL_HOLD_MS = 20_000;
const PRESENCE_TTL_MS = 45_000;

function readRawBody(req, maxBytes = MAX_RELAY_FRAME_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        reject(new Error('Relay frame exceeds max size'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Packs { metaJson, binaryBody } into one binary buffer before AES-256-GCM encryption
function packClearEnvelope(meta, bodyBuf) {
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
  const body = bodyBuf ? (Buffer.isBuffer(bodyBuf) ? bodyBuf : Buffer.from(bodyBuf)) : Buffer.alloc(0);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(metaBuf.length, 0);
  return Buffer.concat([header, metaBuf, body]);
}

function unpackClearEnvelope(clearBuf) {
  if (!Buffer.isBuffer(clearBuf) || clearBuf.length < 4) {
    throw new Error('Malformed relay envelope');
  }
  const metaLen = clearBuf.readUInt32BE(0);
  if (4 + metaLen > clearBuf.length) {
    throw new Error('Truncated relay envelope metadata');
  }
  const meta = JSON.parse(clearBuf.subarray(4, 4 + metaLen).toString('utf8'));
  const body = clearBuf.subarray(4 + metaLen);
  return { meta, body };
}

// ---------------------------------------------------------------------------
// Blind E2EE Relay Server (zero knowledge of meshSecret, filenames, or media)
// Can be self-hosted anywhere (`node backend/scripts/mesh-relay-server.js`)
// ---------------------------------------------------------------------------
export class MeshRelayServer {
  constructor({ port = 51595, host = '0.0.0.0', onFrameObserved = null } = {}) {
    this.preferredPort = port;
    this.host = host;
    this.onFrameObserved = onFrameObserved;
    this.server = null;
    this.port = 0;
    // deviceId -> { meshHash, lastSeenAt, queue: [], waiter: { res, timer } | null }
    this.devices = new Map();
    this._cleanupTimer = null;
  }

  async start() {
    if (this.server) return this.port;
    this.server = http.createServer((req, res) => {
      this._handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err?.message || 'Relay error' }));
        } else {
          res.destroy();
        }
      });
    });

    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.preferredPort, this.host, () => {
        const addr = this.server.address();
        this.port = typeof addr === 'object' && addr ? addr.port : this.preferredPort;
        resolve();
      });
    });

    this._cleanupTimer = setInterval(() => this._pruneStale(), 15_000);
    this._cleanupTimer.unref?.();
    return this.port;
  }

  stop() {
    if (this._cleanupTimer) {
      clearInterval(this._cleanupTimer);
      this._cleanupTimer = null;
    }
    for (const dev of this.devices.values()) {
      if (dev.waiter) {
        clearTimeout(dev.waiter.timer);
        try {
          dev.waiter.res.writeHead(204);
          dev.waiter.res.end();
        } catch {}
        dev.waiter = null;
      }
    }
    this.devices.clear();
    if (!this.server) return Promise.resolve();
    const srv = this.server;
    this.server = null;
    this.port = 0;
    return new Promise((resolve) => srv.close(() => resolve()));
  }

  _ensureDevice(deviceId, mHash) {
    let dev = this.devices.get(deviceId);
    if (!dev) {
      dev = { deviceId, meshHash: mHash || '', lastSeenAt: Date.now(), queue: [], waiter: null };
      this.devices.set(deviceId, dev);
    } else {
      dev.lastSeenAt = Date.now();
      if (mHash) dev.meshHash = mHash;
    }
    return dev;
  }

  _pruneStale() {
    const now = Date.now();
    for (const [id, dev] of this.devices) {
      if (!dev.waiter && now - dev.lastSeenAt > PRESENCE_TTL_MS && dev.queue.length === 0) {
        this.devices.delete(id);
      }
    }
  }

  _deliverFrame(res, frame) {
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(frame.payload.length),
      'X-Relay-From': frame.from,
      'X-Relay-To': frame.to,
      'X-Relay-Req-Id': frame.reqId,
      'X-Relay-Kind': frame.kind,
      'Cache-Control': 'no-store',
    });
    res.end(frame.payload);
  }

  async _handleRequest(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    const urlObj = new URL(req.url || '/', 'http://localhost');
    const pathname = urlObj.pathname;

    if (method === 'GET' && pathname === '/relay/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, connectedDevices: this.devices.size }));
      return;
    }

    // List online device IDs belonging to the caller's opaque meshHash
    if (method === 'GET' && pathname === '/relay/presence') {
      const mHash = String(urlObj.searchParams.get('meshHash') || '').trim();
      const now = Date.now();
      const online = [];
      for (const dev of this.devices.values()) {
        if (mHash && dev.meshHash === mHash && (dev.waiter || now - dev.lastSeenAt <= PRESENCE_TTL_MS)) {
          online.push({ deviceId: dev.deviceId, lastSeenAt: dev.lastSeenAt });
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, online }));
      return;
    }

    // Long-poll inbox for encrypted frames addressed to `deviceId`
    if (method === 'GET' && pathname === '/relay/poll') {
      const deviceId = String(urlObj.searchParams.get('deviceId') || '').trim();
      const mHash = String(urlObj.searchParams.get('meshHash') || '').trim();
      if (!isSafeMeshId(deviceId)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid deviceId' }));
        return;
      }

      const dev = this._ensureDevice(deviceId, mHash);
      if (dev.queue.length > 0) {
        const nextFrame = dev.queue.shift();
        this._deliverFrame(res, nextFrame);
        return;
      }

      // Close any superseded poller cleanly
      if (dev.waiter) {
        clearTimeout(dev.waiter.timer);
        try {
          dev.waiter.res.writeHead(204);
          dev.waiter.res.end();
        } catch {}
        dev.waiter = null;
      }

      const timer = setTimeout(() => {
        if (dev.waiter && dev.waiter.res === res) {
          dev.waiter = null;
          if (!res.headersSent) {
            res.writeHead(204);
            res.end();
          }
        }
      }, POLL_HOLD_MS);
      timer.unref?.();

      dev.waiter = { res, timer };
      req.on('close', () => {
        if (dev.waiter && dev.waiter.res === res) {
          clearTimeout(dev.waiter.timer);
          dev.waiter = null;
        }
      });
      return;
    }

    // Forward an opaque AES-256-GCM encrypted frame from `from` -> `to`
    if (method === 'POST' && pathname === '/relay/frame') {
      const from = String(req.headers['x-relay-from'] || '').trim();
      const to = String(req.headers['x-relay-to'] || '').trim();
      const reqId = String(req.headers['x-relay-req-id'] || '').trim();
      const kind = String(req.headers['x-relay-kind'] || 'req').trim();
      const mHash = String(req.headers['x-relay-mesh-hash'] || '').trim();

      if (!isSafeMeshId(from) || !isSafeMeshId(to) || !isSafeMeshId(reqId)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid relay routing headers' }));
        return;
      }

      const payload = await readRawBody(req);
      this._ensureDevice(from, mHash);
      const target = this.devices.get(to);

      this.onFrameObserved?.({ from, to, reqId, kind, payload });

      if (!target) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Target device is offline on relay' }));
        return;
      }

      const frame = { from, to, reqId, kind, payload, receivedAt: Date.now() };
      if (target.waiter) {
        const waiter = target.waiter;
        target.waiter = null;
        clearTimeout(waiter.timer);
        this._deliverFrame(waiter.res, frame);
      } else {
        target.queue.push(frame);
        if (target.queue.length > 64) target.queue.shift();
      }

      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unknown relay endpoint' }));
  }
}

// ---------------------------------------------------------------------------
// E2EE Relay Client (runs inside each Svorrent device when relayUrl is set)
// ---------------------------------------------------------------------------
function relayHttpCall(safeEp, { method, path: reqPath, headers = {}, body = null, timeoutMs = 25000, signal = null }) {
  return new Promise((resolve, reject) => {
    const transport = safeEp.protocol === 'https:' ? https : http;
    const reqHeaders = { ...headers };
    if (body) reqHeaders['content-length'] = String(body.length);

    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(arg);
    };

    const req = transport.request({
      protocol: safeEp.protocol,
      hostname: safeEp.hostname,
      port: safeEp.port,
      path: reqPath,
      method,
      headers: reqHeaders,
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => finish(resolve, {
        status: res.statusCode || 0,
        headers: res.headers || {},
        body: Buffer.concat(chunks),
      }));
      res.on('error', (err) => finish(reject, err));
    });

    const onAbort = () => req.destroy(new Error('Relay request aborted'));
    if (signal) {
      if (signal.aborted) return finish(reject, new Error('Relay request aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req.on('timeout', () => req.destroy(new Error('Relay timeout')));
    req.on('error', (err) => finish(reject, err));
    if (body) req.write(body);
    req.end();
  });
}

export class MeshRelayClient {
  constructor({ identityStore, peerServer }) {
    this.identityStore = identityStore;
    this.peerServer = peerServer;
    this.running = false;
    this.pollAbort = null;
    this.pendingResponses = new Map(); // reqId -> { resolve, reject, timer, meshSecret, targetDeviceId }
    this.onlineDeviceIds = new Set();
    this.connected = false;
  }

  getRelayEndpoint(overrideUrl) {
    const raw = overrideUrl || this.identityStore.state.relayUrl;
    if (!raw) return null;
    return parseSafeEndpoint(raw);
  }

  start() {
    if (this.running) return;
    if (!this.getRelayEndpoint()) return;
    this.running = true;
    this._pollLoop().catch(() => {});
  }

  restart() {
    this.stop();
    if (this.getRelayEndpoint()) {
      this.start();
    }
  }

  stop() {
    this.running = false;
    this.connected = false;
    this.pollAbort?.abort();
    this.pollAbort = null;
    for (const [reqId, pending] of this.pendingResponses) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Relay client stopped'));
      this.pendingResponses.delete(reqId);
    }
    this.onlineDeviceIds.clear();
  }

  async _pollLoop() {
    while (this.running) {
      const ep = this.getRelayEndpoint();
      if (!ep) {
        this.connected = false;
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }
      const localId = this.identityStore.state.deviceId;
      const mHash = meshHash(this.identityStore.state.meshId);
      this.pollAbort = new AbortController();

      try {
        const res = await relayHttpCall(ep, {
          method: 'GET',
          path: `/relay/poll?deviceId=${encodeURIComponent(localId)}&meshHash=${encodeURIComponent(mHash)}`,
          timeoutMs: POLL_HOLD_MS + 5000,
          signal: this.pollAbort.signal,
        });

        this.connected = res.status === 200 || res.status === 204;

        if (res.status === 200 && res.body.length > 0) {
          const from = String(res.headers['x-relay-from'] || '');
          const to = String(res.headers['x-relay-to'] || '');
          const reqId = String(res.headers['x-relay-req-id'] || '');
          const kind = String(res.headers['x-relay-kind'] || '');
          // Handle concurrently so multiple chunk requests execute in parallel!
          this._handleIncomingFrame({ ep, from, to, reqId, kind, ciphertext: res.body }).catch(() => {});
        }
      } catch {
        this.connected = false;
        if (!this.running) break;
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
  }

  async _handleIncomingFrame({ ep, from, to, reqId, kind, ciphertext }) {
    const localId = this.identityStore.state.deviceId;

    if (kind === 'res') {
      const pending = this.pendingResponses.get(reqId);
      if (!pending) return;
      this.pendingResponses.delete(reqId);
      clearTimeout(pending.timer);
      try {
        const aad = `${from}:${to}:${reqId}:res`;
        const clear = decryptEnvelope(pending.meshSecret, ciphertext, aad);
        const { meta, body } = unpackClearEnvelope(clear);
        pending.resolve({ status: meta.status || 200, headers: meta.headers || {}, body });
      } catch (err) {
        pending.reject(err);
      }
      return;
    }

    if (kind === 'req' && this.peerServer) {
      // Decrypt incoming E2EE request using peer secret (or local meshSecret for pairing)
      const secret = this.identityStore.resolvePeerSecret(from) || this.identityStore.getMeshSecret();
      const aad = `${from}:${localId}:${reqId}:req`;
      let unpacked;
      try {
        const clear = decryptEnvelope(secret, ciphertext, aad);
        unpacked = unpackClearEnvelope(clear);
      } catch {
        return; // Invalid key / tampered frame — silently drop
      }

      const virtualRes = await this.peerServer.handleVirtualRequest({
        method: unpacked.meta.method || 'GET',
        path: unpacked.meta.path || '/',
        headers: unpacked.meta.headers || {},
        body: unpacked.body.length > 0 ? unpacked.body : null,
        remoteAddress: 'relay',
      });

      const respClear = packClearEnvelope({
        status: virtualRes.status,
        headers: virtualRes.headers,
      }, virtualRes.body);
      const respAad = `${localId}:${from}:${reqId}:res`;
      const encryptedResp = encryptEnvelope(secret, respClear, respAad);

      await relayHttpCall(ep, {
        method: 'POST',
        path: '/relay/frame',
        headers: {
          'content-type': 'application/octet-stream',
          'x-relay-from': localId,
          'x-relay-to': from,
          'x-relay-req-id': reqId,
          'x-relay-kind': 'res',
          'x-relay-mesh-hash': meshHash(this.identityStore.state.meshId),
        },
        body: encryptedResp,
        timeoutMs: 20000,
      }).catch(() => {});
    }
  }

  async refreshPresence() {
    const ep = this.getRelayEndpoint();
    if (!ep) return [];
    const mHash = meshHash(this.identityStore.state.meshId);
    try {
      const res = await relayHttpCall(ep, {
        method: 'GET',
        path: `/relay/presence?meshHash=${encodeURIComponent(mHash)}`,
        timeoutMs: 4000,
      });
      if (res.status !== 200) return [];
      const data = JSON.parse(res.body.toString('utf8') || '{}');
      const ids = (data.online || []).map((o) => o.deviceId).filter(Boolean);
      this.onlineDeviceIds = new Set(ids);
      return ids;
    } catch {
      return [];
    }
  }

  async requestPeer({
    targetDeviceId,
    meshSecret,
    method = 'GET',
    path: reqPath = '/mesh/ping',
    headers = {},
    body = null,
    timeoutMs = 15000,
    signal = null,
    overrideRelayUrl = null,
  }) {
    const ep = this.getRelayEndpoint(overrideRelayUrl);
    if (!ep) throw new Error('No relay URL configured');

    if (!this.running) this.start();

    const localId = this.identityStore.state.deviceId;
    const reqId = randomHex(10);
    const clear = packClearEnvelope({ method, path: reqPath, headers }, body);
    const aad = `${localId}:${targetDeviceId}:${reqId}:req`;
    const ciphertext = encryptEnvelope(meshSecret, clear, aad);

    const responsePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingResponses.delete(reqId);
        reject(new Error(`Relay request to peer timed out (${timeoutMs}ms)`));
      }, timeoutMs);
      timer.unref?.();

      const onAbort = () => {
        clearTimeout(timer);
        this.pendingResponses.delete(reqId);
        reject(new Error('Relay request aborted'));
      };
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          return reject(new Error('Relay request aborted'));
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pendingResponses.set(reqId, {
        resolve: (v) => {
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve(v);
        },
        reject: (e) => {
          if (signal) signal.removeEventListener('abort', onAbort);
          reject(e);
        },
        timer,
        meshSecret,
        targetDeviceId,
      });
    });

    const postRes = await relayHttpCall(ep, {
      method: 'POST',
      path: '/relay/frame',
      headers: {
        'content-type': 'application/octet-stream',
        'x-relay-from': localId,
        'x-relay-to': targetDeviceId,
        'x-relay-req-id': reqId,
        'x-relay-kind': 'req',
        'x-relay-mesh-hash': meshHash(this.identityStore.state.meshId),
      },
      body: ciphertext,
      timeoutMs: Math.min(timeoutMs, 10000),
      signal,
    });

    if (postRes.status !== 202) {
      const pending = this.pendingResponses.get(reqId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingResponses.delete(reqId);
      }
      const errJson = JSON.parse(postRes.body.toString('utf8') || '{}');
      throw new Error(errJson.error || `Relay delivery failed (${postRes.status})`);
    }

    return responsePromise;
  }
}
