import fs from 'node:fs';
import path from 'node:path';
import { randomHex } from './mesh-crypto.js';
import { parseHttpRange } from './mesh-server.js';
import { mimeForFile } from './mesh-catalog.js';

const DEFAULT_LAN_CHUNK_BYTES = 2 * 1024 * 1024;
const DEFAULT_WAN_CHUNK_BYTES = 1 * 1024 * 1024;
const SMALL_FILE_CHUNK_BYTES = 256 * 1024;
const MAX_READAHEAD_BYTES = 256 * 1024 * 1024; // 256 MB rolling disk cache ahead of playhead
const SESSION_IDLE_TTL_MS = 15 * 60 * 1000;

export const QUALITY_PRESETS = {
  auto: { id: 'auto', label: 'Auto (Native nearby)' },
  original: { id: 'original', label: 'Original (Native)' },
  '1080p': { id: '1080p', label: '1080p · 8 Mbps', maxHeight: 1080, bitrateKbps: 8000 },
  '720p': { id: '720p', label: '720p · 4.5 Mbps', maxHeight: 720, bitrateKbps: 4500 },
  '480p': { id: '480p', label: '480p · 2.2 Mbps', maxHeight: 480, bitrateKbps: 2200 },
};

// Intelligent buffer & quality planner (Phase 1 LAN + Phase 2 WAN + Phase 3 Auto-Fit Transcode)
export function computeStreamPlan({
  fileSize,
  mediaBitrateBps,
  durationSec,
  probe,
  requestedQuality = 'auto',
  hostSupportsTranscode = false,
}) {
  const isLocal = probe.transport === 'lan' || probe.transport === 'hotspot' || probe.transport === 'usb';
  const measuredBps = Math.max(64_000, Number(probe.bitsPerSec) || 8_000_000);
  const movieBps = Math.max(250_000, Number(mediaBitrateBps) || 8_000_000);
  const duration = Math.max(10, Number(durationSec) || 5400);
  const jitter = Math.max(0, Math.min(2, Number(probe.jitterRatio) || 0));
  const rttMs = Math.max(1, Number(probe.rttMs) || 5);

  // Explicit transcoded quality preset requested
  if (requestedQuality !== 'auto' && requestedQuality !== 'original' && QUALITY_PRESETS[requestedQuality]) {
    const preset = QUALITY_PRESETS[requestedQuality];
    const cloudLimit = preset.id === '1080p' ? 4200 : (preset.id === '720p' ? 2400 : 1400);
    const cloudCapKbps = probe.transport === 'cloud' ? Math.min(preset.bitrateKbps, cloudLimit) : preset.bitrateKbps;
    return {
      mode: hostSupportsTranscode ? 'hls-transcode' : 'direct-buffered',
      preset: preset.id,
      targetBitrateKbps: cloudCapKbps,
      isLocal,
      transport: probe.transport,
      concurrency: probe.transport === 'cloud' ? 3 : (isLocal ? 2 : 4),
      chunkSize: probe.transport === 'cloud'
        ? 192 * 1024
        : ((probe.transport === 'p2p' || fileSize < 2 * 1024 * 1024) ? SMALL_FILE_CHUNK_BYTES : DEFAULT_WAN_CHUNK_BYTES),
      prebufferBytes: Math.min(fileSize, isLocal ? 1 * 1024 * 1024 : 4 * 1024 * 1024),
      prebufferSeconds: isLocal ? 2 : 16,
      measuredBitsPerSec: measuredBps,
      mediaBitrateBps: movieBps,
      headroomRatio: Number((measuredBps / (preset.bitrateKbps * 1000)).toFixed(2)),
      recommendation: hostSupportsTranscode
        ? `Hardware transcoding to ${preset.label}`
        : 'Host lacks ffmpeg — streaming original with smart disk buffer',
    };
  }

  // Tier 1: Local LAN / Hotspot / USB -> Direct Play with tiny instant cushion
  if (isLocal) {
    const chunkSize = fileSize < 4 * 1024 * 1024 ? SMALL_FILE_CHUNK_BYTES : DEFAULT_LAN_CHUNK_BYTES;
    const prebufferBytes = Math.min(fileSize, Math.max(256 * 1024, Math.min(4 * 1024 * 1024, Math.round((movieBps / 8) * 2))));
    return {
      mode: 'direct-lan',
      preset: 'original',
      isLocal: true,
      transport: probe.transport,
      concurrency: 2,
      chunkSize,
      prebufferBytes,
      prebufferSeconds: 1,
      measuredBitsPerSec: measuredBps,
      mediaBitrateBps: movieBps,
      headroomRatio: Number((measuredBps / movieBps).toFixed(2)),
      recommendation: `Direct local ${probe.transport.toUpperCase()} stream — original quality, zero transcoding`,
    };
  }

  // Tier 2 / 3: Remote WAN / Relay
  const headroomRatio = measuredBps / movieBps;

  // If connection cannot keep up with raw movie bitrate and user picked Auto, choose fitting high-profile HLS preset
  if (requestedQuality === 'auto' && headroomRatio < 1.15 && hostSupportsTranscode) {
    const safeBitrateKbps = Math.max(900, Math.floor((measuredBps * 0.65) / 1000));
    let chosen = '480p';
    if (safeBitrateKbps >= 3200) chosen = '1080p';
    else if (safeBitrateKbps >= 1600) chosen = '720p';

    const cloudLimit = chosen === '1080p' ? 4200 : (chosen === '720p' ? 2400 : 1400);
    const maxPresetKbps = probe.transport === 'cloud'
      ? Math.min(QUALITY_PRESETS[chosen].bitrateKbps, cloudLimit)
      : QUALITY_PRESETS[chosen].bitrateKbps;
    return {
      mode: 'hls-transcode',
      preset: chosen,
      targetBitrateKbps: Math.min(maxPresetKbps, safeBitrateKbps),
      isLocal: false,
      transport: probe.transport,
      concurrency: probe.transport === 'cloud' ? 3 : 4,
      chunkSize: probe.transport === 'cloud' ? 192 * 1024 : DEFAULT_WAN_CHUNK_BYTES,
      prebufferBytes: Math.min(fileSize, 6 * 1024 * 1024),
      prebufferSeconds: 16,
      measuredBitsPerSec: measuredBps,
      mediaBitrateBps: movieBps,
      headroomRatio: Number(headroomRatio.toFixed(2)),
      recommendation: `Remote link (${(measuredBps / 1e6).toFixed(1)} Mbps) is below movie bitrate (${(movieBps / 1e6).toFixed(1)} Mbps) — auto-fitting to ${chosen} lag-free HLS`,
    };
  }

  // Direct WAN with intelligent disk-backed pre-buffer (parallel chunk prefetching defeats high-RTT stalls)
  let bufferSec;
  if (headroomRatio >= 1.05) {
    // Enough bandwidth, scale cushion with RTT & jitter (10s to 28s)
    bufferSec = Math.round(Math.max(10, Math.min(28, 10 + (rttMs / 25) + jitter * 16)));
  } else {
    // User explicitly requested Original quality on slower link: compute exact pre-buffer needed to finish without stalling
    const deficitFraction = Math.max(0.05, 1 - (measuredBps / movieBps) * 0.9);
    bufferSec = Math.round(Math.max(20, Math.min(duration * 0.45, duration * deficitFraction)));
  }

  const isP2pUdp = probe.transport === 'p2p';
  const isCloud = probe.transport === 'cloud';
  const chunkSize = isCloud
    ? 512 * 1024
    : (isP2pUdp ? 512 * 1024 : (fileSize < 2 * 1024 * 1024 ? SMALL_FILE_CHUNK_BYTES : DEFAULT_WAN_CHUNK_BYTES));
  const rawPrebuffer = Math.round((movieBps / 8) * bufferSec);
  const maxCushion = Math.min(fileSize, headroomRatio >= 1.05 ? 48 * 1024 * 1024 : 256 * 1024 * 1024);
  const prebufferBytes = Math.min(fileSize, Math.max(Math.min(fileSize, chunkSize), Math.min(maxCushion, rawPrebuffer)));
  const estimatedWaitSec = Math.max(1, Math.ceil((prebufferBytes * 8) / measuredBps));

  return {
    mode: 'direct-buffered',
    preset: 'original',
    isLocal: false,
    transport: probe.transport,
    concurrency: isCloud ? 4 : (rttMs > 40 ? 6 : 4),
    chunkSize,
    prebufferBytes,
    prebufferSeconds: estimatedWaitSec,
    measuredBitsPerSec: measuredBps,
    mediaBitrateBps: movieBps,
    headroomRatio: Number(headroomRatio.toFixed(2)),
    recommendation: headroomRatio >= 1.05
      ? `Native original quality · pre-buffering ${Math.round(prebufferBytes / (1024 * 1024))} MB over ${probe.transport.toUpperCase()}`
      : `Native original quality · parallel buffering over ${probe.transport.toUpperCase()}`,
  };
}

