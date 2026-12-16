import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomHex, isSafeMeshId, parseSafeEndpoint } from './mesh-crypto.js';
import { renderQrSvg } from './mesh-qr.js';

const PAIRING_TTL_MS = 5 * 60 * 1000;

function detectPlatform() {
  if (process.platform === 'darwin') return 'macos';
  if (process.platform === 'win32') return 'windows';
  return 'linux';
}

function defaultDeviceName() {
  const raw = (os.hostname() || 'Svorrent Device')
    .replace(/\.local$/i, '')
    .replace(/\.lan$/i, '')
    .trim();
  return raw.slice(0, 48) || 'Svorrent Device';
}

export function collectLocalLanAddresses(meshPort) {
  const results = [];
  const seen = new Set();
  const ifaces = os.networkInterfaces();
  for (const [name, list] of Object.entries(ifaces || {})) {
    if (!Array.isArray(list)) continue;
    for (const info of list) {
      if (!info || info.internal || info.family !== 'IPv4' || !info.address) continue;
      if (info.address.startsWith('169.254.')) continue;
      const addr = `${info.address}:${meshPort}`;
      if (seen.has(addr)) continue;
      seen.add(addr);
      results.push({
        address: addr,
        ip: info.address,
        netmask: info.netmask || '255.255.255.0',
        iface: name,
      });
    }
  }
  return results;
}

