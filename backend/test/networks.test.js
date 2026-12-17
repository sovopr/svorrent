import assert from 'node:assert/strict';
import test from 'node:test';
import net from 'node:net';
import os from 'node:os';
import dgram from 'node:dgram';
import { NetworkManager, classifyInterface } from '../lib/networks.js';

test('self-assigned adapters stay visible but are excluded from peer routing', () => {
  const originalNetworkInterfaces = os.networkInterfaces;
  os.networkInterfaces = () => ({
    en0: [{ family: 'IPv4', internal: false, address: '10.29.42.201' }],
    en14: [{ family: 'IPv4', internal: false, address: '169.254.239.58' }],
  });
  try {
    const manager = Object.create(NetworkManager.prototype);
    manager.hardwarePorts = new Map([['en0', 'Wi-Fi'], ['en14', 'iPhone USB']]);
    manager.disabledIds = new Set();
    manager.stats = new Map();
    manager.roundRobinIndex = 0;
    const interfaces = manager.getAllInterfaces();
    assert.equal(interfaces.find((iface) => iface.id === 'en14').connected, false);
    assert.equal(interfaces.find((iface) => iface.id === 'en14').statusReason, 'link-local');
    assert.equal(manager.pickInterface().id, 'en0');
    assert.equal(manager.getSnapshot().bondedCount, 1);
  } finally {
    os.networkInterfaces = originalNetworkInterfaces;
  }
});

test('interface routing does not capture ordinary web requests', () => {
  const realConnect = net.connect;
  const calls = [];
  net.connect = (...args) => { calls.push(args); return {}; };
  try {
    const manager = Object.create(NetworkManager.prototype);
    manager.socketToInterface = new WeakMap();
    manager.pickInterface = () => ({ id: 'cellular', ip: '192.0.2.10' });
    manager.hookNetConnect();

    net.connect(443, '198.51.100.10');
    net.connect({ port: '80', host: '198.51.100.10' });
    assert.equal(calls[0][0].localAddress, undefined);
    assert.equal(calls[1][0].localAddress, undefined);

    net.connect(51413, '198.51.100.10');
    net.connect({ port: 51413, host: '198.51.100.10' });
    assert.equal(calls[2][0].localAddress, '192.0.2.10');
    assert.equal(calls[3][0].localAddress, '192.0.2.10');
  } finally {
    net.connect = realConnect;
  }
});

test('classifyInterface accurately categorizes standard, cellular, bridge, and VPN tunnel devices', () => {
  // Wi-Fi
  assert.equal(classifyInterface('Wi-Fi', 'en0'), 'wifi');
  assert.equal(classifyInterface('Wireless Network Adapter', 'wlan0'), 'wifi');
  assert.equal(classifyInterface('AirPort Extreme', 'en1'), 'wifi');

  // Cellular & Tethering
  assert.equal(classifyInterface('iPhone USB', 'en14'), 'cellular');
  assert.equal(classifyInterface('Android Tether', 'rndis0'), 'cellular');
  assert.equal(classifyInterface('Mobile Hotspot', 'feth0'), 'cellular');

  // Ethernet
  assert.equal(classifyInterface('Ethernet', 'en5'), 'ethernet');
  assert.equal(classifyInterface('Gigabit LAN', 'eth0'), 'ethernet');
  assert.equal(classifyInterface('USB 10/100/1000 LAN', 'en8'), 'ethernet');

  // Bridge
  assert.equal(classifyInterface('Thunderbolt Bridge', 'bridge0'), 'bridge');

  // VPN & Tunnels
  assert.equal(classifyInterface('Tailscale', 'utun3'), 'vpn');
  assert.equal(classifyInterface('WireGuard', 'wg0'), 'vpn');
  assert.equal(classifyInterface('OpenVPN Client', 'tun0'), 'vpn');
  assert.equal(classifyInterface('Corporate IPsec', 'ppp0'), 'vpn');

  // Fallbacks and unknown devices
  assert.equal(classifyInterface('Unknown Hardware Device', 'unk0'), 'other');
  assert.equal(classifyInterface('Loopback Adapter', 'lo0'), 'other');
  assert.equal(classifyInterface('', ''), 'other');
  assert.equal(classifyInterface(null, null), 'other');
  assert.equal(classifyInterface(undefined, undefined), 'other');
});