// Sparse Disk-Backed Rolling Ring-Buffer for one remote stream session
class BufferedRemoteStream {
  constructor({
    sessionId,
    deviceId,
    deviceName,
    item,
    plan,
    cacheDir,
    meshClient,
    resumeStore = null,
    subtitlePath = null,
    startTimeSec = 0,
  }) {
    this.sessionId = sessionId;
    this.deviceId = deviceId;
    this.deviceName = deviceName;
    this.item = item;
    this.plan = plan;
    this.meshClient = meshClient;
    this.resumeStore = resumeStore;
    this.subtitlePath = subtitlePath;
    this.startTimeSec = startTimeSec;

    this.fileSize = Number(item.size) || 0;
    this.chunkSize = plan.chunkSize || DEFAULT_WAN_CHUNK_BYTES;
    this.totalChunks = Math.max(1, Math.ceil(this.fileSize / this.chunkSize));

    this.cachePath = path.join(cacheDir, `${sessionId}.cache`);
    fs.mkdirSync(cacheDir, { recursive: true });
    this.fd = fs.openSync(this.cachePath, 'w+');

    this.downloaded = new Uint8Array(this.totalChunks); // 0=missing, 1=fetching, 2=ready
    this.inFlight = new Map(); // chunkIdx -> Promise
    this.waiters = new Map(); // chunkIdx -> [{ resolve, reject }]

    this.readCursorChunk = 0;
    this.bytesServedToPlayer = 0;
    this.bytesFetchedFromPeer = 0;
    this.highestSequentialBytes = 0;
    this.activeTransport = plan.transport;
    this.status = 'buffering'; // buffering | ready | streaming | error | closed
    this.error = null;
    this.createdAt = Date.now();
    this.lastActivityAt = Date.now();
    this.closed = false;
    this.abortController = new AbortController();
    this._speedSamples = [];
    this._lastResumeUpdateAt = 0;
    this.hlsSegmentCache = new Map(); // segIdx -> Buffer (for Phase 3 HLS sessions)
    this.lastHlsSegIndex = 0;
  }