export class MeshIdentityStore {
  constructor(dataDir, { deviceName, platform } = {}) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, 'mesh.json');
    this.pairingSessions = new Map(); // pairToken -> { createdAt, expiresAt }
    this.state = this._load(deviceName, platform);
  }

  _load(overrideName, overridePlatform) {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        if (parsed && typeof parsed === 'object' && isSafeMeshId(parsed.deviceId) && typeof parsed.meshSecret === 'string' && parsed.meshSecret.length >= 32) {
          return {
            version: 1,
            deviceId: parsed.deviceId,
            deviceName: overrideName || String(parsed.deviceName || defaultDeviceName()).slice(0, 48),
            platform: overridePlatform || parsed.platform || detectPlatform(),
            meshId: isSafeMeshId(parsed.meshId) ? parsed.meshId : randomHex(16),
            meshSecret: parsed.meshSecret,
            relayUrl: typeof parsed.relayUrl === 'string' ? parsed.relayUrl : '',
            remoteEndpoint: typeof parsed.remoteEndpoint === 'string' ? parsed.remoteEndpoint : '',
            peers: Array.isArray(parsed.peers) ? parsed.peers.filter((p) => p && isSafeMeshId(p.deviceId) && p.deviceId !== parsed.deviceId) : [],
          };
        }
      }
    } catch {}

    const fresh = {
      version: 1,
      deviceId: randomHex(16),
      deviceName: overrideName || defaultDeviceName(),
      platform: overridePlatform || detectPlatform(),
      meshId: randomHex(16),
      meshSecret: randomHex(32),
      relayUrl: process.env.SVORRENT_MESH_RELAY_URL || '',
      remoteEndpoint: process.env.SVORRENT_MESH_REMOTE_ENDPOINT || '',
      peers: [],
    };
    this.state = fresh;
    this.save();
    return fresh;
  }

  save() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      console.warn('[mesh] Failed to persist mesh.json:', err.message);
    }
  }

  getLocalInfo(meshPort = 0) {
    return {
      deviceId: this.state.deviceId,
      deviceName: this.state.deviceName,
      platform: this.state.platform,
      meshId: this.state.meshId,
      meshPort,
      relayUrl: this.state.relayUrl || '',
      remoteEndpoint: this.state.remoteEndpoint || '',
      lanAddresses: meshPort ? collectLocalLanAddresses(meshPort).map((a) => a.address) : [],
    };
  }

  getMeshSecret() {
    return this.state.meshSecret;
  }

  setDeviceName(name) {
    const clean = String(name || '').trim().slice(0, 48);
    if (!clean) throw new Error('Device name cannot be empty');
    this.state.deviceName = clean;
    this.save();
    return clean;
  }

  setRemoteConfig({ relayUrl, remoteEndpoint } = {}) {
    if (relayUrl !== undefined) {
      const trimmed = String(relayUrl || '').trim();
      if (trimmed && !parseSafeEndpoint(trimmed)) {
        throw new Error('Invalid relay URL');
      }
      this.state.relayUrl = trimmed ? parseSafeEndpoint(trimmed).origin : '';
    }
    if (remoteEndpoint !== undefined) {
      const trimmed = String(remoteEndpoint || '').trim();
      if (trimmed && !parseSafeEndpoint(trimmed)) {
        throw new Error('Invalid remote endpoint');
      }
      this.state.remoteEndpoint = trimmed ? parseSafeEndpoint(trimmed).origin : '';
    }
    this.save();
    return { relayUrl: this.state.relayUrl, remoteEndpoint: this.state.remoteEndpoint };
  }

  exportRecoveryKey() {
    const payload = {
      v: 1,
      m: this.state.meshId,
      k: this.state.meshSecret,
      r: this.state.relayUrl || '',
    };
    return `SVKEY-${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`;
  }

  importRecoveryKey(code) {
    const trimmed = String(code || '').trim();
    if (!trimmed.startsWith('SVKEY-')) throw new Error('Invalid recovery key format');
    let parsed;
    try {
      parsed = JSON.parse(Buffer.from(trimmed.slice(6), 'base64url').toString('utf8'));
    } catch {
      throw new Error('Malformed recovery key');
    }
    if (!parsed || !isSafeMeshId(parsed.m) || typeof parsed.k !== 'string' || parsed.k.length < 32) {
      throw new Error('Incomplete recovery key');
    }
    this.state.meshId = parsed.m;
    this.state.meshSecret = parsed.k;
    if (typeof parsed.r === 'string' && parsed.r) {
      const safe = parseSafeEndpoint(parsed.r);
      if (safe) this.state.relayUrl = safe.origin;
    }
    this.save();
    return { meshId: this.state.meshId, relayUrl: this.state.relayUrl };
  }

  getPeers() {
    return this.state.peers.map((p) => ({ ...p }));
  }

  getPeer(deviceId) {
    return this.state.peers.find((p) => p.deviceId === deviceId) || null;
  }

  resolvePeerSecret(deviceId) {
    if (deviceId === this.state.deviceId) return this.state.meshSecret;
    const peer = this.getPeer(deviceId);
    return peer ? (peer.meshSecret || this.state.meshSecret) : null;
  }

  upsertPeer(peerInput) {
    if (!peerInput || !isSafeMeshId(peerInput.deviceId)) return null;
    if (peerInput.deviceId === this.state.deviceId) return null;

    const now = Date.now();
    const existingIdx = this.state.peers.findIndex((p) => p.deviceId === peerInput.deviceId);
    const prev = existingIdx >= 0 ? this.state.peers[existingIdx] : null;

    const lanSet = new Set(prev?.lanAddresses || []);
    if (Array.isArray(peerInput.lanAddresses)) {
      for (const a of peerInput.lanAddresses) {
        const safe = parseSafeEndpoint(a);
        if (safe) lanSet.add(safe.address);
      }
    }

    let remoteEndpoint = prev?.remoteEndpoint || '';
    if (typeof peerInput.remoteEndpoint === 'string' && peerInput.remoteEndpoint) {
      const safe = parseSafeEndpoint(peerInput.remoteEndpoint);
      if (safe) remoteEndpoint = safe.origin;
    }

    let relayUrl = prev?.relayUrl || '';
    if (typeof peerInput.relayUrl === 'string' && peerInput.relayUrl) {
      const safe = parseSafeEndpoint(peerInput.relayUrl);
      if (safe) relayUrl = safe.origin;
    }

    let publicUdpAddress = prev?.publicUdpAddress || '';
    if (typeof peerInput.publicUdpAddress === 'string' && peerInput.publicUdpAddress) {
      const safe = parseSafeEndpoint(peerInput.publicUdpAddress);
      if (safe) publicUdpAddress = safe.address;
    }

    const updated = {
      deviceId: peerInput.deviceId,
      deviceName: String(peerInput.deviceName || prev?.deviceName || 'Paired Device').slice(0, 48),
      platform: String(peerInput.platform || prev?.platform || 'unknown').slice(0, 20),
      meshId: isSafeMeshId(peerInput.meshId) ? peerInput.meshId : (prev?.meshId || this.state.meshId),
      meshSecret: typeof peerInput.meshSecret === 'string' && peerInput.meshSecret.length >= 32
        ? peerInput.meshSecret
        : (prev?.meshSecret || this.state.meshSecret),
      lanAddresses: Array.from(lanSet).slice(-8),
      publicUdpAddress,
      remoteEndpoint,
      relayUrl,
      addedAt: prev?.addedAt || now,
      lastSeenAt: peerInput.lastSeenAt || prev?.lastSeenAt || now,
      cachedCatalog: Array.isArray(peerInput.cachedCatalog) ? peerInput.cachedCatalog : (prev?.cachedCatalog || []),
      cachedCatalogAt: peerInput.cachedCatalogAt || prev?.cachedCatalogAt || 0,
    };

    if (existingIdx >= 0) {
      this.state.peers[existingIdx] = updated;
    } else {
      this.state.peers.push(updated);
    }
    this.save();
    return updated;
  }

  removePeer(deviceId) {
    const before = this.state.peers.length;
    this.state.peers = this.state.peers.filter((p) => p.deviceId !== deviceId);
    if (this.state.peers.length !== before) {
      this.save();
      return true;
    }
    return false;
  }

  updatePeerCatalogCache(deviceId, items) {
    const peer = this.state.peers.find((p) => p.deviceId === deviceId);
    if (!peer) return;
    peer.cachedCatalog = Array.isArray(items) ? items.slice(0, 500) : [];
    peer.cachedCatalogAt = Date.now();
    peer.lastSeenAt = Date.now();
    this.save();
  }

  createPairingSession(meshPort, { extraAddresses = [], publicUdpAddress = '' } = {}) {
    const now = Date.now();
    for (const [tok, sess] of this.pairingSessions) {
      if (sess.expiresAt <= now) this.pairingSessions.delete(tok);
    }

    const pairToken = randomHex(16);
    const expiresAt = now + PAIRING_TTL_MS;
    this.pairingSessions.set(pairToken, { createdAt: now, expiresAt });

    const lanList = [
      ...extraAddresses,
      ...collectLocalLanAddresses(meshPort).map((a) => a.address),
    ].filter((v, i, arr) => v && arr.indexOf(v) === i).slice(0, 4);

    // Compact payload keeps QR version small and easily scannable by phone cameras
    const params = new URLSearchParams();
    params.set('v', '1');
    params.set('d', this.state.deviceId);
    params.set('n', this.state.deviceName);
    params.set('p', this.state.platform);
    params.set('m', this.state.meshId);
    params.set('k', this.state.meshSecret);
    params.set('t', pairToken);
    if (lanList.length > 0) params.set('a', lanList.join(','));
    if (publicUdpAddress) params.set('u', publicUdpAddress);
    if (this.state.remoteEndpoint) params.set('e', this.state.remoteEndpoint);
    if (this.state.relayUrl) params.set('r', this.state.relayUrl);

    const uri = `svorrent://pair?${params.toString()}`;
    const code = `SV1-${Buffer.from(uri, 'utf8').toString('base64url')}`;
    const qr = renderQrSvg(uri);

    return {
      pairToken,
      uri,
      code,
      qrSvg: qr.svg,
      qrModules: qr.modules,
      qrSize: qr.size,
      qrVersion: qr.version,
      lanAddresses: lanList,
      publicUdpAddress,
      expiresAt,
      ttlMs: PAIRING_TTL_MS,
    };
  }

  consumePairingToken(pairToken) {
    const now = Date.now();
    if (typeof pairToken !== 'string' || !pairToken) return false;
    const sess = this.pairingSessions.get(pairToken);
    if (!sess) return false;
    this.pairingSessions.delete(pairToken);
    return sess.expiresAt > now;
  }
}