test('tick and getSnapshot track per-interface upHistory and aggregateUpHistory across active adapters', () => {
  const originalNetworkInterfaces = os.networkInterfaces;
  os.networkInterfaces = () => ({
    en0: [{ family: 'IPv4', internal: false, address: '10.0.0.5' }],
    en7: [{ family: 'IPv4', internal: false, address: '172.20.10.2' }],
  });
  try {
    const wireWifi = {
      destroyed: false,
      conn: { localAddress: '10.0.0.5' },
      downloadSpeed: () => 4096,
      uploadSpeed: () => 2048,
    };
    const wireCell = {
      destroyed: false,
      conn: { localAddress: '172.20.10.2' },
      downloadSpeed: () => 8192,
      uploadSpeed: () => 1024,
    };
    const client = {
      maxConns: 120,
      torrents: [{
        destroyed: false,
        paused: false,
        done: false,
        downloadSpeed: 12288,
        uploadSpeed: 3072,
        wires: [wireWifi, wireCell],
      }],
    };
    const manager = Object.create(NetworkManager.prototype);
    manager.getClient = () => client;
    manager.hardwarePorts = new Map([['en0', 'Wi-Fi'], ['en7', 'iPhone USB']]);
    manager.disabledIds = new Set();
    manager.stats = new Map();
    manager.wireToInterface = new WeakMap();
    manager.socketToInterface = new WeakMap();
    manager.wireToSocket = new WeakMap();
    manager.baseMaxConns = 120;
    manager.roundRobinIndex = 0;

    manager.tick();
    const snap = manager.getSnapshot();
    assert.equal(snap.totalDownSpeed, 12288);
    assert.equal(snap.totalUpSpeed, 3072);
    assert.equal(snap.aggregateHistory.length, 24);
    assert.equal(snap.aggregateUpHistory.length, 24);
    assert.equal(snap.aggregateHistory.at(-1), 12288);
    assert.equal(snap.aggregateUpHistory.at(-1), 3072);

    const wifi = snap.interfaces.find((i) => i.id === 'en0');
    const cell = snap.interfaces.find((i) => i.id === 'en7');
    assert.equal(wifi.upHistory.at(-1), 2048);
    assert.equal(cell.upHistory.at(-1), 1024);

    // Disabling cellular excludes its upload history from aggregateUpHistory
    manager.disabledIds.add('en7');
    const disabledSnap = manager.getSnapshot();
    assert.equal(disabledSnap.aggregateUpHistory.at(-1), 2048);
  } finally {
    os.networkInterfaces = originalNetworkInterfaces;
  }
});

test('sendHeartbeat sends keepalive probe only for idle cellular interfaces', () => {
  const sent = [];
  const fakeSocket = {
    once: () => {},
    bind: (port, ip, cb) => cb(),
    send: (buf, port, host, cb) => {
      sent.push({ length: buf.length, host, port });
      cb();
    },
    close: () => {},
  };
  const originalCreateSocket = dgram.createSocket;
  dgram.createSocket = () => fakeSocket;

  try {
    const manager = Object.create(NetworkManager.prototype);
    manager.disabledIds = new Set(['en9']); // en9 disabled
    manager.stats = new Map([
      ['en7', { currentDown: 5000, currentUp: 0 }], // busy cellular -> should skip
      ['feth0', { currentDown: 0, currentUp: 240000 }], // feth0 with upload share -> must still probe!
    ]);
    manager.getAllInterfaces = () => [
      { id: 'en0', device: 'en0', type: 'wifi', ip: '10.0.0.2', connected: true }, // wifi -> skip
      { id: 'en9', device: 'en9', type: 'cellular', ip: '192.168.1.5', connected: true }, // disabled -> skip
      { id: 'en7', device: 'en7', type: 'cellular', ip: '172.20.10.2', connected: true }, // busy -> skip
      { id: 'feth0', device: 'feth0', type: 'cellular', ip: '10.78.7.77', connected: true }, // feth0 -> probes!
    ];

    manager.sendHeartbeat();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].length, 17); // RFC valid 17-byte DNS query
    assert.equal(sent[0].host, '1.1.1.1');
    assert.equal(sent[0].port, 53);
  } finally {
    dgram.createSocket = originalCreateSocket;
  }
});

