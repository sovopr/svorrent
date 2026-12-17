import { MeshIdentityStore, parsePairingInput } from './mesh-identity.js';
import { MeshDiscovery } from './mesh-discovery.js';
import { MeshCatalog } from './mesh-catalog.js';
import { MeshResumeStore } from './mesh-resume.js';
import { MeshTranscoder } from './mesh-transcode.js';
import { MeshPeerServer } from './mesh-server.js';
import { MeshP2pUdp } from './mesh-p2p-udp.js';
import { MeshCloudRelay } from './mesh-cloud-relay.js';
import { MeshAwdlBridge } from './mesh-awdl.js';
import { MeshRelayClient } from './mesh-relay.js';
import { MeshClient } from './mesh-client.js';
import { MeshStreamProxyManager, QUALITY_PRESETS } from './mesh-stream-proxy.js';
import { MeshTransferManager } from './mesh-transfer.js';
import { discoverPublicAddress } from './mesh-stun.js';
import { launchMediaPlayer, launchMediaUrl } from './playability.js';

export class MeshManager {
  constructor({
    dataDir,
    downloadDir,
    getClient,
    getFolderScanner,
    getLocalApiPort = () => 3001,
    preferredPort = Number(process.env.SVORRENT_MESH_PORT) || 51590,
    disableDiscovery = process.env.SVORRENT_DISABLE_MESH_DISCOVERY === '1' || process.env.SVORRENT_DISABLE_PUBLIC_DISCOVERY === '1',
    disableStun = process.env.SVORRENT_DISABLE_PUBLIC_DISCOVERY === '1',
    launchPlayerFn = launchMediaUrl,
    onTransferCompleted = null,
    onRemoteDownload = null,
  }) {
    this.dataDir = dataDir;
    this.downloadDir = downloadDir;
    this.getLocalApiPort = getLocalApiPort;
    this.disableStun = disableStun;
    this.disableDiscovery = disableDiscovery;
    this.launchPlayerFn = launchPlayerFn;

    this.identityStore = new MeshIdentityStore(dataDir);
    this.resumeStore = new MeshResumeStore(dataDir, {
      getLocalDevice: () => this.identityStore.getLocalInfo(this.peerServer?.port || 0),
    });
    this.catalog = new MeshCatalog({
      downloadDir,
      getClient,
      getFolderScanner,
      resumeStore: this.resumeStore,
    });
    this.transcoder = new MeshTranscoder();

    this.peerServer = new MeshPeerServer({
      identityStore: this.identityStore,
      catalog: this.catalog,
      resumeStore: this.resumeStore,
      transcoder: this.transcoder,
      preferredPort,
      onRemotePlay: (req) => this._handleIncomingRemotePlay(req),
      onRemoteDownload,
      onPeerPaired: () => {
        this.discovery?.broadcastBeacon();
        this.cloudRelay?.refreshSubscriptions();
      },
      onP2pSignal: async ({ callerDeviceId, publicUdpAddress }) => {
        const secret = this.identityStore.resolvePeerSecret(callerDeviceId);
        if (!secret || !this.p2pUdp) return { publicUdpAddress: '' };
        if (!this.p2pUdp.getPublicAddressString() && !this.disableStun) {
          await this.p2pUdp.refreshStun().catch(() => {});
        }
        if (publicUdpAddress) {
          this.identityStore.upsertPeer({ deviceId: callerDeviceId, publicUdpAddress });
          // Simultaneous punch back at the caller's live STUN endpoint (ICE-style direct P2P upgrade)
          this.p2pUdp.punchToPeer({
            targetDeviceId: callerDeviceId,
            secret,
            directEndpoints: [publicUdpAddress],
            timeoutMs: 4500,
          }).catch(() => {});
        }
        return { publicUdpAddress: this.p2pUdp.getPublicAddressString() };
      },
    });

    this.discovery = new MeshDiscovery({
      identityStore: this.identityStore,
      getMeshPort: () => this.peerServer.port,
      disabled: disableDiscovery,
    });

    this.relayClient = new MeshRelayClient({
      identityStore: this.identityStore,
      peerServer: this.peerServer,
    });

    this.p2pUdp = new MeshP2pUdp({
      identityStore: this.identityStore,
      peerServer: this.peerServer,
      preferredPort: preferredPort ? preferredPort + 4 : 0,
      disablePublicRendezvous: disableStun,
    });

    this.cloudRelay = new MeshCloudRelay({
      identityStore: this.identityStore,
      peerServer: this.peerServer,
      disabled: disableStun,
    });

    this.meshClient = new MeshClient({
      identityStore: this.identityStore,
      discovery: this.discovery,
      getP2pUdp: () => this.p2pUdp,
      getCloudRelay: () => this.cloudRelay,
      getRelayClient: () => this.relayClient,
      getMeshPort: () => this.peerServer.port,
    });

    this.streamProxy = new MeshStreamProxyManager({
      dataDir,
      meshClient: this.meshClient,
      resumeStore: this.resumeStore,
      getLocalApiPort,
    });

    this.transfers = new MeshTransferManager({
      downloadDir,
      meshClient: this.meshClient,
      onCompleted: (rec) => onTransferCompleted?.(rec),
    });

    this.publicStunAddress = null;
    this.awdlBridge = null;
    this._syncTimer = null;
    this._peerOnlineState = new Map(); // deviceId -> { online, transport, rttMs, capabilities, checkedAt }
    this._beaconSyncAt = new Map(); // deviceId -> last background sync trigger ms
  }

