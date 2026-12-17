// Multi-Network Traffic Aggregation & Real Hardware Interface Bonding Engine
// Inspired by Plexo: binds discrete peer connections to specific local
// network interfaces (Wi-Fi, Ethernet, Mobile Hotspot) to aggregate bandwidth.

import os from 'node:os';
import net from 'node:net';
import dgram from 'node:dgram';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { exec, execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Pre-allocated RFC 1035 valid 17-byte DNS root query buffer for zero-allocation keepalive
const DNS_KEEPALIVE_QUERY = Buffer.from([
  0x12, 0x34, // Transaction ID
  0x01, 0x00, // Flags: Standard query, recursion desired
  0x00, 0x01, // Questions: 1
  0x00, 0x00, // Answer RRs: 0
  0x00, 0x00, // Authority RRs: 0
  0x00, 0x00, // Additional RRs: 0
  0x00,       // QNAME: root (.)
  0x00, 0x02, // QTYPE: NS (0x0002)
  0x00, 0x01, // QCLASS: IN (0x0001)
]);

// Pre-allocated XML plist payload for zero-subprocess macOS usbmuxd ListDevices check
const USBMUX_LIST_DEVICES_PACKET = (() => {
  const plist = '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
    + '<plist version="1.0"><dict>'
    + '<key>ClientVersionString</key><string>svorrent</string>'
    + '<key>MessageType</key><string>ListDevices</string>'
    + '<key>ProgName</key><string>svorrent</string>'
    + '</dict></plist>';
  const body = Buffer.from(plist, 'utf8');
  const header = Buffer.alloc(16);
  header.writeUInt32LE(body.length + 16, 0);
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(8, 8);
  header.writeUInt32LE(1, 12);
  return Buffer.concat([header, body]);
})();

function probeUsbmuxHasUsbDevice(connectFn = net.createConnection) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      resolve(val);
    };

    const sock = connectFn({ path: '/var/run/usbmuxd' });
    const timer = setTimeout(() => done(null), 1000);
    timer.unref?.();

    let buf = Buffer.alloc(0);
    sock.once('connect', () => {
      try {
        sock.write(USBMUX_LIST_DEVICES_PACKET);
      } catch {
        done(null);
      }
    });
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length >= 16) {
        const packetLen = buf.readUInt32LE(0);
        if (packetLen < 16 || packetLen > 256 * 1024) {
          done(null);
          return;
        }
        if (buf.length >= packetLen) {
          const xml = buf.subarray(16, packetLen).toString('utf8');
          done(xml.includes('<string>USB</string>'));
        }
      }
    });
    sock.once('error', () => done(null));
    sock.once('close', () => done(null));
  });
}

function getInterfaceSignature() {
  const ifaces = os.networkInterfaces() || {};
  return Object.entries(ifaces)
    .map(([dev, addrs]) => {
      if (!Array.isArray(addrs)) return `${dev}:`;
      const v4 = addrs
        .filter((a) => (a.family === 'IPv4' || a.family === 4) && !a.internal)
        .map((a) => a.address)
        .sort()
        .join(',');
      const v6 = addrs
        .filter((a) => (a.family === 'IPv6' || a.family === 6) && !a.internal && isUsableIpv6(a.address))
        .map((a) => normalizeIpAddress(a.address))
        .sort()
        .join(',');
      return `${dev}:${v4};${v6}`;
    })
    .sort()
    .join('|');
}

function getTetherDaemonBin() {
  const privilegedSub = '/Library/PrivilegedHelperTools/com.svorrent.tetherd/svorrent-tetherd';
  if (fs.existsSync(privilegedSub)) return privilegedSub;
  const privileged = '/Library/PrivilegedHelperTools/svorrent-tetherd';
  if (fs.existsSync(privileged)) return privileged;
  return path.resolve(__dirname, '../bin/svorrent-tetherd');
}

function getBundledTetherBin() {
  const bundled = path.resolve(__dirname, '../bin/svorrent-tetherd');
  if (fs.existsSync(bundled)) return bundled;
  return getTetherDaemonBin();
}

export function classifyInterface(name = '', device = '') {
  const s = `${name || ''} ${device || ''}`.toLowerCase();
  if (/wi-?fi|wireless|wlan|airport|802\.11/.test(s)) return 'wifi';
  if (/usb.*(lan|ethernet)|ethernet|lan|gigabit/.test(s)) return 'ethernet';
  if (/iphone|ipad|tether|hotspot|cellular|mobile|usb|rndis|feth|samsung|android/.test(s)) return 'cellular';
  if (/bridge|thunderbolt bridge/.test(s)) return 'bridge';
  if (/vpn|wireguard|wg\d*|tailscale|utun|tun\d*|tap\d*|ppp|ipsec/.test(s)) return 'vpn';
  return 'other';
}

export function isUsableIpv4(address) {
  return typeof address === 'string' && net.isIPv4(address) && !address.startsWith('169.254.') &&
    address !== '0.0.0.0' && !address.startsWith('127.');
}

export function normalizeIpAddress(address) {
  if (typeof address !== 'string') return '';
  let clean = address.trim();
  const zoneIdx = clean.indexOf('%');
  if (zoneIdx !== -1) clean = clean.slice(0, zoneIdx);
  if (clean.toLowerCase().startsWith('::ffff:')) {
    const v4 = clean.slice(7);
    if (net.isIPv4(v4)) return v4;
  }
  return net.isIPv6(clean) ? clean.toLowerCase() : clean;
}

export function isUsableIpv6(address) {
  const clean = normalizeIpAddress(address);
  if (!net.isIPv6(clean)) return false;
  if (clean === '::' || clean === '::1') return false;
  // Exclude link-local (fe80::/10), multicast (ff00::/8), and private ULA (fc00::/7)
  if (/^(fe[89ab]|ff|f[cd])/i.test(clean)) return false;
  return true;
}

function normalizeIpv4(address) {
  return normalizeIpAddress(address);
}

async function getMacHardwarePortNames() {
  const map = new Map();
  if (process.platform !== 'darwin') return map;

  try {
    const { stdout } = await execAsync('networksetup -listallhardwareports');
    const blocks = stdout.split(/\n\s*\n/);
    for (const block of blocks) {
      const lines = block.split('\n');
      let port = null;
      let device = null;
      for (const line of lines) {
        if (line.startsWith('Hardware Port:')) {
          port = line.replace('Hardware Port:', '').trim();
        } else if (line.startsWith('Device:')) {
          device = line.replace('Device:', '').trim();
        }
      }
      if (device && port) {
        map.set(device, port);
      }
    }
  } catch {}

  try {
    const { stdout } = await execAsync('networksetup -listnetworkserviceorder');
    for (const match of stdout.matchAll(/Hardware Port:\s*([^,]+),\s*Device:\s*([a-zA-Z0-9]+)/g)) {
      const port = match[1].trim();
      const device = match[2].trim();
      if (device && port && !map.has(device)) {
        map.set(device, port);
      }
    }
  } catch {}

  // Detect dynamic Apple USB NCM network interfaces (iPhone / iPad USB tethering)
  try {
    const { stdout } = await execAsync('ioreg -r -n AppleUSBNCM11Data -l');
    const matches = [...stdout.matchAll(/"BSD Name"\s*=\s*"([^"]+)"/g)].map((m) => m[1]);
    for (const bsdName of matches) {
      if (bsdName.startsWith('en') && !map.has(bsdName)) {
        map.set(bsdName, 'iPhone USB');
      }
    }
  } catch {}

  return map;
}