test('tick automatically triggers recoverUsbTether when feth0 is stuck on a link-local address or unassigned', () => {
  const originalNetworkInterfaces = os.networkInterfaces;
  let fethIp = '169.254.75.221';
  let includeFeth = true;
  os.networkInterfaces = () => {
    const map = {
      en0: [{ family: 'IPv4', internal: false, address: '10.29.55.39' }],
    };
    if (includeFeth) {
      map.feth0 = [{ family: 'IPv4', internal: false, address: fethIp }];
    }
    return map;
  };

  try {
    let recoverCalls = 0;
    const manager = Object.create(NetworkManager.prototype);
    manager.getClient = () => ({ maxConns: 120, torrents: [] });
    manager.hardwarePorts = new Map([['en0', 'Wi-Fi']]);
    manager.disabledIds = new Set();
    manager.stats = new Map();
    manager.fethLinkLocalTicks = new Map();
    manager.usbTetherDevice = { found: true, name: 'Samsung Galaxy' };
    manager.recoverUsbTether = () => {
      recoverCalls++;
    };

    for (let i = 0; i < 24; i++) {
      manager.tick();
    }
    assert.equal(recoverCalls, 0);

    // 25th consecutive second stuck in link-local triggers recovery
    manager.tick();
    assert.equal(recoverCalls, 1);

    // Once DHCP lease is acquired, counter resets
    fethIp = '10.78.7.114';
    manager.tick();
    assert.equal(manager.fethLinkLocalTicks.has('feth0'), false);
    assert.equal(manager.getSnapshot().usbTether.interfacePresent, true);
    assert.equal(manager.getSnapshot().usbTether.interfaceActive, true);

    // When USB RNDIS device is detected but feth0 has no IPv4 assigned at all,
    // 15th consecutive tick triggers recovery automatically
    includeFeth = false;
    for (let i = 0; i < 14; i++) {
      manager.tick();
    }
    assert.equal(recoverCalls, 1);
    manager.tick();
    assert.equal(recoverCalls, 2);
  } finally {
    os.networkInterfaces = originalNetworkInterfaces;
  }
});

test('tick toggles uTP dynamically for single vs multi-interface bonding and attributes single-adapter uTP wires', () => {
  const originalNetworkInterfaces = os.networkInterfaces;
  let multi = false;
  os.networkInterfaces = () => (multi
    ? {
        en0: [{ family: 'IPv4', internal: false, address: '10.0.0.5' }],
        en7: [{ family: 'IPv4', internal: false, address: '172.20.10.2' }],
      }
    : {
        en0: [{ family: 'IPv4', internal: false, address: '10.0.0.5' }],
      });

  try {
    const utpWire = {
      destroyed: false,
      type: 'utpOutgoing',
      conn: {},
      downloadSpeed: () => 50000,
      uploadSpeed: () => 10000,
    };
    const client = {
      maxConns: 120,
      utp: true,
      torrents: [{
        destroyed: false,
        paused: false,
        done: false,
        downloadSpeed: 50000,
        uploadSpeed: 10000,
        wires: [utpWire],
      }],
    };
    const manager = Object.create(NetworkManager.prototype);
    manager.getClient = () => client;
    manager.hardwarePorts = new Map([['en0', 'Wi-Fi'], ['en7', 'iPhone USB']]);
    manager.disabledIds = new Set();
    manager.stats = new Map();
    manager.wireToInterface = new WeakMap();
    manager.socketToInterface = new WeakMap();
    manager.wireToSocket = new WeakMap();
    manager.baseMaxConns = 120;
    manager.roundRobinIndex = 0;

    // Single adapter: uTP stays enabled and unmatched uTP wire credits sole adapter
    manager.tick();
    assert.equal(client.utp, true);
    const snap1 = manager.getSnapshot();
    assert.equal(snap1.interfaces[0].downSpeed, 50000);
    assert.equal(snap1.interfaces[0].peers, 1);

    // Second adapter attached: uTP disables for deterministic TCP interface striping
    multi = true;
    manager.tick();
    assert.equal(client.utp, false);

    // Second adapter removed: uTP re-enables automatically
    multi = false;
    manager.tick();
    assert.equal(client.utp, true);
  } finally {
    os.networkInterfaces = originalNetworkInterfaces;
  }
});

