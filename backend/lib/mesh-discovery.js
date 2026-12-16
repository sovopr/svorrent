import dgram from 'node:dgram';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { meshHash, isSafeMeshId } from './mesh-crypto.js';

export const MESH_MULTICAST_ADDR = '239.255.77.83';
export const MESH_DISCOVERY_PORT = 51591;
const BEACON_INTERVAL_MS = 3500;
const NEARBY_TTL_MS = 14000;

function computeSubnetBroadcast(ip, netmask) {
  const ipParts = String(ip || '').split('.').map(Number);
  const maskParts = String(netmask || '').split('.').map(Number);
  if (ipParts.length !== 4 || maskParts.length !== 4) return null;
  if (ipParts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  if (maskParts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  const bcast = ipParts.map((octet, idx) => (octet | (~maskParts[idx] & 255)));
  return bcast.join('.');
}

function classifyLocalTransport(ifaceName, ip) {
  const lower = String(ifaceName || '').toLowerCase();
  if (lower.startsWith('feth') || lower.includes('usb') || lower.includes('rndis') || lower.startsWith('enx')) {
    return 'usb';
  }
  if (lower.startsWith('bridge') || lower.startsWith('ap') || lower.includes('hotspot') ||
      ip.startsWith('172.20.10.') || ip.startsWith('192.168.43.') || ip.startsWith('192.168.137.')) {
    return 'hotspot';
  }
  return 'lan';
}

export class MeshDiscovery extends EventEmitter {
  constructor({ identityStore, getMeshPort, port = MESH_DISCOVERY_PORT, multicastAddr = MESH_MULTICAST_ADDR, disabled = false }) {
    super();
    this.identityStore = identityStore;
    this.getMeshPort = getMeshPort;
    this.port = port;
    this.multicastAddr = multicastAddr;
    this.disabled = disabled;
    this.socket = null;
    this.beaconTimer = null;
    this.nearby = new Map(); // deviceId -> { deviceId, deviceName, platform, meshHash, ip, port, address, transport, lastSeenAt }
    this.started = false;
  }

  start() {
    if (this.disabled || this.started) return;
    this.started = true;

    try {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      this.socket = sock;

      sock.on('error', (err) => {
        if (err?.code !== 'EADDRINUSE' && err?.code !== 'EACCES') {
          console.warn('[mesh-discovery] UDP error:', err.message);
        }
      });

      sock.on('message', (msg, rinfo) => {
        this._handlePacket(msg, rinfo);
      });

      sock.bind(this.port, () => {
        try {
          sock.setBroadcast(true);
        } catch {}
        try {
          sock.setMulticastTTL(2);
          sock.setMulticastLoopback(true);
          sock.addMembership(this.multicastAddr);
        } catch {}
        // Join multicast on each non-internal IPv4 interface for hotspot / USB tethering visibility
        this._joinInterfaceMulticast(sock);
        this.broadcastBeacon();
      });

      this.beaconTimer = setInterval(() => {
        this._pruneExpired();
        this.broadcastBeacon();
      }, BEACON_INTERVAL_MS);
      this.beaconTimer.unref?.();
    } catch (err) {
      console.warn('[mesh-discovery] Failed to start discovery:', err.message);
    }
  }

  _joinInterfaceMulticast(sock) {
    const ifaces = os.networkInterfaces();
    for (const list of Object.values(ifaces || {})) {
      if (!Array.isArray(list)) continue;
      for (const info of list) {
        if (!info || info.internal || info.family !== 'IPv4' || !info.address) continue;
        try {
          sock.addMembership(this.multicastAddr, info.address);
        } catch {}
      }
    }
  }

  stop() {
    this.started = false;
    if (this.beaconTimer) {
      clearInterval(this.beaconTimer);
      this.beaconTimer = null;
    }
    if (this.socket) {
      try {
        this.socket.close();
      } catch {}
      this.socket = null;
    }
  }

  broadcastBeacon() {
    if (!this.socket || this.disabled) return;
    const meshPort = Number(this.getMeshPort?.() || 0);
    if (!meshPort) return;

    const local = this.identityStore.getLocalInfo(meshPort);
    const payload = Buffer.from(JSON.stringify({
      t: 'svorrent-mesh-v1',
      d: local.deviceId,
      n: local.deviceName,
      p: local.platform,
      m: meshHash(local.meshId),
      port: meshPort,
      ts: Date.now(),
    }), 'utf8');

    // 1. Send to multicast group
    try {
      this.socket.send(payload, 0, payload.length, this.port, this.multicastAddr, () => {});
    } catch {}

    // 2. Send subnet-directed broadcast on every active IPv4 adapter (covers hotspots & USB tethering)
    const sent = new Set();
    const ifaces = os.networkInterfaces();
    for (const list of Object.values(ifaces || {})) {
      if (!Array.isArray(list)) continue;
      for (const info of list) {
        if (!info || info.internal || info.family !== 'IPv4' || !info.address) continue;
        const bcast = computeSubnetBroadcast(info.address, info.netmask);
        if (!bcast || sent.has(bcast)) continue;
        sent.add(bcast);
        try {
          this.socket.send(payload, 0, payload.length, this.port, bcast, () => {});
        } catch {}
      }
    }
  }

  _handlePacket(msg, rinfo) {
    if (!msg || msg.length > 1024 || !rinfo?.address) return;
    let data;
    try {
      data = JSON.parse(msg.toString('utf8'));
    } catch {
      return;
    }
    if (!data || data.t !== 'svorrent-mesh-v1') return;
    if (!isSafeMeshId(data.d)) return;

    const local = this.identityStore.getLocalInfo(0);
    if (data.d === local.deviceId) return;

    const portNum = Number(data.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return;

    const ip = String(rinfo.address).replace(/^::ffff:/, '');
    const address = `${ip}:${portNum}`;

    // Identify transport type by matching local subnet interface
    let transport = 'lan';
    const ifaces = os.networkInterfaces();
    for (const [ifaceName, list] of Object.entries(ifaces || {})) {
      if (!Array.isArray(list)) continue;
      for (const info of list) {
        if (!info || info.family !== 'IPv4' || !info.address) continue;
        const b1 = computeSubnetBroadcast(info.address, info.netmask);
        const b2 = computeSubnetBroadcast(ip, info.netmask);
        if (b1 && b2 && b1 === b2) {
          transport = classifyLocalTransport(ifaceName, ip);
        }
      }
    }

    const entry = {
      deviceId: data.d,
      deviceName: String(data.n || 'Svorrent Device').slice(0, 48),
      platform: String(data.p || 'unknown').slice(0, 20),
      meshHash: String(data.m || ''),
      sameMesh: data.m === meshHash(local.meshId),
      ip,
      port: portNum,
      address,
      transport,
      lastSeenAt: Date.now(),
    };

    const existing = this.nearby.get(entry.deviceId);
    this.nearby.set(entry.deviceId, entry);

    // Automatically refresh known LAN address of paired peers
    const pairedPeer = this.identityStore.getPeer(entry.deviceId);
    if (pairedPeer) {
      if (!pairedPeer.lanAddresses?.includes(address) || pairedPeer.deviceName !== entry.deviceName) {
        this.identityStore.upsertPeer({
          deviceId: entry.deviceId,
          deviceName: entry.deviceName,
          platform: entry.platform,
          lanAddresses: [address],
          lastSeenAt: entry.lastSeenAt,
        });
      }
    }

    if (!existing || existing.address !== address) {
      this.emit('peer-discovered', entry);
    }
  }

  _pruneExpired(now = Date.now()) {
    for (const [id, entry] of this.nearby) {
      if (now - entry.lastSeenAt > NEARBY_TTL_MS) {
        this.nearby.delete(id);
      }
    }
  }

  getNearbyPeers() {
    this._pruneExpired();
    return Array.from(this.nearby.values());
  }

  getNearbyPeer(deviceId) {
    this._pruneExpired();
    return this.nearby.get(deviceId) || null;
  }
}