export class NetworkManager {
  constructor(clientProvider) {
    this.getClient = clientProvider;
    this.disabledIds = new Set();
    this.hardwarePorts = new Map();
    this.roundRobinIndex = 0;
    this.wireToInterface = new WeakMap();
    this.socketToInterface = new WeakMap();
    this.wireToSocket = new WeakMap();
    this.baseMaxConns = this.getClient()?.maxConns || 180;
    this.stats = new Map(); // id -> { downloaded: 0, uploaded: 0, currentDown: 0, currentUp: 0, peers: 0, history: [], upHistory: [] }
    this.usbTetherDevice = { found: false, name: null };
    this.iosDevice = { found: false, detected: false, name: null, locked: false };
    this.isTetherDaemonRunning = false;
    this.fethLinkLocalTicks = new Map();
    this.isRecoveringTether = false;
    this._lastIfaceSignature = getInterfaceSignature();
    this._lastLaunchctlCheckAt = 0;
    this._rebalanceTargetId = null;
    this._lastStarvationRebalanceAt = new Map();
    this._lastTrackerBoostAt = new WeakMap();

    // Hook net.connect first and sync transport mode immediately so even startup dials bind accurately
    this.hookNetConnect();
    this.syncTransportMode();

    // Start background scanner
    this.refreshHardwarePorts();
    this.checkUsbTether({ forceLaunchctl: true });
    this.checkIosDevice();
    this.tickCount = 0;
    this.intervalId = setInterval(() => {
      this.tickCount++;
      const currentSig = getInterfaceSignature();
      const ifaceChanged = currentSig !== this._lastIfaceSignature;
      if (ifaceChanged) {
        this._lastIfaceSignature = currentSig;
      }

      if (ifaceChanged || this.tickCount % 60 === 0) {
        this.refreshHardwarePorts();
      }
      const tetherInterval = this.fethLinkLocalTicks.size > 0 ? 5 : 15;
      if (ifaceChanged || this.tickCount % tetherInterval === 0) {
        this.checkUsbTether({ forceLaunchctl: ifaceChanged });
      }
      if (ifaceChanged || this.tickCount % 10 === 0) {
        this.checkIosDevice();
      }
      if (this.tickCount % 3 === 0) {
        this.sendHeartbeat();
      }
      this.tick();
    }, 1000);
    this.intervalId.unref?.();
  }

  async recoverUsbTether() {
    if (this.isRecoveringTether || process.platform !== 'darwin') return;
    this.isRecoveringTether = true;
    try {
      const tetherBin = getBundledTetherBin();
      await execFileAsync(tetherBin, ['--recover'], { timeout: 5000 });
    } catch {
      // Recovery is best-effort
    } finally {
      this.isRecoveringTether = false;
    }
  }

  async checkUsbTether({ forceLaunchctl = false } = {}) {
    const rawIfaces = os.networkInterfaces() || {};
    const hasConnectedFeth = Object.entries(rawIfaces).some(
      ([dev, addrs]) => dev.startsWith('feth') && Array.isArray(addrs) && addrs.some((a) => isUsableIpv4(a.address))
    );

    // Avoid spawning a separate libusb enumeration when feth is already online and identified
    if (!hasConnectedFeth || !this.usbTetherDevice?.found) {
      try {
        const tetherBin = getTetherDaemonBin();
        const { stdout } = await execFileAsync(tetherBin, ['--list'], { timeout: 4000 });
        if (stdout.includes('RNDIS devices found:')) {
          let deviceName = 'Android Device';
          if (stdout.includes('04e8:')) deviceName = 'Samsung Galaxy';
          else if (stdout.includes('18d1:')) deviceName = 'Google Pixel';
          else if (stdout.includes('2717:')) deviceName = 'Xiaomi / Redmi';
          else if (stdout.includes('2a70:')) deviceName = 'OnePlus';
          else if (stdout.includes('22b8:')) deviceName = 'Motorola';
          else if (stdout.includes('0fce:')) deviceName = 'Sony Xperia';
          else if (stdout.includes('12d1:')) deviceName = 'Huawei / Honor';

          this.usbTetherDevice = {
            found: true,
            name: deviceName,
            details: stdout.trim(),
          };
        } else {
          this.usbTetherDevice = { found: false, name: null };
        }
      } catch {
        this.usbTetherDevice = { found: false, name: null };
      }
    }

    const now = Date.now();
    if (forceLaunchctl || !this._lastLaunchctlCheckAt || (now - this._lastLaunchctlCheckAt) >= 30000) {
      this._lastLaunchctlCheckAt = now;
      try {
        const { stdout } = await execFileAsync('launchctl', ['print', 'system/com.svorrent.tetherd'], { timeout: 4000 });
        this.isTetherDaemonRunning = stdout.includes('state = running');
      } catch {
        this.isTetherDaemonRunning = false;
      }
    }
  }

