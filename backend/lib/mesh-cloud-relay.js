import crypto from 'node:crypto';
import os from 'node:os';
import tls from 'node:tls';
import {
  encryptEnvelope,
  decryptEnvelope,
} from './mesh-crypto.js';

const MAGIC = Buffer.from('SVC1', 'ascii');
const KIND_REQ = 0x01;
const KIND_RES = 0x02;
const MAX_SLICE_BYTES = 96 * 1024; // 96 KB per MQTT frame (safe under all broker limits)
const MAX_TOTAL_CHUNKS = 48; // Max ~4.5 MB assembled envelope (fits full 4s HLS segments)
const MAX_ENVELOPE_BODY = 4 * 1024 * 1024; // 4 MB max body per cloud-relayed response

export const DEFAULT_CLOUD_BROKERS = [
  { id: 'hivemq', host: 'broker.hivemq.com', port: 8883 },
  { id: 'emqx', host: 'broker.emqx.io', port: 8883 },
];

export function deriveCloudTopicHash(namespace, secret) {
  return crypto
    .createHash('sha256')
    .update(`sv-cloud-${namespace}:v1:${String(secret || '')}`)
    .digest('hex')
    .slice(0, 24);
}

function packClearEnvelope(meta, bodyBuf) {
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
  const body = bodyBuf ? (Buffer.isBuffer(bodyBuf) ? bodyBuf : Buffer.from(bodyBuf)) : Buffer.alloc(0);
  const hdr = Buffer.alloc(4);
  hdr.writeUInt32BE(metaBuf.length, 0);
  return Buffer.concat([hdr, metaBuf, body]);
}

function unpackClearEnvelope(clearBuf) {
  if (!Buffer.isBuffer(clearBuf) || clearBuf.length < 4) throw new Error('Malformed cloud relay envelope');
  const metaLen = clearBuf.readUInt32BE(0);
  if (metaLen < 0 || 4 + metaLen > clearBuf.length) throw new Error('Truncated cloud relay envelope');
  const meta = JSON.parse(clearBuf.subarray(4, 4 + metaLen).toString('utf8'));
  const body = clearBuf.subarray(4 + metaLen);
  return { meta, body };
}

function encodeMqttVarInt(n) {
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

function encodeMqttStr(str) {
  const b = Buffer.from(str, 'utf8');
  const hdr = Buffer.alloc(2);
  hdr.writeUInt16BE(b.length, 0);
  return Buffer.concat([hdr, b]);
}

function buildMqttConnect(clientId, keepAliveSec = 30) {
  const varHdr = Buffer.from([
    0x00, 0x04, 0x4d, 0x51, 0x54, 0x54, // "MQTT"
    0x04, // Level 4 (MQTT 3.1.1)
    0x02, // CleanSession
    (keepAliveSec >> 8) & 0xff,
    keepAliveSec & 0xff,
  ]);
  const rem = Buffer.concat([varHdr, encodeMqttStr(clientId)]);
  return Buffer.concat([Buffer.from([0x10]), encodeMqttVarInt(rem.length), rem]);
}

function buildMqttSubscribe(packetId, topic) {
  const pid = Buffer.alloc(2);
  pid.writeUInt16BE(packetId & 0xffff, 0);
  const rem = Buffer.concat([pid, encodeMqttStr(topic), Buffer.from([0x00])]);
  return Buffer.concat([Buffer.from([0x82]), encodeMqttVarInt(rem.length), rem]);
}

function buildMqttUnsubscribe(packetId, topic) {
  const pid = Buffer.alloc(2);
  pid.writeUInt16BE(packetId & 0xffff, 0);
  const rem = Buffer.concat([pid, encodeMqttStr(topic)]);
  return Buffer.concat([Buffer.from([0xa2]), encodeMqttVarInt(rem.length), rem]);
}

function buildMqttPublish(topic, payloadBuf) {
  const rem = Buffer.concat([encodeMqttStr(topic), payloadBuf]);
  return Buffer.concat([Buffer.from([0x30]), encodeMqttVarInt(rem.length), rem]);
}

const MQTT_PINGREQ = Buffer.from([0xc0, 0x00]);

export function encodeCloudFrames({ kind, reqIdBuf, fromDeviceId, cipherBuf }) {
  const fromBuf = Buffer.from(String(fromDeviceId || '').slice(0, 64), 'utf8');
  const totalChunks = Math.max(1, Math.ceil(cipherBuf.length / MAX_SLICE_BYTES));
  const frames = [];
  for (let i = 0; i < totalChunks; i++) {
    const slice = cipherBuf.subarray(i * MAX_SLICE_BYTES, (i + 1) * MAX_SLICE_BYTES);
    const frame = Buffer.alloc(18 + fromBuf.length + slice.length);
    MAGIC.copy(frame, 0);
    frame[4] = kind;
    reqIdBuf.copy(frame, 5, 0, 8);
    frame.writeUInt16BE(i, 13);
    frame.writeUInt16BE(totalChunks, 15);
    frame[17] = fromBuf.length;
    fromBuf.copy(frame, 18);
    slice.copy(frame, 18 + fromBuf.length);
    frames.push(frame);
  }
  return frames;
}

export function decodeCloudFrame(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 18) return null;
  if (buf[0] !== 0x53 || buf[1] !== 0x56 || buf[2] !== 0x43 || buf[3] !== 0x31) return null;
  const kind = buf[4];
  const reqIdBuf = buf.subarray(5, 13);
  const reqIdHex = reqIdBuf.toString('hex');
  const chunkIdx = buf.readUInt16BE(13);
  const totalChunks = buf.readUInt16BE(15);
  const fromLen = buf[17];
  if (totalChunks === 0 || totalChunks > MAX_TOTAL_CHUNKS || chunkIdx >= totalChunks) return null;
  if (18 + fromLen > buf.length) return null;
  const fromDeviceId = buf.subarray(18, 18 + fromLen).toString('utf8');
  const payload = buf.subarray(18 + fromLen);
  return { kind, reqIdBuf, reqIdHex, chunkIdx, totalChunks, fromDeviceId, payload };
}

