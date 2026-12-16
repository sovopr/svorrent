import crypto from 'node:crypto';
import dgram from 'node:dgram';

const STUN_BINDING_REQUEST = 0x0001;
const STUN_BINDING_SUCCESS = 0x0101;
const STUN_MAGIC_COOKIE = 0x2112a442;
const ATTR_MAPPED_ADDRESS = 0x0001;
const ATTR_XOR_MAPPED_ADDRESS = 0x0020;

const DEFAULT_STUN_SERVERS = [
  { host: 'stun.l.google.com', port: 19302 },
  { host: 'stun.cloudflare.com', port: 3478 },
];

export function buildStunBindingRequest(txId = crypto.randomBytes(12)) {
  const pkt = Buffer.alloc(20);
  pkt.writeUInt16BE(STUN_BINDING_REQUEST, 0);
  pkt.writeUInt16BE(0, 2); // message length
  pkt.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  txId.copy(pkt, 8, 0, 12);
  return { packet: pkt, txId };
}

export function parseStunBindingResponse(buf, expectedTxId = null) {
  if (!Buffer.isBuffer(buf) || buf.length < 20) return null;
  const msgType = buf.readUInt16BE(0);
  const msgLen = buf.readUInt16BE(2);
  const cookie = buf.readUInt32BE(4);
  if (msgType !== STUN_BINDING_SUCCESS || cookie !== STUN_MAGIC_COOKIE) return null;
  if (expectedTxId && !buf.subarray(8, 20).equals(expectedTxId)) return null;

  let offset = 20;
  const end = Math.min(buf.length, 20 + msgLen);
  let fallback = null;

  while (offset + 4 <= end) {
    const attrType = buf.readUInt16BE(offset);
    const attrLen = buf.readUInt16BE(offset + 2);
    offset += 4;
    if (offset + attrLen > end) break;

    if ((attrType === ATTR_XOR_MAPPED_ADDRESS || attrType === ATTR_MAPPED_ADDRESS) && attrLen >= 8) {
      const family = buf[offset + 1];
      if (family === 0x01) { // IPv4
        let port = buf.readUInt16BE(offset + 2);
        const ipBytes = Buffer.from(buf.subarray(offset + 4, offset + 8));
        if (attrType === ATTR_XOR_MAPPED_ADDRESS) {
          port ^= (STUN_MAGIC_COOKIE >>> 16);
          const cookieBuf = Buffer.alloc(4);
          cookieBuf.writeUInt32BE(STUN_MAGIC_COOKIE, 0);
          for (let i = 0; i < 4; i++) ipBytes[i] ^= cookieBuf[i];
          return { ip: Array.from(ipBytes).join('.'), port };
        }
        fallback = { ip: Array.from(ipBytes).join('.'), port };
      }
    }

    // Attributes are padded to 4-byte boundaries
    offset += (attrLen + 3) & ~3;
  }

  return fallback;
}

export async function discoverPublicAddress({ servers = DEFAULT_STUN_SERVERS, timeoutMs = 2000 } = {}) {
  for (const srv of servers) {
    try {
      const mapped = await new Promise((resolve, reject) => {
        const sock = dgram.createSocket('udp4');
        const { packet, txId } = buildStunBindingRequest();
        const timer = setTimeout(() => {
          try { sock.close(); } catch {}
          reject(new Error('STUN timeout'));
        }, timeoutMs);
        timer.unref?.();

        sock.once('error', (err) => {
          clearTimeout(timer);
          try { sock.close(); } catch {}
          reject(err);
        });
        sock.on('message', (msg) => {
          const parsed = parseStunBindingResponse(msg, txId);
          if (parsed) {
            clearTimeout(timer);
            try { sock.close(); } catch {}
            resolve({ ...parsed, server: `${srv.host}:${srv.port}` });
          }
        });
        sock.send(packet, srv.port, srv.host, (err) => {
          if (err) {
            clearTimeout(timer);
            try { sock.close(); } catch {}
            reject(err);
          }
        });
      });
      if (mapped) return mapped;
    } catch {}
  }
  return null;
}