  async checkIosDevice() {
    if (process.platform !== 'darwin') {
      this.iosDevice = { found: false, detected: false, name: null, locked: false };
      return;
    }

    // Fast pure-Node usbmuxd check (~1-2ms, zero subprocesses) before invoking Python lockdownd probe.
    const hasUsbIos = await probeUsbmuxHasUsbDevice(this.originalConnect || net.createConnection);
    if (hasUsbIos === false) {
      this.iosDevice = { found: false, detected: false, name: null, locked: false };
      return;
    }

    try {
      const pyScript = `
import socket, plistlib, struct, ssl, tempfile, json

try:
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(1.0)
    s.connect("/var/run/usbmuxd")
    req = {"MessageType": "ListDevices", "ClientVersionString": "svorrent", "ProgName": "svorrent"}
    p = plistlib.dumps(req)
    s.sendall(struct.pack("<IIII", len(p) + 16, 1, 8, 1) + p)
    l = struct.unpack("<IIII", s.recv(16))[0]
    devs = plistlib.loads(s.recv(l - 16)).get("DeviceList", [])
    usb_devs = [d for d in devs if d.get("Properties", {}).get("ConnectionType") == "USB"]
    if not usb_devs:
        print(json.dumps({"detected": False}))
        exit(0)

    dev = usb_devs[0]["Properties"]
    dev_id = dev["DeviceID"]
    serial = dev["SerialNumber"]

    req2 = {"MessageType": "ReadPairRecord", "PairRecordID": serial, "ClientVersionString": "svorrent", "ProgName": "svorrent"}
    p2 = plistlib.dumps(req2)
    s.sendall(struct.pack("<IIII", len(p2) + 16, 1, 8, 1) + p2)
    l2 = struct.unpack("<IIII", s.recv(16))[0]
    rec_resp = plistlib.loads(s.recv(l2 - 16))
    rec_data = rec_resp.get("PairRecordData")
    if not rec_data:
        print(json.dumps({"detected": True, "paired": False, "locked": True, "name": "iPhone"}))
        exit(0)
    record = plistlib.loads(rec_data)

    s2 = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s2.settimeout(1.0)
    s2.connect("/var/run/usbmuxd")
    req_conn = {"MessageType": "Connect", "DeviceID": dev_id, "PortNumber": socket.htons(62078), "ClientVersionString": "svorrent", "ProgName": "svorrent"}
    p_conn = plistlib.dumps(req_conn)
    s2.sendall(struct.pack("<IIII", len(p_conn) + 16, 1, 8, 1) + p_conn)
    l_conn = struct.unpack("<IIII", s2.recv(16))[0]
    s2.recv(l_conn - 16)

    def send_plist(sock, obj):
        data = plistlib.dumps(obj)
        sock.sendall(struct.pack(">I", len(data)) + data)

    def recv_plist(sock):
        hdr = sock.recv(4)
        if not hdr: return None
        length = struct.unpack(">I", hdr)[0]
        data = b""
        while len(data) < length:
            data += sock.recv(length - len(data))
        return plistlib.loads(data)

    send_plist(s2, {"Request": "StartSession", "HostID": record["HostID"], "SystemBUID": record["SystemBUID"]})
    recv_plist(s2)

    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    with tempfile.NamedTemporaryFile("wb", delete=False) as f_cert, tempfile.NamedTemporaryFile("wb", delete=False) as f_key:
        f_cert.write(record["HostCertificate"])
        f_cert.flush()
        f_key.write(record["HostPrivateKey"])
        f_key.flush()
        ctx.load_cert_chain(f_cert.name, f_key.name)

    ssl_sock = ctx.wrap_socket(s2)
    send_plist(ssl_sock, {"Request": "GetValue", "Key": "PasswordProtected"})
    is_locked = recv_plist(ssl_sock).get("Value", False)

    send_plist(ssl_sock, {"Request": "GetValue", "Key": "DeviceName"})
    dev_name = recv_plist(ssl_sock).get("Value", "iPhone")

    print(json.dumps({"detected": True, "paired": True, "locked": bool(is_locked), "name": dev_name}))
except Exception as e:
    print(json.dumps({"detected": False, "error": str(e)}))
`;
      const { stdout } = await execFileAsync('/usr/bin/python3', ['-c', pyScript], { timeout: 3000 });
      const parsed = JSON.parse(stdout.trim());
      if (parsed?.detected) {
        this.iosDevice = {
          found: true,
          detected: true,
          name: parsed.name || 'iPhone',
          locked: !!parsed.locked,
        };
        return;
      }
    } catch {}

    // Fallback: check ioreg for connected Apple USB mobile device
    try {
      const { stdout } = await execAsync('ioreg -p IOUSB -l -w0 -r -n iPhone');
      if (stdout.includes('"idVendor" = 1452')) {
        this.iosDevice = {
          found: true,
          detected: true,
          name: 'iPhone',
          locked: false,
        };
        return;
      }
    } catch {}

    this.iosDevice = { found: false, detected: false, name: null, locked: false };
  }

  // Keep active cellular tether links from becoming idle.
  // When idle, Android shuts down USB tethering gadget mode after 60-120 seconds.
  // Sending a tiny 17-byte DNS root query keeps the link alive bidirectional with negligible data (~30KB/hr).
  sendHeartbeat() {
    const ifaces = this.getAllInterfaces();
    for (const iface of ifaces) {
      if (this.disabledIds.has(iface.id)) continue;
      if (iface.type !== 'cellular') continue;
      if (!iface.ip || !iface.connected) continue;

      // If interface is already actively downloading/uploading, skip probe.
      // For feth* Android USB tether links, always probe unless actively downloading,
      // because unallocated upload shares during seeding can report currentUp > 0
      // even when no packets are traversing the USB tether.
      const st = this.stats?.get(iface.id);
      const isFeth = Boolean(iface.device?.startsWith('feth') || iface.id?.startsWith('feth'));
      if (st && (st.currentDown > 1024 || (!isFeth && st.currentUp > 1024))) {
        continue;
      }

      try {
        const sock = dgram.createSocket('udp4');
        let closed = false;
        const close = () => {
          if (!closed) {
            closed = true;
            try { sock.close(); } catch {}
          }
        };
        const timer = setTimeout(close, 2000);
        timer.unref?.();
        sock.once('close', () => clearTimeout(timer));
        sock.once('error', close);
        sock.once('message', close);
        sock.bind(0, iface.ip, () => {
          sock.send(DNS_KEEPALIVE_QUERY, 53, '1.1.1.1', (err) => {
            if (err) close();
          });
        });
      } catch {}
    }
  }

  async refreshHardwarePorts() {
    this.hardwarePorts = await getMacHardwarePortNames();
  }

  async rescan() {
    this._lastIfaceSignature = getInterfaceSignature();
    await Promise.allSettled([
      this.refreshHardwarePorts(),
      this.checkUsbTether({ forceLaunchctl: true }),
      this.checkIosDevice(),
    ]);
    this.tick();
    return this.getSnapshot();
  }

  hookNetConnect() {
    const originalConnect = net.connect;
    this.originalConnect = originalConnect;
    const self = this;

    const shouldBlockDisabledFamily = (family) => {
      if (!self.disabledIds || self.disabledIds.size === 0) return false;
      try {
        const all = self.getAllInterfaces();
        const hasDisabledForFamily = all.some((i) =>
          i.connected && self.disabledIds.has(i.id) && (family === 6 ? Boolean(i.ipv6) : isUsableIpv4(i.ip))
        );
        const hasEnabledForFamily = all.some((i) =>
          i.connected && !self.disabledIds.has(i.id) && (family === 6 ? Boolean(i.ipv6) : isUsableIpv4(i.ip))
        );
        return hasDisabledForFamily && !hasEnabledForFamily;
      } catch {
        return false;
      }
    };

    const createBlockedSocket = (family) => {
      const sock = new net.Socket();
      queueMicrotask(() => {
        if (!sock.destroyed) {
          sock.destroy(Object.assign(new Error(`All IPv${family} interfaces are disabled`), { code: 'EHOSTUNREACH' }));
        }
      });
      return sock;
    };

    const resolvePeerBinding = (port, host) => {
      const numPort = Number(port);
      if (!numPort || numPort === 80 || numPort === 443 || typeof host !== 'string') {
        return { chosen: null, localAddress: null, family: null, block: false };
      }
      const cleanHost = normalizeIpAddress(host);
      if (net.isIPv4(cleanHost) && !cleanHost.startsWith('127.')) {
        const chosen = self.pickInterface({ family: 4 });
        if (chosen && chosen.ip) {
          return { chosen, localAddress: chosen.ip, family: 4, block: false };
        }
        return { chosen: null, localAddress: null, family: 4, block: shouldBlockDisabledFamily(4) };
      }
      if (net.isIPv6(cleanHost) && cleanHost !== '::1' && !/^fe[89ab]/i.test(cleanHost)) {
        const chosen = self.pickInterface({ family: 6 });
        if (chosen && chosen.ipv6) {
          return { chosen, localAddress: chosen.ipv6, family: 6, block: false };
        }
        return { chosen: null, localAddress: null, family: 6, block: shouldBlockDisabledFamily(6) };
      }
      return { chosen: null, localAddress: null, family: null, block: false };
    };

    this.connectHook = net.connect = function (...args) {
      let opts = args[0];
      let cb = args[1];

      if (typeof opts === 'number') {
        const port = opts;
        const host = typeof args[1] === 'string' ? args[1] : 'localhost';
        cb = typeof args[1] === 'function' ? args[1] : args[2];
        const binding = resolvePeerBinding(port, host);
        if (binding.block) return createBlockedSocket(binding.family);
        opts = { port, host };
        if (binding.localAddress) {
          opts.localAddress = binding.localAddress;
          if (binding.family === 6) opts.family = 6;
        }
        const socket = originalConnect.call(this, opts, cb);
        if (binding.chosen) {
          self.socketToInterface.set(socket, binding.chosen.id);
        }
        return socket;
      } else if (opts && typeof opts === 'object') {
        let chosen = null;
        if (!opts.path && opts.port && !opts.localAddress && typeof opts.host === 'string') {
          const binding = resolvePeerBinding(opts.port, opts.host);
          if (binding.block) return createBlockedSocket(binding.family);
          chosen = binding.chosen;
          if (binding.localAddress) {
            opts = binding.family === 6
              ? { ...opts, localAddress: binding.localAddress, family: 6 }
              : { ...opts, localAddress: binding.localAddress };
            args[0] = opts;
          }
        }
        const socket = originalConnect.apply(this, args);
        if (chosen) {
          self.socketToInterface.set(socket, chosen.id);
        }
        return socket;
      }
      return originalConnect.apply(this, args);
    };
  }