class MqttTlsConnection {
  constructor({
    id,
    host,
    port,
    onMessage,
    onConnect,
    onClose,
    connectFn = null,
    pingIntervalMs = 18_000,
    pongTimeoutMs = 9_000,
    maxIdleMs = 40_000,
    watchdogIntervalMs = 5_000,
  }) {
    this.id = id;
    this.host = host;
    this.port = port;
    this.onMessage = onMessage;
    this.onConnect = onConnect;
    this.onClose = onClose;
    this.connectFn = connectFn;
    this.pingIntervalMs = pingIntervalMs;
    this.pongTimeoutMs = pongTimeoutMs;
    this.maxIdleMs = maxIdleMs;
    this.watchdogIntervalMs = watchdogIntervalMs;

    this.socket = null;
    this.connected = false;
    this.stopped = false;
    this.packetId = 1;
    this.subscriptions = new Set();
    this._rxBuf = Buffer.alloc(0);
    this._pingTimer = null;
    this._watchdogTimer = null;
    this._reconnectTimer = null;
    this._backoffMs = 1500;
    this._connectWaiters = [];
    this.lastRxAt = 0;
    this.awaitingPongSince = 0;
  }

  start() {
    this.stopped = false;
    this._connect();
  }

  stop() {
    this.stopped = true;
    this.connected = false;
    this.awaitingPongSince = 0;
    if (this._pingTimer) { clearInterval(this._pingTimer); this._pingTimer = null; }
    if (this._watchdogTimer) { clearInterval(this._watchdogTimer); this._watchdogTimer = null; }
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    if (this.socket) {
      try { this.socket.destroy(); } catch {}
      this.socket = null;
    }
    this._resolveWaiters(false);
  }

  forceReconnect() {
    if (this.stopped) return;
    this.connected = false;
    this.awaitingPongSince = 0;
    this._backoffMs = 300;
    if (this._pingTimer) { clearInterval(this._pingTimer); this._pingTimer = null; }
    if (this._watchdogTimer) { clearInterval(this._watchdogTimer); this._watchdogTimer = null; }
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    const oldSock = this.socket;
    this.socket = null;
    if (oldSock) {
      try { oldSock.destroy(); } catch {}
    }
    this._reconnectTimer = setTimeout(() => this._connect(), 150);
    this._reconnectTimer.unref?.();
  }

