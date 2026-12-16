import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './Icon';
import { apiGet, apiPost, formatBytes, formatEta, formatSpeed } from './lib';

function formatPlatform(platform) {
  if (platform === 'macos') return 'macOS';
  if (platform === 'windows') return 'Windows';
  if (platform === 'android') return 'Android';
  if (platform === 'ios') return 'iOS';
  if (platform === 'linux') return 'Linux';
  return 'Device';
}

function formatTransport(transport, online) {
  if (!online || transport === 'offline') return 'Offline';
  if (transport === 'awdl') return 'Nearby · AirDrop P2P';
  if (transport === 'lan') return 'Nearby · Wi-Fi';
  if (transport === 'hotspot') return 'Nearby · Hotspot';
  if (transport === 'usb') return 'Nearby · USB';
  if (transport === 'p2p') return 'Online · Direct P2P';
  if (transport === 'cloud') return 'Online · Cloud E2EE';
  if (transport === 'wan') return 'Online · Direct';
  if (transport === 'relay') return 'Online · Relay';
  return 'Online';
}

function formatTimeSec(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s < 60) return `${s}s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function QrMatrixSvg({ modules }) {
  const pathData = useMemo(() => {
    if (!Array.isArray(modules) || modules.length === 0) return '';
    const quiet = 4;
    const cmds = [];
    for (let r = 0; r < modules.length; r++) {
      const row = modules[r];
      for (let c = 0; c < row.length; c++) {
        if (row[c]) cmds.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
      }
    }
    return cmds.join('');
  }, [modules]);

  if (!Array.isArray(modules) || modules.length === 0) return null;
  const total = modules.length + 8;

  return (
    <svg
      className="mesh-qr-svg"
      viewBox={`0 0 ${total} ${total}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label="Device pairing QR code"
    >
      <rect width={total} height={total} fill="#f4f4f6" />
      <path d={pathData} fill="#121314" />
    </svg>
  );
}