  destroy() {
    clearInterval(this.intervalId);
    if (net.connect === this.connectHook) net.connect = this.originalConnect;
  }

  findInterfaceByLocalAddress(localAddress, ifaces = null) {
    const normalized = normalizeIpAddress(localAddress);
    if (!normalized) return null;
    const list = ifaces || this.getAllInterfaces();
    return list.find((entry) => {
      if (Array.isArray(entry.addresses) && entry.addresses.includes(normalized)) return true;
      if (entry.ip && normalizeIpAddress(entry.ip) === normalized) return true;
      if (entry.ipv6 && normalizeIpAddress(entry.ipv6) === normalized) return true;
      return false;
    }) || null;
  }

  trackWire(torrent, wire) {
    // WebTorrent keeps the socket on Peer, not on its protocol Wire.
    const peer = Array.from(torrent._peers?.values() || []).find((entry) => entry.wire === wire);
    if (peer?.conn) this.wireToSocket.set(wire, peer.conn);
    const socket = peer?.conn || wire.conn;
    if (!socket) return;
    const iface = socket.localAddress ? this.findInterfaceByLocalAddress(socket.localAddress) : null;
    const id = iface?.id || this.socketToInterface.get(socket);
    if (id) this.wireToInterface.set(wire, id);
  }

  syncTransportMode(ifaces = null) {
    const client = typeof this.getClient === 'function' ? this.getClient() : null;
    if (!client) return [];
    const list = ifaces || this.getAllInterfaces();
    const availableActiveIds = list
      .filter((i) => i.connected && !this.disabledIds.has(i.id))
      .map((i) => i.id);

    // Dynamic swarm connection scaling (Plexo pattern):
    // Scales total maxConns based on the number of bonded interfaces
    if (availableActiveIds.length > 0 && typeof client.maxConns === 'number') {
      const targetConns = Math.min(260, Math.max(this.baseMaxConns || 180, 90 * availableActiveIds.length));
      if (client.maxConns !== targetConns) {
        client.maxConns = targetConns;
      }
    }

    // Dynamic uTP transport mode:
    // Use uTP on a single adapter for NAT hole-punching and broader peer reachability,
    // and switch outgoing connections to TCP-only when 2+ adapters are bonded so every
    // peer socket binds deterministically to a specific local interface via hookNetConnect.
    if (typeof client.utp === 'boolean') {
      if (typeof this._utpSupportedByClient !== 'boolean') {
        this._utpSupportedByClient = client.utp;
      }
      if (this._utpSupportedByClient) {
        const shouldUseUtp = availableActiveIds.length <= 1;
        if (client.utp !== shouldUseUtp) {
          client.utp = shouldUseUtp;
        }
      }
    }

    return availableActiveIds;
  }

  getAllInterfaces() {
    const ifaces = os.networkInterfaces();
    const list = [];

    // Collect physically connected network interfaces with IPv4 and/or global IPv6 addresses
    for (const [device, addrs] of Object.entries(ifaces)) {
      if (!Array.isArray(addrs) || addrs.length === 0) continue;

      let primaryIpv4 = null;
      let fallbackIpv4 = null;
      const ipv6Addresses = [];
      const allAddresses = new Set();

      for (const addr of addrs) {
        if (!addr || addr.internal || !addr.address) continue;
        const normalized = normalizeIpAddress(addr.address);
        if (normalized) allAddresses.add(normalized);

        if (addr.family === 'IPv4' || addr.family === 4) {
          if (isUsableIpv4(addr.address)) {
            if (!primaryIpv4) primaryIpv4 = addr;
          } else if (!fallbackIpv4) {
            fallbackIpv4 = addr;
          }
        } else if (addr.family === 'IPv6' || addr.family === 6) {
          if (isUsableIpv6(addr.address) && !ipv6Addresses.includes(normalized)) {
            ipv6Addresses.push(normalized);
          }
        }
      }

      const chosenIpv4 = primaryIpv4 || fallbackIpv4;
      const primaryIpv6 = ipv6Addresses[0] || null;
      // Skip link-local-only virtual interfaces (e.g. awdl0, llw0, utun) with neither IPv4 nor global IPv6
      if (!chosenIpv4 && !primaryIpv6) continue;

      let humanName = this.hardwarePorts.get(device);
      if (!humanName) {
        if (device.startsWith('feth')) {
          const devName = this.usbTetherDevice?.name || 'Android Device';
          humanName = `Android USB Tethering (${devName})`;
        } else if (device.startsWith('en')) {
          humanName = `Interface (${device})`;
        } else {
          humanName = device;
        }
      }
      const type = classifyInterface(humanName, device);
      const hasUsableV4 = Boolean(primaryIpv4);
      const linkLocal = !hasUsableV4 && !primaryIpv6 && Boolean(chosenIpv4?.address?.startsWith('169.254.'));
      list.push({
        id: device,
        device,
        name: humanName,
        ip: chosenIpv4?.address || primaryIpv6,
        ipv6: primaryIpv6,
        ipv6Addresses,
        addresses: Array.from(allAddresses),
        netmask: chosenIpv4?.netmask || '',
        mac: chosenIpv4?.mac || addrs.find((a) => a?.mac)?.mac || '',
        type,
        connected: hasUsableV4 || Boolean(primaryIpv6),
        statusReason: linkLocal ? 'link-local' : null,
      });
    }

    return list;
  }