export function parsePairingInput(rawInput) {
  let str = String(rawInput || '').trim();
  if (!str) throw new Error('Pairing code or QR URI is required');

  if (str.startsWith('SV1-')) {
    try {
      str = Buffer.from(str.slice(4), 'base64url').toString('utf8');
    } catch {
      throw new Error('Malformed Svorrent pairing code');
    }
  }

  if (!str.startsWith('svorrent://pair?')) {
    throw new Error('Unsupported pairing format — expected QR link or SV1-... code');
  }

  const params = new URLSearchParams(str.slice('svorrent://pair?'.length));
  const deviceId = params.get('d') || '';
  const deviceName = params.get('n') || 'Svorrent Device';
  const platform = params.get('p') || 'unknown';
  const meshId = params.get('m') || '';
  const meshSecret = params.get('k') || '';
  const pairToken = params.get('t') || '';
  const rawAddrs = (params.get('a') || '').split(',').map((s) => s.trim()).filter(Boolean);
  const publicUdpAddress = parseSafeEndpoint(params.get('u') || '')?.address || '';
  const remoteEndpoint = params.get('e') || '';
  const relayUrl = params.get('r') || '';

  if (!isSafeMeshId(deviceId) || !isSafeMeshId(meshId) || meshSecret.length < 32 || !pairToken) {
    throw new Error('Pairing payload is incomplete or corrupted');
  }

  const lanAddresses = rawAddrs
    .map((a) => parseSafeEndpoint(a)?.address)
    .filter(Boolean);

  return {
    deviceId,
    deviceName: deviceName.slice(0, 48),
    platform: platform.slice(0, 20),
    meshId,
    meshSecret,
    pairToken,
    lanAddresses,
    publicUdpAddress,
    remoteEndpoint: parseSafeEndpoint(remoteEndpoint)?.origin || '',
    relayUrl: parseSafeEndpoint(relayUrl)?.origin || '',
  };
}