export function DevicesPage({ notify, isActive = true, onLocalLibraryChanged }) {
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [selectedDeviceId, setSelectedDeviceId] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [quality, setQuality] = useState('original');
  const [busyItems, setBusyItems] = useState({});
  const [lanShareBusy, setLanShareBusy] = useState(false);

  // Link Device modal
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkTab, setLinkTab] = useState('show'); // show | enter
  const [pairSession, setPairSession] = useState(null);
  const [pairLoading, setPairLoading] = useState(false);
  const [pairCodeInput, setPairCodeInput] = useState('');
  const [pairingSubmitting, setPairingSubmitting] = useState(false);

  // Settings & Recovery modal
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [deviceNameInput, setDeviceNameInput] = useState('');
  const [relayUrlInput, setRelayUrlInput] = useState('');
  const [remoteEndpointInput, setRemoteEndpointInput] = useState('');
  const [recoveryKey, setRecoveryKey] = useState('');
  const [importRecoveryInput, setImportRecoveryInput] = useState('');
  const [savingSettings, setSavingSettings] = useState(false);

  // Cast picker modal
  const [castTargetItem, setCastTargetItem] = useState(null);

  const notifyRef = useRef(notify);
  useEffect(() => {
    notifyRef.current = notify;
  }, [notify]);

  const fetchStatus = useCallback(async ({ silent = true } = {}) => {
    try {
      const data = await apiGet('/mesh/status', { timeoutMs: 8000 });
      setStatus(data);
      setLoading(false);
    } catch (err) {
      setLoading(false);
      if (!silent) notifyRef.current?.(err.message || 'Could not load devices', 'error');
    }
  }, []);

  useEffect(() => {
    if (!isActive) return;
    fetchStatus({ silent: true });
    const hasActiveOps = Boolean(
      status?.activeStreams?.length ||
      status?.transfers?.some((t) => t.status === 'downloading')
    );
    const interval = setInterval(() => fetchStatus({ silent: true }), hasActiveOps ? 1500 : 5000);
    return () => clearInterval(interval);
  }, [isActive, fetchStatus, status?.activeStreams?.length, status?.transfers]);

  const handleToggleLanShare = async () => {
    if (lanShareBusy) return;
    setLanShareBusy(true);
    const active = Boolean(status?.local?.lanShare?.active);
    try {
      const data = await apiPost(active ? '/mesh/lan-share/stop' : '/mesh/lan-share/start');
      setStatus(data);
      notifyRef.current?.(active ? 'Local file server stopped' : 'Local file server ready on Wi-Fi');
    } catch (err) {
      notifyRef.current?.(err.message || 'Could not update local file server', 'error');
    } finally {
      setLanShareBusy(false);
    }
  };

  const handleSyncAll = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      const data = await apiPost('/mesh/sync', undefined, { timeoutMs: 15000 });
      setStatus(data);
      notifyRef.current?.('Devices scanned and libraries synced');
    } catch (err) {
      notifyRef.current?.(err.message || 'Sync failed', 'error');
    } finally {
      setSyncing(false);
    }
  };

  const openLinkModal = async () => {
    setLinkOpen(true);
    setLinkTab('show');
    setPairCodeInput('');
    setPairLoading(true);
    try {
      const session = await apiPost('/mesh/pair/create');
      setPairSession(session);
    } catch (err) {
      notifyRef.current?.(err.message || 'Could not generate pairing QR', 'error');
    } finally {
      setPairLoading(false);
    }
  };

  const handleConnectWithCode = async (e) => {
    e.preventDefault();
    if (!pairCodeInput.trim() || pairingSubmitting) return;
    setPairingSubmitting(true);
    try {
      const data = await apiPost('/mesh/pair/connect', { code: pairCodeInput.trim() }, { timeoutMs: 15000 });
      setStatus(data);
      setLinkOpen(false);
      setPairCodeInput('');
      if (data.peer?.deviceId) setSelectedDeviceId(data.peer.deviceId);
      notifyRef.current?.(`Linked ${data.peer?.deviceName || 'device'}`);
    } catch (err) {
      notifyRef.current?.(err.message || 'Pairing failed', 'error');
    } finally {
      setPairingSubmitting(false);
    }
  };

  const openSettingsModal = async () => {
    setDeviceNameInput(status?.local?.deviceName || '');
    setRelayUrlInput(status?.local?.relayUrl || '');
    setRemoteEndpointInput(status?.local?.remoteEndpoint || '');
    setImportRecoveryInput('');
    setSettingsOpen(true);
    try {
      const res = await apiGet('/mesh/recovery-key');
      setRecoveryKey(res.recoveryKey || '');
    } catch {}
  };

  const handleSaveSettings = async (e) => {
    e.preventDefault();
    if (savingSettings) return;
    setSavingSettings(true);
    try {
      if (deviceNameInput.trim() && deviceNameInput.trim() !== status?.local?.deviceName) {
        await apiPost('/mesh/device/rename', { name: deviceNameInput.trim() });
      }
      await apiPost('/mesh/config', {
        relayUrl: relayUrlInput.trim(),
        remoteEndpoint: remoteEndpointInput.trim(),
      });
      await fetchStatus({ silent: true });
      setSettingsOpen(false);
      notifyRef.current?.('Device settings saved');
    } catch (err) {
      notifyRef.current?.(err.message || 'Could not save settings', 'error');
    } finally {
      setSavingSettings(false);
    }
  };

  const handleImportRecovery = async () => {
    if (!importRecoveryInput.trim()) return;
    try {
      const data = await apiPost('/mesh/recovery-key/import', { recoveryKey: importRecoveryInput.trim() });
      setStatus(data);
      setImportRecoveryInput('');
      notifyRef.current?.('Personal mesh recovery key imported');
    } catch (err) {
      notifyRef.current?.(err.message || 'Invalid recovery key', 'error');
    }
  };

  const handleUnpair = async (peer) => {
    try {
      const data = await apiPost(`/mesh/peer/${encodeURIComponent(peer.deviceId)}/unpair`);
      setStatus(data);
      if (selectedDeviceId === peer.deviceId) setSelectedDeviceId('all');
      notifyRef.current?.(`Unlinked ${peer.deviceName}`);
    } catch (err) {
      notifyRef.current?.(err.message || 'Failed to unlink device', 'error');
    }
  };

  const handleStreamInVlc = async (peer, item) => {
    const key = `stream:${peer.deviceId}:${item.itemId}`;
    if (busyItems[key]) return;
    setBusyItems((prev) => ({ ...prev, [key]: 'Preparing stream…' }));
    try {
      const res = await apiPost('/mesh/stream/start', {
        deviceId: peer.deviceId,
        itemId: item.itemId,
        quality,
        launchPlayer: true,
      }, { timeoutMs: 45000 });
      const s = res.stream;
      notifyRef.current?.(`Opened in ${s?.player || 'VLC'} (${s?.transport?.toUpperCase() || 'LAN'} · ${s?.preset || 'original'})`);
      fetchStatus({ silent: true });
    } catch (err) {
      notifyRef.current?.(err.message || 'Could not start stream', 'error');
    } finally {
      setBusyItems((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  const handleCopyLocally = async (peer, item) => {
    const key = `copy:${peer.deviceId}:${item.itemId}`;
    if (busyItems[key]) return;
    setBusyItems((prev) => ({ ...prev, [key]: 'Starting…' }));
    try {
      await apiPost('/mesh/copy/start', {
        deviceId: peer.deviceId,
        itemId: item.itemId,
      });
      notifyRef.current?.(`Saving "${item.title}" to local Downloads`);
      fetchStatus({ silent: true });
      onLocalLibraryChanged?.();
    } catch (err) {
      notifyRef.current?.(err.message || 'Could not start transfer', 'error');
    } finally {
      setBusyItems((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  const handleCastToPeer = async (targetPeer) => {
    if (!castTargetItem) return;
    const { sourceDeviceId, item } = castTargetItem;
    setCastTargetItem(null);
    try {
      await apiPost('/mesh/cast', {
        targetDeviceId: targetPeer.deviceId,
        sourceDeviceId,
        itemId: item.itemId,
        quality,
      }, { timeoutMs: 25000 });
      notifyRef.current?.(`Sent "${item.title}" to ${targetPeer.deviceName}`);
    } catch (err) {
      notifyRef.current?.(err.message || 'Remote cast failed', 'error');
    }
  };

  const handleStopStream = async (sessionId) => {
    try {
      await apiPost(`/mesh/stream/${encodeURIComponent(sessionId)}/stop`);
      fetchStatus({ silent: true });
    } catch {}
  };

  const handleCancelTransfer = async (transferId) => {
    try {
      await apiPost(`/mesh/copy/${encodeURIComponent(transferId)}/cancel`, { removePart: false });
      fetchStatus({ silent: true });
    } catch {}
  };

  const copyText = (text, label) => {
    if (!text) return;
    navigator.clipboard?.writeText(text)
      .then(() => notifyRef.current?.(`${label} copied`))
      .catch(() => notifyRef.current?.(`Could not copy ${label}`, 'error'));
  };

  const peers = useMemo(() => status?.peers || [], [status?.peers]);
  const onlinePeers = peers.filter((p) => p.online);
  const activeStreams = status?.activeStreams || [];
  const transfers = status?.transfers || [];
  const qualityPresets = status?.qualityPresets || [
    { id: 'original', label: 'Original (Native)' },
    { id: 'auto', label: 'Auto (Smart)' },
    { id: '1080p', label: '1080p · 8 Mbps' },
    { id: '720p', label: '720p · 4.5 Mbps' },
    { id: '480p', label: '480p · 2.2 Mbps' },
  ];

  // Unified media rows across selected saved peer(s)
  const mediaRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const out = [];
    const targetPeers = selectedDeviceId === 'all'
      ? peers
      : peers.filter((p) => p.deviceId === selectedDeviceId);

    for (const peer of targetPeers) {
      for (const item of peer.items || []) {
        if (q && !(item.title || '').toLowerCase().includes(q) && !(item.fileName || '').toLowerCase().includes(q)) {
          continue;
        }
        out.push({ peer, item });
      }
    }
    return out;
  }, [peers, selectedDeviceId, searchQuery]);

  const localItems = status?.local?.items || [];
  const lanShare = status?.local?.lanShare;

  return (
    <section className="devices-page">
      <div className="page-head">
        <div>
          <h1 className="page-title">Devices</h1>
          <p className="page-sub">
            Stream directly in VLC or save media across your paired Mac, Windows, and Android devices.
          </p>
        </div>
        <div className="devices-head-actions">
          <button id="btn-link-device" className="btn btn-primary btn-sm" onClick={openLinkModal}>
            <Icon name="qr" size={14} />
            <span>Link device</span>
          </button>
          <button
            id="btn-lan-share"
            className="btn btn-sm"
            onClick={handleToggleLanShare}
            disabled={lanShareBusy}
          >
            <Icon name="wifi" size={14} />
            <span>{lanShare?.active ? 'Stop local server' : 'Local server'}</span>
          </button>
          <button id="btn-mesh-settings" className="btn btn-sm" onClick={openSettingsModal}>
            <Icon name="settings" size={14} />
            <span>Remote &amp; key</span>
          </button>
          <button id="btn-scan-devices" className="btn btn-sm" onClick={handleSyncAll} disabled={syncing}>
            <Icon name="refresh" size={14} className={syncing ? 'spin' : ''} />
            <span>{syncing ? 'Scanning…' : 'Scan'}</span>
          </button>
        </div>
      </div>

      {/* Local device summary strip */}
      <div className="mesh-local-bar">
        <div className="mesh-local-identity">
          <Icon name={status?.local?.platform === 'android' ? 'smartphone' : 'laptop'} size={16} />
          <span className="mesh-local-name">{status?.local?.deviceName || 'This device'}</span>
          <span className="mesh-chip">{formatPlatform(status?.local?.platform)}</span>
          <span className="mesh-chip">{localItems.length} local {localItems.length === 1 ? 'file' : 'files'}</span>
          {status?.local?.meshPort ? (
            <span className="mesh-chip mono">Port {status.local.meshPort}</span>
          ) : null}
          {status?.local?.awdlReady && (
            <span className="mesh-chip">AirDrop P2P ready</span>
          )}
          {status?.local?.transcode?.available && (
            <span className="mesh-chip">{status.local.transcode.encoder}</span>
          )}
          {status?.local?.relayUrl && (
            <span className="mesh-chip">
              Relay {status.local.relayConnected ? 'connected' : 'configured'}
            </span>
          )}
        </div>
        {status?.local?.lanAddresses?.length > 0 && (
          <span className="mesh-local-addr mono muted">
            {status.local.lanAddresses[0]}
          </span>
        )}
      </div>

      {/* Direct Local HTTP File Server (same Wi-Fi / Hotspot, works in Safari / VLC / Infuse without pairing) */}
      {lanShare?.active && (
        <div className="mesh-lan-share-card">
          <div className="mesh-lan-share-info">
            <div className="mesh-lan-share-head">
              <span className="mesh-section-title">Local Wi-Fi File Server</span>
              <span className="mesh-chip">Direct HTTP · Zero transcoding</span>
            </div>
            <p className="muted" style={{ margin: 0, fontSize: 12 }}>
              Scan with iPad/iPhone/Android camera or open in Safari, VLC, or Infuse on the same Wi-Fi or Hotspot for native full-speed playback.
            </p>
            <div className="mesh-lan-share-url-row">
              <code className="mesh-lan-share-url">{lanShare.primaryUrl}</code>
              <button
                className="btn btn-sm"
                onClick={() => copyText(lanShare.primaryUrl, 'Local server URL')}
              >
                Copy URL
              </button>
              <button
                className="btn btn-sm"
                onClick={handleToggleLanShare}
                disabled={lanShareBusy}
              >
                Stop
              </button>
            </div>
          </div>
          {lanShare.qrMatrix?.modules && (
            <div className="mesh-lan-share-qr">
              <QrMatrixSvg modules={lanShare.qrMatrix.modules} />
            </div>
          )}
        </div>
      )}

      {/* Saved paired devices */}
      <div className="mesh-section">
        <div className="mesh-section-head">
          <h2 className="mesh-section-title">Saved devices ({peers.length})</h2>
          {peers.length > 0 && (
            <div className="mesh-filter-pills">
              <button
                className={`mesh-pill ${selectedDeviceId === 'all' ? 'is-active' : ''}`}
                onClick={() => setSelectedDeviceId('all')}
              >
                All devices
              </button>
              {peers.map((p) => (
                <button
                  key={p.deviceId}
                  className={`mesh-pill ${selectedDeviceId === p.deviceId ? 'is-active' : ''}`}
                  onClick={() => setSelectedDeviceId(p.deviceId)}
                >
                  {p.deviceName}
                </button>
              ))}
            </div>
          )}
        </div>

        {loading && !status ? (
          <div className="empty-state">Loading device mesh…</div>
        ) : peers.length === 0 ? (
          <div className="mesh-empty-card">
            <Icon name="qr" size={24} className="muted" />
            <div className="mesh-empty-title">No paired devices yet</div>
            <p className="mesh-empty-desc muted">
              Click <strong>Link device</strong> to display a QR code or pairing code, then link your Android phone, Mac, or Windows PC.
              Devices on the same Wi-Fi or hotspot connect directly at full speed; remote devices stream seamlessly over your relay.
            </p>
            <button className="btn btn-primary btn-sm" onClick={openLinkModal}>
              <Icon name="qr" size={14} />
              <span>Link your first device</span>
            </button>
          </div>
        ) : (
          <div className="mesh-device-grid">
            {peers.map((peer) => (
              <div
                key={peer.deviceId}
                className={`mesh-device-card ${selectedDeviceId === peer.deviceId ? 'is-selected' : ''}`}
                onClick={() => setSelectedDeviceId(peer.deviceId)}
              >
                <div className="mesh-device-top">
                  <div className="mesh-device-title-row">
                    <Icon name={peer.platform === 'android' ? 'smartphone' : 'laptop'} size={15} />
                    <span className="mesh-device-name">{peer.deviceName}</span>
                  </div>
                  <span className="mesh-chip">{formatTransport(peer.transport, peer.online)}</span>
                </div>
                <div className="mesh-device-meta">
                  <span>{formatPlatform(peer.platform)}</span>
                  <span>·</span>
                  <span>{peer.itemCount} {peer.itemCount === 1 ? 'item' : 'items'}</span>
                  {peer.online && peer.rttMs ? (
                    <>
                      <span>·</span>
                      <span className="mono">{peer.rttMs} ms</span>
                    </>
                  ) : null}
                </div>
                <div className="mesh-device-actions" onClick={(e) => e.stopPropagation()}>
                  <button
                    className="btn btn-ghost btn-xs"
                    onClick={() => apiPost(`/mesh/peer/${encodeURIComponent(peer.deviceId)}/sync`).then(setStatus).catch(() => {})}
                  >
                    Sync
                  </button>
                  <button
                    className="btn btn-ghost btn-xs"
                    onClick={() => handleUnpair(peer)}
                  >
                    Unlink
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Active local VLC proxy streams */}
      {activeStreams.length > 0 && (
        <div className="mesh-section">
          <div className="mesh-section-head">
            <h2 className="mesh-section-title">Active remote streams ({activeStreams.length})</h2>
          </div>
          <div className="mesh-activity-list">
            {activeStreams.map((s) => (
              <div key={s.sessionId} className="mesh-activity-row">
                <div className="mesh-activity-main">
                  <div className="mesh-activity-name">{s.title}</div>
                  <div className="mesh-activity-meta">
                    <span>From {s.deviceName}</span>
                    <span>·</span>
                    <span className="mesh-chip">{s.transport.toUpperCase()}</span>
                    <span className="mesh-chip">{s.preset}</span>
                    <span className="mono">{formatSpeed(s.speedBytesPerSec)}</span>
                    <span>·</span>
                    <span className="mono">{formatBytes(s.bufferAheadBytes)} buffered ahead</span>
                  </div>
                </div>
                <div className="mesh-activity-actions">
                  <button className="btn btn-xs" onClick={() => copyText(s.localUrl, 'VLC stream URL')}>
                    <Icon name="copy" size={12} />
                    <span>Copy URL</span>
                  </button>
                  <button className="btn btn-ghost btn-xs" onClick={() => handleStopStream(s.sessionId)}>
                    Stop
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Active & recent device-to-device copies */}
      {transfers.length > 0 && (
        <div className="mesh-section">
          <div className="mesh-section-head">
            <h2 className="mesh-section-title">Device transfers ({transfers.length})</h2>
          </div>
          <div className="mesh-activity-list">
            {transfers.map((tx) => (
              <div key={tx.transferId} className="mesh-activity-row">
                <div className="mesh-activity-main">
                  <div className="mesh-activity-name">{tx.title}</div>
                  <div className="mesh-activity-meta">
                    <span>From {tx.deviceName}</span>
                    <span>·</span>
                    <span>{tx.status === 'downloading' ? `${Math.round(tx.progress * 100)}%` : tx.status}</span>
                    {tx.status === 'downloading' && (
                      <>
                        <span>·</span>
                        <span className="mono">{formatSpeed(tx.speedBytesPerSec)}</span>
                        {tx.etaSec > 0 && (
                          <>
                            <span>·</span>
                            <span className="mono">ETA {formatEta(tx.etaSec * 1000)}</span>
                          </>
                        )}
                      </>
                    )}
                    {tx.error && <span className="muted">· {tx.error}</span>}
                  </div>
                  {tx.status === 'downloading' && (
                    <div className="mesh-progress-track">
                      <div className="mesh-progress-fill" style={{ width: `${Math.round(tx.progress * 100)}%` }} />
                    </div>
                  )}
                </div>
                {tx.status === 'downloading' && (
                  <div className="mesh-activity-actions">
                    <button className="btn btn-ghost btn-xs" onClick={() => handleCancelTransfer(tx.transferId)}>
                      Cancel
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Media across linked devices */}
      {peers.length > 0 && (
        <div className="mesh-section">
          <div className="mesh-section-head mesh-library-controls">
            <h2 className="mesh-section-title">
              Available media ({mediaRows.length})
            </h2>
            <div className="mesh-toolbar-right">
              <input
                type="search"
                className="input mesh-search-input"
                placeholder="Filter device media…"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              <label className="mesh-quality-label">
                <span className="muted">Stream quality</span>
                <select
                  className="input mesh-quality-select"
                  value={quality}
                  onChange={(e) => setQuality(e.target.value)}
                >
                  {qualityPresets.map((p) => (
                    <option key={p.id} value={p.id}>{p.label}</option>
                  ))}
                </select>
              </label>
            </div>
          </div>

          {mediaRows.length === 0 ? (
            <div className="empty-state">
              No playable media found on the selected device. Download something on a paired device and click Scan.
            </div>
          ) : (
            <div className="mesh-media-table">
              {mediaRows.map(({ peer, item }) => {
                const streamKey = `stream:${peer.deviceId}:${item.itemId}`;
                const copyKey = `copy:${peer.deviceId}:${item.itemId}`;
                const streamingBusy = Boolean(busyItems[streamKey]);
                const copyingBusy = Boolean(busyItems[copyKey]);
                const canCast = onlinePeers.length > 0;
                return (
                  <div key={`${peer.deviceId}:${item.itemId}`} className="mesh-media-row">
                    <div className="mesh-media-info">
                      <div className="mesh-media-title">{item.title}</div>
                      <div className="mesh-media-sub">
                        <span className="mesh-chip">{peer.deviceName}</span>
                        <span className="mono">{formatBytes(item.size)}</span>
                        {(item.tags || []).map((tag) => (
                          <span key={tag} className="mesh-chip">{tag}</span>
                        ))}
                        {!item.done && (
                          <span className="mesh-chip">
                            Downloading {Math.round((item.progress || 0) * 100)}%
                          </span>
                        )}
                        {item.resumePositionSec > 10 && (
                          <span className="mesh-chip">
                            Resume {formatTimeSec(item.resumePositionSec)}
                          </span>
                        )}
                      </div>
                      {item.resumeProgress > 0.02 && item.resumeProgress < 0.93 && (
                        <div className="mesh-resume-bar">
                          <div className="mesh-resume-fill" style={{ width: `${Math.round(item.resumeProgress * 100)}%` }} />
                        </div>
                      )}
                    </div>

                    <div className="mesh-media-actions">
                      <button
                        className="btn btn-primary btn-sm"
                        disabled={!peer.online || streamingBusy}
                        onClick={() => handleStreamInVlc(peer, item)}
                        title={peer.online ? 'Pre-buffer and open in VLC' : 'Device is offline'}
                      >
                        <Icon name="play" size={13} />
                        <span>{streamingBusy ? 'Buffering…' : 'Stream in VLC'}</span>
                      </button>
                      <button
                        className="btn btn-sm"
                        disabled={!peer.online || copyingBusy}
                        onClick={() => handleCopyLocally(peer, item)}
                        title="Save a full copy to this device's Downloads folder"
                      >
                        <Icon name="download" size={13} />
                        <span>{copyingBusy ? 'Starting…' : 'Save locally'}</span>
                      </button>
                      {canCast && (
                        <button
                          className="btn btn-ghost btn-sm"
                          disabled={!peer.online}
                          onClick={() => setCastTargetItem({ sourceDeviceId: peer.deviceId, item })}
                          title="Play on another paired device"
                        >
                          <Icon name="cast" size={14} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Cast local files to another paired device */}
      {onlinePeers.length > 0 && localItems.length > 0 && (
        <div className="mesh-section">
          <div className="mesh-section-head">
            <h2 className="mesh-section-title">On this device ({localItems.length})</h2>
            <span className="muted" style={{ fontSize: 12 }}>Send any local movie to play on another online device</span>
          </div>
          <div className="mesh-media-table">
            {localItems.slice(0, 12).map((item) => (
              <div key={item.itemId} className="mesh-media-row">
                <div className="mesh-media-info">
                  <div className="mesh-media-title">{item.title}</div>
                  <div className="mesh-media-sub">
                    <span className="mono">{formatBytes(item.size)}</span>
                    {(item.tags || []).map((tag) => (
                      <span key={tag} className="mesh-chip">{tag}</span>
                    ))}
                  </div>
                </div>
                <div className="mesh-media-actions">
                  <button
                    className="btn btn-sm"
                    onClick={() => setCastTargetItem({ sourceDeviceId: status.local.deviceId, item })}
                  >
                    <Icon name="cast" size={13} />
                    <span>Play on…</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Link Device Modal (QR + Pairing Code) */}
      {linkOpen && (
        <div className="modal-backdrop" onClick={() => setLinkOpen(false)}>
          <div className="modal mesh-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Link device">
            <div className="modal-head">
              <h2 className="modal-title">Link a device</h2>
              <button className="btn-icon" onClick={() => setLinkOpen(false)} aria-label="Close">
                <Icon name="x" size={16} />
              </button>
            </div>
            <div className="modal-body">
              <div className="mesh-modal-tabs">
                <button
                  className={`mesh-pill ${linkTab === 'show' ? 'is-active' : ''}`}
                  onClick={() => setLinkTab('show')}
                >
                  Show QR &amp; code
                </button>
                <button
                  className={`mesh-pill ${linkTab === 'enter' ? 'is-active' : ''}`}
                  onClick={() => setLinkTab('enter')}
                >
                  Enter pairing code
                </button>
              </div>

              {linkTab === 'show' ? (
                <div className="mesh-qr-panel">
                  <p className="modal-desc muted">
                    Scan this QR code in Svorrent on your Android phone, or copy the pairing code into Svorrent on another Mac or Windows PC. Expires in 5 minutes.
                  </p>
                  {pairLoading ? (
                    <div className="empty-state">Generating QR code…</div>
                  ) : pairSession ? (
                    <>
                      <div className="mesh-qr-frame">
                        <QrMatrixSvg modules={pairSession.qrModules} />
                      </div>
                      <div className="mesh-code-box">
                        <code className="mono mesh-code-text">{pairSession.code}</code>
                        <button className="btn btn-sm" onClick={() => copyText(pairSession.code, 'Pairing code')}>
                          <Icon name="copy" size={13} />
                          <span>Copy</span>
                        </button>
                      </div>
                      {pairSession.lanAddresses?.length > 0 && (
                        <div className="muted mono" style={{ fontSize: 11 }}>
                          Local addresses: {pairSession.lanAddresses.join(', ')}
                        </div>
                      )}
                    </>
                  ) : null}
                </div>
              ) : (
                <form onSubmit={handleConnectWithCode} className="mesh-pair-form">
                  <p className="modal-desc muted">
                    Paste the pairing code (<span className="mono">SV1-…</span>) or QR link from the device you want to connect to.
                  </p>
                  <textarea
                    className="input mono mesh-code-textarea"
                    rows={4}
                    placeholder="SV1-..."
                    value={pairCodeInput}
                    onChange={(e) => setPairCodeInput(e.target.value)}
                    autoFocus
                  />
                  <div className="mesh-modal-foot">
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setLinkOpen(false)}>Cancel</button>
                    <button type="submit" className="btn btn-primary btn-sm" disabled={!pairCodeInput.trim() || pairingSubmitting}>
                      <Icon name="link" size={13} />
                      <span>{pairingSubmitting ? 'Linking…' : 'Link device'}</span>
                    </button>
                  </div>
                </form>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Remote Relay & Recovery Key Modal */}
      {settingsOpen && (
        <div className="modal-backdrop" onClick={() => setSettingsOpen(false)}>
          <div className="modal mesh-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Remote and mesh settings">
            <div className="modal-head">
              <h2 className="modal-title">Remote streaming &amp; mesh key</h2>
              <button className="btn-icon" onClick={() => setSettingsOpen(false)} aria-label="Close">
                <Icon name="x" size={16} />
              </button>
            </div>
            <div className="modal-body">
              <form onSubmit={handleSaveSettings} className="mesh-settings-form">
                <label className="field">
                  <span className="field-label">This device name</span>
                  <input
                    className="input"
                    value={deviceNameInput}
                    onChange={(e) => setDeviceNameInput(e.target.value)}
                    maxLength={48}
                  />
                </label>

                <label className="field">
                  <span className="field-label">Encrypted Relay URL (for streaming across different networks)</span>
                  <input
                    className="input mono"
                    placeholder="https://relay.yourdomain.com:51595"
                    value={relayUrlInput}
                    onChange={(e) => setRelayUrlInput(e.target.value)}
                  />
                  <span className="muted" style={{ fontSize: 11.5 }}>
                    End-to-end encrypted with AES-256-GCM. Run your own with <code>node backend/scripts/mesh-relay-server.js</code>.
                  </span>
                </label>

                <label className="field">
                  <span className="field-label">Direct WAN / Tailscale Endpoint (optional)</span>
                  <input
                    className="input mono"
                    placeholder="100.x.y.z:51590"
                    value={remoteEndpointInput}
                    onChange={(e) => setRemoteEndpointInput(e.target.value)}
                  />
                </label>

                <div className="mesh-modal-foot">
                  <button type="submit" className="btn btn-primary btn-sm" disabled={savingSettings}>
                    {savingSettings ? 'Saving…' : 'Save settings'}
                  </button>
                </div>
              </form>

              <div className="mesh-divider" />

              <div className="field">
                <span className="field-label">Personal Mesh Recovery Key</span>
                <div className="mesh-code-box">
                  <code className="mono mesh-code-text">{recoveryKey || '—'}</code>
                  <button className="btn btn-sm" onClick={() => copyText(recoveryKey, 'Recovery key')}>
                    <Icon name="copy" size={13} />
                    <span>Copy</span>
                  </button>
                </div>
                <div className="mesh-import-row">
                  <input
                    className="input mono"
                    placeholder="Paste SVKEY-… to restore an existing mesh"
                    value={importRecoveryInput}
                    onChange={(e) => setImportRecoveryInput(e.target.value)}
                  />
                  <button className="btn btn-sm" onClick={handleImportRecovery} disabled={!importRecoveryInput.trim()}>
                    Restore
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Cast Target Picker Modal */}
      {castTargetItem && (
        <div className="modal-backdrop" onClick={() => setCastTargetItem(null)}>
          <div className="modal mesh-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Play on another device">
            <div className="modal-head">
              <h2 className="modal-title">Play on device</h2>
              <button className="btn-icon" onClick={() => setCastTargetItem(null)} aria-label="Close">
                <Icon name="x" size={16} />
              </button>
            </div>
            <div className="modal-body">
              <p className="modal-desc muted">
                Open <strong>{castTargetItem.item.title}</strong> in VLC on:
              </p>
              <div className="mesh-cast-list">
                {onlinePeers.map((peer) => (
                  <button
                    key={peer.deviceId}
                    className="mesh-cast-row"
                    onClick={() => handleCastToPeer(peer)}
                  >
                    <div className="mesh-device-title-row">
                      <Icon name={peer.platform === 'android' ? 'smartphone' : 'laptop'} size={15} />
                      <span>{peer.deviceName}</span>
                    </div>
                    <span className="mesh-chip">{formatTransport(peer.transport, peer.online)}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