  _writePacket(buf) {
    if (!this.connected || !this.socket || this.socket.destroyed || !this.socket.writable) {
      return false;
    }
    try {
      this.socket.write(buf);
      return true;
    } catch {
      this.forceReconnect();
      return false;
    }
  }

  waitConnected(timeoutMs = 5000) {
    if (this.connected) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._connectWaiters = this._connectWaiters.filter((w) => w !== onDone);
        resolve(false);
      }, timeoutMs);
      timer.unref?.();
      const onDone = (ok) => {
        clearTimeout(timer);
        resolve(ok);
      };
      this._connectWaiters.push(onDone);
    });
  }

  _resolveWaiters(ok) {
    const waiters = this._connectWaiters;
    this._connectWaiters = [];
    for (const fn of waiters) fn(ok);
  }

  subscribe(topic) {
    this.subscriptions.add(topic);
    if (this.connected) {
      this._nextPacketId();
      this._writePacket(buildMqttSubscribe(this.packetId, topic));
    }
  }

  ensureSubscribed(topic) {
    if (this.subscriptions.has(topic)) return false;
    this.subscribe(topic);
    return true;
  }

  unsubscribe(topic) {
    this.subscriptions.delete(topic);
    if (this.connected) {
      this._nextPacketId();
      this._writePacket(buildMqttUnsubscribe(this.packetId, topic));
    }
  }

  publish(topic, payloadBuf) {
    return this._writePacket(buildMqttPublish(topic, payloadBuf));
  }

  _nextPacketId() {
    this.packetId = (this.packetId % 65534) + 1;
    return this.packetId;
  }

  _connect() {
    if (this.stopped) return;
    if (this.socket) {
      try { this.socket.destroy(); } catch {}
      this.socket = null;
    }
    this._rxBuf = Buffer.alloc(0);

    const sock = this.connectFn
      ? this.connectFn({ host: this.host, port: this.port })
      : tls.connect({
          host: this.host,
          port: this.port,
          servername: this.host,
          rejectUnauthorized: true,
          timeout: 8000,
        });

    this.socket = sock;

    const onReady = () => {
      if (this.stopped || this.socket !== sock) return;
      sock.setTimeout(0);
      const clientId = `sv-${crypto.randomBytes(8).toString('hex')}`;
      try {
        sock.write(buildMqttConnect(clientId, 30));
      } catch {}
    };

    sock.on(this.connectFn ? 'connect' : 'secureConnect', onReady);
    sock.on('data', (chunk) => this._onData(sock, chunk));
    sock.on('timeout', () => {
      try { sock.destroy(); } catch {}
    });
    sock.on('error', () => {
      // Handled by close
    });
    sock.on('close', () => {
      if (this.socket !== sock) return;
      const wasConnected = this.connected;
      this.connected = false;
      this.awaitingPongSince = 0;
      this.socket = null;
      if (this._pingTimer) { clearInterval(this._pingTimer); this._pingTimer = null; }
      if (this._watchdogTimer) { clearInterval(this._watchdogTimer); this._watchdogTimer = null; }
      if (wasConnected) this.onClose?.(this);
      if (!this.stopped) {
        const delay = this._backoffMs;
        this._backoffMs = Math.min(20_000, Math.round(this._backoffMs * 1.7));
        this._reconnectTimer = setTimeout(() => this._connect(), delay);
        this._reconnectTimer.unref?.();
      }
    });
  }

  _onData(sock, chunk) {
    if (this.socket !== sock) return;
    this.lastRxAt = Date.now();
    this.awaitingPongSince = 0;
    this._rxBuf = Buffer.concat([this._rxBuf, chunk]);

    while (this._rxBuf.length >= 2) {
      let mult = 1;
      let remLen = 0;
      let idx = 1;
      let complete = false;
      while (idx < this._rxBuf.length && idx <= 5) {
        const b = this._rxBuf[idx++];
        remLen += (b & 127) * mult;
        if ((b & 128) === 0) {
          complete = true;
          break;
        }
        mult *= 128;
      }
      if (!complete) break;
      if (remLen > 512 * 1024) {
        // Oversized unexpected packet -> reset connection
        try { sock.destroy(); } catch {}
        return;
      }
      if (this._rxBuf.length < idx + remLen) break;

      const hdrByte = this._rxBuf[0];
      const pktType = hdrByte >> 4;
      const body = this._rxBuf.subarray(idx, idx + remLen);
      this._rxBuf = this._rxBuf.subarray(idx + remLen);

      if (pktType === 2) {
        // CONNACK
        if (body.length >= 2 && body[1] === 0) {
          this.connected = true;
          this.lastRxAt = Date.now();
          this.awaitingPongSince = 0;
          this._backoffMs = 1500;
          for (const topic of this.subscriptions) {
            this._nextPacketId();
            if (!this._writePacket(buildMqttSubscribe(this.packetId, topic))) return;
          }
          if (this._pingTimer) clearInterval(this._pingTimer);
          this._pingTimer = setInterval(() => {
            if (!this.connected || !this.socket || this.socket.destroyed) return;
            if (!this.awaitingPongSince) this.awaitingPongSince = Date.now();
            this._writePacket(MQTT_PINGREQ);
          }, this.pingIntervalMs);
          this._pingTimer.unref?.();
          if (this._watchdogTimer) clearInterval(this._watchdogTimer);
          this._watchdogTimer = setInterval(() => {
            if (!this.connected) return;
            const now = Date.now();
            const pongTimedOut = this.awaitingPongSince > 0 && (now - this.awaitingPongSince) >= this.pongTimeoutMs;
            const idleTimedOut = this.lastRxAt > 0 && (now - this.lastRxAt) >= this.maxIdleMs;
            if (pongTimedOut || idleTimedOut) {
              this.forceReconnect();
            }
          }, this.watchdogIntervalMs);
          this._watchdogTimer.unref?.();
          this._resolveWaiters(true);
          this.onConnect?.(this);
        } else {
          try { sock.destroy(); } catch {}
          return;
        }
      } else if (pktType === 13) {
        // PINGRESP (already cleared awaitingPongSince & updated lastRxAt on data receipt)
      } else if (pktType === 3) {
        // PUBLISH
        if (body.length >= 2) {
          const topicLen = body.readUInt16BE(0);
          const qos = (hdrByte >> 1) & 0x03;
          const payloadOff = 2 + topicLen + (qos > 0 ? 2 : 0);
          if (payloadOff <= body.length) {
            const topic = body.subarray(2, 2 + topicLen).toString('utf8');
            const payload = Buffer.from(body.subarray(payloadOff));
            this.onMessage?.(this, topic, payload);
          }
        }
      }
    }
  }
}