  /**
   * Plexo fewest-peers-first load balancing:
   * Selects the interface currently handling the fewest active peer connections.
   * A faster network naturally pulls more torrent blocks because its peers answer
   * requests quicker and request queues stay replenished.
   */
  pickInterface({ family = 4 } = {}) {
    const available = this.getAllInterfaces().filter((iface) => {
      if (!iface.connected || this.disabledIds.has(iface.id)) return false;
      if (family === 6) return Boolean(iface.ipv6);
      return Boolean(iface.ip && isUsableIpv4(iface.ip));
    });
    if (available.length === 0) return null;
    if (available.length === 1) return available[0];

    if (this._rebalanceTargetId) {
      const pinned = available.find((iface) => iface.id === this._rebalanceTargetId);
      if (pinned) {
        return pinned;
      }
    }

    const client = typeof this.getClient === 'function' ? this.getClient() : null;
    const ifaceDownPeers = new Map();
    const ifaceTotalPeers = new Map();
    let totalMeasuredDown = 0;
    for (const iface of available) {
      ifaceDownPeers.set(iface.id, 0);
      ifaceTotalPeers.set(iface.id, this.stats?.get(iface.id)?.peers ?? 0);
      totalMeasuredDown += this.stats?.get(iface.id)?.currentDown ?? 0;
    }

    let hasActiveDownloads = false;
    if (client?.torrents) {
      for (const t of client.torrents) {
        if (t.destroyed || t.paused) continue;
        const isDownloading = !t.done;
        if (isDownloading) hasActiveDownloads = true;

        const countedSockets = new WeakSet();
        if (t.wires) {
          for (const wire of t.wires) {
            if (wire.destroyed) continue;
            const sock = this.wireToSocket?.get(wire) || wire.conn;
            if (sock) countedSockets.add(sock);
            const ifaceId = this.wireToInterface?.get(wire) || (sock ? this.socketToInterface?.get(sock) : null);
            if (ifaceId && ifaceDownPeers.has(ifaceId) && isDownloading) {
              ifaceDownPeers.set(ifaceId, ifaceDownPeers.get(ifaceId) + 1);
            }
          }
        }

        // Also count in-flight pending outgoing sockets so initial peer bursts distribute
        // evenly across adapters before TCP handshakes finish.
        if (isDownloading && t._peers && typeof t._peers.values === 'function') {
          for (const peer of t._peers.values()) {
            if (!peer || peer.destroyed || peer.connected) continue;
            const sock = peer.conn;
            if (!sock || sock.destroyed || countedSockets.has(sock)) continue;
            const pendingId = this.socketToInterface?.get(sock);
            if (pendingId && ifaceDownPeers.has(pendingId)) {
              ifaceDownPeers.set(pendingId, ifaceDownPeers.get(pendingId) + 1);
            }
          }
        }
      }
    }

    let minDownPeersOnAny = Infinity;
    for (const iface of available) {
      const dp = ifaceDownPeers.get(iface.id) || 0;
      if (dp < minDownPeersOnAny) minDownPeersOnAny = dp;
    }
    const useThroughputWeighting = hasActiveDownloads && minDownPeersOnAny >= 4 && totalMeasuredDown > 64 * 1024;
    const avgDown = available.length > 0 ? totalMeasuredDown / available.length : 0;

    let best = null;
    let minScore = Infinity;

    for (let index = 0; index < available.length; index++) {
      const iface = available[(this.roundRobinIndex + index) % available.length];
      const downPeers = ifaceDownPeers.get(iface.id) || 0;
      const totalPeers = ifaceTotalPeers.get(iface.id) || 0;

      // Once every bonded adapter has at least 4 active download peers, weight peer capacity
      // by live download throughput so faster adapters (e.g. Wi-Fi / Ethernet) receive proportionally
      // more peer slots instead of being bottlenecked 50/50 by a slower cellular tether.
      let effectiveDownPeers = downPeers;
      if (useThroughputWeighting) {
        const currentDown = this.stats?.get(iface.id)?.currentDown ?? 0;
        const speedWeight = Math.max(0.4, Math.min(2.5, (currentDown + 65536) / (avgDown + 65536)));
        effectiveDownPeers = downPeers / speedWeight;
      }

      const score = hasActiveDownloads
        ? (effectiveDownPeers * 100) + totalPeers
        : totalPeers;

      if (score < minScore) {
        minScore = score;
        best = iface;
      }
    }

    this.roundRobinIndex = (available.indexOf(best) + 1) % available.length;

    return best;
  }

  getWireInterface(wire) {
    if (!wire) return null;
    const ifaces = this.getAllInterfaces();
    const ifaceId = this.wireToInterface?.get(wire);
    if (ifaceId) {
      const found = ifaces.find((i) => i.id === ifaceId);
      if (found) return found;
    }
    const socket = this.wireToSocket?.get(wire) || wire.conn;
    if (socket?.localAddress) {
      const matched = this.findInterfaceByLocalAddress(socket.localAddress, ifaces);
      if (matched) {
        this.wireToInterface?.set(wire, matched.id);
        return matched;
      }
    }
    if (socket && this.socketToInterface?.has(socket)) {
      const mappedId = this.socketToInterface.get(socket);
      const found = ifaces.find((i) => i.id === mappedId);
      if (found) return found;
    }
    return null;
  }

