import crypto from 'node:crypto';
import net from 'node:net';

const CLOCK_SKEW_MS = 5 * 60 * 1000;
const NONCE_TTL_MS = 6 * 60 * 1000;
const MAX_NONCE_CACHE = 4096;

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const SAFE_HOST_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-:[]';

export function randomHex(bytes = 16) {
  return crypto.randomBytes(bytes).toString('hex');
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

export function meshHash(meshId) {
  return sha256Hex(`svorrent-mesh:${meshId}`).slice(0, 16);
}

export function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function computeRequestSignature(secret, { method, path, timestamp, nonce, deviceId }) {
  const canonical = [
    String(method || 'GET').toUpperCase(),
    String(path || '/'),
    String(timestamp || ''),
    String(nonce || ''),
    String(deviceId || ''),
  ].join('\n');
  return crypto.createHmac('sha256', Buffer.from(String(secret), 'utf8')).update(canonical).digest('hex');
}

export function createAuthHeaders(secret, { method, path, deviceId }) {
  const timestamp = String(Date.now());
  const nonce = randomHex(12);
  const sig = computeRequestSignature(secret, { method, path, timestamp, nonce, deviceId });
  return {
    'x-svorrent-device-id': deviceId,
    'x-svorrent-timestamp': timestamp,
    'x-svorrent-nonce': nonce,
    'x-svorrent-sig': sig,
  };
}

export class NonceTracker {
  constructor() {
    this.seen = new Map();
  }

  checkAndMark(nonce, now = Date.now()) {
    if (typeof nonce !== 'string' || nonce.length < 8 || nonce.length > 64) return false;
    if (this.seen.size > MAX_NONCE_CACHE) {
      for (const [k, exp] of this.seen) {
        if (exp <= now) this.seen.delete(k);
        if (this.seen.size <= MAX_NONCE_CACHE / 2) break;
      }
    }
    const existing = this.seen.get(nonce);
    if (existing && existing > now) return false;
    this.seen.set(nonce, now + NONCE_TTL_MS);
    return true;
  }
}

export function verifyAuthHeaders(headers, { method, path, resolveSecret, nonceTracker, now = Date.now() }) {
  const deviceId = String(headers['x-svorrent-device-id'] || '').trim();
  const timestampRaw = String(headers['x-svorrent-timestamp'] || '').trim();
  const nonce = String(headers['x-svorrent-nonce'] || '').trim();
  const sig = String(headers['x-svorrent-sig'] || '').trim();

  if (!SAFE_ID_RE.test(deviceId) || !timestampRaw || !nonce || !sig) {
    return { ok: false, error: 'Missing mesh authentication headers' };
  }
  const ts = Number(timestampRaw);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > CLOCK_SKEW_MS) {
    return { ok: false, error: 'Mesh request timestamp expired or invalid' };
  }

  const secret = typeof resolveSecret === 'function' ? resolveSecret(deviceId) : null;
  if (!secret) {
    return { ok: false, error: 'Unknown paired device' };
  }

  const expected = computeRequestSignature(secret, { method, path, timestamp: timestampRaw, nonce, deviceId });
  if (!timingSafeEqualStr(sig, expected)) {
    return { ok: false, error: 'Invalid mesh signature' };
  }

  if (nonceTracker && !nonceTracker.checkAndMark(`${deviceId}:${nonce}`, now)) {
    return { ok: false, error: 'Replayed mesh request nonce' };
  }

  return { ok: true, deviceId };
}

// Derive a 32-byte AES-256-GCM key from meshSecret for end-to-end encrypted relay framing.
export function deriveRelayKey(meshSecret) {
  return crypto.createHash('sha256').update(`svorrent-relay-e2ee:v1:${String(meshSecret || '')}`).digest();
}

export function encryptEnvelope(meshSecret, plaintextBuf, aad = '') {
  const key = deriveRelayKey(meshSecret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(Buffer.from(String(aad), 'utf8'));
  const data = Buffer.isBuffer(plaintextBuf) ? plaintextBuf : Buffer.from(String(plaintextBuf), 'utf8');
  const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]);
}

export function decryptEnvelope(meshSecret, frameBuf, aad = '') {
  const buf = Buffer.isBuffer(frameBuf) ? frameBuf : Buffer.from(frameBuf);
  if (buf.length < 28) {
    throw new Error('Encrypted relay frame truncated');
  }
  const key = deriveRelayKey(meshSecret);
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const ciphertext = buf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  if (aad) decipher.setAAD(Buffer.from(String(aad), 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function isSafeMeshId(value) {
  return typeof value === 'string' && SAFE_ID_RE.test(value);
}

// Reconstructs a strictly validated host+port+protocol descriptor from allowlisted characters
// so downstream http/https requests cannot be steered to arbitrary URLs or credentials.
export function parseSafeEndpoint(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) return null;
  // Reject any explicit non-HTTP(S) scheme (e.g. file://, javascript:, ftp://)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) && !/^https?:\/\//i.test(trimmed)) {
    return null;
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) return null;

  const rawHost = parsed.hostname;
  if (!rawHost || rawHost.length > 128) return null;
  let safeHost = '';
  for (let i = 0; i < rawHost.length; i++) {
    const idx = SAFE_HOST_CHARS.indexOf(rawHost[i]);
    if (idx === -1) return null;
    safeHost += SAFE_HOST_CHARS.charAt(idx);
  }
  const cleanHost = safeHost.replace(/^\[|\]$/g, '');
  if (!cleanHost) return null;

  const portNum = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;

  const isIp = net.isIP(cleanHost) !== 0;
  const isPrivateLan = isPrivateIpv4(cleanHost) || cleanHost === '127.0.0.1' || cleanHost === '::1';

  return {
    protocol: parsed.protocol === 'https:' ? 'https:' : 'http:',
    hostname: cleanHost,
    port: portNum,
    isIp,
    isPrivateLan,
    address: `${cleanHost.includes(':') ? `[${cleanHost}]` : cleanHost}:${portNum}`,
    origin: `${parsed.protocol}//${cleanHost.includes(':') ? `[${cleanHost}]` : cleanHost}:${portNum}`,
  };
}

export function isPrivateIpv4(ip) {
  if (typeof ip !== 'string') return false;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 169 && parts[1] === 254) return true;
  if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true; // CGNAT / Tailscale
  return false;
}