/**
 * Zero-config outbound TLS Blind E2EE Cloud Relay (MQTT 3.1.1 over TLS 1.3).
 * Connects outbound to redundant public TLS brokers so pairing, catalog sync,
 * resume sync, and VLC streaming work across ANY network combination
 * (5G Symmetric CGNAT, Campus/Enterprise Wi-Fi, macOS/Windows Firewall ON)
 * with zero account, zero port forwarding, and end-to-end AES-256-GCM encryption.
 */
export class MeshCloudRelay {
  constructor({
    identityStore,
    peerServer = null,
    brokers = DEFAULT_CLOUD_BROKERS,
    disabled = false,
    connectFn = null,
    pingIntervalMs = 18_000,
    pongTimeoutMs = 9_000,
    maxIdleMs = 40_000,
    watchdogIntervalMs = 5_000,
    disableNetworkMonitor = false,
  }) {
    this.identityStore = identityStore;
    this.peerServer = peerServer;
    this.brokers = brokers;
    this.disabled = disabled;
    this.connectFn = connectFn;
    this.pingIntervalMs = pingIntervalMs;
    this.pongTimeoutMs = pongTimeoutMs;
    this.maxIdleMs = maxIdleMs;
    this.watchdogIntervalMs = watchdogIntervalMs;
    this.disableNetworkMonitor = disableNetworkMonitor || Boolean(connectFn);

    this.connections = [];
    this.started = false;
    this._activeMeshTopics = new Set();
    this._lastSubscribeAt = 0;
    this._networkTimer = null;
    this._lastNetFingerprint = '';
    this._lastNetTickAt = 0;
    // Active ephemeral pairing listeners: pairToken -> { topic, secret, timer }
    this._pairingListeners = new Map();
    // Pending outgoing RPC calls: reqIdHex -> { secret, resolve, reject, timer, chunks, totalChunks, received }
    this._pendingCalls = new Map();
    // Incoming multi-chunk request assembly: reqIdHex -> { totalChunks, chunks, received, timer }
    this._incomingReqs = new Map();
  }