  rebalanceActiveTorrents(targetIds = [], availableActiveIds = []) {
    const client = typeof this.getClient === 'function' ? this.getClient() : null;
    if (!client?.torrents || targetIds.length === 0 || availableActiveIds.length < 2) return 0;

    // Ensure uTP is disabled and maxConns is scaled BEFORE any redial happens
    this.syncTransportMode();

    const allIfaces = this.getAllInterfaces();
    const ifaceById = new Map(allIfaces.map((i) => [i.id, i]));
    const targetSet = new Set(targetIds.filter((id) => availableActiveIds.includes(id) && !this.disabledIds.has(id)));
    if (targetSet.size === 0) return 0;
    const validTargets = Array.from(targetSet);
    let redialCount = 0;

    const dialOnTarget = (torrent, addr, targetId) => {
      if (!addr || typeof torrent.addPeer !== 'function') return false;
      const prev = this._rebalanceTargetId;
      this._rebalanceTargetId = targetId;
      try {
        return Boolean(torrent.addPeer(addr));
      } catch {
        return false;
      } finally {
        this._rebalanceTargetId = prev;
      }
    };

    const drainOnTarget = (torrent, targetId, maxDrains = 12) => {
      if (typeof torrent._drain !== 'function' || !Array.isArray(torrent._queue) || torrent._queue.length === 0) {
        return 0;
      }
      const prev = this._rebalanceTargetId;
      this._rebalanceTargetId = targetId;
      let drained = 0;
      try {
        const before = torrent._queue.length;
        const limit = Math.min(maxDrains, before);
        for (let i = 0; i < limit; i++) {
          const prevLen = torrent._queue.length;
          try { torrent._drain(); } catch { break; }
          if (torrent._queue.length < prevLen) {
            drained += prevLen - torrent._queue.length;
          } else {
            break;
          }
        }
      } finally {
        this._rebalanceTargetId = prev;
      }
      return drained;
    };

    const now = Date.now();
    if (!this._lastTrackerBoostAt) this._lastTrackerBoostAt = new WeakMap();

    for (const t of client.torrents) {
      if (!t || t.destroyed || t.paused || t.done) continue;

      // 1. Trigger DHT lookup immediately and rate-limit tracker re-announces (>= 90s cooldown)
      // so trackers never throttle or ban Svorrent for aggressive announces.
      try {
        const lastBoost = this._lastTrackerBoostAt.get(t) || 0;
        if ((now - lastBoost) >= 90000 && t.discovery?.tracker?._trackers) {
          this._lastTrackerBoostAt.set(t, now);
          const opts = t.discovery.tracker._defaultAnnounceOpts({ event: 'started', numwant: 200 });
          for (const tr of t.discovery.tracker._trackers) {
            try { tr.announce(opts); } catch {}
          }
        }
        if (typeof t.discovery?._dhtAnnounce === 'function') {
          try { t.discovery._dhtAnnounce(); } catch {}
        }
        if (typeof client.dht?.lookup === 'function' && t.infoHash) {
          try { client.dht.lookup(t.infoHash); } catch {}
        }
      } catch {}

      // Count active + pending download peers per target interface on this torrent
      const targetLoad = new Map(validTargets.map((id) => [id, 0]));
      const activeAddrs = new Set();
      const activeWires = (t.wires || []).filter((w) => w && !w.destroyed);
      for (const wire of activeWires) {
        const remoteIp = normalizeIpAddress(wire.remoteAddress);
        if (remoteIp && wire.remotePort) {
          activeAddrs.add(net.isIPv6(remoteIp) ? `[${remoteIp}]:${wire.remotePort}` : `${remoteIp}:${wire.remotePort}`);
        }
        const sock = this.wireToSocket?.get(wire) || wire.conn;
        const localMatch = sock?.localAddress ? this.findInterfaceByLocalAddress(sock.localAddress, allIfaces) : null;
        const ifaceId = localMatch?.id || this.wireToInterface?.get(wire) || (sock ? this.socketToInterface?.get(sock) : null);
        if (ifaceId && targetLoad.has(ifaceId)) {
          targetLoad.set(ifaceId, targetLoad.get(ifaceId) + 1);
        }
      }

      if (t._peers && typeof t._peers.values === 'function') {
        for (const peer of t._peers.values()) {
          if (!peer || peer.destroyed || peer.connected) continue;
          const sock = peer.conn;
          if (sock && !sock.destroyed) {
            const pendingId = this.socketToInterface?.get(sock);
            if (pendingId && targetLoad.has(pendingId)) {
              targetLoad.set(pendingId, targetLoad.get(pendingId) + 1);
            }
          }
        }
      }

      // 2. First drain fresh queued peers directly onto each starved target adapter
      // before disconnecting any already-working peers.
      for (const targetId of validTargets) {
        const drained = drainOnTarget(t, targetId, 12);
        if (drained > 0) {
          targetLoad.set(targetId, (targetLoad.get(targetId) || 0) + drained);
          redialCount += drained;
        }
      }

      // 3. Immediately redial idle/known peers (clearing stale disconnected entries so
      // WebTorrent's duplicate guard and RECONNECT_WAIT backoff are bypassed).
      const candidateKnown = new Set();
      if (t._knownPeers) {
        for (const addr of t._knownPeers) {
          if (typeof addr === 'string' && !activeAddrs.has(addr)) candidateKnown.add(addr);
        }
      }
      if (t._peers && typeof t._peers.entries === 'function') {
        for (const [id, peer] of t._peers.entries()) {
          if (!peer || peer.connected || (peer.conn && !peer.conn.destroyed)) continue;
          const addr = peer.addr || (typeof id === 'string' && id.includes(':') ? id : null);
          if (addr && !activeAddrs.has(addr)) candidateKnown.add(addr);
        }
      }

      let targetCursor = 0;
      let knownDialed = 0;
      const maxKnownDials = 12 * validTargets.length;
      for (const addr of candidateKnown) {
        if (knownDialed >= maxKnownDials) break;
        const existingPeer = t._peers?.get?.(addr);
        if (existingPeer && !existingPeer.connected) {
          existingPeer.retries = 99;
          try { t.removePeer?.(addr); } catch {}
        }
        const targetId = validTargets[targetCursor % validTargets.length];
        targetCursor++;
        if (dialOnTarget(t, addr, targetId)) {
          targetLoad.set(targetId, (targetLoad.get(targetId) || 0) + 1);
          knownDialed++;
          redialCount++;
        }
      }

      // 4. Migrate a fair share of peers from overloaded adapters or unbound uTP wires
      // onto each newly joined/starved adapter, preserving the top fastest peer on the busy link
      // and matching IPv4/IPv6 compatibility with the target interface.
      if (activeWires.length >= 2) {
        const fairShare = Math.max(1, Math.floor(activeWires.length / availableActiveIds.length));
        const candidates = activeWires
          .map((wire) => {
            const sock = this.wireToSocket?.get(wire) || wire.conn;
            const localMatch = sock?.localAddress ? this.findInterfaceByLocalAddress(sock.localAddress, allIfaces) : null;
            const ifaceId = localMatch?.id || this.wireToInterface?.get(wire) || (sock ? this.socketToInterface?.get(sock) : null);
            const isUtp = Boolean(wire._utp || String(wire.type || '').toLowerCase().includes('utp'));
            const speed = typeof wire.downloadSpeed === 'function' ? (wire.downloadSpeed() || 0) : 0;
            const remoteIp = normalizeIpAddress(wire.remoteAddress);
            const isV4 = Boolean(remoteIp && net.isIPv4(remoteIp) && !remoteIp.startsWith('127.'));
            const isV6 = Boolean(remoteIp && net.isIPv6(remoteIp) && remoteIp !== '::1' && !/^fe[89ab]/i.test(remoteIp));
            const addr = (wire.remotePort && (isV4 || isV6))
              ? (isV6 ? `[${remoteIp}]:${wire.remotePort}` : `${remoteIp}:${wire.remotePort}`)
              : null;
            return { wire, ifaceId, isUtp, speed, choked: Boolean(wire.peerChoking), addr, family: isV6 ? 6 : 4 };
          })
          .filter((c) => c.addr && !targetSet.has(c.ifaceId));

        // Preserve the single fastest active TCP peer on the existing interface
        let fastestNonUtp = null;
        for (const c of candidates) {
          if (!c.isUtp && c.speed > 0 && (!fastestNonUtp || c.speed > fastestNonUtp.speed)) {
            fastestNonUtp = c;
          }
        }

        const migratable = candidates
          .filter((c) => c !== fastestNonUtp)
          .sort((a, b) => {
            if (a.isUtp !== b.isUtp) return a.isUtp ? -1 : 1;
            if (a.choked !== b.choked) return a.choked ? -1 : 1;
            return a.speed - b.speed;
          });

        const migrated = new Set();
        for (const targetId of validTargets) {
          const targetIface = ifaceById.get(targetId);
          const targetSupportsV4 = Boolean(targetIface && isUsableIpv4(targetIface.ip));
          const targetSupportsV6 = Boolean(targetIface && targetIface.ipv6);
          const currentLoad = targetLoad.get(targetId) || 0;
          let deficit = Math.min(6, fairShare - currentLoad);
          for (const pick of migratable) {
            if (deficit <= 0) break;
            if (migrated.has(pick)) continue;
            if (pick.family === 6 && !targetSupportsV6) continue;
            if (pick.family === 4 && !targetSupportsV4) continue;
            migrated.add(pick);

            let peerEntry = t._peers?.get?.(pick.addr);
            if (!peerEntry && t._peers && typeof t._peers.values === 'function') {
              peerEntry = Array.from(t._peers.values()).find((p) => p?.wire === pick.wire) || null;
            }
            if (peerEntry) {
              peerEntry.retries = 99;
              try {
                if (typeof t.removePeer === 'function') {
                  t.removePeer(peerEntry.id || pick.addr);
                } else {
                  pick.wire.destroy();
                }
              } catch {}
            } else {
              try { pick.wire.destroy(); } catch {}
            }

            if (dialOnTarget(t, pick.addr, targetId)) {
              targetLoad.set(targetId, (targetLoad.get(targetId) || 0) + 1);
              redialCount++;
            }
            deficit--;
          }
        }
      }

      // 5. Immediately drain queued peers onto the updated interface pool
      if (typeof t._drain === 'function' && Array.isArray(t._queue) && t._queue.length > 0) {
        const drainLimit = Math.min(16, t._queue.length);
        for (let i = 0; i < drainLimit; i++) {
          try { t._drain(); } catch { break; }
        }
      }
    }

    return redialCount;
  }

