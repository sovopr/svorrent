import crypto from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import {
  randomHex,
  encryptEnvelope,
  decryptEnvelope,
  parseSafeEndpoint,
} from './mesh-crypto.js';
import {
  buildStunBindingRequest,
  parseStunBindingResponse,
} from './mesh-stun.js';

const MAGIC = Buffer.from('SVU1', 'ascii');
const PKT_PUNCH = 0x01;
const PKT_PUNCH_ACK = 0x02;
const PKT_REQ_FRAG = 0x10;
const PKT_RES_FRAG = 0x12;
const PKT_RES_NACK = 0x13;
const PKT_RES_ACK = 0x14;

const FRAG_PAYLOAD_SIZE = 1100; // Strictly below 1280B IPv6/5G/LTE MTU
const BEP15_PROTOCOL_ID = 0x41727101980n;
const MAX_UDP_ENVELOPE_BYTES = 1024 * 1024; // 1 MB max per RUDP request/response

const DEFAULT_STUN_SERVERS = [
  { host: 'stun.l.google.com', port: 19302 },
  { host: 'stun.cloudflare.com', port: 3478 },
];

const DEFAULT_RENDEZVOUS_TRACKERS = [
  { host: 'tracker.opentrackr.org', port: 1337 },
  { host: 'open.stealth.si', port: 80 },
  { host: 'tracker.torrent.eu.org', port: 451 },
  { host: 'exodus.desync.com', port: 6969 },
];

export function deriveTag8(secret) {
  return crypto.createHash('sha256').update(`svu-tag:v1:${String(secret || '')}`).digest().subarray(0, 8);
}

export function deriveRendezvousHash(namespace, secret) {
  return crypto.createHash('sha256').update(`svorrent-${namespace}:v1:${String(secret || '')}`).digest().subarray(0, 20);
}

function packClearEnvelope(meta, bodyBuf) {
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
  const body = bodyBuf ? (Buffer.isBuffer(bodyBuf) ? bodyBuf : Buffer.from(bodyBuf)) : Buffer.alloc(0);
  const hdr = Buffer.alloc(4);
  hdr.writeUInt32BE(metaBuf.length, 0);
  return Buffer.concat([hdr, metaBuf, body]);
}

function unpackClearEnvelope(clearBuf) {
  if (!Buffer.isBuffer(clearBuf) || clearBuf.length < 4) throw new Error('Malformed RUDP envelope');
  const metaLen = clearBuf.readUInt32BE(0);
  if (4 + metaLen > clearBuf.length) throw new Error('Truncated RUDP envelope');
  const meta = JSON.parse(clearBuf.subarray(4, 4 + metaLen).toString('utf8'));
  const body = clearBuf.subarray(4 + metaLen);
  return { meta, body };
}

function buildPunchPacket(type, tag8, nonce8, deviceId) {
  const idBuf = Buffer.from(String(deviceId || '').slice(0, 64), 'utf8');
  const pkt = Buffer.alloc(22 + idBuf.length);
  MAGIC.copy(pkt, 0);
  pkt[4] = type;
  tag8.copy(pkt, 5, 0, 8);
  nonce8.copy(pkt, 13, 0, 8);
  pkt[21] = idBuf.length;
  idBuf.copy(pkt, 22);
  return pkt;
}

function parsePunchPacket(msg) {
  if (msg.length < 22) return null;
  const tag8 = msg.subarray(5, 13);
  const nonce8 = msg.subarray(13, 21);
  const idLen = msg[21];
  if (22 + idLen > msg.length) return null;
  const deviceId = msg.subarray(22, 22 + idLen).toString('utf8');
  return { tag8, nonce8, deviceId };
}

/**
 * Direct P2P UDP Hole-Punching + Reliable AES-256-GCM Fragmented Transport (Svorrent-RUDP).
 * Enables zero-config, zero-server pairing and media streaming across different Wi-Fi networks
 * and 5G <-> Wi-Fi using STUN external mapping + BEP-15 UDP tracker rendezvous.
 */