  _computeNetFingerprint() {
    try {
      const ifaces = os.networkInterfaces();
      const addrs = [];
      for (const list of Object.values(ifaces || {})) {
        if (!Array.isArray(list)) continue;
        for (const info of list) {
          if (info && !info.internal && info.family === 'IPv4' && info.address && !info.address.startsWith('169.254.')) {
            addrs.push(info.address);
          }
        }
      }
      addrs.sort();
      return addrs.join(',');
    } catch {
      return '';
    }
  }

  start() {
    if (this.disabled || this.started) return;
    this.started = true;

    this.connections = this.brokers.map((b) => new MqttTlsConnection({
      id: b.id,
      host: b.host,
      port: b.port,
      connectFn: this.connectFn,
      pingIntervalMs: this.pingIntervalMs,
      pongTimeoutMs: this.pongTimeoutMs,
      maxIdleMs: this.maxIdleMs,
      watchdogIntervalMs: this.watchdogIntervalMs,
      onMessage: (conn, topic, payload) => this._onMessage(conn, topic, payload),
      onConnect: () => {},
      onClose: () => {},
    }));

    this.refreshSubscriptions();
    for (const conn of this.connections) conn.start();

    if (!this.disableNetworkMonitor) {
      this._lastNetFingerprint = this._computeNetFingerprint();
      this._lastNetTickAt = Date.now();
      this._networkTimer = setInterval(() => {
        const now = Date.now();
        const fp = this._computeNetFingerprint();
        const slept = this._lastNetTickAt > 0 && (now - this._lastNetTickAt) > 15_000;
        const netChanged = fp !== this._lastNetFingerprint;
        this._lastNetTickAt = now;
        this._lastNetFingerprint = fp;
        if (slept || (netChanged && fp.length > 0)) {
          this.forceReconnectAll();
        }
      }, 5000);
      this._networkTimer.unref?.();
    }
  }

  stop() {
    this.started = false;
    if (this._networkTimer) { clearInterval(this._networkTimer); this._networkTimer = null; }
    for (const p of this._pairingListeners.values()) clearTimeout(p.timer);
    this._pairingListeners.clear();
    for (const c of this._pendingCalls.values()) {
      clearTimeout(c.timer);
      c.reject(new Error('Cloud relay stopped'));
    }
    this._pendingCalls.clear();
    for (const r of this._incomingReqs.values()) clearTimeout(r.timer);
    this._incomingReqs.clear();
    for (const conn of this.connections) conn.stop();
    this.connections = [];
    this._activeMeshTopics.clear();
  }

  forceReconnectAll() {
    if (!this.started) return;
    for (const conn of this.connections) conn.forceReconnect();
  }

  reconnectStaleOrAll(maxIdleMs = 10_000) {
    if (!this.started) return;
    const now = Date.now();
    const stale = this.connections.filter(
      (c) => !c.connected || c.awaitingPongSince > 0 || (now - c.lastRxAt) >= maxIdleMs
    );
    const targets = stale.length > 0 ? stale : this.connections;
    for (const conn of targets) conn.forceReconnect();
  }

  isConnected() {
    return this.connections.some((c) => c.connected);
  }

  getConnectedBrokers() {
    return this.connections.filter((c) => c.connected).map((c) => c.id);
  }

  refreshSubscriptions() {
    if (this.disabled) return;
    const localId = this.identityStore.state.deviceId;
    const secrets = new Set();
    const localSecret = this.identityStore.getMeshSecret();
    if (localSecret && localSecret.length >= 32) secrets.add(localSecret);
    for (const p of this.identityStore.getPeers()) {
      if (p.meshSecret && p.meshSecret.length >= 32) secrets.add(p.meshSecret);
    }

    const desired = new Set();
    for (const secret of secrets) {
      const mHash = deriveCloudTopicHash('mesh', secret);
      desired.add(`sv1/m/${mHash}/${localId}/req`);
      desired.add(`sv1/m/${mHash}/${localId}/res`);
    }

    for (const oldTopic of this._activeMeshTopics) {
      if (!desired.has(oldTopic)) {
        for (const conn of this.connections) conn.unsubscribe(oldTopic);
      }
    }
    let addedAny = false;
    for (const t of desired) {
      if (!this._activeMeshTopics.has(t)) addedAny = true;
      for (const conn of this.connections) {
        if (conn.ensureSubscribed(t)) addedAny = true;
      }
    }
    if (addedAny) this._lastSubscribeAt = Date.now();
    this._activeMeshTopics = desired;
  }