  toggleInterface(id, enabled) {
    if (enabled) {
      this.disabledIds.delete(id);
      const activeIds = this.syncTransportMode();
      if (activeIds.includes(id) && activeIds.length > 1) {
        this.rebalanceActiveTorrents([id], activeIds);
      }
    } else {
      this.disabledIds.add(id);
      this.syncTransportMode();
      const client = this.getClient();
      const ifaces = this.getAllInterfaces();
      if (client?.torrents) {
        for (const t of client.torrents) {
          if (t.wires) {
            for (const wire of t.wires) {
              const sock = this.wireToSocket?.get(wire) || wire.conn;
              const localMatch = sock?.localAddress ? this.findInterfaceByLocalAddress(sock.localAddress, ifaces) : null;
              const ifaceId = localMatch?.id || this.wireToInterface?.get(wire) || (sock ? this.socketToInterface?.get(sock) : null);
              if (ifaceId === id) {
                try { wire.destroy(); } catch {}
              }
            }
          }
        }
      }
    }
  }

  // Ticks every 1s to record live speeds and moving history per network adapter
  tick() {
    const client = this.getClient();
    if (!client) return;

    const ifaces = this.getAllInterfaces();
    const speedMap = new Map();
    const upMap = new Map();
    const peerMap = new Map();

    if (!this.fethLinkLocalTicks) this.fethLinkLocalTicks = new Map();
    let hasConnectedFeth = false;
    let hasAnyFeth = false;
    for (const iface of ifaces) {
      speedMap.set(iface.id, 0);
      upMap.set(iface.id, 0);
      peerMap.set(iface.id, 0);
      if (iface.device?.startsWith('feth')) {
        hasAnyFeth = true;
        if (iface.connected) {
          hasConnectedFeth = true;
          this.fethLinkLocalTicks.delete(iface.device);
        } else if (iface.statusReason === 'link-local') {
          const ticks = (this.fethLinkLocalTicks.get(iface.device) || 0) + 1;
          this.fethLinkLocalTicks.set(iface.device, ticks);
          if (ticks === 25 || (ticks > 25 && (ticks - 25) % 30 === 0)) {
            this.recoverUsbTether?.();
          }
        } else {
          this.fethLinkLocalTicks.delete(iface.device);
        }
      }
    }
    if (hasConnectedFeth) {
      this.fethLinkLocalTicks.delete('usb-unassigned');
    } else if (!hasAnyFeth && this.usbTetherDevice?.found) {
      const ticks = (this.fethLinkLocalTicks.get('usb-unassigned') || 0) + 1;
      this.fethLinkLocalTicks.set('usb-unassigned', ticks);
      if (ticks === 15 || (ticks > 15 && (ticks - 15) % 20 === 0)) {
        this.recoverUsbTether?.();
      }
    } else {
      this.fethLinkLocalTicks.delete('usb-unassigned');
    }

    const availableActiveIds = this.syncTransportMode(ifaces);

    // Detect newly attached/connected interfaces to dynamically rebalance active downloading swarms
    if (!this.previousActiveIds) this.previousActiveIds = new Set(availableActiveIds);
    const newlyConnectedIds = availableActiveIds.filter((id) => !this.previousActiveIds.has(id));
    this.previousActiveIds = new Set(availableActiveIds);

    if (newlyConnectedIds.length > 0 && availableActiveIds.length > 1) {
      this.rebalanceActiveTorrents(newlyConnectedIds, availableActiveIds);
    }

    // Plexo reconcile: if an adapter was unplugged or disabled, tear down its remaining wires
    // (both IPv4 and IPv6) so WebTorrent immediately redials on the remaining active interface(s).
    if (client.torrents) {
      for (const t of client.torrents) {
        if (!t.wires) continue;
        for (const wire of t.wires) {
          const sock = this.wireToSocket?.get(wire) || wire.conn;
          const localMatch = sock?.localAddress ? this.findInterfaceByLocalAddress(sock.localAddress, ifaces) : null;
          const assignedId = localMatch?.id || this.wireToInterface?.get(wire);
          if (assignedId && (!availableActiveIds.includes(assignedId) || this.disabledIds.has(assignedId))) {
            try { wire.destroy(); } catch {}
          }
        }
      }
    }

    // Collect throughput directly from all active torrent wires
    if (client.torrents && availableActiveIds.length > 0) {
      for (const t of client.torrents) {
        if (!t.wires) continue;
        let allocatedWireDown = 0;
        let allocatedWireUp = 0;
        const torrentIfaceWires = new Map();

        for (const wire of t.wires) {
          if (wire.destroyed) continue;
          let ifaceId = null;
          let attributedByFallback = false;
          const socket = this.wireToSocket.get(wire) || wire.conn;

          // 1. Direct kernel localAddress match (both IPv4 and global IPv6) on active physical interface
          if (socket?.localAddress) {
            const match = this.findInterfaceByLocalAddress(socket.localAddress, ifaces);
            if (match && !this.disabledIds.has(match.id)) ifaceId = match.id;
          }

          // 2. Fall back to socket mapping registered at connect()
          if (!ifaceId && socket && this.socketToInterface.has(socket)) {
            const mapped = this.socketToInterface.get(socket);
            if (availableActiveIds.includes(mapped) && !this.disabledIds.has(mapped)) {
              ifaceId = mapped;
            }
          }

          // 3. Reuse a previously observed assignment, or credit the OS default-route active adapter
          // for unbound sockets (e.g., incoming/uTP wires) so Networks totals never miss live traffic.
          if (!ifaceId || !availableActiveIds.includes(ifaceId)) {
            const existing = this.wireToInterface.get(wire);
            if (existing && availableActiveIds.includes(existing) && !this.disabledIds.has(existing)) {
              ifaceId = existing;
            } else if (availableActiveIds.length >= 1) {
              ifaceId = availableActiveIds[0];
              attributedByFallback = availableActiveIds.length > 1;
            }
          }

          if (ifaceId && !attributedByFallback) {
            this.wireToInterface.set(wire, ifaceId);
          }

          const downSpeed = typeof wire.downloadSpeed === 'function' ? wire.downloadSpeed() : 0;
          const upSpeed = typeof wire.uploadSpeed === 'function' ? wire.uploadSpeed() : 0;

          if (speedMap.has(ifaceId)) {
            allocatedWireDown += downSpeed;
            allocatedWireUp += upSpeed;
            speedMap.set(ifaceId, speedMap.get(ifaceId) + downSpeed);
            upMap.set(ifaceId, upMap.get(ifaceId) + upSpeed);
            peerMap.set(ifaceId, peerMap.get(ifaceId) + 1);
            torrentIfaceWires.set(ifaceId, (torrentIfaceWires.get(ifaceId) || 0) + 1);
          }
        }

        // Harmonize download and upload speeds: if t.downloadSpeed or t.uploadSpeed exceeds raw wire sum
        // (e.g. protocol overhead, recently closed wires, or webSeed/DHT traffic), allocate the remaining
        // throughput proportionally across this torrent's active interfaces.
        const totalTorrentDown = typeof t.downloadSpeed === 'number' ? t.downloadSpeed : 0;
        const unallocatedDown = Math.max(0, totalTorrentDown - allocatedWireDown);
        if (unallocatedDown > 0 && torrentIfaceWires.size > 0) {
          const totalWiresInTorrent = Array.from(torrentIfaceWires.values()).reduce((a, b) => a + b, 0);
          for (const [ifaceId, count] of torrentIfaceWires.entries()) {
            const share = Math.round(unallocatedDown * (count / totalWiresInTorrent));
            speedMap.set(ifaceId, (speedMap.get(ifaceId) || 0) + share);
          }
        }

        const totalTorrentUp = typeof t.uploadSpeed === 'number' ? t.uploadSpeed : 0;
        const unallocatedUp = Math.max(0, totalTorrentUp - allocatedWireUp);
        if (unallocatedUp > 0 && torrentIfaceWires.size > 0) {
          const totalWiresInTorrent = Array.from(torrentIfaceWires.values()).reduce((a, b) => a + b, 0);
          for (const [ifaceId, count] of torrentIfaceWires.entries()) {
            const share = Math.round(unallocatedUp * (count / totalWiresInTorrent));
            upMap.set(ifaceId, (upMap.get(ifaceId) || 0) + share);
          }
        }
      }
    }

    // Update cumulative counters and sparkline history (last 24 seconds)
    for (const iface of ifaces) {
      const id = iface.id;
      if (!this.stats.has(id)) {
        this.stats.set(id, {
          downloaded: 0,
          uploaded: 0,
          currentDown: 0,
          currentUp: 0,
          peers: 0,
          history: Array(24).fill(0),
          upHistory: Array(24).fill(0),
        });
      }
      const st = this.stats.get(id);
      if (!Array.isArray(st.history)) st.history = Array(24).fill(0);
      if (!Array.isArray(st.upHistory)) st.upHistory = Array(24).fill(0);
      const isEnabled = iface.connected && !this.disabledIds.has(id);
      const currentDown = isEnabled ? (speedMap.get(id) || 0) : 0;
      const currentUp = isEnabled ? (upMap.get(id) || 0) : 0;
      const peers = isEnabled ? (peerMap.get(id) || 0) : 0;

      st.currentDown = currentDown;
      st.currentUp = currentUp;
      st.peers = peers;
      st.downloaded += currentDown;
      st.uploaded += currentUp;

      st.history.push(currentDown);
      if (st.history.length > 24) {
        st.history.shift();
      }
      st.upHistory.push(currentUp);
      if (st.upHistory.length > 24) {
        st.upHistory.shift();
      }
    }

    // Starvation guard: if 2+ adapters are active and an active downloading torrent has
    // >= 3 wires while an enabled adapter is stuck at 0 active peers, proactively rebalance
    // onto the starved adapter (with a 25s per-adapter cooldown to avoid churn).
    if (availableActiveIds.length > 1 && newlyConnectedIds.length === 0 && client.torrents) {
      const hasMultiPeerDownload = client.torrents.some(
        (t) => t && !t.destroyed && !t.paused && !t.done && (t.wires?.length || 0) >= 3
      );
      if (hasMultiPeerDownload) {
        if (!this._lastStarvationRebalanceAt) this._lastStarvationRebalanceAt = new Map();
        const now = Date.now();
        const starvedIds = availableActiveIds.filter((id) => {
          if ((peerMap.get(id) || 0) > 0) return false;
          const last = this._lastStarvationRebalanceAt.get(id) || 0;
          return (now - last) >= 25000;
        });
        if (starvedIds.length > 0) {
          for (const id of starvedIds) {
            this._lastStarvationRebalanceAt.set(id, now);
          }
          this.rebalanceActiveTorrents(starvedIds, availableActiveIds);
        }
      }
    }
  }