  chunkBounds(idx) {
    const start = idx * this.chunkSize;
    const end = Math.min(this.fileSize - 1, start + this.chunkSize - 1);
    return { start, end, length: Math.max(0, end - start + 1) };
  }

  _updateSequentialHead() {
    let seq = 0;
    for (let i = 0; i < this.totalChunks; i++) {
      if (this.downloaded[i] === 2) {
        seq += this.chunkBounds(i).length;
      } else {
        break;
      }
    }
    this.highestSequentialBytes = seq;
  }

  _recordSpeed(bytes, elapsedMs) {
    const now = Date.now();
    this._speedSamples.push({ ts: now, bytes, elapsedMs });
    if (this._speedSamples.length > 20) this._speedSamples.shift();
  }

  getCurrentSpeedBytesPerSec() {
    const cutoff = Date.now() - 8000;
    const recent = this._speedSamples.filter((s) => s.ts >= cutoff);
    if (recent.length === 0) return Math.round((this.plan.measuredBitsPerSec || 0) / 8);
    const totalBytes = recent.reduce((a, b) => a + b.bytes, 0);
    const totalMs = Math.max(100, recent.reduce((a, b) => a + b.elapsedMs, 0));
    return Math.round((totalBytes / totalMs) * 1000);
  }

  getBufferAheadBytes() {
    let ahead = 0;
    for (let i = this.readCursorChunk; i < this.totalChunks; i++) {
      if (this.downloaded[i] === 2) ahead += this.chunkBounds(i).length;
      else break;
    }
    return ahead;
  }