test('rebalanceActiveTorrents immediately shifts uTP/slower peers to newly connected adapter while preserving top peer', () => {
  const originalNetworkInterfaces = os.networkInterfaces;
  os.networkInterfaces = () => ({
    en0: [{ family: 'IPv4', internal: false, address: '10.0.0.5' }],
    feth0: [{ family: 'IPv4', internal: false, address: '10.96.201.170' }],
  });

  try {
    const pickedTargets = [];
    const removedPeers = [];
    const wireFast = {
      destroyed: false,
      type: 'tcpOutgoing',
      remoteAddress: '198.51.100.1',
      remotePort: 51413,
      peerChoking: false,
      conn: { localAddress: '::ffff:10.0.0.5' },
      downloadSpeed: () => 2 * 1024 * 1024,
      destroy: () => { wireFast.destroyed = true; },
    };
    const wireSlow = {
      destroyed: false,
      type: 'tcpOutgoing',
      remoteAddress: '198.51.100.2',
      remotePort: 51414,
      peerChoking: false,
      conn: { localAddress: '10.0.0.5' },
      downloadSpeed: () => 120 * 1024,
      destroy: () => { wireSlow.destroyed = true; },
    };
    const wireUtp = {
      destroyed: false,
      type: 'utpOutgoing',
      remoteAddress: '198.51.100.3',
      remotePort: 51415,
      peerChoking: false,
      conn: {},
      downloadSpeed: () => 500 * 1024,
      destroy: () => { wireUtp.destroyed = true; },
    };

    const peersMap = new Map([
      ['198.51.100.1:51413', { id: '198.51.100.1:51413', addr: '198.51.100.1:51413', connected: true, retries: 0, wire: wireFast, conn: wireFast.conn }],
      ['198.51.100.2:51414', { id: '198.51.100.2:51414', addr: '198.51.100.2:51414', connected: true, retries: 0, wire: wireSlow, conn: wireSlow.conn }],
      ['198.51.100.3:51415', { id: '198.51.100.3:51415', addr: '198.51.100.3:51415', connected: true, retries: 0, wire: wireUtp, conn: wireUtp.conn }],
      ['198.51.100.9:6881', { id: '198.51.100.9:6881', addr: '198.51.100.9:6881', connected: false, retries: 2, conn: null }],
    ]);

    const manager = Object.create(NetworkManager.prototype);
    const client = {
      maxConns: 120,
      utp: true,
      torrents: [{
        infoHash: 'a'.repeat(40),
        destroyed: false,
        paused: false,
        done: false,
        wires: [wireFast, wireSlow, wireUtp],
        _peers: peersMap,
        _knownPeers: new Set(['198.51.100.9:6881']),
        _queue: [],
        removePeer: (id) => {
          removedPeers.push(id);
          const p = peersMap.get(id);
          if (p?.wire) p.wire.destroy();
          peersMap.delete(id);
        },
        addPeer: (addr) => {
          assert.equal(client.utp, false, 'uTP must be disabled before redialing onto bonded interface');
          const chosen = manager.pickInterface();
          pickedTargets.push({ addr, iface: chosen?.id });
          return true;
        },
      }],
    };

    manager.getClient = () => client;
    manager.hardwarePorts = new Map([['en0', 'Wi-Fi'], ['feth0', 'Android USB']]);
    manager.disabledIds = new Set();
    manager.stats = new Map();
    manager.wireToInterface = new WeakMap([
      [wireFast, 'en0'],
      [wireSlow, 'en0'],
      [wireUtp, 'en0'],
    ]);
    manager.socketToInterface = new WeakMap();
    manager.wireToSocket = new WeakMap();
    manager.baseMaxConns = 120;
    manager.roundRobinIndex = 0;

    // Verify ::ffff: IPv4-mapped IPv6 localAddress attributes cleanly in trackWire
    manager.trackWire(client.torrents[0], wireFast);
    assert.equal(manager.wireToInterface.get(wireFast), 'en0');

    // Rebalance for newly joined feth0
    const count = manager.rebalanceActiveTorrents(['feth0'], ['en0', 'feth0']);
    assert.ok(count >= 1);
    assert.equal(client.utp, false);
    assert.equal(wireFast.destroyed, false, 'top fastest TCP peer must stay untouched');
    assert.ok(pickedTargets.every((p) => p.iface === 'feth0'));
    assert.ok(pickedTargets.some((p) => p.addr === '198.51.100.9:6881'));
  } finally {
    os.networkInterfaces = originalNetworkInterfaces;
  }
});