  async start() {
    const boundPort = await this.peerServer.start();
    this.awdlBridge = new MeshAwdlBridge({
      deviceId: this.identityStore.state.deviceId,
      targetPort: boundPort,
      dataDir: this.dataDir,
      disabled: this.disableDiscovery || this.disableStun,
    });
    this.awdlBridge.start();
    await this.p2pUdp.start().catch((err) => console.warn('[mesh] P2P UDP start error:', err.message));
    this.cloudRelay.start();
    this.discovery.start();
    this.relayClient.start();

    this.discovery.on('peer-discovered', (entry) => {
      if (!this.identityStore.getPeer(entry.deviceId)) return;
      // Never fake "Nearby · Wi-Fi · 2 ms" from an unverified UDP beacon when TCP is AP-isolated
      // or overwrite an active verified Cloud/P2P route; instead verify via a debounced background sync.
      if (this.meshClient.isLanAddressBlocked(entry.deviceId, entry.address)) return;
      const curState = this._peerOnlineState.get(entry.deviceId);
      const alreadyVerifiedLan = curState?.online && ['lan', 'hotspot', 'usb'].includes(curState.transport);
      if (alreadyVerifiedLan) return;
      const now = Date.now();
      const lastTry = this._beaconSyncAt.get(entry.deviceId) || 0;
      if (now - lastTry > 15_000) {
        this._beaconSyncAt.set(entry.deviceId, now);
        this.syncPeer(entry.deviceId).catch(() => {});
      }
    });

    if (!this.disableStun) {
      discoverPublicAddress({ timeoutMs: 2000 })
        .then((res) => {
          if (res) this.publicStunAddress = res;
        })
        .catch(() => {});
    }

    this._syncTimer = setInterval(() => {
      this.syncAllPeers({ silent: true }).catch(() => {});
    }, 30_000);
    this._syncTimer.unref?.();

    return boundPort;
  }

  async stop() {
    if (this._syncTimer) {
      clearInterval(this._syncTimer);
      this._syncTimer = null;
    }
    this.discovery.stop();
    this.awdlBridge?.stop();
    this.p2pUdp.stop();
    this.cloudRelay.stop();
    this.relayClient.stop();
    this.streamProxy.closeAll();
    this.transcoder.shutdown();
    await this.peerServer.stop();
  }

  async _handleIncomingRemotePlay({ sourceDeviceId, itemId, quality = 'auto', startTimeSec = 0 }) {
    // If source is THIS device, launch local file directly in VLC; otherwise stream from sourceDeviceId
    if (sourceDeviceId === this.identityStore.state.deviceId) {
      const localItem = this.catalog.resolveItem(itemId);
      if (!localItem) throw new Error('Requested local media item not found');
      await new Promise((resolve, reject) => {
        launchMediaPlayer(localItem.filePath, (err) => (err ? reject(err) : resolve()));
      });
      return { launched: true, mode: 'local', itemId };
    }

    return this.startStream({
      deviceId: sourceDeviceId,
      itemId,
      quality,
      launchPlayer: true,
      startTimeSec,
    });
  }

  createPairingSession() {
    const session = this.identityStore.createPairingSession(this.peerServer.port, {
      publicUdpAddress: this.p2pUdp.getPublicAddressString(),
    });
    // Start temporary BEP-15 UDP rendezvous + zero-config E2EE cloud TLS listener so 5G / other Wi-Fi devices pair instantly!
    this.p2pUdp.startPairingRendezvous(session.pairToken, this.identityStore.getMeshSecret(), session.ttlMs);
    this.cloudRelay.startPairingListener(session.pairToken, this.identityStore.getMeshSecret(), session.ttlMs);
    return session;
  }

  async pairWithCode(code) {
    const parsed = parsePairingInput(code);
    const peer = await this.meshClient.pairWithPayload(parsed);
    this.cloudRelay.refreshSubscriptions();
    this.relayClient.restart();
    // Immediately pull initial catalog & resume positions
    try {
      await this.syncPeer(peer.deviceId);
    } catch {}
    return peer;
  }