  async fetchChunk(idx) {
    if (this.closed) throw new Error('Stream closed');
    if (idx < 0 || idx >= this.totalChunks) throw new Error('Chunk index out of range');
    if (this.downloaded[idx] === 2) return;
    if (this.inFlight.has(idx)) return this.inFlight.get(idx);

    const { start, end } = this.chunkBounds(idx);
    this.downloaded[idx] = 1;

    const task = (async () => {
      let lastErr;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (this.closed) throw new Error('Stream closed');
        try {
          const t0 = performance.now();
          const res = await this.meshClient.fetchRange(this.deviceId, this.item.itemId, start, end, {
            signal: this.abortController.signal,
            timeoutMs: 20000,
          });
          if (this.closed) return;
          const elapsedMs = Math.max(1, performance.now() - t0);
          fs.writeSync(this.fd, res.buffer, 0, res.buffer.length, start);
          this.downloaded[idx] = 2;
          this.bytesFetchedFromPeer += res.buffer.length;
          this.activeTransport = res.route?.transport || this.activeTransport;
          this._recordSpeed(res.buffer.length, elapsedMs);
          this._updateSequentialHead();
          this.lastActivityAt = Date.now();
          return;
        } catch (err) {
          lastErr = err;
          if (this.closed || this.abortController.signal.aborted) break;
          await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
        }
      }
      if (this.downloaded[idx] === 1) this.downloaded[idx] = 0;
      throw lastErr || new Error('Failed to fetch chunk');
    })().finally(() => {
      this.inFlight.delete(idx);
    });