export class MeshP2pUdp {
  constructor({
    identityStore,
    peerServer = null,
    preferredPort = 51594,
    bindHost = '0.0.0.0',
    disablePublicRendezvous = false,
    stunServers = DEFAULT_STUN_SERVERS,
    rendezvousTrackers = DEFAULT_RENDEZVOUS_TRACKERS,
    simulateDropRate = 0, // For deterministic packet-loss tests
  }) {
    this.identityStore = identityStore;
    this.peerServer = peerServer;
    this.preferredPort = preferredPort;
    this.bindHost = bindHost;
    this.disablePublicRendezvous = disablePublicRendezvous;
    this.stunServers = stunServers;
    this.rendezvousTrackers = rendezvousTrackers;
    this.simulateDropRate = simulateDropRate;

    this.socket = null;
    this.localPort = 0;
    this.publicEndpoint = null; // { ip, port, updatedAt }

    // Live punched UDP peers: deviceId -> { ip, port, address, rttMs, lastSeenAt }
    this.punchedPeers = new Map();
    // Active ephemeral pairing tokens awaiting cross-network punch: pairToken -> { secret, expiresAt, timer }
    this.activePairingPunches = new Map();

    // Pending STUN / BEP-15 transactions keyed by txId hex
    this.pendingStun = new Map();
    this.pendingBep15 = new Map();
    // Pending PUNCH acks: nonceHex -> { resolve, sentAt, timer }
    this.pendingPunches = new Map();

    // Incoming multi-fragment request reassembly (server side): reqIdHex -> { totalFrags, frags, tag8, rinfo, timer }
    this.incomingReqs = new Map();
    // Outgoing response cache for selective NACK retransmission (server side): reqIdHex -> { frags: Buffer[], rinfo, timer }
    this.sentResponses = new Map();
    // Pending client requests awaiting response fragments: reqIdHex -> { resolve, reject, secret, rinfo, totalFrags, frags, receivedCount, nackTimer, timeoutTimer }
    this.pendingCalls = new Map();

    this._dnsCache = new Map();
    this._keepaliveTimer = null;
    this._rendezvousTimer = null;
    this._peerId = Buffer.from(`-SV1012-${randomHex(6)}`.slice(0, 20), 'ascii');
    this.started = false;
  }

  async start() {
    if (this.started) return this.localPort;
    const sock = dgram.createSocket('udp4');
    this.socket = sock;

    sock.on('error', (err) => {
      if (err?.code !== 'EADDRINUSE') {
        console.warn('[mesh-p2p-udp] socket error:', err.message);
      }
    });
    sock.on('message', (msg, rinfo) => {
      this._onMessage(msg, rinfo);
    });

    const tryBind = (p) => new Promise((resolve, reject) => {
      const onErr = (err) => reject(err);
      sock.once('error', onErr);
      sock.bind(p, this.bindHost, () => {
        sock.off('error', onErr);
        resolve(sock.address().port);
      });
    });

    let bound = 0;
    if (this.preferredPort > 0) {
      for (let p = this.preferredPort; p < this.preferredPort + 8; p++) {
        try {
          bound = await tryBind(p);
          break;
        } catch (err) {
          if (err?.code !== 'EADDRINUSE') throw err;
        }
      }
    }
    if (!bound) {
      bound = await tryBind(0);
    }

    this.localPort = bound;
    this.started = true;

    if (!this.disablePublicRendezvous) {
      // Discover STUN endpoint immediately on startup so QR codes already have our public UDP address
      this.refreshStun().then(() => this.announceMeshRendezvous()).catch(() => {});

      // Keep NAT pinhole open & refresh STUN every 22s
      this._keepaliveTimer = setInterval(() => {
        this.refreshStun().catch(() => {});
        this._keepPunchedPeersAlive();
      }, 22_000);
      this._keepaliveTimer.unref?.();

      // Refresh BEP-15 mesh rendezvous every 30s whenever we have paired peers
      this._rendezvousTimer = setInterval(() => {
        if (this.identityStore.getPeers().length > 0) {
          this.announceMeshRendezvous().catch(() => {});
        }
      }, 30_000);
      this._rendezvousTimer.unref?.();
    }

    return this.localPort;
  }

  stop() {
    this.started = false;
    if (this._keepaliveTimer) { clearInterval(this._keepaliveTimer); this._keepaliveTimer = null; }
    if (this._rendezvousTimer) { clearInterval(this._rendezvousTimer); this._rendezvousTimer = null; }
    for (const p of this.activePairingPunches.values()) clearInterval(p.timer);
    this.activePairingPunches.clear();
    for (const c of this.pendingCalls.values()) {
      clearInterval(c.nackTimer);
      clearTimeout(c.timeoutTimer);
      c.reject(new Error('P2P UDP stopped'));
    }
    this.pendingCalls.clear();
    for (const s of this.sentResponses.values()) clearTimeout(s.timer);
    this.sentResponses.clear();
    for (const r of this.incomingReqs.values()) clearTimeout(r.timer);
    this.incomingReqs.clear();
    if (this.socket) {
      try { this.socket.close(); } catch {}
      this.socket = null;
    }
    this.localPort = 0;
  }

  getPublicAddressString() {
    if (!this.publicEndpoint) return '';
    return `${this.publicEndpoint.ip}:${this.publicEndpoint.port}`;
  }