test('pickInterface counts in-flight pending outgoing sockets so initial peer bursts balance immediately', () => {
  const originalNetworkInterfaces = os.networkInterfaces;
  os.networkInterfaces = () => ({
    en0: [{ family: 'IPv4', internal: false, address: '10.0.0.5' }],
    feth0: [{ family: 'IPv4', internal: false, address: '10.96.201.170' }],
  });

  try {
    const pendingSock1 = { destroyed: false };
    const pendingSock2 = { destroyed: false };
    const manager = Object.create(NetworkManager.prototype);
    manager.hardwarePorts = new Map([['en0', 'Wi-Fi'], ['feth0', 'Android USB']]);
    manager.disabledIds = new Set();
    manager.stats = new Map();
    manager.wireToInterface = new WeakMap();
    manager.wireToSocket = new WeakMap();
    manager.socketToInterface = new WeakMap([
      [pendingSock1, 'en0'],
      [pendingSock2, 'en0'],
    ]);
    manager.roundRobinIndex = 0;
    manager.getClient = () => ({
      torrents: [{
        destroyed: false,
        paused: false,
        done: false,
        wires: [],
        _peers: new Map([
          ['p1', { connected: false, destroyed: false, conn: pendingSock1 }],
          ['p2', { connected: false, destroyed: false, conn: pendingSock2 }],
        ]),
      }],
    });

    // en0 already has 2 pending sockets and 0 established wires -> must pick feth0 immediately
    assert.equal(manager.pickInterface().id, 'feth0');
  } finally {
    os.networkInterfaces = originalNetworkInterfaces;
  }
});