    this.inFlight.set(idx, task);
    return task;
  }

  // Prefetch head cushion + tail seek index (MKV Cues / MP4 moov) in parallel BEFORE opening VLC
  async prebufferInitial() {
    if (this.plan.mode === 'hls-transcode') {
      // For HLS transcode, prefetch the VOD playlist and first segment so VLC starts instantaneously
      this.status = 'buffering';
      const qs = this._hlsQueryString();
      const plRes = await this.meshClient.requestPeer(this.deviceId, {
        method: 'GET',
        path: `/mesh/media/${encodeURIComponent(this.item.itemId)}/hls/index.m3u8${qs}`,
        timeoutMs: 15000,
        signal: this.abortController.signal,
      });
      if (plRes.status !== 200) {
        throw new Error(`Host HLS playlist failed (${plRes.status})`);
      }
      this.hlsPlaylistRaw = plRes.body.toString('utf8');
      // Warm segment 0 (or startTimeSec segment)
      const startSeg = this.startTimeSec > 4 ? Math.floor(this.startTimeSec / 4) : 0;
      const segRes = await this.meshClient.requestPeer(this.deviceId, {
        method: 'GET',
        path: `/mesh/media/${encodeURIComponent(this.item.itemId)}/hls/seg/${startSeg}.ts${qs}`,
        timeoutMs: 30000,
        signal: this.abortController.signal,
      });
      if (segRes.status === 200) {
        this.hlsSegmentCache.set(startSeg, segRes.body);
        this.bytesFetchedFromPeer += segRes.body.length;
      }
      this.status = 'ready';
      this.lastActivityAt = Date.now();
      return this.getSnapshot();
    }

    // Cap initial blocking launch cushion so VLC opens quickly in native quality while background workers fill up to 256 MB ahead
    const launchCap = this.plan.isLocal
      ? 4 * 1024 * 1024
      : (this.plan.transport === 'cloud' ? 10 * 1024 * 1024 : 20 * 1024 * 1024);
    const launchBytes = Math.min(this.plan.prebufferBytes, launchCap);
    const neededHeadChunks = Math.max(1, Math.min(this.totalChunks, Math.ceil(launchBytes / this.chunkSize)));
    const targets = [];
    for (let i = 0; i < neededHeadChunks; i++) targets.push(i);

    // Fetch tail 1-2 chunks too so VLC gets MKV Cues / MP4 moov immediately for instant timeline scrubbing
    if (this.totalChunks > neededHeadChunks) {
      targets.push(this.totalChunks - 1);
      if (this.totalChunks - 2 >= neededHeadChunks) {
        targets.push(this.totalChunks - 2);
      }
    }

    const concurrency = Math.max(1, Math.min(this.plan.concurrency || 4, targets.length));
    let nextPos = 0;
    const workers = Array.from({ length: concurrency }, async () => {
      while (!this.closed) {
        const i = nextPos++;
        if (i >= targets.length) break;
        await this.fetchChunk(targets[i]);
      }
    });

    await Promise.all(workers);
    if (!this.closed) {
      this.status = 'ready';
      this.scheduleReadAhead();
    }
    return this.getSnapshot();
  }

  scheduleReadAhead() {
    if (this.closed || this.plan.mode === 'hls-transcode') return;
    const maxChunksAhead = Math.max(4, Math.floor(MAX_READAHEAD_BYTES / this.chunkSize));
    const endChunk = Math.min(this.totalChunks, this.readCursorChunk + maxChunksAhead);
    const maxConcurrent = Math.max(1, this.plan.concurrency || 4);

    while (this.inFlight.size < maxConcurrent) {
      let nextChunk = -1;
      for (let i = this.readCursorChunk; i < endChunk; i++) {
        if (this.downloaded[i] === 0) {
          nextChunk = i;
          break;
        }
      }
      if (nextChunk === -1) break;
      this.fetchChunk(nextChunk)
        .then(() => {
          if (!this.closed) this.scheduleReadAhead();
        })
        .catch(() => {});
    }
  }

  async readRange(start, end) {
    if (this.closed) throw new Error('Stream closed');
    this.status = 'streaming';
    this.lastActivityAt = Date.now();

    const firstChunk = Math.floor(start / this.chunkSize);
    const lastChunk = Math.floor(end / this.chunkSize);
    this.readCursorChunk = firstChunk;

    // Fetch needed chunks first (priority over background read-ahead)
    const fetches = [];
    for (let c = firstChunk; c <= lastChunk; c++) {
      if (this.downloaded[c] !== 2) fetches.push(this.fetchChunk(c));
    }
    if (fetches.length > 0) await Promise.all(fetches);

    const len = end - start + 1;
    const out = Buffer.allocUnsafe(len);
    fs.readSync(this.fd, out, 0, len, start);
    this.bytesServedToPlayer += len;

    // Update approximate cross-device watch position (Phase 3)
    this._maybeUpdateResumePosition(end);
    this.scheduleReadAhead();
    return out;
  }

  _maybeUpdateResumePosition(byteOffset) {
    if (!this.resumeStore || this.fileSize <= 0 || !this.item.duration) return;
    const now = Date.now();
    if (now - this._lastResumeUpdateAt < 8000) return;
    // Ignore tiny header/tail metadata probes by VLC at 0% or >97%
    const ratio = byteOffset / this.fileSize;
    if (ratio < 0.01 || ratio > 0.97) return;
    this._lastResumeUpdateAt = now;
    const positionSec = Math.round(ratio * this.item.duration);
    this.resumeStore.recordLocalProgress({
      itemKey: this.item.itemId,
      title: this.item.title || this.item.fileName,
      positionSec,
      durationSec: this.item.duration,
      sourceDeviceId: this.deviceId,
    });
  }

  _hlsQueryString() {
    const params = new URLSearchParams();
    params.set('preset', this.plan.preset || '720p');
    if (this.plan.targetBitrateKbps) params.set('bitrateKbps', String(this.plan.targetBitrateKbps));
    return `?${params.toString()}`;
  }

  async serveHlsPlaylist(proxyBasePath) {
    this.status = 'streaming';
    this.lastActivityAt = Date.now();
    if (!this.hlsPlaylistRaw) {
      const res = await this.meshClient.requestPeer(this.deviceId, {
        method: 'GET',
        path: `/mesh/media/${encodeURIComponent(this.item.itemId)}/hls/index.m3u8${this._hlsQueryString()}`,
        timeoutMs: 15000,
      });
      if (res.status !== 200) throw new Error(`HLS playlist failed (${res.status})`);
      this.hlsPlaylistRaw = res.body.toString('utf8');
    }
    // Rewrite relative segment references `seg/N.ts` to localhost proxy URLs
    return this.hlsPlaylistRaw.replace(/^seg\/(\d+)\.ts$/gm, `${proxyBasePath}/seg/$1.ts`);
  }

  async serveHlsSegment(segIndex) {
    this.status = 'streaming';
    this.lastActivityAt = Date.now();
    this.lastHlsSegIndex = segIndex;

    if (this.resumeStore && this.item.duration > 0 && segIndex > 1) {
      this.resumeStore.recordLocalProgress({
        itemKey: this.item.itemId,
        title: this.item.title || this.item.fileName,
        positionSec: segIndex * 4,
        durationSec: this.item.duration,
        sourceDeviceId: this.deviceId,
      });
    }

    if (this.hlsSegmentCache.has(segIndex)) {
      const buf = this.hlsSegmentCache.get(segIndex);
      this._prefetchNextHlsSegments(segIndex + 1);
      return buf;
    }

    const res = await this.meshClient.requestPeer(this.deviceId, {
      method: 'GET',
      path: `/mesh/media/${encodeURIComponent(this.item.itemId)}/hls/seg/${segIndex}.ts${this._hlsQueryString()}`,
      timeoutMs: 30000,
    });
    if (res.status !== 200) throw new Error(`HLS segment ${segIndex} failed (${res.status})`);
    this.bytesFetchedFromPeer += res.body.length;
    this.hlsSegmentCache.set(segIndex, res.body);
    if (this.hlsSegmentCache.size > 16) {
      const oldestKey = this.hlsSegmentCache.keys().next().value;
      this.hlsSegmentCache.delete(oldestKey);
    }
    this._prefetchNextHlsSegments(segIndex + 1);
    return res.body;
  }

  _prefetchNextHlsSegments(startIdx) {
    for (let i = startIdx; i < startIdx + 2; i++) {
      if (this.hlsSegmentCache.has(i)) continue;
      this.meshClient.requestPeer(this.deviceId, {
        method: 'GET',
        path: `/mesh/media/${encodeURIComponent(this.item.itemId)}/hls/seg/${i}.ts${this._hlsQueryString()}`,
        timeoutMs: 30000,
        signal: this.abortController.signal,
      }).then((res) => {
        if (res.status === 200 && !this.closed) {
          this.hlsSegmentCache.set(i, res.body);
        }
      }).catch(() => {});
    }
  }

  getSnapshot(basePort = 3001) {
    const prebufferProgress = this.plan.mode === 'hls-transcode'
      ? (this.status === 'ready' || this.status === 'streaming' ? 1 : 0.4)
      : (this.plan.prebufferBytes > 0
        ? Math.min(1, this.highestSequentialBytes / this.plan.prebufferBytes)
        : 1);

    const safeName = encodeURIComponent(this.item.fileName || 'stream.mkv');
    const localUrl = this.plan.mode === 'hls-transcode'
      ? `http://127.0.0.1:${basePort}/api/mesh/proxy/${this.sessionId}/hls/index.m3u8`
      : `http://127.0.0.1:${basePort}/api/mesh/proxy/${this.sessionId}/${safeName}`;

    return {
      sessionId: this.sessionId,
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      itemId: this.item.itemId,
      title: this.item.title || this.item.fileName,
      fileName: this.item.fileName,
      fileSize: this.fileSize,
      status: this.status,
      error: this.error,
      mode: this.plan.mode,
      preset: this.plan.preset,
      transport: this.activeTransport,
      recommendation: this.plan.recommendation,
      prebufferBytes: this.plan.prebufferBytes,
      prebufferProgress: Number(prebufferProgress.toFixed(3)),
      bufferAheadBytes: this.getBufferAheadBytes(),
      bytesFetched: this.bytesFetchedFromPeer,
      bytesServed: this.bytesServedToPlayer,
      speedBytesPerSec: this.getCurrentSpeedBytesPerSec(),
      measuredBitsPerSec: this.plan.measuredBitsPerSec,
      mediaBitrateBps: this.plan.mediaBitrateBps,
      localUrl,
      subtitlePath: this.subtitlePath,
      startTimeSec: this.startTimeSec,
      createdAt: this.createdAt,
      lastActivityAt: this.lastActivityAt,
    };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.status = 'closed';
    this.abortController.abort();
    try {
      fs.closeSync(this.fd);
    } catch {}
    try {
      if (fs.existsSync(this.cachePath)) fs.unlinkSync(this.cachePath);
    } catch {}
    if (this.subtitlePath) {
      try {
        if (fs.existsSync(this.subtitlePath)) fs.unlinkSync(this.subtitlePath);
      } catch {}
    }
    this.hlsSegmentCache.clear();
  }
}