  getPunchedPeer(deviceId) {
    const entry = this.punchedPeers.get(deviceId);
    if (!entry) return null;
    if (Date.now() - entry.lastSeenAt > 75_000) return null;
    return entry;
  }

  registerDirectPeerEndpoint(deviceId, address) {
    const ep = parseSafeEndpoint(address);
    if (!ep) return;
    this.punchedPeers.set(deviceId, {
      ip: ep.hostname,
      port: ep.port,
      address: ep.address,
      rttMs: 10,
      lastSeenAt: Date.now(),
    });
  }

  _sendRaw(buf, port, ip) {
    if (!this.socket || !ip || !port) return;
    if (this.simulateDropRate > 0 && buf.length > 25 && buf[4] === PKT_RES_FRAG && Math.random() < this.simulateDropRate) {
      return; // Intentional simulated packet loss for tests
    }
    try {
      this.socket.send(buf, port, ip, () => {});
    } catch {}
  }

  async _resolveHost(host) {
    const cached = this._dnsCache.get(host);
    if (cached && Date.now() - cached.ts < 10 * 60 * 1000) return cached.ip;
    const { address } = await dns.lookup(host, { family: 4 });
    this._dnsCache.set(host, { ip: address, ts: Date.now() });
    return address;
  }

  async refreshStun() {
    if (!this.socket || this.disablePublicRendezvous) return this.publicEndpoint;
    for (const srv of this.stunServers) {
      try {
        const ip = await this._resolveHost(srv.host);
        const { packet, txId } = buildStunBindingRequest();
        const txKey = txId.toString('hex');
        const mapped = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            this.pendingStun.delete(txKey);
            reject(new Error('STUN timeout'));
          }, 1800);
          timer.unref?.();
          this.pendingStun.set(txKey, {
            txId,
            resolve: (v) => { clearTimeout(timer); resolve(v); },
          });
          this._sendRaw(packet, srv.port, ip);
        });
        if (mapped) {
          this.publicEndpoint = { ip: mapped.ip, port: mapped.port, updatedAt: Date.now() };
          return this.publicEndpoint;
        }
      } catch {}
    }
    return this.publicEndpoint;
  }

  // Announce a 20-byte rendezvous hash to public BEP-15 UDP trackers on THIS exact UDP socket
  // so NAT port mappings stay identical and peers immediately discover each other's public IP:port.
  async announceRendezvousHash(infoHashBuf, { timeoutMs = 2200 } = {}) {
    if (!this.socket || this.disablePublicRendezvous) return [];
    const announcePort = this.publicEndpoint?.port || this.localPort;
    if (!announcePort) return [];

    const announceOne = async (tracker) => {
      try {
        const ip = await this._resolveHost(tracker.host);
        // Step 1: BEP-15 connect
        const tx1 = crypto.randomBytes(4).readUInt32BE(0);
        const connReq = Buffer.alloc(16);
        connReq.writeBigUInt64BE(BEP15_PROTOCOL_ID, 0);
        connReq.writeUInt32BE(0, 8);
        connReq.writeUInt32BE(tx1, 12);

        const connResp = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            this.pendingBep15.delete(tx1);
            reject(new Error('tracker connect timeout'));
          }, timeoutMs);
          timer.unref?.();
          this.pendingBep15.set(tx1, { resolve: (m) => { clearTimeout(timer); resolve(m); } });
          this._sendRaw(connReq, tracker.port, ip);
        });
        if (connResp.length < 16 || connResp.readUInt32BE(0) !== 0) return [];
        const connId = connResp.readBigUInt64BE(8);

        // Step 2: BEP-15 announce
        const tx2 = crypto.randomBytes(4).readUInt32BE(0);
        const ann = Buffer.alloc(98);
        ann.writeBigUInt64BE(connId, 0);
        ann.writeUInt32BE(1, 8);
        ann.writeUInt32BE(tx2, 12);
        infoHashBuf.copy(ann, 16, 0, 20);
        this._peerId.copy(ann, 36, 0, 20);
        ann.writeBigUInt64BE(0n, 56);
        ann.writeBigUInt64BE(0n, 64);
        ann.writeBigUInt64BE(0n, 72);
        ann.writeUInt32BE(2, 80); // started
        ann.writeUInt32BE(0, 84); // sender IP
        ann.writeUInt32BE(crypto.randomBytes(4).readUInt32BE(0), 88);
        ann.writeInt32BE(20, 92);
        ann.writeUInt16BE(announcePort, 96);

        const annResp = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            this.pendingBep15.delete(tx2);
            reject(new Error('tracker announce timeout'));
          }, timeoutMs);
          timer.unref?.();
          this.pendingBep15.set(tx2, { resolve: (m) => { clearTimeout(timer); resolve(m); } });
          this._sendRaw(ann, tracker.port, ip);
        });
        if (annResp.length < 20 || annResp.readUInt32BE(0) !== 1) return [];
        const peers = [];
        for (let off = 20; off + 6 <= annResp.length; off += 6) {
          const pIp = `${annResp[off]}.${annResp[off + 1]}.${annResp[off + 2]}.${annResp[off + 3]}`;
          const pPort = annResp.readUInt16BE(off + 4);
          if (pPort > 0 && !(this.publicEndpoint && pIp === this.publicEndpoint.ip && pPort === this.publicEndpoint.port)) {
            peers.push({ ip: pIp, port: pPort });
          }
        }
        return peers;
      } catch {
        return [];
      }
    };

    const settled = await Promise.all(this.rendezvousTrackers.map(announceOne));
    const unique = new Map();
    for (const list of settled) {
      for (const p of list) unique.set(`${p.ip}:${p.port}`, p);
    }
    return Array.from(unique.values());
  }

  // Host starts announcing ephemeral pairing token so a phone on 5G can punch directly to Mac!
  startPairingRendezvous(pairToken, meshSecret, ttlMs = 5 * 60 * 1000) {
    if (this.disablePublicRendezvous || !this.started) return;
    const existing = this.activePairingPunches.get(pairToken);
    if (existing) clearInterval(existing.timer);

    const hash = deriveRendezvousHash('pair', pairToken);
    const expiresAt = Date.now() + ttlMs;
    const tag8 = deriveTag8(meshSecret);
    const localId = this.identityStore.state.deviceId;

    const tick = async () => {
      if (Date.now() > expiresAt || !this.started) {
        const entry = this.activePairingPunches.get(pairToken);
        if (entry) clearInterval(entry.timer);
        this.activePairingPunches.delete(pairToken);
        return;
      }
      if (!this.publicEndpoint) await this.refreshStun().catch(() => {});
      const peers = await this.announceRendezvousHash(hash);
      for (const p of peers) {
        // Punch exact port plus tiny sequential delta (+1..+6) for carrier CGNAT port shifts
        this._punchWithSpray(p.ip, p.port, tag8, localId);
      }
    };

    const timer = setInterval(() => { tick().catch(() => {}); }, 2500);
    timer.unref?.();
    this.activePairingPunches.set(pairToken, { secret: meshSecret, expiresAt, timer });
    tick().catch(() => {});
  }

  async announceMeshRendezvous() {
    if (this.disablePublicRendezvous || !this.started) return [];
    const secret = this.identityStore.getMeshSecret();
    if (!secret) return [];
    const hash = deriveRendezvousHash('mesh-p2p', secret);
    const tag8 = deriveTag8(secret);
    const localId = this.identityStore.state.deviceId;
    const peers = await this.announceRendezvousHash(hash);
    for (const p of peers) {
      this._punchWithSpray(p.ip, p.port, tag8, localId);
    }
    return peers;
  }

  _punchWithSpray(ip, port, tag8, localId) {
    const nonce8 = crypto.randomBytes(8);
    const pkt = buildPunchPacket(PKT_PUNCH, tag8, nonce8, localId);
    this._sendRaw(pkt, port, ip);
    // Light ±2/+4 port spray handles sequential CGNAT port increment without flooding
    for (const delta of [1, 2, 3, 4, -1]) {
      const targetPort = port + delta;
      if (targetPort >= 1024 && targetPort <= 65535) {
        this._sendRaw(pkt, targetPort, ip);
      }
    }
  }

  _keepPunchedPeersAlive() {
    const secret = this.identityStore.getMeshSecret();
    if (!secret) return;
    const tag8 = deriveTag8(secret);
    const localId = this.identityStore.state.deviceId;
    const now = Date.now();
    for (const [devId, entry] of this.punchedPeers) {
      if (now - entry.lastSeenAt > 90_000) {
        this.punchedPeers.delete(devId);
        continue;
      }
      const pkt = buildPunchPacket(PKT_PUNCH, tag8, crypto.randomBytes(8), localId);
      this._sendRaw(pkt, entry.port, entry.ip);
    }
  }

  // Actively punch a hole to a specific peer (using known address, QR public UDP endpoint, or BEP-15 rendezvous)
  async punchToPeer({
    targetDeviceId = '',
    secret,
    directEndpoints = [],
    rendezvousHash = null,
    timeoutMs = 7000,
  }) {
    if (!this.started) await this.start();
    if (!this.disablePublicRendezvous && !this.publicEndpoint) {
      await this.refreshStun().catch(() => {});
    }

    const tag8 = deriveTag8(secret);
    const localId = this.identityStore.state.deviceId;
    const targets = new Map();
    for (const raw of directEndpoints) {
      const ep = parseSafeEndpoint(raw);
      if (ep) targets.set(ep.address, { ip: ep.hostname, port: ep.port });
    }
    if (targetDeviceId) {
      const existing = this.getPunchedPeer(targetDeviceId);
      if (existing) targets.set(existing.address, { ip: existing.ip, port: existing.port });
    }

    const deadline = Date.now() + timeoutMs;
    let lastTrackerAt = 0;

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        clearInterval(interval);
        clearTimeout(overall);
        for (const k of createdNonces) this.pendingPunches.delete(k);
        fn(val);
      };

      const createdNonces = [];
      const overall = setTimeout(() => {
        done(reject, new Error('Direct P2P UDP hole-punching timed out'));
      }, timeoutMs);
      overall.unref?.();

      let trackerInFlight = false;
      const fireRound = async () => {
        if (settled || Date.now() > deadline) return;
        if (rendezvousHash && !this.disablePublicRendezvous && !trackerInFlight && (Date.now() - lastTrackerAt > 1800 || targets.size === 0)) {
          trackerInFlight = true;
          lastTrackerAt = Date.now();
          this.announceRendezvousHash(rendezvousHash, { timeoutMs: 1800 })
            .then((discovered) => {
              for (const p of discovered) targets.set(`${p.ip}:${p.port}`, p);
            })
            .catch(() => {})
            .finally(() => { trackerInFlight = false; });
        }
        if (settled) return;

        for (const t of targets.values()) {
          const nonce8 = crypto.randomBytes(8);
          const nKey = nonce8.toString('hex');
          createdNonces.push(nKey);
          const sentAt = Date.now();
          this.pendingPunches.set(nKey, {
            sentAt,
            targetDeviceId,
            resolve: (ack) => {
              done(resolve, ack);
            },
          });
          const pkt = buildPunchPacket(PKT_PUNCH, tag8, nonce8, localId);
          this._sendRaw(pkt, t.port, t.ip);
        }
      };

      const interval = setInterval(() => { fireRound().catch(() => {}); }, 350);
      interval.unref?.();
      fireRound().catch(() => {});
    });
  }

  // Send an encrypted reliable request over the punched UDP tunnel (supports multi-fragment responses + selective NACK!)
  async requestPeer({
    targetDeviceId = '',
    secret,
    endpoint = null,
    method = 'GET',
    path: reqPath = '/mesh/ping',
    headers = {},
    body = null,
    timeoutMs = 15000,
    signal = null,
  }) {
    if (!this.started) await this.start();

    let target = endpoint
      ? (typeof endpoint === 'string' ? parseSafeEndpoint(endpoint) : endpoint)
      : null;
    if (target && target.hostname) {
      target = { ip: target.hostname, port: target.port };
    }
    if (!target && targetDeviceId) {
      const punched = this.getPunchedPeer(targetDeviceId);
      if (punched) target = { ip: punched.ip, port: punched.port };
    }
    if (!target) {
      const punched = await this.punchToPeer({
        targetDeviceId,
        secret,
        rendezvousHash: deriveRendezvousHash('mesh-p2p', secret),
        timeoutMs: Math.min(timeoutMs, 6000),
      });
      target = { ip: punched.ip, port: punched.port };
    }

    const reqIdBuf = crypto.randomBytes(8);
    const reqIdHex = reqIdBuf.toString('hex');
    const tag8 = deriveTag8(secret);
    const clear = packClearEnvelope({ method, path: reqPath, headers }, body);
    const cipher = encryptEnvelope(secret, clear, `svu-req:${reqIdHex}`);

    const totalFrags = Math.max(1, Math.ceil(cipher.length / FRAG_PAYLOAD_SIZE));
    const reqPackets = [];
    for (let i = 0; i < totalFrags; i++) {
      const slice = cipher.subarray(i * FRAG_PAYLOAD_SIZE, (i + 1) * FRAG_PAYLOAD_SIZE);
      const pkt = Buffer.alloc(25 + slice.length);
      MAGIC.copy(pkt, 0);
      pkt[4] = PKT_REQ_FRAG;
      reqIdBuf.copy(pkt, 5, 0, 8);
      pkt.writeUInt16BE(i, 13);
      pkt.writeUInt16BE(totalFrags, 15);
      tag8.copy(pkt, 17, 0, 8);
      slice.copy(pkt, 25);
      reqPackets.push(pkt);
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        const entry = this.pendingCalls.get(reqIdHex);
        if (entry) {
          clearInterval(entry.nackTimer);
          clearTimeout(entry.timeoutTimer);
          this.pendingCalls.delete(reqIdHex);
        }
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      const finish = (fn, val) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(val);
      };

      const onAbort = () => finish(reject, new Error('P2P UDP request aborted'));
      if (signal) {
        if (signal.aborted) return finish(reject, new Error('P2P UDP request aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const timeoutTimer = setTimeout(() => {
        finish(reject, new Error(`P2P UDP request timed out (${timeoutMs}ms)`));
      }, timeoutMs);
      timeoutTimer.unref?.();

      const callState = {
        reqIdBuf,
        secret,
        target,
        totalFrags: 0,
        frags: null,
        receivedCount: 0,
        lastPacketAt: Date.now(),
        reqRetries: 0,
        resolve: (v) => finish(resolve, v),
        reject: (e) => finish(reject, e),
        timeoutTimer,
        nackTimer: null,
      };

      // Selective-repeat NACK + initial request retry loop
      callState.nackTimer = setInterval(() => {
        if (settled) return;
        const idleMs = Date.now() - callState.lastPacketAt;

        if (callState.totalFrags === 0) {
          // No response fragment received yet -> re-send request every 600ms
          if (idleMs >= 550 && callState.reqRetries < 6) {
            callState.reqRetries++;
            callState.lastPacketAt = Date.now();
            for (const p of reqPackets) this._sendRaw(p, target.port, target.ip);
          }
          return;
        }

        // Response started arriving -> request any missing fragments selectively
        if (idleMs >= 90 && callState.receivedCount < callState.totalFrags) {
          const missing = [];
          for (let i = 0; i < callState.totalFrags && missing.length < 240; i++) {
            if (!callState.frags[i]) missing.push(i);
          }
          if (missing.length > 0) {
            const nack = Buffer.alloc(15 + missing.length * 4);
            MAGIC.copy(nack, 0);
            nack[4] = PKT_RES_NACK;
            reqIdBuf.copy(nack, 5, 0, 8);
            nack.writeUInt16BE(missing.length, 13);
            for (let k = 0; k < missing.length; k++) {
              nack.writeUInt32BE(missing[k], 15 + k * 4);
            }
            this._sendRaw(nack, target.port, target.ip);
            callState.lastPacketAt = Date.now();
          }
        }
      }, 100);
      callState.nackTimer.unref?.();

      this.pendingCalls.set(reqIdHex, callState);
      for (const p of reqPackets) this._sendRaw(p, target.port, target.ip);
    });
  }

  _onMessage(msg, rinfo) {
    if (!msg || msg.length < 5) return;

    // 1. Svorrent-RUDP packet (`SVU1`)
    if (msg[0] === 0x53 && msg[1] === 0x56 && msg[2] === 0x55 && msg[3] === 0x31) {
      const type = msg[4];
      if (type === PKT_PUNCH) return this._handlePunch(msg, rinfo);
      if (type === PKT_PUNCH_ACK) return this._handlePunchAck(msg, rinfo);
      if (type === PKT_REQ_FRAG) return this._handleReqFrag(msg, rinfo);
      if (type === PKT_RES_FRAG) return this._handleResFrag(msg, rinfo);
      if (type === PKT_RES_NACK) return this._handleResNack(msg, rinfo);
      if (type === PKT_RES_ACK) return this._handleResAck(msg);
      return;
    }

    // 2. STUN Binding Success response (magic cookie 0x2112a442 at offset 4)
    if (msg.length >= 20 && msg.readUInt32BE(4) === 0x2112a442) {
      const txKey = msg.subarray(8, 20).toString('hex');
      const stun = this.pendingStun.get(txKey);
      if (stun) {
        const parsed = parseStunBindingResponse(msg, stun.txId);
        if (parsed) {
          this.pendingStun.delete(txKey);
          stun.resolve(parsed);
        }
      }
      return;
    }

    // 3. BEP-15 UDP tracker connect/announce response
    if (msg.length >= 16) {
      const action = msg.readUInt32BE(0);
      if (action === 0 || action === 1) {
        const txId = msg.readUInt32BE(4);
        const bep = this.pendingBep15.get(txId);
        if (bep) {
          this.pendingBep15.delete(txId);
          bep.resolve(msg);
        }
      }
    }
  }

  _secretMatchesTag(tag8) {
    const localSecret = this.identityStore.getMeshSecret();
    if (localSecret && deriveTag8(localSecret).equals(tag8)) return localSecret;
    for (const p of this.identityStore.getPeers()) {
      if (p.meshSecret && deriveTag8(p.meshSecret).equals(tag8)) return p.meshSecret;
    }
    for (const sess of this.activePairingPunches.values()) {
      if (sess.secret && deriveTag8(sess.secret).equals(tag8)) return sess.secret;
    }
    return null;
  }

  _handlePunch(msg, rinfo) {
    const parsed = parsePunchPacket(msg);
    if (!parsed) return;
    if (!this._secretMatchesTag(parsed.tag8)) return;

    const ip = String(rinfo.address).replace(/^::ffff:/, '');
    const port = rinfo.port;
    if (parsed.deviceId && parsed.deviceId !== this.identityStore.state.deviceId) {
      this.punchedPeers.set(parsed.deviceId, {
        ip,
        port,
        address: `${ip}:${port}`,
        rttMs: this.punchedPeers.get(parsed.deviceId)?.rttMs || 25,
        lastSeenAt: Date.now(),
      });
    }

    const ack = buildPunchPacket(PKT_PUNCH_ACK, parsed.tag8, parsed.nonce8, this.identityStore.state.deviceId);
    this._sendRaw(ack, port, ip);
  }

  _handlePunchAck(msg, rinfo) {
    const parsed = parsePunchPacket(msg);
    if (!parsed) return;
    const ip = String(rinfo.address).replace(/^::ffff:/, '');
    const port = rinfo.port;
    const nKey = parsed.nonce8.toString('hex');
    const pending = this.pendingPunches.get(nKey);
    const rttMs = pending ? Math.max(1, Date.now() - pending.sentAt) : 25;

    const entry = {
      deviceId: parsed.deviceId,
      ip,
      port,
      address: `${ip}:${port}`,
      rttMs,
      lastSeenAt: Date.now(),
    };
    if (parsed.deviceId && parsed.deviceId !== this.identityStore.state.deviceId) {
      this.punchedPeers.set(parsed.deviceId, entry);
    }
    if (pending) {
      this.pendingPunches.delete(nKey);
      pending.resolve(entry);
    }
  }

  _handleReqFrag(msg, rinfo) {
    if (msg.length < 25 || !this.peerServer) return;
    const reqIdBuf = msg.subarray(5, 13);
    const reqIdHex = reqIdBuf.toString('hex');
    const fragIdx = msg.readUInt16BE(13);
    const totalFrags = msg.readUInt16BE(15);
    const tag8 = msg.subarray(17, 25);
    const payload = msg.subarray(25);

    if (totalFrags === 0 || totalFrags > 1000 || fragIdx >= totalFrags) return;
    const secret = this._secretMatchesTag(tag8);
    if (!secret) return;

    // Duplicate request while response is still cached -> resend response fragments
    const alreadySent = this.sentResponses.get(reqIdHex);
    if (alreadySent) {
      this._sendPacedFragments(alreadySent.frags, rinfo.port, rinfo.address);
      return;
    }

    let entry = this.incomingReqs.get(reqIdHex);
    if (!entry) {
      const timer = setTimeout(() => this.incomingReqs.delete(reqIdHex), 15_000);
      timer.unref?.();
      entry = { totalFrags, frags: new Array(totalFrags), received: 0, secret, rinfo, timer };
      this.incomingReqs.set(reqIdHex, entry);
    }
    if (!entry.frags[fragIdx]) {
      entry.frags[fragIdx] = Buffer.from(payload);
      entry.received++;
    }
    if (entry.received < entry.totalFrags) return;

    clearTimeout(entry.timer);
    this.incomingReqs.delete(reqIdHex);
    const assembledCipher = Buffer.concat(entry.frags);
    this._executeIncomingRequest(reqIdBuf, reqIdHex, entry.secret, assembledCipher, rinfo).catch(() => {});
  }

  async _executeIncomingRequest(reqIdBuf, reqIdHex, secret, cipherBuf, rinfo) {
    let unpacked;
    try {
      const clear = decryptEnvelope(secret, cipherBuf, `svu-req:${reqIdHex}`);
      unpacked = unpackClearEnvelope(clear);
    } catch {
      return;
    }

    const ip = String(rinfo.address).replace(/^::ffff:/, '');
    const virtualRes = await this.peerServer.handleVirtualRequest({
      method: unpacked.meta.method || 'GET',
      path: unpacked.meta.path || '/',
      headers: unpacked.meta.headers || {},
      body: unpacked.body.length > 0 ? unpacked.body : null,
      remoteAddress: `p2p:${ip}:${rinfo.port}`,
    });

    const bodyToSend = virtualRes.body.length > MAX_UDP_ENVELOPE_BYTES
      ? virtualRes.body.subarray(0, MAX_UDP_ENVELOPE_BYTES)
      : virtualRes.body;

    const respClear = packClearEnvelope({
      status: virtualRes.status,
      headers: virtualRes.headers,
    }, bodyToSend);
    const respCipher = encryptEnvelope(secret, respClear, `svu-res:${reqIdHex}`);

    const totalFrags = Math.max(1, Math.ceil(respCipher.length / FRAG_PAYLOAD_SIZE));
    const packets = new Array(totalFrags);
    for (let i = 0; i < totalFrags; i++) {
      const slice = respCipher.subarray(i * FRAG_PAYLOAD_SIZE, (i + 1) * FRAG_PAYLOAD_SIZE);
      const pkt = Buffer.alloc(21 + slice.length);
      MAGIC.copy(pkt, 0);
      pkt[4] = PKT_RES_FRAG;
      reqIdBuf.copy(pkt, 5, 0, 8);
      pkt.writeUInt32BE(i, 13);
      pkt.writeUInt32BE(totalFrags, 17);
      slice.copy(pkt, 21);
      packets[i] = pkt;
    }

    const timer = setTimeout(() => this.sentResponses.delete(reqIdHex), 25_000);
    timer.unref?.();
    this.sentResponses.set(reqIdHex, { frags: packets, rinfo, timer });
    this._sendPacedFragments(packets, rinfo.port, ip);
  }

  _sendPacedFragments(packets, port, ip) {
    if (packets.length <= 24) {
      for (const p of packets) this._sendRaw(p, port, ip);
      return;
    }
    // Pace large media chunks in bursts of 16 packets per 2ms so 5G/Wi-Fi router queues never drop bursts
    let idx = 0;
    const sendBurst = () => {
      if (!this.started) return;
      const end = Math.min(packets.length, idx + 16);
      for (; idx < end; idx++) this._sendRaw(packets[idx], port, ip);
      if (idx < packets.length) {
        const t = setTimeout(sendBurst, 2);
        t.unref?.();
      }
    };
    sendBurst();
  }

  _handleResFrag(msg) {
    if (msg.length < 21) return;
    const reqIdHex = msg.subarray(5, 13).toString('hex');
    const call = this.pendingCalls.get(reqIdHex);
    if (!call) return;

    const fragIdx = msg.readUInt32BE(13);
    const totalFrags = msg.readUInt32BE(17);
    if (totalFrags === 0 || totalFrags > 2000 || fragIdx >= totalFrags) return;

    if (call.totalFrags === 0) {
      call.totalFrags = totalFrags;
      call.frags = new Array(totalFrags);
    }
    if (totalFrags !== call.totalFrags) return;

    call.lastPacketAt = Date.now();
    if (!call.frags[fragIdx]) {
      call.frags[fragIdx] = Buffer.from(msg.subarray(21));
      call.receivedCount++;
    }

    if (call.receivedCount === call.totalFrags) {
      // Send DONE_ACK so sender frees response buffer immediately
      const ack = Buffer.alloc(13);
      MAGIC.copy(ack, 0);
      ack[4] = PKT_RES_ACK;
      call.reqIdBuf.copy(ack, 5, 0, 8);
      this._sendRaw(ack, call.target.port, call.target.ip);

      try {
        const assembled = Buffer.concat(call.frags);
        const clear = decryptEnvelope(call.secret, assembled, `svu-res:${reqIdHex}`);
        const { meta, body } = unpackClearEnvelope(clear);
        call.resolve({ status: meta.status || 200, headers: meta.headers || {}, body });
      } catch (err) {
        call.reject(err);
      }
    }
  }

  _handleResNack(msg, rinfo) {
    if (msg.length < 15) return;
    const reqIdHex = msg.subarray(5, 13).toString('hex');
    const cached = this.sentResponses.get(reqIdHex);
    if (!cached) return;

    const count = msg.readUInt16BE(13);
    const ip = String(rinfo.address).replace(/^::ffff:/, '');
    const toResend = [];
    for (let i = 0; i < count && 15 + i * 4 + 4 <= msg.length; i++) {
      const idx = msg.readUInt32BE(15 + i * 4);
      if (idx < cached.frags.length) toResend.push(cached.frags[idx]);
    }
    this._sendPacedFragments(toResend, rinfo.port, ip);
  }

  _handleResAck(msg) {
    if (msg.length < 13) return;
    const reqIdHex = msg.subarray(5, 13).toString('hex');
    const cached = this.sentResponses.get(reqIdHex);
    if (cached) {
      clearTimeout(cached.timer);
      this.sentResponses.delete(reqIdHex);
    }
  }
}