  unpairDevice(deviceId) {
    this.meshClient.invalidateRoute(deviceId);
    this._peerOnlineState.delete(deviceId);
    return this.identityStore.removePeer(deviceId);
  }

  renameDevice(name) {
    const updated = this.identityStore.setDeviceName(name);
    this.discovery.broadcastBeacon();
    return updated;
  }

  updateRemoteConfig(cfg) {
    const updated = this.identityStore.setRemoteConfig(cfg);
    this.relayClient.restart();
    return updated;
  }

  exportRecoveryKey() {
    return this.identityStore.exportRecoveryKey();
  }

  importRecoveryKey(code) {
    const out = this.identityStore.importRecoveryKey(code);
    this.cloudRelay.refreshSubscriptions();
    this.relayClient.restart();
    this.discovery.broadcastBeacon();
    return out;
  }

  async syncPeer(deviceId) {
    const peer = this.identityStore.getPeer(deviceId);
    if (!peer) throw new Error('Device not found');

    try {
      const cat = await this.meshClient.fetchCatalog(deviceId);
      if (Array.isArray(cat.resumeEntries) && cat.resumeEntries.length > 0) {
        this.resumeStore.mergeRemote(cat.resumeEntries);
      }
      // Push our local resume entries to peer as well
      const localResume = this.resumeStore.getAll().slice(0, 100);
      if (localResume.length > 0) {
        this.meshClient.syncResume(deviceId, localResume).catch(() => {});
      }
      this._peerOnlineState.set(deviceId, {
        online: true,
        transport: cat.route?.transport || 'lan',
        rttMs: cat.route?.rttMs || 0,
        capabilities: cat.route?.capabilities || {},
        checkedAt: Date.now(),
      });
      return { online: true, transport: cat.route?.transport || 'lan', items: cat.items || [] };
    } catch (err) {
      this._peerOnlineState.set(deviceId, {
        online: false,
        transport: 'offline',
        rttMs: null,
        error: err.message,
        checkedAt: Date.now(),
      });
      return { online: false, transport: 'offline', items: peer.cachedCatalog || [], error: err.message };
    }
  }

  async syncAllPeers({ silent = false } = {}) {
    this.discovery.broadcastBeacon();
    this.p2pUdp.announceMeshRendezvous().catch(() => {});
    if (this.identityStore.state.relayUrl) {
      await this.relayClient.refreshPresence().catch(() => {});
    }
    const peers = this.identityStore.getPeers();
    const results = await Promise.allSettled(peers.map((p) => this.syncPeer(p.deviceId)));
    if (!silent) {
      return results.map((r, i) => ({
        deviceId: peers[i].deviceId,
        ...(r.status === 'fulfilled' ? r.value : { online: false, error: r.reason?.message }),
      }));
    }
    return [];
  }

  async startStream({ deviceId, itemId, quality = 'auto', launchPlayer = true, startTimeSec = 0, forceLocal = false }) {
    const peer = this.identityStore.getPeer(deviceId);
    if (!peer) throw new Error('Paired device not found');

    let item = (peer.cachedCatalog || []).find((it) => it.itemId === itemId);
    if (!item) {
      const synced = await this.syncPeer(deviceId);
      item = (synced.items || []).find((it) => it.itemId === itemId);
    }
    if (!item) throw new Error('Media item not found on remote device');

    const savedResume = this.resumeStore.get(itemId) || this.resumeStore.findByTitle(item.fileName);
    const effectiveStart = startTimeSec > 0 ? startTimeSec : (savedResume?.positionSec || 0);

    const snapshot = await this.streamProxy.prepareStream({
      deviceId,
      deviceName: peer.deviceName,
      item,
      quality,
      startTimeSec: effectiveStart,
      forceLocal: Boolean(forceLocal),
    });

    let player = null;
    if (launchPlayer) {
      player = await new Promise((resolve, reject) => {
        this.launchPlayerFn(
          snapshot.localUrl,
          { subtitlePath: snapshot.subtitlePath, startTimeSec: effectiveStart },
          (err, launchedName) => (err ? reject(err) : resolve(launchedName || 'VLC'))
        );
      });
    }

    return { ...snapshot, player };
  }

  async startCopy({ deviceId, itemId }) {
    const peer = this.identityStore.getPeer(deviceId);
    if (!peer) throw new Error('Paired device not found');

    let item = (peer.cachedCatalog || []).find((it) => it.itemId === itemId);
    if (!item) {
      const synced = await this.syncPeer(deviceId);
      item = (synced.items || []).find((it) => it.itemId === itemId);
    }
    if (!item) throw new Error('Media item not found on remote device');

    return this.transfers.startTransfer({
      deviceId,
      deviceName: peer.deviceName,
      item,
    });
  }