export class MeshStreamProxyManager {
  constructor({ dataDir, meshClient, resumeStore = null, getLocalApiPort = () => 3001 }) {
    this.cacheDir = path.join(dataDir, 'stream-cache');
    this.meshClient = meshClient;
    this.resumeStore = resumeStore;
    this.getLocalApiPort = getLocalApiPort;
    this.sessions = new Map();
    this._cleanupStaleFiles();
    this._reaper = setInterval(() => this._reapIdleSessions(), 60_000);
    this._reaper.unref?.();
  }

  _cleanupStaleFiles() {
    try {
      if (fs.existsSync(this.cacheDir)) {
        for (const f of fs.readdirSync(this.cacheDir)) {
          try { fs.unlinkSync(path.join(this.cacheDir, f)); } catch {}
        }
      }
    } catch {}
  }

  _reapIdleSessions() {
    const now = Date.now();
    for (const [id, sess] of this.sessions) {
      if (now - sess.lastActivityAt > SESSION_IDLE_TTL_MS) {
        sess.close();
        this.sessions.delete(id);
      }
    }
  }

  async prepareStream({ deviceId, deviceName, item, quality = 'auto', startTimeSec = 0, forceLocal = false }) {
    const effectiveQuality = forceLocal ? 'original' : quality;
    const probe = await this.meshClient.probeBandwidth(deviceId, { forceLocalOnly: forceLocal });
    const plan = computeStreamPlan({
      fileSize: item.size,
      mediaBitrateBps: item.bitrateBps,
      durationSec: item.duration,
      probe,
      requestedQuality: effectiveQuality,
      hostSupportsTranscode: Boolean(probe.capabilities?.hlsTranscode),
    });

    const sessionId = randomHex(12);

    // Fetch first sidecar subtitle if present so VLC loads it automatically
    let subtitlePath = null;
    if (Array.isArray(item.subtitles) && item.subtitles.length > 0) {
      try {
        const sub = item.subtitles[0];
        const subRes = await this.meshClient.requestPeer(deviceId, {
          method: 'GET',
          path: `/mesh/media/${encodeURIComponent(item.itemId)}/subtitle/${sub.index}`,
          timeoutMs: 6000,
        });
        if (subRes.status === 200 && subRes.body.length > 0) {
          fs.mkdirSync(this.cacheDir, { recursive: true });
          const safeExt = /\.(srt|vtt|ass|ssa)$/i.test(sub.ext || '') ? sub.ext : '.srt';
          subtitlePath = path.join(this.cacheDir, `${sessionId}${safeExt}`);
          fs.writeFileSync(subtitlePath, subRes.body);
        }
      } catch {}
    }

    const session = new BufferedRemoteStream({
      sessionId,
      deviceId,
      deviceName,
      item,
      plan,
      cacheDir: this.cacheDir,
      meshClient: this.meshClient,
      resumeStore: this.resumeStore,
      subtitlePath,
      startTimeSec,
    });

    this.sessions.set(sessionId, session);
    try {
      await session.prebufferInitial();
    } catch (err) {
      session.error = err.message;
      session.status = 'error';
      session.close();
      this.sessions.delete(sessionId);
      throw err;
    }

    return session.getSnapshot(this.getLocalApiPort());
  }