  // Host subscribes to one-time pairing topic while QR modal is open (5 min TTL)
  startPairingListener(pairToken, meshSecret, ttlMs = 5 * 60 * 1000) {
    if (this.disabled) return;
    if (!this.started) this.start();

    const pHash = deriveCloudTopicHash('pair', pairToken);
    const reqTopic = `sv1/p/${pHash}/req`;
    const existing = this._pairingListeners.get(pairToken);
    if (existing) clearTimeout(existing.timer);

    for (const conn of this.connections) conn.subscribe(reqTopic);
    const timer = setTimeout(() => {
      for (const conn of this.connections) conn.unsubscribe(reqTopic);
      this._pairingListeners.delete(pairToken);
    }, ttlMs);
    timer.unref?.();

    this._pairingListeners.set(pairToken, { topic: reqTopic, pHash, secret: meshSecret, timer });
  }

  async _waitForAnyBroker(timeoutMs = 4500) {
    if (!this.started) this.start();
    const already = this.connections.find((c) => c.connected);
    if (already) return already;
    const settled = await Promise.race([
      Promise.any(
        this.connections.map((c) => c.waitConnected(timeoutMs).then((ok) => {
          if (!ok) throw new Error('broker not ready');
          return c;
        }))
      ).catch(() => null),
      new Promise((r) => setTimeout(() => r(null), timeoutMs)),
    ]);
    return settled;
  }

  // Pairing over cloud relay (uses ephemeral pairToken topic before mesh membership is established)
  async pairOverCloud({
    pairToken,
    secret,
    bodyBuf,
    timeoutMs = 9000,
  }) {
    if (this.disabled) throw new Error('Cloud relay disabled');
    const primary = await this._waitForAnyBroker(Math.min(timeoutMs, 4500));
    if (!primary) throw new Error('Cloud relay brokers unreachable');

    const pHash = deriveCloudTopicHash('pair', pairToken);
    const reqIdBuf = crypto.randomBytes(8);
    const reqIdHex = reqIdBuf.toString('hex');
    const reqTopic = `sv1/p/${pHash}/req`;
    const resTopic = `sv1/p/${pHash}/res/${reqIdHex}`;

    // Subscribe to reply topic on ALL connected brokers before publishing!
    for (const conn of this.connections) conn.subscribe(resTopic);
    await new Promise((r) => setTimeout(r, 220));

    try {
      return await this._sendAndAwait({
        reqIdBuf,
        reqIdHex,
        secret,
        reqTopic,
        method: 'POST',
        path: '/mesh/pair/accept',
        headers: { 'content-type': 'application/json' },
        body: bodyBuf,
        timeoutMs,
      });
    } finally {
      for (const conn of this.connections) conn.unsubscribe(resTopic);
    }
  }

  // Authenticated peer request over cloud relay (catalog, ping, probe, media ranges, HLS, cast)
  async requestPeer({
    targetDeviceId,
    secret,
    method = 'GET',
    path: reqPath = '/mesh/ping',
    headers = {},
    body = null,
    timeoutMs = 15000,
    signal = null,
  }) {
    if (this.disabled) throw new Error('Cloud relay disabled');
    const primary = await this._waitForAnyBroker(Math.min(timeoutMs, 4500));
    if (!primary) throw new Error('Cloud relay brokers unreachable');

    this.refreshSubscriptions();
    const sinceSub = Date.now() - this._lastSubscribeAt;
    if (sinceSub < 320) {
      await new Promise((r) => setTimeout(r, 320 - sinceSub));
    }
    const mHash = deriveCloudTopicHash('mesh', secret);
    const reqTopic = `sv1/m/${mHash}/${targetDeviceId}/req`;
    const reqIdBuf = crypto.randomBytes(8);
    const reqIdHex = reqIdBuf.toString('hex');

    return this._sendAndAwait({
      reqIdBuf,
      reqIdHex,
      secret,
      reqTopic,
      method,
      path: reqPath,
      headers,
      body,
      timeoutMs,
      signal,
    });
  }

