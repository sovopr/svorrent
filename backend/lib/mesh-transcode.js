import fs from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { findFfprobe, estimateDuration } from './playability.js';
import { QUALITY_PRESETS } from './mesh-stream-proxy.js';

const SEGMENT_DURATION_SEC = 4;
const MAX_CACHED_SEGMENTS = 36;

export function findFfmpeg() {
  const candidates = [
    process.env.FFMPEG_PATH,
    '/opt/homebrew/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
    '/usr/bin/ffmpeg',
    'ffmpeg',
  ].filter(Boolean);

  for (const c of candidates) {
    if (c === 'ffmpeg') return 'ffmpeg';
    if (fs.existsSync(c)) return c;
  }
  return 'ffmpeg';
}

function runExecFile(bin, args, timeout = 8000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(err);
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

export class MeshTranscoder {
  constructor() {
    this.ffmpegBin = findFfmpeg();
    this.ffprobeBin = findFfprobe();
    this._capabilitiesPromise = null;
    this._durationCache = new Map(); // filePath:mtime -> durationSec
    this._segmentCache = new Map(); // cacheKey -> Buffer
    this._inFlightSegments = new Map(); // cacheKey -> Promise<Buffer>
    this._activeProcs = new Set();
  }

  async getCapabilities() {
    if (!this._capabilitiesPromise) {
      this._capabilitiesPromise = this._detectCapabilities();
    }
    return this._capabilitiesPromise;
  }

  async _detectCapabilities() {
    try {
      const { stdout } = await runExecFile(this.ffmpegBin, ['-hide_banner', '-encoders'], 5000);
      const preferred = process.platform === 'darwin'
        ? ['h264_videotoolbox', 'libx264']
        : process.platform === 'win32'
          ? ['h264_nvenc', 'h264_qsv', 'h264_amf', 'libx264']
          : ['h264_nvenc', 'h264_vaapi', 'libx264'];

      let chosen = 'libx264';
      let isHardware = false;
      for (const enc of preferred) {
        if (stdout.includes(enc)) {
          chosen = enc;
          isHardware = enc !== 'libx264';
          break;
        }
      }
      let hasZscale = false;
      try {
        const filtersOut = await runExecFile(this.ffmpegBin, ['-hide_banner', '-filters'], 5000);
        hasZscale = /\bzscale\b/.test(filtersOut.stdout) && /\btonemap\b/.test(filtersOut.stdout);
      } catch {}
      return {
        available: true,
        ffmpegBin: this.ffmpegBin,
        encoder: chosen,
        isHardware,
        hasZscale,
      };
    } catch {
      return { available: false, ffmpegBin: null, encoder: null, isHardware: false, hasZscale: false };
    }
  }

  async probeMediaInfo(filePath, fallbackSize = 0) {
    let mtime = 0;
    try {
      mtime = fs.statSync(filePath).mtimeMs;
    } catch {}
    const cacheKey = `${filePath}:${mtime}`;
    if (this._durationCache.has(cacheKey)) {
      return this._durationCache.get(cacheKey);
    }

    let duration = estimateDuration(fallbackSize);
    let isHdr = false;
    try {
      const { stdout } = await runExecFile(
        this.ffprobeBin,
        [
          '-v', 'error',
          '-show_entries', 'format=duration:stream=color_transfer,color_primaries,pix_fmt',
          '-select_streams', 'v:0',
          '-of', 'json',
          filePath,
        ],
        6000
      );
      const parsed = JSON.parse(stdout || '{}');
      const dur = parseFloat(parsed?.format?.duration);
      if (Number.isFinite(dur) && dur > 0.5) duration = dur;
      const vStream = Array.isArray(parsed?.streams) ? parsed.streams[0] : null;
      const trc = String(vStream?.color_transfer || '').toLowerCase();
      const prim = String(vStream?.color_primaries || '').toLowerCase();
      isHdr = trc === 'smpte2084' || trc === 'arib-std-b67' || prim === 'bt2020';
    } catch {}

    const info = { duration, isHdr };
    this._durationCache.set(cacheKey, info);
    return info;
  }

  async probeDuration(filePath, fallbackSize = 0) {
    const info = await this.probeMediaInfo(filePath, fallbackSize);
    return info.duration;
  }

  async buildVodPlaylist(item, { preset = '720p', maxBitrateKbps } = {}) {
    const caps = await this.getCapabilities();
    if (!caps.available) throw new Error('ffmpeg is not installed on host device');

    const duration = await this.probeDuration(item.filePath, item.size);
    const segmentCount = Math.max(1, Math.ceil(duration / SEGMENT_DURATION_SEC));
    const lines = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-PLAYLIST-TYPE:VOD',
      `#EXT-X-TARGETDURATION:${SEGMENT_DURATION_SEC + 1}`,
      '#EXT-X-MEDIA-SEQUENCE:0',
    ];

    for (let i = 0; i < segmentCount; i++) {
      const remaining = Math.max(0.5, duration - i * SEGMENT_DURATION_SEC);
      const segLen = Math.min(SEGMENT_DURATION_SEC, remaining);
      lines.push(`#EXTINF:${segLen.toFixed(3)},`);
      lines.push(`seg/${i}.ts`);
    }
    lines.push('#EXT-X-ENDLIST');

    return {
      m3u8: `${lines.join('\n')}\n`,
      duration,
      segmentCount,
      preset,
      maxBitrateKbps,
      encoder: caps.encoder,
    };
  }

  async getSegment(item, segIndex, { preset = '720p', maxBitrateKbps } = {}) {
    const caps = await this.getCapabilities();
    if (!caps.available) throw new Error('ffmpeg is not installed on host device');

    const presetSpec = QUALITY_PRESETS[preset] || QUALITY_PRESETS['720p'];
    const targetKbps = Math.max(1400, Math.min(presetSpec.bitrateKbps || 4500, Number(maxBitrateKbps) || presetSpec.bitrateKbps || 4500));
    const maxHeight = presetSpec.maxHeight || 720;
    const mediaInfo = await this.probeMediaInfo(item.filePath, item.size);

    const cacheKey = `${item.itemId}:${preset}:${targetKbps}:${segIndex}`;
    if (this._segmentCache.has(cacheKey)) {
      return this._segmentCache.get(cacheKey);
    }
    if (this._inFlightSegments.has(cacheKey)) {
      return this._inFlightSegments.get(cacheKey);
    }

    const startSec = segIndex * SEGMENT_DURATION_SEC;
    const task = (async () => {
      let buf;
      try {
        buf = await this._transcodeSegment(item.filePath, {
          startSec,
          durationSec: SEGMENT_DURATION_SEC,
          encoder: caps.encoder,
          maxHeight,
          targetKbps,
          toneMapHdr: Boolean(mediaInfo.isHdr && caps.hasZscale),
        });
      } catch (err) {
        // Automatic software fallback if a hardware encoder or tone-map filter rejects an exotic source format
        if (caps.encoder && caps.encoder !== 'libx264') {
          buf = await this._transcodeSegment(item.filePath, {
            startSec,
            durationSec: SEGMENT_DURATION_SEC,
            encoder: 'libx264',
            maxHeight,
            targetKbps,
            toneMapHdr: false,
          });
        } else {
          throw err;
        }
      }

      this._segmentCache.set(cacheKey, buf);
      if (this._segmentCache.size > MAX_CACHED_SEGMENTS) {
        const oldest = this._segmentCache.keys().next().value;
        this._segmentCache.delete(oldest);
      }
      return buf;
    })().finally(() => {
      this._inFlightSegments.delete(cacheKey);
    });

    this._inFlightSegments.set(cacheKey, task);
    return task;
  }

  _transcodeSegment(filePath, { startSec, durationSec, encoder, maxHeight, targetKbps, toneMapHdr = false }) {
    return new Promise((resolve, reject) => {
      const crf = maxHeight >= 1080 ? '20' : (maxHeight >= 720 ? '21' : '22');
      const videoArgs = encoder === 'h264_videotoolbox'
        ? [
            '-c:v', 'h264_videotoolbox',
            '-profile:v', 'high',
            '-level', '4.1',
            '-coder', 'cabac',
            '-spatial_aq', '1',
            '-b:v', `${targetKbps}k`,
            '-maxrate', `${Math.round(targetKbps * 1.35)}k`,
            '-bufsize', `${Math.round(targetKbps * 2.5)}k`,
            '-allow_sw', '1',
          ]
        : encoder === 'h264_nvenc'
          ? [
              '-c:v', 'h264_nvenc',
              '-preset', 'p4',
              '-profile:v', 'high',
              '-level', '4.1',
              '-rc', 'vbr',
              '-cq', crf,
              '-b:v', `${targetKbps}k`,
              '-maxrate', `${Math.round(targetKbps * 1.35)}k`,
              '-bufsize', `${Math.round(targetKbps * 2.5)}k`,
            ]
          : [
              '-c:v', 'libx264',
              '-preset', 'veryfast',
              '-profile:v', 'high',
              '-level', '4.1',
              '-crf', crf,
              '-maxrate', `${Math.round(targetKbps * 1.25)}k`,
              '-bufsize', `${Math.round(targetKbps * 2.2)}k`,
            ];

      const vfChain = toneMapHdr
        ? `scale=-2:'min(ih,${maxHeight})':flags=lanczos,zscale=t=linear:npl=100,format=gbrpf32le,tonemap=hable:desat=0,zscale=p=bt709:t=bt709:m=bt709:r=tv,format=yuv420p`
        : `scale=-2:'min(ih,${maxHeight})':flags=lanczos`;

      const args = [
        '-hide_banner',
        '-loglevel', 'error',
        '-ss', String(startSec),
        '-i', filePath,
        '-t', String(durationSec),
        '-vf', vfChain,
        '-pix_fmt', 'yuv420p',
        ...videoArgs,
        '-g', '48',
        '-c:a', 'aac',
        '-ac', '2',
        '-b:a', '192k',
        '-output_ts_offset', String(startSec),
        '-muxdelay', '0',
        '-f', 'mpegts',
        'pipe:1',
      ];

      const child = spawn(this.ffmpegBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      this._activeProcs.add(child);

      const outChunks = [];
      const errChunks = [];
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, 25_000);
      timer.unref?.();

      child.stdout.on('data', (c) => outChunks.push(c));
      child.stderr.on('data', (c) => errChunks.push(c));
      child.on('error', (err) => {
        clearTimeout(timer);
        this._activeProcs.delete(child);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        this._activeProcs.delete(child);
        const out = Buffer.concat(outChunks);
        if (code === 0 && out.length > 0) {
          return resolve(out);
        }
        const errText = Buffer.concat(errChunks).toString('utf8').trim();
        reject(new Error(errText || `ffmpeg exited with code ${code}`));
      });
    });
  }

  shutdown() {
    for (const child of this._activeProcs) {
      try { child.kill('SIGKILL'); } catch {}
    }
    this._activeProcs.clear();
    this._segmentCache.clear();
  }
}
