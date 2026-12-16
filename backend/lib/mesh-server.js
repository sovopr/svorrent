import fs from 'node:fs';
import http from 'node:http';
import {
  NonceTracker,
  verifyAuthHeaders,
  isSafeMeshId,
  isPrivateIpv4,
  randomHex,
  timingSafeEqualStr,
} from './mesh-crypto.js';
import { mimeForFile } from './mesh-catalog.js';
import { encodeQrMatrix } from './mesh-qr.js';

const DIRECT_TOKEN_TTL_MS = 6 * 60 * 60 * 1000;
const LAN_SHARE_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_DIRECT_TOKENS = 64;

function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatHumanBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let idx = 0;
  while (v >= 1024 && idx < units.length - 1) {
    v /= 1024;
    idx += 1;
  }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[idx]}`;
}

function isPrivateOrLoopbackPeer(rawAddr) {
  const addr = String(rawAddr || '').trim().toLowerCase();
  if (!addr) return false;
  if (addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1') return true;
  if (addr.startsWith('fe80:')) return true; // Apple AWDL / link-local IPv6
  const v4 = addr.startsWith('::ffff:') ? addr.slice(7) : addr;
  return isPrivateIpv4(v4);
}

const MAX_BODY_BYTES = 256 * 1024;
const MAX_PROBE_BYTES = 2 * 1024 * 1024;
const ALLOWED_PROBE_SIZES = [64 * 1024, 128 * 1024, 256 * 1024, 512 * 1024, 1024 * 1024, MAX_PROBE_BYTES];
// Pre-allocated static probe buffer avoids per-request allocation from caller-supplied sizes
const STATIC_PROBE_BUFFER = Buffer.alloc(MAX_PROBE_BYTES, 0x53);

export function parseHttpRange(rangeHeader, fileSize) {
  if (!rangeHeader || typeof rangeHeader !== 'string') return null;
  const match = rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/i);
  if (!match) return { invalid: true };

  let start = match[1] === '' ? null : Number(match[1]);
  let end = match[2] === '' ? null : Number(match[2]);

  if (start === null && end === null) return { invalid: true };
  if (start === null) {
    // Suffix byte-range: last `end` bytes
    const suffix = end;
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, fileSize - suffix);
    end = fileSize - 1;
  } else {
    if (end === null || end >= fileSize) end = fileSize - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= fileSize || end < start) {
    return { invalid: true };
  }
  return { start, end, chunkSize: end - start + 1 };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

export class MeshPeerServer {
  constructor({
    identityStore,
    catalog,
    resumeStore = null,
    transcoder = null,
    onRemotePlay = null,
    onRemoteDownload = null,
    onPeerPaired = null,
    onP2pSignal = null,
    preferredPort = 51590,
    bindHost = '0.0.0.0',
  }) {
    this.identityStore = identityStore;
    this.catalog = catalog;
    this.resumeStore = resumeStore;
    this.transcoder = transcoder;
    this.onRemotePlay = onRemotePlay;
    this.onRemoteDownload = onRemoteDownload;
    this.onPeerPaired = onPeerPaired;
    this.onP2pSignal = onP2pSignal;
    this.preferredPort = preferredPort;
    this.bindHost = bindHost;
    this.nonceTracker = new NonceTracker();
    this.directTokens = new Map(); // token -> { itemId, callerDeviceId, expiresAt }
    this.lanShare = null; // { token, createdAt, expiresAt }
    this.server = null;
    this.port = 0;
  }

  startLanShare({ ttlMs = LAN_SHARE_TTL_MS } = {}) {
    const now = Date.now();
    if (this.lanShare && this.lanShare.expiresAt > now) {
      this.lanShare.expiresAt = now + ttlMs;
      return this.lanShare;
    }
    this.lanShare = {
      token: randomHex(16),
      createdAt: now,
      expiresAt: now + ttlMs,
    };
    return this.lanShare;
  }

  stopLanShare() {
    this.lanShare = null;
    return true;
  }

  getLanShareStatus(lanAddresses = []) {
    const now = Date.now();
    if (!this.lanShare || this.lanShare.expiresAt <= now) {
      this.lanShare = null;
      return { active: false, urls: [], primaryUrl: '', expiresAt: 0, qrMatrix: null };
    }
    const token = this.lanShare.token;
    const urls = (lanAddresses || [])
      .filter(Boolean)
      .map((addr) => `http://${addr}/mesh/lan/${token}/`);
    if (urls.length === 0 && this.port > 0) {
      urls.push(`http://127.0.0.1:${this.port}/mesh/lan/${token}/`);
    }
    const primaryUrl = urls[0] || '';
    let qrMatrix = null;
    if (primaryUrl) {
      try {
        qrMatrix = encodeQrMatrix(primaryUrl);
      } catch {}
    }
    return {
      active: true,
      token,
      urls,
      primaryUrl,
      expiresAt: this.lanShare.expiresAt,
      qrMatrix,
    };
  }

  _verifyLanShareToken(candidate) {
    if (!this.lanShare || this.lanShare.expiresAt <= Date.now()) {
      this.lanShare = null;
      return false;
    }
    if (typeof candidate !== 'string' || !/^[a-f0-9]{32}$/.test(candidate)) return false;
    return timingSafeEqualStr(candidate, this.lanShare.token);
  }

  _renderLanShareHtml(token, hostHeader) {
    const localInfo = this.identityStore.getLocalInfo(this.port);
    const items = this.catalog.buildCatalog() || [];
    const safeHost = String(hostHeader || `127.0.0.1:${this.port}`).replace(/[^a-zA-Z0-9.:\-[\]]/g, '');
    const origin = `http://${safeHost}`;
    const deviceLabel = escapeHtml(localInfo.deviceName || 'Svorrent');

    const rowsHtml = items.length === 0
      ? '<div class="empty">No local media files found in Svorrent Downloads yet.</div>'
      : items.map((item) => {
          const encodedName = encodeURIComponent(item.fileName || 'video.mkv');
          const filePath = `/mesh/lan/${token}/file/${encodeURIComponent(item.itemId)}/${encodedName}`;
          const fullUrl = `${origin}${filePath}`;
          const vlcIosUrl = `vlc-x-callback://x-callback-url/stream?url=${encodeURIComponent(fullUrl)}`;
          const infuseUrl = `infuse://x-callback-url/play?url=${encodeURIComponent(fullUrl)}`;
          const tags = Array.isArray(item.tags) ? item.tags.slice(0, 5) : [];
          const metaParts = [formatHumanBytes(item.size)];
          if (item.resolution) metaParts.push(item.resolution);
          const tagHtml = tags.map((t) => `<span class="tag">${escapeHtml(t)}</span>`).join('');
          return `<article class="card">
            <div class="meta-col">
              <div class="title">${escapeHtml(item.title || item.fileName)}</div>
              <div class="sub">${escapeHtml(metaParts.join(' · '))}</div>
              ${tagHtml ? `<div class="tags">${tagHtml}</div>` : ''}
            </div>
            <div class="actions">
              <a class="btn primary" href="${escapeHtml(vlcIosUrl)}">Open in VLC</a>
              <a class="btn" href="${escapeHtml(infuseUrl)}">Infuse</a>
              <a class="btn" href="${escapeHtml(filePath)}">Direct stream</a>
              <a class="btn" href="${escapeHtml(filePath)}?download=1">Download</a>
              <button class="btn copy-btn" type="button" data-url="${escapeHtml(fullUrl)}">Copy URL</button>
            </div>
          </article>`;
        }).join('\n');

    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${deviceLabel} · Svorrent Local Server</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #121314; color: #ededeb; }
  .wrap { max-width: 860px; margin: 0 auto; padding: 20px 16px 40px; }
  header { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 8px; padding-bottom: 14px; border-bottom: 1px solid #26282c; margin-bottom: 16px; }
  h1 { margin: 0; font-size: 18px; font-weight: 600; letter-spacing: -0.01em; }
  .muted { color: #8c9099; font-size: 12.5px; }
  .list { display: flex; flex-direction: column; gap: 10px; }
  .card { background: #17181a; border: 1px solid #26282c; border-radius: 8px; padding: 14px; display: flex; flex-direction: column; gap: 10px; }
  .title { font-size: 14.5px; font-weight: 500; word-break: break-word; line-height: 1.35; }
  .sub { font-size: 12px; color: #9a9ea7; margin-top: 4px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .tags { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 6px; }
  .tag { font-size: 11px; color: #a3a4a8; background: #1e2023; border: 1px solid #2c2e33; border-radius: 4px; padding: 2px 6px; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; }
  .btn { display: inline-flex; align-items: center; justify-content: center; text-decoration: none; cursor: pointer; font-size: 12.5px; font-weight: 500; color: #ededeb; background: #1e2023; border: 1px solid #34373d; border-radius: 6px; padding: 7px 11px; }
  .btn.primary { background: #5b8dee; border-color: #5b8dee; color: #ffffff; }
  .btn:active { opacity: 0.85; }
  .empty { background: #17181a; border: 1px solid #26282c; border-radius: 8px; padding: 24px; text-align: center; color: #8c9099; font-size: 13px; }
  .toast { position: fixed; bottom: 18px; left: 50%; transform: translateX(-50%); background: #26282c; border: 1px solid #3c4048; color: #ededeb; padding: 8px 14px; border-radius: 6px; font-size: 12.5px; display: none; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>${deviceLabel} · Local Server</h1>
      <div class="muted">${items.length} ${items.length === 1 ? 'file' : 'files'} · Direct native HTTP streaming (zero transcoding, instant seek)</div>
    </div>
    <div class="muted">${escapeHtml(safeHost)}</div>
  </header>
  <main class="list">${rowsHtml}</main>
</div>
<div id="toast" class="toast"></div>
<script>
(function(){
  var toast = document.getElementById('toast');
  var timer = null;
  function show(msg) {
    toast.textContent = msg;
    toast.style.display = 'block';
    clearTimeout(timer);
    timer = setTimeout(function(){ toast.style.display = 'none'; }, 2000);
  }
  document.addEventListener('click', function(e) {
    var btn = e.target.closest('.copy-btn');
    if (!btn) return;
    var url = btn.getAttribute('data-url') || '';
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(function(){ show('Direct stream URL copied'); }).catch(function(){ show('Copy failed'); });
    } else {
      var ta = document.createElement('textarea');
      ta.value = url;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); show('Direct stream URL copied'); } catch(err) { show('Copy failed'); }
      document.body.removeChild(ta);
    }
  });
})();
</script>
</body>
</html>`;
  }

  async start() {
    if (this.server) return this.port;

    const tryListen = (candidatePort) =>
      new Promise((resolve, reject) => {
        const srv = http.createServer((req, res) => {
          this._handleHttp(req, res).catch((err) => {
            if (!res.headersSent) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: err?.message || 'Internal mesh error' }));
            } else {
              res.destroy();
            }
          });
        });

        srv.once('error', (err) => reject(err));
        srv.listen(candidatePort, this.bindHost, () => {
          const addr = srv.address();
          resolve({ srv, port: typeof addr === 'object' && addr ? addr.port : candidatePort });
        });
      });

    let started = null;
    const basePort = Number(this.preferredPort) || 0;
    if (basePort > 0) {
      for (let p = basePort; p < basePort + 10; p++) {
        try {
          started = await tryListen(p);
          break;
        } catch (err) {
          if (err?.code !== 'EADDRINUSE') throw err;
        }
      }
    }
    if (!started) {
      started = await tryListen(0);
    }

    this.server = started.srv;
    this.port = started.port;
    return this.port;
  }

  stop() {
    if (!this.server) return Promise.resolve();
    const srv = this.server;
    this.server = null;
    this.port = 0;
    return new Promise((resolve) => srv.close(() => resolve()));
  }

  async _handleHttp(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    const rawUrl = req.url || '/';
    const urlObj = new URL(rawUrl, 'http://localhost');
    const pathname = urlObj.pathname;
    const pathWithQuery = `${pathname}${urlObj.search || ''}`;

    // Pairing acceptance uses one-time pairToken from the QR code (not prior mesh HMAC)
    if (method === 'POST' && pathname === '/mesh/pair/accept') {
      const body = await readJsonBody(req);
      const out = await this.handlePairAccept(body, req.socket?.remoteAddress || '');
      res.writeHead(out.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out.body));
      return;
    }

    // Built-in Local LAN File Server (Svorrent's native HTTP Range alternative to `python3 -m http.server`):
    // Strictly restricted to private LAN / loopback / AWDL peers and authenticated by the active session token.
    const lanIndexMatch = pathname.match(/^\/mesh\/lan\/([a-f0-9]{32})\/?$/);
    if (method === 'GET' && lanIndexMatch) {
      if (!isPrivateOrLoopbackPeer(req.socket?.remoteAddress)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Local file server is restricted to local LAN peers');
        return;
      }
      if (!this._verifyLanShareToken(lanIndexMatch[1])) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Local file server is stopped or link expired');
        return;
      }
      const html = this._renderLanShareHtml(lanIndexMatch[1], req.headers.host);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
      });
      res.end(html);
      return;
    }

    const lanFileMatch = pathname.match(/^\/mesh\/lan\/([a-f0-9]{32})\/file\/([a-zA-Z0-9_-]{8,64})(?:\/.*)?$/);
    if ((method === 'GET' || method === 'HEAD') && lanFileMatch) {
      if (!isPrivateOrLoopbackPeer(req.socket?.remoteAddress)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Local file server is restricted to local LAN peers' }));
        return;
      }
      if (!this._verifyLanShareToken(lanFileMatch[1])) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Local file server is stopped or link expired' }));
        return;
      }
      const mediaResp = this._buildMediaStreamResponse(lanFileMatch[2], req.headers);
      if (mediaResp.streamFactory) {
        const headers = { ...mediaResp.headers };
        if (urlObj.searchParams.get('download') === '1') {
          const resolved = this.catalog.resolveItem(lanFileMatch[2]);
          const cleanName = String(resolved?.fileName || 'video.mkv').replace(/["\\\r\n]/g, '_');
          headers['Content-Disposition'] = `attachment; filename="${cleanName}"`;
        }
        res.writeHead(mediaResp.status, headers);
        if (method === 'HEAD') {
          res.end();
          return;
        }
        const stream = mediaResp.streamFactory();
        stream.on('error', () => {
          if (!res.headersSent) {
            res.writeHead(500);
            res.end();
          } else {
            res.destroy();
          }
        });
        req.on('close', () => {
          stream.destroy?.();
        });
        stream.pipe(res);
        return;
      }
      res.writeHead(mediaResp.status, mediaResp.headers);
      res.end(method === 'HEAD' ? undefined : mediaResp.body);
      return;
    }

    // Zero-copy direct LAN/AWDL media stream for native players (VLC/Infuse):
    // Authenticated by an unguessable 256-bit short-lived token minted via HMAC-protected POST /mesh/direct/token,
    // and strictly restricted to local/LAN/AWDL peers.
    const directMatch = pathname.match(/^\/mesh\/direct\/([a-f0-9]{64})(?:\/.*)?$/);
    if ((method === 'GET' || method === 'HEAD') && directMatch) {
      if (!isPrivateOrLoopbackPeer(req.socket?.remoteAddress)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Direct stream endpoint is restricted to local LAN/AWDL peers' }));
        return;
      }
      const tokenEntry = this.directTokens.get(directMatch[1]);
      if (!tokenEntry || tokenEntry.expiresAt < Date.now()) {
        this.directTokens.delete(directMatch[1]);
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Direct stream token expired or invalid' }));
        return;
      }
      const mediaResp = this._buildMediaStreamResponse(tokenEntry.itemId, req.headers);
      if (mediaResp.streamFactory) {
        res.writeHead(mediaResp.status, mediaResp.headers);
        if (method === 'HEAD') {
          res.end();
          return;
        }
        const stream = mediaResp.streamFactory();
        stream.on('error', () => {
          if (!res.headersSent) {
            res.writeHead(500);
            res.end();
          } else {
            res.destroy();
          }
        });
        req.on('close', () => {
          stream.destroy?.();
        });
        stream.pipe(res);
        return;
      }
      res.writeHead(mediaResp.status, mediaResp.headers);
      res.end(method === 'HEAD' ? undefined : mediaResp.body);
      return;
    }

    // Every other mesh endpoint requires HMAC-SHA256 peer authentication
    const auth = verifyAuthHeaders(req.headers, {
      method,
      path: pathWithQuery,
      resolveSecret: (devId) => this.identityStore.resolvePeerSecret(devId),
      nonceTracker: this.nonceTracker,
    });
    if (!auth.ok) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: auth.error }));
      return;
    }

    const body = (method === 'POST' || method === 'PUT') ? await readJsonBody(req) : null;
    const response = await this.dispatchAuthenticated({
      method,
      pathname,
      searchParams: urlObj.searchParams,
      headers: req.headers,
      body,
      callerDeviceId: auth.deviceId,
      remoteAddress: req.socket?.remoteAddress || '',
    });

    if (response.streamFactory) {
      res.writeHead(response.status, response.headers);
      if (method === 'HEAD') {
        res.end();
        return;
      }
      const stream = response.streamFactory();
      stream.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(500);
          res.end();
        } else {
          res.destroy();
        }
      });
      req.on('close', () => {
        stream.destroy?.();
      });
      stream.pipe(res);
      return;
    }

    res.writeHead(response.status, response.headers);
    if (method === 'HEAD') {
      res.end();
    } else {
      res.end(response.body);
    }
  }

  // Unified handler used by BOTH direct HTTP requests and Phase 2 E2EE Relay tunneled requests!
  async handleVirtualRequest({ method = 'GET', path: rawPath = '/', headers = {}, body = null, remoteAddress = 'relay' }) {
    const upperMethod = String(method).toUpperCase();
    const urlObj = new URL(rawPath, 'http://localhost');
    const pathname = urlObj.pathname;
    const pathWithQuery = `${pathname}${urlObj.search || ''}`;

    const lowerHeaders = {};
    for (const [k, v] of Object.entries(headers || {})) {
      lowerHeaders[k.toLowerCase()] = v;
    }

    if (upperMethod === 'POST' && pathname === '/mesh/pair/accept') {
      const parsedBody = typeof body === 'string' || Buffer.isBuffer(body)
        ? JSON.parse(Buffer.from(body).toString('utf8') || '{}')
        : (body || {});
      const out = await this.handlePairAccept(parsedBody, remoteAddress);
      return {
        status: out.status,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify(out.body), 'utf8'),
      };
    }

    const auth = verifyAuthHeaders(lowerHeaders, {
      method: upperMethod,
      path: pathWithQuery,
      resolveSecret: (devId) => this.identityStore.resolvePeerSecret(devId),
      nonceTracker: this.nonceTracker,
    });
    if (!auth.ok) {
      return {
        status: 401,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({ error: auth.error }), 'utf8'),
      };
    }

    const parsedBody = body && (typeof body === 'string' || Buffer.isBuffer(body))
      ? JSON.parse(Buffer.from(body).toString('utf8') || '{}')
      : body;

    const response = await this.dispatchAuthenticated({
      method: upperMethod,
      pathname,
      searchParams: urlObj.searchParams,
      headers: lowerHeaders,
      body: parsedBody,
      callerDeviceId: auth.deviceId,
      remoteAddress,
    });

    if (response.streamFactory) {
      if (upperMethod === 'HEAD') {
        return { status: response.status, headers: response.headers, body: Buffer.alloc(0) };
      }
      const chunks = [];
      await new Promise((resolve, reject) => {
        const s = response.streamFactory();
        s.on('data', (c) => chunks.push(c));
        s.on('end', resolve);
        s.on('error', reject);
      });
      return {
        status: response.status,
        headers: response.headers,
        body: Buffer.concat(chunks),
      };
    }

    return {
      status: response.status,
      headers: response.headers,
      body: Buffer.isBuffer(response.body) ? response.body : Buffer.from(String(response.body || ''), 'utf8'),
    };
  }

  async handlePairAccept(body, remoteAddress) {
    const pairToken = String(body?.pairToken || '');
    if (!this.identityStore.consumePairingToken(pairToken)) {
      return { status: 403, body: { error: 'Pairing code expired or already used' } };
    }

    const callerId = String(body?.deviceId || '');
    if (!isSafeMeshId(callerId)) {
      return { status: 400, body: { error: 'Invalid caller deviceId' } };
    }

    const rawRemote = String(remoteAddress || '').replace(/^::ffff:/, '');
    const isP2pRemote = rawRemote.startsWith('p2p:');
    const p2pUdpAddress = isP2pRemote ? rawRemote.slice(4) : '';
    const cleanRemoteIp = isP2pRemote ? '' : rawRemote;
    const lanAddresses = Array.isArray(body?.lanAddresses) ? [...body.lanAddresses] : [];
    const callerPort = Number(body?.meshPort || 0);
    if (cleanRemoteIp && cleanRemoteIp !== 'relay' && cleanRemoteIp !== 'cloud' && callerPort > 0 && callerPort <= 65535) {
      lanAddresses.unshift(`${cleanRemoteIp}:${callerPort}`);
    }

    const savedPeer = this.identityStore.upsertPeer({
      deviceId: callerId,
      deviceName: body?.deviceName || 'Svorrent Device',
      platform: body?.platform || 'unknown',
      meshId: this.identityStore.state.meshId,
      meshSecret: this.identityStore.getMeshSecret(),
      lanAddresses,
      publicUdpAddress: p2pUdpAddress || body?.publicUdpAddress || '',
      remoteEndpoint: body?.remoteEndpoint || '',
      relayUrl: body?.relayUrl || this.identityStore.state.relayUrl || '',
      lastSeenAt: Date.now(),
    });

    this.onPeerPaired?.(savedPeer);

    const local = this.identityStore.getLocalInfo(this.port);
    // Share other paired devices in the mesh (transitive mesh sync)
    const knownPeers = this.identityStore.getPeers()
      .filter((p) => p.deviceId !== callerId)
      .map((p) => ({
        deviceId: p.deviceId,
        deviceName: p.deviceName,
        platform: p.platform,
        lanAddresses: p.lanAddresses,
        publicUdpAddress: p.publicUdpAddress || '',
        remoteEndpoint: p.remoteEndpoint,
        relayUrl: p.relayUrl,
      }));

    return {
      status: 200,
      body: {
        ok: true,
        host: local,
        knownPeers,
      },
    };
  }

  async dispatchAuthenticated({ method, pathname, searchParams, headers, body, callerDeviceId }) {
    const jsonRes = (status, data) => ({
      status,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      body: Buffer.from(JSON.stringify(data), 'utf8'),
    });

    // 1. Ping & capabilities
    if (method === 'GET' && pathname === '/mesh/ping') {
      const local = this.identityStore.getLocalInfo(this.port);
      const transcodeInfo = this.transcoder ? await this.transcoder.getCapabilities() : { available: false };
      return jsonRes(200, {
        ok: true,
        ...local,
        serverTime: Date.now(),
        capabilities: {
          rangeStreaming: true,
          subtitles: true,
          probe: true,
          resumeSync: Boolean(this.resumeStore),
          hlsTranscode: Boolean(transcodeInfo.available),
          hwEncoder: transcodeInfo.encoder || null,
          remotePlay: Boolean(this.onRemotePlay),
          remoteDownload: Boolean(this.onRemoteDownload),
          directToken: true,
        },
      });
    }

    // 1b. ICE-style simultaneous UDP hole-punch signaling (exchanged over Cloud E2EE TLS)
    if (method === 'POST' && pathname === '/mesh/p2p/signal') {
      const reply = await this.onP2pSignal?.({
        callerDeviceId,
        publicUdpAddress: String(body?.publicUdpAddress || ''),
      });
      return jsonRes(200, {
        ok: true,
        publicUdpAddress: reply?.publicUdpAddress || '',
      });
    }

    // 2. Media catalog
    if (method === 'GET' && pathname === '/mesh/catalog') {
      const items = this.catalog.buildCatalog();
      const local = this.identityStore.getLocalInfo(this.port);
      const resumeEntries = this.resumeStore ? this.resumeStore.getAll() : [];
      const knownPeers = this.identityStore.getPeers()
        .filter((p) => p.deviceId !== callerDeviceId)
        .map((p) => ({
          deviceId: p.deviceId,
          deviceName: p.deviceName,
          platform: p.platform,
          lanAddresses: p.lanAddresses,
          remoteEndpoint: p.remoteEndpoint,
          relayUrl: p.relayUrl,
        }));
      return jsonRes(200, {
        device: local,
        items,
        resumeEntries,
        knownPeers,
        generatedAt: Date.now(),
      });
    }

    // 3. Bandwidth & jitter probe (Phase 2)
    if ((method === 'GET' || method === 'POST') && pathname === '/mesh/probe') {
      const reqBytes = Number(searchParams.get('bytes') || body?.bytes || 524288);
      let size = ALLOWED_PROBE_SIZES[3]; // default 512 KB
      if (Number.isFinite(reqBytes) && reqBytes > 0) {
        size = ALLOWED_PROBE_SIZES.find((s) => s >= reqBytes) || MAX_PROBE_BYTES;
      }
      const payload = STATIC_PROBE_BUFFER.subarray(0, size);
      return {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(size),
          'cache-control': 'no-store',
          'x-svorrent-probe-bytes': String(size),
        },
        body: payload,
      };
    }

    // 4. Resume position sync (Phase 3)
    if (pathname === '/mesh/sync/resume') {
      if (!this.resumeStore) return jsonRes(200, { entries: [] });
      if (method === 'GET') {
        return jsonRes(200, { entries: this.resumeStore.getAll() });
      }
      if (method === 'POST') {
        const entries = Array.isArray(body?.entries) ? body.entries : (body?.entry ? [body.entry] : []);
        const merged = this.resumeStore.mergeRemote(entries);
        return jsonRes(200, { ok: true, count: merged.length, entries: this.resumeStore.getAll() });
      }
    }

    // 5. Remote play / Cast to this device (Phase 3)
    if (method === 'POST' && pathname === '/mesh/remote/play') {
      if (!this.onRemotePlay) {
        return jsonRes(501, { error: 'Remote play not enabled on this device' });
      }
      const result = await this.onRemotePlay({
        callerDeviceId,
        sourceDeviceId: body?.sourceDeviceId || callerDeviceId,
        itemId: body?.itemId,
        quality: body?.quality || 'auto',
        startTimeSec: Number(body?.startTimeSec) || 0,
      });
      return jsonRes(200, { ok: true, ...result });
    }

    // 5b. Remote download queue (Send magnet from iPhone/Android to Mac/PC)
    if (method === 'POST' && pathname === '/mesh/remote/download') {
      if (!this.onRemoteDownload) {
        return jsonRes(501, { error: 'Remote download not enabled on this device' });
      }
      const magnet = String(body?.magnet || '').trim();
      if (!magnet.toLowerCase().startsWith('magnet:?') || magnet.length > 8192) {
        return jsonRes(400, { error: 'Valid magnet URI is required' });
      }
      const result = await this.onRemoteDownload({
        callerDeviceId,
        magnet,
        title: String(body?.title || '').slice(0, 200),
      });
      return jsonRes(200, { ok: true, ...result });
    }

    // 5c. Mint a short-lived 256-bit direct LAN/AWDL stream token so VLC/Infuse can stream natively with zero proxy buffering
    if (method === 'POST' && pathname === '/mesh/direct/token') {
      const itemId = String(body?.itemId || '').trim();
      const item = this.catalog.resolveItem(itemId);
      if (!item) return jsonRes(404, { error: 'Media item not found' });

      const now = Date.now();
      for (const [k, v] of this.directTokens) {
        if (v.expiresAt <= now) this.directTokens.delete(k);
      }
      if (this.directTokens.size >= MAX_DIRECT_TOKENS) {
        const oldestKey = this.directTokens.keys().next().value;
        if (oldestKey) this.directTokens.delete(oldestKey);
      }

      const token = randomHex(32);
      const expiresAt = now + DIRECT_TOKEN_TTL_MS;
      this.directTokens.set(token, { itemId, callerDeviceId, expiresAt });
      const safeName = encodeURIComponent(item.fileName || 'video.mkv');
      return jsonRes(200, {
        ok: true,
        token,
        path: `/mesh/direct/${token}/${safeName}`,
        expiresAt,
      });
    }

    // 6. Media raw Byte-Range stream: GET/HEAD /mesh/media/:itemId
    const mediaMatch = pathname.match(/^\/mesh\/media\/([a-zA-Z0-9_-]{8,64})$/);
    if ((method === 'GET' || method === 'HEAD') && mediaMatch) {
      return this._buildMediaStreamResponse(mediaMatch[1], headers);
    }

    // 7. Sidecar subtitle: GET /mesh/media/:itemId/subtitle/:idx
    const subMatch = pathname.match(/^\/mesh\/media\/([a-zA-Z0-9_-]{8,64})\/subtitle\/(\d{1,2})$/);
    if (method === 'GET' && subMatch) {
      const item = this.catalog.resolveItem(subMatch[1]);
      const idx = Number(subMatch[2]);
      const sub = item?.subtitleFiles?.[idx];
      if (!sub || !fs.existsSync(sub.fullPath)) {
        return jsonRes(404, { error: 'Subtitle not found' });
      }
      const data = fs.readFileSync(sub.fullPath);
      return {
        status: 200,
        headers: {
          'content-type': mimeForFile(sub.name),
          'content-length': String(data.length),
          'x-svorrent-subtitle-name': encodeURIComponent(sub.name),
        },
        body: data,
      };
    }

    // 8. Phase 3 Adaptive Hardware-Accelerated HLS Transcode
    const hlsPlaylistMatch = pathname.match(/^\/mesh\/media\/([a-zA-Z0-9_-]{8,64})\/hls\/index\.m3u8$/);
    if (method === 'GET' && hlsPlaylistMatch) {
      if (!this.transcoder) return jsonRes(501, { error: 'Transcoding unavailable on host' });
      const item = this.catalog.resolveItem(hlsPlaylistMatch[1]);
      if (!item) return jsonRes(404, { error: 'Media item not found' });

      const preset = searchParams.get('preset') || '720p';
      const maxBitrateKbps = Number(searchParams.get('bitrateKbps') || 0) || undefined;
      const playlist = await this.transcoder.buildVodPlaylist(item, { preset, maxBitrateKbps });
      return {
        status: 200,
        headers: {
          'content-type': 'application/vnd.apple.mpegurl; charset=utf-8',
          'content-length': String(Buffer.byteLength(playlist.m3u8, 'utf8')),
          'cache-control': 'no-store',
          'x-svorrent-hls-encoder': playlist.encoder || 'unknown',
          'x-svorrent-hls-segments': String(playlist.segmentCount),
        },
        body: Buffer.from(playlist.m3u8, 'utf8'),
      };
    }

    const hlsSegMatch = pathname.match(/^\/mesh\/media\/([a-zA-Z0-9_-]{8,64})\/hls\/seg\/(\d{1,5})\.ts$/);
    if (method === 'GET' && hlsSegMatch) {
      if (!this.transcoder) return jsonRes(501, { error: 'Transcoding unavailable on host' });
      const item = this.catalog.resolveItem(hlsSegMatch[1]);
      if (!item) return jsonRes(404, { error: 'Media item not found' });

      const segIndex = Number(hlsSegMatch[2]);
      const preset = searchParams.get('preset') || '720p';
      const maxBitrateKbps = Number(searchParams.get('bitrateKbps') || 0) || undefined;
      const segBuf = await this.transcoder.getSegment(item, segIndex, { preset, maxBitrateKbps });
      return {
        status: 200,
        headers: {
          'content-type': 'video/mp2t',
          'content-length': String(segBuf.length),
          'cache-control': 'no-store',
        },
        body: segBuf,
      };
    }

    return jsonRes(404, { error: 'Unknown mesh endpoint' });
  }

  _buildMediaStreamResponse(itemId, headers) {
    const item = this.catalog.resolveItem(itemId);
    if (!item) return jsonRes(404, { error: 'Media item not found' });

    let stat;
    try {
      stat = fs.statSync(item.filePath);
    } catch {
      return jsonRes(404, { error: 'Media file unavailable on disk' });
    }

    const fileSize = stat.size;
    const rangeHeader = headers['range'];
    const commonHeaders = {
      'content-type': item.mimeType || mimeForFile(item.fileName),
      'accept-ranges': 'bytes',
      'x-svorrent-filename': encodeURIComponent(item.fileName),
      'x-svorrent-filesize': String(fileSize),
      'cache-control': 'no-store',
    };

    if (rangeHeader) {
      const parsed = parseHttpRange(rangeHeader, fileSize);
      if (!parsed || parsed.invalid) {
        return {
          status: 416,
          headers: { 'content-range': `bytes */${fileSize}` },
          body: Buffer.alloc(0),
        };
      }
      return {
        status: 206,
        headers: {
          ...commonHeaders,
          'content-range': `bytes ${parsed.start}-${parsed.end}/${fileSize}`,
          'content-length': String(parsed.chunkSize),
        },
        streamFactory: () => fs.createReadStream(item.filePath, {
          start: parsed.start,
          end: parsed.end,
          highWaterMark: 256 * 1024,
        }),
      };
    }

    return {
      status: 200,
      headers: {
        ...commonHeaders,
        'content-length': String(fileSize),
      },
      streamFactory: () => fs.createReadStream(item.filePath, { highWaterMark: 256 * 1024 }),
    };
  }
}