test('IPv6 peers attribute to their true Wi-Fi interface, exclude link-local virtual adapters, and respect disable toggles', async () => {
  const originalNetworkInterfaces = os.networkInterfaces;
  const realConnect = net.connect;
  os.networkInterfaces = () => ({
    en0: [
      { family: 'IPv6', internal: false, address: 'fe80::898:a5a9:6d51:3fe6' },
      { family: 'IPv6', internal: false, address: '2401:4900:c935:c268:213e:d5ac:6175:877e' },
      { family: 'IPv4', internal: false, address: '10.89.57.29' },
    ],
    feth0: [
      { family: 'IPv4', internal: false, address: '10.96.201.207' },
    ],
    awdl0: [
      { family: 'IPv6', internal: false, address: 'fe80::14f9:ecff:fe80:4bfc' },
    ],
  });

  const connectCalls = [];
  net.connect = (...args) => {
    connectCalls.push(args);
    return { destroyed: false };
  };

  try {
    const wireIpv6Fast = {
      destroyed: false,
      type: 'tcpOutgoing',
      remoteAddress: '2400:adcc:915:3400:18de:ce4b:22f3:de78',
      remotePort: 50695,
      conn: { localAddress: '2401:4900:c935:c268:213e:d5ac:6175:877e' },
      downloadSpeed: () => 2_800_000,
      uploadSpeed: () => 120_000,
      destroy: () => { wireIpv6Fast.destroyed = true; },
    };
    const wireIpv4Cell = {
      destroyed: false,
      type: 'tcpOutgoing',
      remoteAddress: '159.26.99.191',
      remotePort: 55003,
      conn: { localAddress: '10.96.201.207' },
      downloadSpeed: () => 50_000,
      uploadSpeed: () => 10_000,
      destroy: () => { wireIpv4Cell.destroyed = true; },
    };
    const client = {
      maxConns: 180,
      utp: true,
      torrents: [{
        destroyed: false,
        paused: false,
        done: false,
        downloadSpeed: 2_850_000,
        uploadSpeed: 130_000,
        wires: [wireIpv6Fast, wireIpv4Cell],
        _peers: new Map([
          ['p1', { wire: wireIpv6Fast, conn: wireIpv6Fast.conn }],
          ['p2', { wire: wireIpv4Cell, conn: wireIpv4Cell.conn }],
        ]),
      }],
    };

    const manager = Object.create(NetworkManager.prototype);
    manager.getClient = () => client;
    manager.hardwarePorts = new Map([['en0', 'Wi-Fi']]);
    manager.usbTetherDevice = { found: true, name: 'Samsung Galaxy' };
    manager.disabledIds = new Set();
    manager.stats = new Map();
    manager.wireToInterface = new WeakMap();
    manager.socketToInterface = new WeakMap();
    manager.wireToSocket = new WeakMap();
    manager.baseMaxConns = 180;
    manager.roundRobinIndex = 0;

    // awdl0 (link-local IPv6 only) must stay hidden; en0 must carry its global IPv6
    const ifaces = manager.getAllInterfaces();
    assert.deepEqual(ifaces.map((i) => i.id), ['en0', 'feth0']);
    assert.equal(ifaces[0].ipv6, '2401:4900:c935:c268:213e:d5ac:6175:877e');

    manager.trackWire(client.torrents[0], wireIpv6Fast);
    assert.equal(manager.getWireInterface(wireIpv6Fast)?.id, 'en0');

    // tick() must report the full 2.85 MB/s total and attribute the IPv6 wire to Wi-Fi en0
    manager.tick();
    const snap = manager.getSnapshot();
    assert.equal(snap.totalDownSpeed, 2_850_000);
    assert.equal(snap.totalUpSpeed, 130_000);
    const wifi = snap.interfaces.find((i) => i.id === 'en0');
    const cell = snap.interfaces.find((i) => i.id === 'feth0');
    assert.equal(wifi.peers, 1);
    assert.equal(wifi.downSpeed, 2_800_000);
    assert.equal(cell.peers, 1);
    assert.equal(cell.downSpeed, 50_000);

    // hookNetConnect must bind outgoing IPv6 dials to en0's global IPv6 address
    manager.hookNetConnect();
    net.connect({ port: 50695, host: '2400:adcc:915:3400:18de:ce4b:22f3:de78' });
    assert.equal(connectCalls.length, 1);
    assert.equal(connectCalls[0][0].localAddress, '2401:4900:c935:c268:213e:d5ac:6175:877e');
    assert.equal(connectCalls[0][0].family, 6);

    // Toggling Wi-Fi off must destroy its IPv6 wire and block new IPv6 dials instead of leaking
    manager.toggleInterface('en0', false);
    assert.equal(wireIpv6Fast.destroyed, true);
    assert.equal(wireIpv4Cell.destroyed, false);

    const blockedSock = net.connect({ port: 50695, host: '2400:adcc:915:3400:18de:ce4b:22f3:de78' });
    assert.equal(connectCalls.length, 1, 'blocked IPv6 dial must not reach original net.connect');
    const err = await new Promise((resolve) => blockedSock.once('error', resolve));
    assert.equal(err.code, 'EHOSTUNREACH');
  } finally {
    net.connect = realConnect;
    os.networkInterfaces = originalNetworkInterfaces;
  }
});



