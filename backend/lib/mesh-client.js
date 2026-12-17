import http from 'node:http';
import https from 'node:https';
import {
  createAuthHeaders,
  parseSafeEndpoint,
} from './mesh-crypto.js';
import { deriveRendezvousHash } from './mesh-p2p-udp.js';

const SAFE_MESH_PATH_RE = /^\/mesh\/[a-zA-Z0-9_/?=&.%-]{1,256}$/;

function validateMeshPath(rawPath) {
  if (typeof rawPath !== 'string' || !SAFE_MESH_PATH_RE.test(rawPath) || rawPath.includes('..')) {
    throw new Error('Unsafe mesh request path');
  }
  return rawPath;
}

export function httpRequestRaw(endpoint, { method = 'GET', path: reqPath = '/mesh/ping', headers = {}, body = null, timeoutMs = 8000, signal = null } = {}) {
  const safeEp = typeof endpoint === 'string' ? parseSafeEndpoint(endpoint) : endpoint;
  if (!safeEp) return Promise.reject(new Error('Invalid peer endpoint'));
  const safePath = validateMeshPath(reqPath);

  return new Promise((resolve, reject) => {
    const transport = safeEp.protocol === 'https:' ? https : http;
    const reqHeaders = { ...headers };
    let bodyBuf = null;
    if (body !== null && body !== undefined) {
      bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
      if (!reqHeaders['content-type']) reqHeaders['content-type'] = 'application/json';
      reqHeaders['content-length'] = String(bodyBuf.length);
    }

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
      path: safePath,
      method,
      headers: reqHeaders,
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        finish(resolve, {
          status: res.statusCode || 0,
          headers: res.headers || {},
          body: Buffer.concat(chunks),
        });
      });
      res.on('error', (err) => finish(reject, err));
    });

    const onAbort = () => {
      req.destroy(new Error('Request aborted'));
    };
    if (signal) {
      if (signal.aborted) return finish(reject, new Error('Request aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('timeout', () => {
      req.destroy(new Error(`Peer request timed out (${timeoutMs}ms)`));
    });
    req.on('error', (err) => finish(reject, err));

    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

export class MeshClient {
  constructor({ identityStore, discovery = null, getP2pUdp = null, getCloudRelay = null, getRelayClient = null, getMeshPort = null }) {
    this.identityStore = identityStore;
    this.discovery = discovery;
    this.getP2pUdp = getP2pUdp;
    this.getCloudRelay = getCloudRelay;
    this.getRelayClient = getRelayClient;
    this.getMeshPort = getMeshPort;
    // Cached best active route per peer: deviceId -> { transport: 'lan'|'hotspot'|'usb'|'p2p'|'wan'|'relay'|'cloud', address, rttMs, verifiedAt }
    this.activeRoutes = new Map();
    // Cooldown for AP-isolated LAN addresses where UDP discovery beacons pass but TCP is dropped
    this.lanBlockedUntil = new Map(); // deviceId -> { address, until }
  }

  isLanAddressBlocked(deviceId, address) {
    const entry = this.lanBlockedUntil.get(deviceId);
    return Boolean(entry && entry.address === address && Date.now() < entry.until);
  }

  getCachedRoute(deviceId) {
    const r = this.activeRoutes.get(deviceId);
    if (!r) return null;
    if (Date.now() - r.verifiedAt > 45_000) return null;
    return r;
  }

  invalidateRoute(deviceId) {
    this.activeRoutes.delete(deviceId);
    this.lanBlockedUntil.delete(deviceId);
  }

  // Pair with another Svorrent device using a parsed QR URI / SV1 pairing payload
  async pairWithPayload(parsed) {
    const localPort = Number(this.getMeshPort?.() || 0);
    const local = this.identityStore.getLocalInfo(localPort);
    const p2pUdp = this.getP2pUdp?.();
    const body = {
      pairToken: parsed.pairToken,
      deviceId: local.deviceId,
      deviceName: local.deviceName,
      platform: local.platform,
      meshPort: localPort,
      lanAddresses: local.lanAddresses,
      publicUdpAddress: p2pUdp?.getPublicAddressString() || '',
      remoteEndpoint: local.remoteEndpoint || '',
      relayUrl: local.relayUrl || parsed.relayUrl || '',
    };

    const candidates = [
      ...(parsed.lanAddresses || []),
      ...(parsed.remoteEndpoint ? [parsed.remoteEndpoint] : []),
    ];

    let responseData = null;
    let usedAddr = null;
    let lastErr = null;

    for (const addr of candidates) {
      try {
        const res = await httpRequestRaw(addr, {
          method: 'POST',
          path: '/mesh/pair/accept',
          body,
          timeoutMs: 2200,
        });
        const json = JSON.parse(res.body.toString('utf8') || '{}');
        if (res.status >= 200 && res.status < 300 && json.ok) {
          responseData = json;
          usedAddr = addr;
          break;
        }
        lastErr = new Error(json.error || `Pairing rejected (${res.status})`);
        if (res.status === 400 || res.status === 401 || res.status === 403) {
          throw lastErr;
        }
      } catch (err) {
        if (err === lastErr) throw err;
        lastErr = err;
      }
    }

    // Tier 2: Built-in Zero-Config E2EE Cloud TLS Relay (instant across 5G / Campus Wi-Fi / Firewall!)
    const cloudRelay = this.getCloudRelay?.();
    if (!responseData && cloudRelay && !cloudRelay.disabled) {
      try {
        const cloudRes = await cloudRelay.pairOverCloud({
          pairToken: parsed.pairToken,
          secret: parsed.meshSecret,
          bodyBuf: Buffer.from(JSON.stringify(body), 'utf8'),
          timeoutMs: 8500,
        });
        const json = JSON.parse(cloudRes.body.toString('utf8') || '{}');
        if (cloudRes.status >= 200 && cloudRes.status < 300 && json.ok) {
          responseData = json;
          usedAddr = 'cloud';
        } else {
          lastErr = new Error(json.error || `Cloud pairing rejected (${cloudRes.status})`);
          if (cloudRes.status === 400 || cloudRes.status === 401 || cloudRes.status === 403) throw lastErr;
        }
      } catch (err) {
        if (err === lastErr) throw err;
        lastErr = err;
      }
    }

    // Tier 3: Direct P2P UDP Hole-Punching across different Wi-Fi / 5G networks (zero server!)
    let punchedUdpAddr = '';
    if (!responseData && p2pUdp) {
      try {
        const punched = await p2pUdp.punchToPeer({
          targetDeviceId: parsed.deviceId,
          secret: parsed.meshSecret,
          directEndpoints: parsed.publicUdpAddress ? [parsed.publicUdpAddress] : [],
          rendezvousHash: deriveRendezvousHash('pair', parsed.pairToken),
          timeoutMs: 7500,
        });
        const udpRes = await p2pUdp.requestPeer({
          targetDeviceId: parsed.deviceId,
          secret: parsed.meshSecret,
          endpoint: punched,
          method: 'POST',
          path: '/mesh/pair/accept',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify(body), 'utf8'),
          timeoutMs: 8000,
        });
        const json = JSON.parse(udpRes.body.toString('utf8') || '{}');
        if (udpRes.status >= 200 && udpRes.status < 300 && json.ok) {
          responseData = json;
          usedAddr = 'p2p';
          punchedUdpAddr = punched.address;
        } else {
          lastErr = new Error(json.error || `P2P pairing rejected (${udpRes.status})`);
          if (udpRes.status === 400 || udpRes.status === 401 || udpRes.status === 403) throw lastErr;
        }
      } catch (err) {
        if (err === lastErr) throw err;
        lastErr = err;
      }
    }

    // Fallback: try pairing via E2EE relay if relay URL is present and direct LAN failed
    const relayClient = this.getRelayClient?.();
    if (!responseData && relayClient && (parsed.relayUrl || local.relayUrl)) {
      try {
        const relayRes = await relayClient.requestPeer({
          targetDeviceId: parsed.deviceId,
          meshSecret: parsed.meshSecret,
          method: 'POST',
          path: '/mesh/pair/accept',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify(body), 'utf8'),
          timeoutMs: 8000,
          overrideRelayUrl: parsed.relayUrl || undefined,
        });
        const json = JSON.parse(relayRes.body.toString('utf8') || '{}');
        if (relayRes.status >= 200 && relayRes.status < 300 && json.ok) {
          responseData = json;
          usedAddr = 'relay';
        } else {
          lastErr = new Error(json.error || `Relay pairing rejected (${relayRes.status})`);
        }
      } catch (err) {
        lastErr = err;
      }
    }

    if (!responseData) {
      throw lastErr || new Error('Could not reach host device to complete pairing');
    }

    // Adopt the host's personal meshId & meshSecret so both devices share one unified mesh
    this.identityStore.state.meshId = parsed.meshId;
    this.identityStore.state.meshSecret = parsed.meshSecret;
    if (parsed.relayUrl && !this.identityStore.state.relayUrl) {
      this.identityStore.state.relayUrl = parsed.relayUrl;
    }

    const host = responseData.host || {};
    const peer = this.identityStore.upsertPeer({
      deviceId: host.deviceId || parsed.deviceId,
      deviceName: host.deviceName || parsed.deviceName,
      platform: host.platform || parsed.platform,
      meshId: parsed.meshId,
      meshSecret: parsed.meshSecret,
      lanAddresses: [
        ...(usedAddr && usedAddr !== 'relay' && usedAddr !== 'p2p' && usedAddr !== 'cloud' ? [usedAddr] : []),
        ...(host.lanAddresses || parsed.lanAddresses || []),
      ],
      publicUdpAddress: punchedUdpAddr || host.publicUdpAddress || parsed.publicUdpAddress || '',
      remoteEndpoint: host.remoteEndpoint || parsed.remoteEndpoint || '',
      relayUrl: host.relayUrl || parsed.relayUrl || '',
      lastSeenAt: Date.now(),
    });

    // Transitive mesh gossip: save any other devices already in this mesh
    if (Array.isArray(responseData.knownPeers)) {
      for (const kp of responseData.knownPeers) {
        if (kp?.deviceId && kp.deviceId !== local.deviceId) {
          this.identityStore.upsertPeer({
            ...kp,
            meshId: parsed.meshId,
            meshSecret: parsed.meshSecret,
          });
        }
      }
    }

    if (usedAddr) {
      const isSpecial = usedAddr === 'relay' || usedAddr === 'p2p' || usedAddr === 'cloud';
      const safe = isSpecial ? null : parseSafeEndpoint(usedAddr);
      this.activeRoutes.set(peer.deviceId, {
        transport: usedAddr === 'relay'
          ? 'relay'
          : (usedAddr === 'cloud' ? 'cloud' : (usedAddr === 'p2p' ? 'p2p' : (safe?.isPrivateLan ? 'lan' : 'wan'))),
        address: usedAddr === 'p2p' ? (punchedUdpAddr || parsed.publicUdpAddress) : usedAddr,
        rttMs: usedAddr === 'cloud' ? 160 : (usedAddr === 'p2p' ? 35 : 5),
        verifiedAt: Date.now(),
      });
    }

    if (cloudRelay && !cloudRelay.disabled) {
      cloudRelay.refreshSubscriptions();
    }

    return peer;
  }

  // LAN-first path racer:
  // 1) Nearby LAN / Hotspot / USB discovery + saved LAN addresses (300ms head start)
  // 2) Direct WAN endpoint (Tailscale / port-forwarded / STUN-discovered)
  // 3) End-to-End Encrypted Relay tunnel
  async resolveBestRoute(deviceId, { forceRefresh = false, forceLocalOnly = false } = {}) {
    const peer = this.identityStore.getPeer(deviceId);
    if (!peer) throw new Error('Device is not paired');

    const cached = !forceRefresh ? this.getCachedRoute(deviceId) : null;
    // If cached route is WAN/relay/cloud, still check if device just appeared on a reachable local LAN!
    const nearby = this.discovery?.getNearbyPeer(deviceId) || null;
    const lanIsBlocked = Boolean(nearby?.address && this.isLanAddressBlocked(deviceId, nearby.address));
    if (!forceLocalOnly && cached && (cached.transport === 'lan' || cached.transport === 'hotspot' || cached.transport === 'usb' || !nearby || lanIsBlocked)) {
      return cached;
    }

    const secret = this.identityStore.resolvePeerSecret(deviceId);
    const localId = this.identityStore.state.deviceId;
    const pingDirect = async (address, transportKind, timeoutMs) => {
      const t0 = Date.now();
      const headers = createAuthHeaders(secret, { method: 'GET', path: '/mesh/ping', deviceId: localId });
      const res = await httpRequestRaw(address, {
        method: 'GET',
        path: '/mesh/ping',
        headers,
        timeoutMs,
      });
      if (res.status !== 200) throw new Error(`Ping status ${res.status}`);
      const json = JSON.parse(res.body.toString('utf8') || '{}');
      return {
        transport: transportKind,
        address: parseSafeEndpoint(address)?.address || address,
        rttMs: Math.max(1, Date.now() - t0),
        capabilities: json.capabilities || {},
        verifiedAt: Date.now(),
      };
    };

    // Tier 1: Local LAN / Hotspot / USB addresses
    const lanCandidates = [];
    if (nearby?.address) {
      lanCandidates.push({ address: nearby.address, transport: nearby.transport || 'lan' });
    }
    for (const addr of peer.lanAddresses || []) {
      if (!lanCandidates.some((c) => c.address === addr)) {
        lanCandidates.push({ address: addr, transport: 'lan' });
      }
    }

    if (lanCandidates.length > 0) {
      try {
        const lanWin = await Promise.any(
          lanCandidates.map((c) => pingDirect(c.address, c.transport, forceLocalOnly ? 1500 : 900))
        );
        this.lanBlockedUntil.delete(deviceId);
        this.activeRoutes.set(deviceId, lanWin);
        return lanWin;
      } catch {
        if (nearby?.address) {
          this.lanBlockedUntil.set(deviceId, { address: nearby.address, until: Date.now() + 45_000 });
        }
      }
    }

    if (forceLocalOnly) {
      throw new Error(`Force local failed: "${peer.deviceName}" is not reachable on local Wi-Fi or Hotspot.`);
    }

    // Tier 2: Direct P2P UDP Hole-Punched Tunnel (prefer if warm; when cloud relay is active, punch in background to avoid 3.5s stall on Symmetric CGNAT!)
    const p2pUdp = this.getP2pUdp?.();
    const cloudRelay = this.getCloudRelay?.();
    const cloudAvailable = Boolean(cloudRelay && !cloudRelay.disabled && cloudRelay.isConnected());
    if (p2pUdp) {
      try {
        let udpTarget = p2pUdp.getPunchedPeer(deviceId);
        if (!udpTarget && !cloudAvailable) {
          udpTarget = await p2pUdp.punchToPeer({
            targetDeviceId: deviceId,
            secret,
            directEndpoints: peer.publicUdpAddress ? [peer.publicUdpAddress] : [],
            rendezvousHash: deriveRendezvousHash('mesh-p2p', secret),
            timeoutMs: 3500,
          });
        } else if (!udpTarget && cloudAvailable) {
          // Non-blocking background punch so Cone NATs upgrade to direct P2P without stalling 5G CGNAT
          p2pUdp.punchToPeer({
            targetDeviceId: deviceId,
            secret,
            directEndpoints: peer.publicUdpAddress ? [peer.publicUdpAddress] : [],
            rendezvousHash: deriveRendezvousHash('mesh-p2p', secret),
            timeoutMs: 4000,
          }).catch(() => {});
        }
        if (udpTarget) {
          const t0 = Date.now();
          const headers = createAuthHeaders(secret, { method: 'GET', path: '/mesh/ping', deviceId: localId });
          const res = await p2pUdp.requestPeer({
            targetDeviceId: deviceId,
            secret,
            endpoint: udpTarget,
            method: 'GET',
            path: '/mesh/ping',
            headers,
            timeoutMs: 3500,
          });
          if (res.status === 200) {
            const json = JSON.parse(res.body.toString('utf8') || '{}');
            const p2pRoute = {
              transport: 'p2p',
              address: udpTarget.address,
              rttMs: Math.max(1, Date.now() - t0),
              capabilities: json.capabilities || {},
              verifiedAt: Date.now(),
            };
            this.activeRoutes.set(deviceId, p2pRoute);
            return p2pRoute;
          }
        }
      } catch {}
    }

    // Tier 3: Direct WAN endpoint (Tailscale / port-forwarded)
    if (peer.remoteEndpoint) {
      try {
        const wanWin = await pingDirect(peer.remoteEndpoint, 'wan', 2500);
        this.activeRoutes.set(deviceId, wanWin);
        return wanWin;
      } catch {}
    }

    // Tier 4: Self-Hosted End-to-End Encrypted Relay Tunnel
    const relayClient = this.getRelayClient?.();
    const relayUrl = peer.relayUrl || this.identityStore.state.relayUrl;
    if (relayClient && relayUrl) {
      try {
        const t0 = Date.now();
        const headers = createAuthHeaders(secret, { method: 'GET', path: '/mesh/ping', deviceId: localId });
        const res = await relayClient.requestPeer({
          targetDeviceId: deviceId,
          meshSecret: secret,
          method: 'GET',
          path: '/mesh/ping',
          headers,
          timeoutMs: 4500,
          overrideRelayUrl: relayUrl,
        });
        if (res.status === 200) {
          const json = JSON.parse(res.body.toString('utf8') || '{}');
          const relayRoute = {
            transport: 'relay',
            address: relayUrl,
            rttMs: Math.max(1, Date.now() - t0),
            capabilities: json.capabilities || {},
            verifiedAt: Date.now(),
          };
          this.activeRoutes.set(deviceId, relayRoute);
          return relayRoute;
        }
      } catch {}
    }

    // Tier 5: Built-In Zero-Config E2EE Cloud TLS Relay (works across 5G CGNAT, Campus Wi-Fi & Firewalls)
    if (cloudRelay && !cloudRelay.disabled) {
      const tryCloudPing = async (timeoutMs) => {
        const t0 = Date.now();
        const headers = createAuthHeaders(secret, { method: 'GET', path: '/mesh/ping', deviceId: localId });
        const res = await cloudRelay.requestPeer({
          targetDeviceId: deviceId,
          secret,
          method: 'GET',
          path: '/mesh/ping',
          headers,
          timeoutMs,
        });
        if (res.status !== 200) throw new Error(`Cloud ping status ${res.status}`);
        const json = JSON.parse(res.body.toString('utf8') || '{}');
        return {
          transport: 'cloud',
          address: 'cloud',
          rttMs: Math.max(1, Date.now() - t0),
          capabilities: json.capabilities || {},
          verifiedAt: Date.now(),
        };
      };

      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const cloudRoute = await tryCloudPing(5500);
          this.activeRoutes.set(deviceId, cloudRoute);
          // Fire-and-forget ICE-style simultaneous UDP hole-punch signaling over Cloud TLS
          this._attemptIceP2pUpgrade(deviceId, secret).catch(() => {});
          return cloudRoute;
        } catch {
          if (attempt === 0) {
            // Self-heal stale half-open TLS sockets after network switch or wake-from-sleep
            cloudRelay.reconnectStaleOrAll(10_000);
            const reconnected = await cloudRelay._waitForAnyBroker(3500);
            if (!reconnected) break;
          }
        }
      }
    }

    this.activeRoutes.delete(deviceId);
    throw new Error(`Device "${peer.deviceName}" is currently unreachable`);
  }

  async _attemptIceP2pUpgrade(deviceId, secret) {
    const p2pUdp = this.getP2pUdp?.();
    const cloudRelay = this.getCloudRelay?.();
    if (!p2pUdp || !cloudRelay || cloudRelay.disabled || p2pUdp.disablePublicRendezvous) return;
    if (p2pUdp.getPunchedPeer(deviceId)) return;
    if (!p2pUdp.getPublicAddressString()) {
      await p2pUdp.refreshStun().catch(() => {});
    }
    const myUdp = p2pUdp.getPublicAddressString();
    if (!myUdp) return;
    const localId = this.identityStore.state.deviceId;
    const headers = {
      'content-type': 'application/json',
      ...createAuthHeaders(secret, { method: 'POST', path: '/mesh/p2p/signal', deviceId: localId }),
    };
    const res = await cloudRelay.requestPeer({
      targetDeviceId: deviceId,
      secret,
      method: 'POST',
      path: '/mesh/p2p/signal',
      headers,
      body: Buffer.from(JSON.stringify({ publicUdpAddress: myUdp }), 'utf8'),
      timeoutMs: 4000,
    });
    if (res.status !== 200) return;
    const data = JSON.parse(res.body.toString('utf8') || '{}');
    const remoteUdp = data.publicUdpAddress || '';
    if (!remoteUdp) return;
    this.identityStore.upsertPeer({ deviceId, publicUdpAddress: remoteUdp });
    const punched = await p2pUdp.punchToPeer({
      targetDeviceId: deviceId,
      secret,
      directEndpoints: [remoteUdp],
      timeoutMs: 4500,
    });
    if (punched) {
      // Upgrade active route seamlessly from Cloud E2EE to Direct P2P UDP!
      this.activeRoutes.set(deviceId, {
        transport: 'p2p',
        address: punched.address,
        rttMs: punched.rttMs,
        capabilities: this.activeRoutes.get(deviceId)?.capabilities || {},
        verifiedAt: Date.now(),
      });
    }
  }

  async requestPeer(deviceId, { method = 'GET', path: reqPath, headers = {}, body = null, timeoutMs = 15000, signal = null, retryFailover = true } = {}) {
    const peer = this.identityStore.getPeer(deviceId);
    if (!peer) throw new Error('Device is not paired');
    const secret = this.identityStore.resolvePeerSecret(deviceId);
    const localId = this.identityStore.state.deviceId;
    const safePath = validateMeshPath(reqPath);

    const attempt = async (route) => {
      const authHeaders = createAuthHeaders(secret, { method, path: safePath, deviceId: localId });
      const mergedHeaders = { ...headers, ...authHeaders };

      if (route.transport === 'cloud') {
        const cloudRelay = this.getCloudRelay?.();
        if (!cloudRelay) throw new Error('Cloud relay unavailable');
        const bodyBuf = body === null || body === undefined
          ? null
          : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'));
        return cloudRelay.requestPeer({
          targetDeviceId: deviceId,
          secret,
          method,
          path: safePath,
          headers: mergedHeaders,
          body: bodyBuf,
          timeoutMs,
          signal,
        });
      }

      if (route.transport === 'p2p') {
        const p2pUdp = this.getP2pUdp?.();
        if (!p2pUdp) throw new Error('P2P UDP transport unavailable');
        const bodyBuf = body === null || body === undefined
          ? null
          : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'));
        return p2pUdp.requestPeer({
          targetDeviceId: deviceId,
          secret,
          endpoint: route.address,
          method,
          path: safePath,
          headers: mergedHeaders,
          body: bodyBuf,
          timeoutMs,
          signal,
        });
      }

      if (route.transport === 'relay') {
        const relayClient = this.getRelayClient?.();
        if (!relayClient) throw new Error('Relay client unavailable');
        const bodyBuf = body === null || body === undefined
          ? null
          : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'));
        return relayClient.requestPeer({
          targetDeviceId: deviceId,
          meshSecret: secret,
          method,
          path: safePath,
          headers: mergedHeaders,
          body: bodyBuf,
          timeoutMs,
          signal,
          overrideRelayUrl: route.address,
        });
      }

      return httpRequestRaw(route.address, {
        method,
        path: safePath,
        headers: mergedHeaders,
        body,
        timeoutMs,
        signal,
      });
    };

    let route = await this.resolveBestRoute(deviceId);
    try {
      const res = await attempt(route);
      return { ...res, route };
    } catch (err) {
      if (!retryFailover || signal?.aborted) throw err;
      // Seamless mid-stream transport failover (e.g. LAN dropped -> switch to WAN/Relay, or vice versa)
      this.invalidateRoute(deviceId);
      route = await this.resolveBestRoute(deviceId, { forceRefresh: true });
      const res = await attempt(route);
      return { ...res, route };
    }
  }

  async fetchCatalog(deviceId) {
    const res = await this.requestPeer(deviceId, { method: 'GET', path: '/mesh/catalog', timeoutMs: 8000 });
    if (res.status !== 200) throw new Error(`Catalog fetch failed (${res.status})`);
    const data = JSON.parse(res.body.toString('utf8') || '{}');
    if (Array.isArray(data.items)) {
      this.identityStore.updatePeerCatalogCache(deviceId, data.items);
    }
    // Transitive mesh sync: pick up newly paired peers from the same mesh
    if (Array.isArray(data.knownPeers)) {
      const localId = this.identityStore.state.deviceId;
      for (const kp of data.knownPeers) {
        if (kp?.deviceId && kp.deviceId !== localId && !this.identityStore.getPeer(kp.deviceId)) {
          this.identityStore.upsertPeer({
            ...kp,
            meshId: this.identityStore.state.meshId,
            meshSecret: this.identityStore.getMeshSecret(),
          });
        }
      }
    }
    return { ...data, route: res.route };
  }

  async fetchRange(deviceId, itemId, start, end, { signal = null, timeoutMs = 20000 } = {}) {
    const res = await this.requestPeer(deviceId, {
      method: 'GET',
      path: `/mesh/media/${encodeURIComponent(itemId)}`,
      headers: { range: `bytes=${start}-${end}` },
      timeoutMs,
      signal,
    });
    if (res.status !== 206 && res.status !== 200) {
      throw new Error(`Range fetch failed (${res.status})`);
    }
    return {
      buffer: res.body,
      status: res.status,
      headers: res.headers,
      route: res.route,
    };
  }

  // Phase 2: Probe real sustained throughput (parallel burst over Cloud/P2P avoids single-RTT underestimation)
  async probeBandwidth(deviceId, { probeBytes = 512 * 1024, forceLocalOnly = false } = {}) {
    const route = await this.resolveBestRoute(deviceId, { forceRefresh: true, forceLocalOnly });
    const samples = [];

    if (route.transport === 'cloud' || route.transport === 'p2p') {
      const parallelCount = route.transport === 'cloud' ? 3 : 2;
      const sliceSize = route.transport === 'cloud' ? 192 * 1024 : 256 * 1024;
      // Short warmup to prime TLS/broker/UDP window (excluded from sustained speed)
      await this.requestPeer(deviceId, {
        method: 'GET',
        path: `/mesh/probe?bytes=${route.transport === 'cloud' ? 64 * 1024 : 128 * 1024}`,
        timeoutMs: 6000,
      }).catch(() => null);

      const t0 = performance.now();
      const burst = await Promise.all(
        Array.from({ length: parallelCount }, () =>
          this.requestPeer(deviceId, {
            method: 'GET',
            path: `/mesh/probe?bytes=${sliceSize}`,
            timeoutMs: 10000,
          }).catch(() => null)
        )
      );
      const elapsedMs = Math.max(1, performance.now() - t0);
      const totalBytes = burst.reduce((sum, r) => sum + (r && r.status === 200 && r.body ? r.body.length : 0), 0);
      if (totalBytes > 0) {
        const bytesPerSec = (totalBytes / elapsedMs) * 1000;
        samples.push({ bytes: totalBytes, elapsedMs, bytesPerSec });
      }
    } else {
      const sliceSizes = [Math.min(256 * 1024, probeBytes), probeBytes];
      for (const bytes of sliceSizes) {
        const t0 = performance.now();
        const res = await this.requestPeer(deviceId, {
          method: 'GET',
          path: `/mesh/probe?bytes=${bytes}`,
          timeoutMs: 8000,
        });
        const elapsedMs = Math.max(1, performance.now() - t0);
        if (res.status === 200 && res.body.length > 0) {
          const bytesPerSec = (res.body.length / elapsedMs) * 1000;
          samples.push({ bytes: res.body.length, elapsedMs, bytesPerSec });
        }
      }
    }

    if (samples.length === 0) {
      throw new Error('Bandwidth probe returned no samples');
    }

    const speeds = samples.map((s) => s.bytesPerSec);
    const avgBytesPerSec = speeds.reduce((a, b) => a + b, 0) / speeds.length;
    const minBytesPerSec = Math.min(...speeds);
    const maxBytesPerSec = Math.max(...speeds);
    const jitterRatio = avgBytesPerSec > 0 ? (maxBytesPerSec - minBytesPerSec) / avgBytesPerSec : 0;

    return {
      transport: route.transport,
      rttMs: route.rttMs,
      capabilities: route.capabilities || {},
      bytesPerSec: Math.round(avgBytesPerSec),
      bitsPerSec: Math.round(avgBytesPerSec * 8),
      minBytesPerSec: Math.round(minBytesPerSec),
      jitterRatio: Number(jitterRatio.toFixed(3)),
    };
  }

  async syncResume(deviceId, entries) {
    const res = await this.requestPeer(deviceId, {
      method: 'POST',
      path: '/mesh/sync/resume',
      body: { entries },
      timeoutMs: 6000,
    });
    if (res.status !== 200) throw new Error(`Resume sync failed (${res.status})`);
    return JSON.parse(res.body.toString('utf8') || '{}');
  }

  async requestRemotePlay(targetDeviceId, { sourceDeviceId, itemId, quality = 'auto', startTimeSec = 0 }) {
    const res = await this.requestPeer(targetDeviceId, {
      method: 'POST',
      path: '/mesh/remote/play',
      body: { sourceDeviceId, itemId, quality, startTimeSec },
      timeoutMs: 12000,
    });
    const data = JSON.parse(res.body.toString('utf8') || '{}');
    if (res.status !== 200) throw new Error(data.error || `Remote play failed (${res.status})`);
    return data;
  }
}