  getSession(sessionId) {
    return this.sessions.get(sessionId) || null;
  }

  listSessions() {
    const port = this.getLocalApiPort();
    return Array.from(this.sessions.values()).map((s) => s.getSnapshot(port));
  }

  closeSession(sessionId) {
    const sess = this.sessions.get(sessionId);
    if (!sess) return false;
    sess.close();
    this.sessions.delete(sessionId);
    return true;
  }

  closeAll() {
    clearInterval(this._reaper);
    for (const sess of this.sessions.values()) sess.close();
    this.sessions.clear();
  }

  // Express handler for `GET /api/mesh/proxy/:sessionId/:filename` (VLC connects here!)
  async handleProxyMediaRequest(req, res) {
    const sess = this.getSession(req.params.sessionId);
    if (!sess || sess.closed) {
      return res.status(404).json({ error: 'Stream session expired or closed' });
    }

    const fileSize = sess.fileSize;
    const rangeHeader = req.headers.range;
    const contentType = sess.item.mimeType || mimeForFile(sess.item.fileName);

    let start = 0;
    let end = fileSize - 1;
    let status = 200;

    if (rangeHeader) {
      const parsed = parseHttpRange(rangeHeader, fileSize);
      if (!parsed || parsed.invalid) {
        res.setHeader('Content-Range', `bytes */${fileSize}`);
        return res.status(416).end();
      }
      start = parsed.start;
      end = parsed.end;
      status = 206;
    }

    const totalToSend = end - start + 1;
    res.status(status);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Length', String(totalToSend));
    res.setHeader('Cache-Control', 'no-store');
    if (status === 206) {
      res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
    }

    if (req.method === 'HEAD') {
      return res.end();
    }

    // Stream chunk-by-chunk from the disk-backed ring-buffer so VLC never blocks on full-file read
    let aborted = false;
    req.on('close', () => { aborted = true; });

    let cursor = start;
    const stepSize = Math.min(sess.chunkSize, 1024 * 1024);
    try {
      while (cursor <= end && !aborted && !sess.closed) {
        const sliceEnd = Math.min(end, cursor + stepSize - 1);
        const buf = await sess.readRange(cursor, sliceEnd);
        if (aborted || sess.closed) break;
        const ok = res.write(buf);
        if (!ok) {
          await new Promise((resolve) => res.once('drain', resolve));
        }
        cursor = sliceEnd + 1;
      }
      if (!aborted) res.end();
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).json({ error: err.message });
      } else {
        res.destroy();
      }
    }
  }

  async handleProxyHlsPlaylist(req, res) {
    const sess = this.getSession(req.params.sessionId);
    if (!sess || sess.closed) return res.status(404).end();
    try {
      const basePath = `/api/mesh/proxy/${sess.sessionId}/hls`;
      const m3u8 = await sess.serveHlsPlaylist(basePath);
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(m3u8);
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  }

  async handleProxyHlsSegment(req, res) {
    const sess = this.getSession(req.params.sessionId);
    if (!sess || sess.closed) return res.status(404).end();
    const segIdx = Number(req.params.segIndex);
    if (!Number.isInteger(segIdx) || segIdx < 0) return res.status(400).end();
    try {
      const buf = await sess.serveHlsSegment(segIdx);
      res.setHeader('Content-Type', 'video/mp2t');
      res.setHeader('Content-Length', String(buf.length));
      res.setHeader('Cache-Control', 'no-store');
      res.send(buf);
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  }
}