  async castToDevice({ targetDeviceId, sourceDeviceId, itemId, quality = 'original', startTimeSec = 0 }) {
    const effectiveSource = sourceDeviceId || this.identityStore.state.deviceId;
    return this.meshClient.requestRemotePlay(targetDeviceId, {
      sourceDeviceId: effectiveSource,
      itemId,
      quality,
      startTimeSec,
    });
  }

  async getStatus() {
    const local = this.identityStore.getLocalInfo(this.peerServer.port);
    const localItems = this.catalog.buildCatalog();
    const transcodeCaps = await this.transcoder.getCapabilities();
    const nearbyList = this.discovery.getNearbyPeers();
    const nearbyMap = new Map(nearbyList.map((n) => [n.deviceId, n]));
    const pairedIds = new Set(this.identityStore.getPeers().map((p) => p.deviceId));

    const peers = this.identityStore.getPeers().map((p) => {
      const nearby = nearbyMap.get(p.deviceId);
      const punchedUdp = this.p2pUdp.getPunchedPeer(p.deviceId);
      const cachedRoute = this.meshClient.getCachedRoute(p.deviceId);
      const onlineState = this._peerOnlineState.get(p.deviceId);
      const relayOnline = this.relayClient.onlineDeviceIds.has(p.deviceId);

      let online = false;
      let transport = 'offline';
      let rttMs = null;

      const lanVerified = Boolean(cachedRoute && ['lan', 'hotspot', 'usb'].includes(cachedRoute.transport));
      const lanBlocked = Boolean(nearby?.address && this.meshClient.isLanAddressBlocked(p.deviceId, nearby.address));
      const syncRecentlyFailed = Boolean(onlineState && !onlineState.online && (Date.now() - onlineState.checkedAt < 65_000));

      if (lanVerified) {
        online = true;
        transport = cachedRoute.transport;
        rttMs = cachedRoute.rttMs;
      } else if (punchedUdp) {
        online = true;
        transport = 'p2p';
        rttMs = punchedUdp.rttMs;
      } else if (onlineState?.online && (Date.now() - onlineState.checkedAt < 65_000)) {
        online = true;
        transport = onlineState.transport || 'wan';
        rttMs = onlineState.rttMs;
      } else if (cachedRoute) {
        online = true;
        transport = cachedRoute.transport;
        rttMs = cachedRoute.rttMs;
      } else if (nearby && !lanBlocked && !syncRecentlyFailed) {
        online = true;
        transport = nearby.transport || 'lan';
        rttMs = null;
      } else if (relayOnline) {
        online = true;
        transport = 'relay';
      }

      // Enrich catalog items with merged cross-device resume position
      const items = (p.cachedCatalog || []).map((it) => {
        const r = this.resumeStore.get(it.itemId) || this.resumeStore.findByTitle(it.fileName);
        return {
          ...it,
          resumePositionSec: r?.positionSec || it.resumePositionSec || 0,
          resumeProgress: r?.progressRatio || it.resumeProgress || 0,
        };
      });

      return {
        deviceId: p.deviceId,
        deviceName: p.deviceName,
        platform: p.platform,
        online,
        transport,
        rttMs,
        lanAddresses: p.lanAddresses || [],
        remoteEndpoint: p.remoteEndpoint || '',
        relayUrl: p.relayUrl || '',
        lastSeenAt: p.lastSeenAt || 0,
        addedAt: p.addedAt || 0,
        itemCount: items.length,
        items,
      };
    });

    const unpairedNearby = nearbyList
      .filter((n) => !pairedIds.has(n.deviceId))
      .map((n) => ({
        deviceId: n.deviceId,
        deviceName: n.deviceName,
        platform: n.platform,
        transport: n.transport,
        address: n.address,
      }));

    return {
      local: {
        ...local,
        itemCount: localItems.length,
        items: localItems,
        transcode: transcodeCaps,
        relayConnected: this.relayClient.connected,
        cloudRelayConnected: this.cloudRelay.isConnected(),
        cloudRelayBrokers: this.cloudRelay.getConnectedBrokers(),
        awdlReady: Boolean(this.awdlBridge?.ready),
        publicStunAddress: this.p2pUdp.publicEndpoint || this.publicStunAddress,
        publicUdpAddress: this.p2pUdp.getPublicAddressString(),
      },
      peers,
      unpairedNearby,
      activeStreams: this.streamProxy.listSessions(),
      transfers: this.transfers.listTransfers(),
      qualityPresets: Object.values(QUALITY_PRESETS),
    };
  }
}