  getSnapshot() {
    const all = this.getAllInterfaces();
    let totalDown = 0;
    let totalUp = 0;

    const list = all.map((iface) => {
      const id = iface.id;
      const isConnected = !!iface.connected;
      const isEnabled = isConnected && !this.disabledIds.has(id);
      const st = this.stats.get(id) || {
        downloaded: 0,
        uploaded: 0,
        currentDown: 0,
        currentUp: 0,
        peers: 0,
        history: Array(24).fill(0),
        upHistory: Array(24).fill(0),
      };
      const currentDown = isEnabled ? (st.currentDown || 0) : 0;
      const currentUp = isEnabled ? (st.currentUp || 0) : 0;
      const downHistory = Array.isArray(st.history) ? [...st.history] : Array(24).fill(0);
      const upHistory = Array.isArray(st.upHistory) ? [...st.upHistory] : Array(24).fill(0);

      totalDown += currentDown;
      totalUp += currentUp;

      return {
        id,
        device: iface.device,
        name: iface.name,
        ip: iface.ip,
        ipv6: iface.ipv6 || null,
        type: iface.type,
        statusReason: iface.statusReason,
        connected: isConnected,
        enabled: isEnabled,
        downSpeed: currentDown,
        upSpeed: currentUp,
        downloaded: st.downloaded,
        uploaded: st.uploaded,
        peers: st.peers || 0,
        history: downHistory,
        upHistory,
      };
    });

    const enriched = list.map((item) => ({
      ...item,
      sharePercent: totalDown > 0 ? Math.round((item.downSpeed / totalDown) * 100) : 0,
    }));

    const bondedInterfaces = enriched.filter((i) => i.connected && i.enabled);

    // Aggregate throughput history over time (last 24 data points)
    const historyLength = 24;
    const aggregateHistory = [];
    const aggregateUpHistory = [];
    for (let t = 0; t < historyLength; t++) {
      let tDownSum = 0;
      let tUpSum = 0;
      for (const item of enriched) {
        if (item.connected && item.enabled) {
          if (item.history) {
            const downVal = item.history[item.history.length - historyLength + t];
            if (typeof downVal === 'number') tDownSum += downVal;
          }
          if (item.upHistory) {
            const upVal = item.upHistory[item.upHistory.length - historyLength + t];
            if (typeof upVal === 'number') tUpSum += upVal;
          }
        }
      }
      aggregateHistory.push(tDownSum);
      aggregateUpHistory.push(tUpSum);
    }

    return {
      interfaces: enriched,
      totalDownSpeed: totalDown,
      totalUpSpeed: totalUp,
      totalDownloaded: enriched.reduce((s, i) => s + i.downloaded, 0),
      totalUploaded: enriched.reduce((s, i) => s + i.uploaded, 0),
      bondedCount: bondedInterfaces.length,
      connectedCount: enriched.filter((i) => i.connected).length,
      aggregateHistory,
      aggregateUpHistory,
      usbTether: {
        detected: this.usbTetherDevice?.found || false,
        name: this.usbTetherDevice?.name || null,
        helperInstalled: fs.existsSync('/Library/PrivilegedHelperTools/com.svorrent.tetherd/svorrent-tetherd'),
        daemonActive: this.isTetherDaemonRunning,
        interfacePresent: all.some((i) => i.device.startsWith('feth')),
        interfaceActive: all.some((i) => i.device.startsWith('feth') && i.connected),
      },
      iosTether: {
        detected: this.iosDevice?.found || false,
        name: this.iosDevice?.name || 'iPhone',
        locked: this.iosDevice?.locked ?? false,
        interfaceActive: all.some((i) => i.type === 'cellular' && i.connected),
      },
    };
  }
}