  _sendAndAwait({ reqIdBuf, reqIdHex, secret, reqTopic, method, path: reqPath, headers, body, timeoutMs, signal = null }) {
    const localId = this.identityStore.state.deviceId;
    const clear = packClearEnvelope({ method, path: reqPath, headers }, body);
    const cipherBuf = encryptEnvelope(secret, clear, `svc-req:${reqIdHex}`);
    const frames = encodeCloudFrames({
      kind: KIND_REQ,
      reqIdBuf,
      fromDeviceId: localId,
      cipherBuf,
    });

    const connectedBrokers = this.connections
      .filter((c) => c.connected)
      .sort((a, b) => (b.lastRxAt || 0) - (a.lastRxAt || 0));
    if (connectedBrokers.length === 0) {
      return Promise.reject(new Error('No cloud relay broker connected'));
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let fallbackTimer = null;

      const cleanup = () => {
        const entry = this._pendingCalls.get(reqIdHex);
        if (entry) {
          clearTimeout(entry.timer);
          this._pendingCalls.delete(reqIdHex);
        }
        if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }
        if (signal) signal.removeEventListener('abort', onAbort);
      };

      const finish = (fn, val) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(val);
      };

      const onAbort = () => finish(reject, new Error('Cloud relay request aborted'));
      if (signal) {
        if (signal.aborted) return finish(reject, new Error('Cloud relay request aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        finish(reject, new Error(`Cloud relay request timed out (${timeoutMs}ms)`));
      }, timeoutMs);
      timer.unref?.();

      this._pendingCalls.set(reqIdHex, {
        secret,
        totalChunks: 0,
        chunks: null,
        received: 0,
        timer,
        resolve: (v) => finish(resolve, v),
        reject: (e) => finish(reject, e),
      });

      const publishAll = (broker) => {
        let allOk = true;
        for (const f of frames) {
          if (!broker.publish(reqTopic, f)) {
            allOk = false;
            break;
          }
        }
        return allOk;
      };

      // Publish on freshest primary broker first; if write fails, fail over immediately with zero delay
      const primary = connectedBrokers[0];
      const primaryOk = publishAll(primary);
      let backupSent = false;
      if (!primaryOk && connectedBrokers.length > 1) {
        backupSent = true;
        publishAll(connectedBrokers[1]);
      }

      // If primary write succeeded and we have a backup broker, fail over cleanly if no response arrives
      if (!backupSent && connectedBrokers.length > 1) {
        const failoverDelay = Math.min(frames.length === 1 ? 1400 : 2400, Math.floor(timeoutMs / 2));
        fallbackTimer = setTimeout(() => {
          if (settled) return;
          const entry = this._pendingCalls.get(reqIdHex);
          if (entry && entry.received === 0) {
            publishAll(connectedBrokers[1]);
          }
        }, failoverDelay);
        fallbackTimer.unref?.();
      }
    });
  }

  _onMessage(conn, topic, payload) {
    const frame = decodeCloudFrame(payload);
    if (!frame) return;

    if (frame.kind === KIND_RES) {
      this._handleResFrame(frame);
      return;
    }

    if (frame.kind === KIND_REQ && this.peerServer) {
      this._handleReqFrame(conn, topic, frame);
    }
  }

  _handleResFrame(frame) {
    const call = this._pendingCalls.get(frame.reqIdHex);
    if (!call) return;

    if (call.totalChunks === 0) {
      call.totalChunks = frame.totalChunks;
      call.chunks = new Array(frame.totalChunks);
    }
    if (frame.totalChunks !== call.totalChunks) return;
    if (!call.chunks[frame.chunkIdx]) {
      call.chunks[frame.chunkIdx] = frame.payload;
      call.received++;
    }

    if (call.received === call.totalChunks) {
      try {
        const assembled = Buffer.concat(call.chunks);
        const clear = decryptEnvelope(call.secret, assembled, `svc-res:${frame.reqIdHex}`);
        const { meta, body } = unpackClearEnvelope(clear);
        call.resolve({ status: meta.status || 200, headers: meta.headers || {}, body });
      } catch (err) {
        call.reject(err);
      }
    }
  }

  _resolveSecretForTopic(topic, fromDeviceId) {
    if (topic.startsWith('sv1/p/')) {
      for (const entry of this._pairingListeners.values()) {
        if (entry.topic === topic) {
          return { secret: entry.secret, replyTopicForReq: (reqIdHex) => `sv1/p/${entry.pHash}/res/${reqIdHex}` };
        }
      }
      return null;
    }
    if (topic.startsWith('sv1/m/')) {
      const parts = topic.split('/');
      const mHash = parts[2] || '';
      const peerSecret = this.identityStore.resolvePeerSecret(fromDeviceId);
      if (peerSecret && deriveCloudTopicHash('mesh', peerSecret) === mHash) {
        return { secret: peerSecret, replyTopicForReq: () => `sv1/m/${mHash}/${fromDeviceId}/res` };
      }
      const localSecret = this.identityStore.getMeshSecret();
      if (localSecret && deriveCloudTopicHash('mesh', localSecret) === mHash) {
        return { secret: localSecret, replyTopicForReq: () => `sv1/m/${mHash}/${fromDeviceId}/res` };
      }
    }
    return null;
  }

  _handleReqFrame(conn, topic, frame) {
    const resolved = this._resolveSecretForTopic(topic, frame.fromDeviceId);
    if (!resolved) return;

    const key = `${conn.id}:${frame.reqIdHex}`;
    let entry = this._incomingReqs.get(key);
    if (!entry) {
      const timer = setTimeout(() => this._incomingReqs.delete(key), 15_000);
      timer.unref?.();
      entry = { totalChunks: frame.totalChunks, chunks: new Array(frame.totalChunks), received: 0, timer };
      this._incomingReqs.set(key, entry);
    }
    if (!entry.chunks[frame.chunkIdx]) {
      entry.chunks[frame.chunkIdx] = frame.payload;
      entry.received++;
    }
    if (entry.received < entry.totalChunks) return;

    clearTimeout(entry.timer);
    this._incomingReqs.delete(key);
    const assembled = Buffer.concat(entry.chunks);
    this._executeIncomingRequest(conn, resolved, frame, assembled).catch(() => {});
  }

  async _executeIncomingRequest(conn, resolved, frame, assembledCipher) {
    let unpacked;
    try {
      const clear = decryptEnvelope(resolved.secret, assembledCipher, `svc-req:${frame.reqIdHex}`);
      unpacked = unpackClearEnvelope(clear);
    } catch {
      return;
    }

    const virtualRes = await this.peerServer.handleVirtualRequest({
      method: unpacked.meta.method || 'GET',
      path: unpacked.meta.path || '/',
      headers: unpacked.meta.headers || {},
      body: unpacked.body.length > 0 ? unpacked.body : null,
      remoteAddress: 'cloud',
    });

    const bodyToSend = virtualRes.body.length > MAX_ENVELOPE_BODY
      ? virtualRes.body.subarray(0, MAX_ENVELOPE_BODY)
      : virtualRes.body;

    const respClear = packClearEnvelope({
      status: virtualRes.status,
      headers: virtualRes.headers,
    }, bodyToSend);
    const respCipher = encryptEnvelope(resolved.secret, respClear, `svc-res:${frame.reqIdHex}`);
    const outFrames = encodeCloudFrames({
      kind: KIND_RES,
      reqIdBuf: frame.reqIdBuf,
      fromDeviceId: this.identityStore.state.deviceId,
      cipherBuf: respCipher,
    });

    const replyTopic = resolved.replyTopicForReq(frame.reqIdHex);
    for (const f of outFrames) {
      conn.publish(replyTopic, f);
    }

    // If pairing just succeeded, refresh mesh topic subscriptions so subsequent catalog/stream requests arrive immediately!
    if (unpacked.meta.path === '/mesh/pair/accept' && virtualRes.status >= 200 && virtualRes.status < 300) {
      this.refreshSubscriptions();
    }
  }
}
