import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function findAwdlBridgeBinary({ dataDir = null } = {}) {
  const bundledCandidates = [
    process.env.SVORRENT_AWDL_BIN,
    path.resolve(__dirname, '../bin/svorrent-awdl'),
  ].filter(Boolean);

  for (const c of bundledCandidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {}
  }

  // On macOS (e.g. after in-app git Integrate), lazily compile the 88 KB native AWDL helper once
  if (process.platform === 'darwin' && dataDir) {
    const src = path.resolve(__dirname, '../awdl/svorrent-awdl.swift');
    if (fs.existsSync(src)) {
      const targetDir = path.join(dataDir, 'bin');
      const targetBin = path.join(targetDir, 'svorrent-awdl');
      try {
        let needsBuild = !fs.existsSync(targetBin);
        if (!needsBuild) {
          needsBuild = fs.statSync(src).mtimeMs > fs.statSync(targetBin).mtimeMs;
        }
        if (needsBuild) {
          fs.mkdirSync(targetDir, { recursive: true });
          execFileSync('/usr/bin/swiftc', ['-O', src, '-o', targetBin], { timeout: 20_000, stdio: 'ignore' });
          try {
            execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', targetBin], { timeout: 5_000, stdio: 'ignore' });
          } catch {}
        }
        if (fs.existsSync(targetBin)) return targetBin;
      } catch {}
    }
  }
  return null;
}

/**
 * Supervises the native macOS Apple Peer-to-Peer Wi-Fi (AWDL) Bonjour bridge (`svorrent-awdl`).
 * Enables direct 200-600 Mbps Mac <-> iPad/iPhone streaming even on client-isolated campus/hotel Wi-Fi.
 */
export class MeshAwdlBridge {
  constructor({ deviceId, targetPort, dataDir = null, disabled = false }) {
    this.deviceId = String(deviceId || '').trim();
    this.targetPort = Number(targetPort) || 0;
    this.dataDir = dataDir;
    this.disabled = disabled || process.platform !== 'darwin';
    this.proc = null;
    this.ready = false;
    this.port = 0;
    this._stopped = false;
  }

  start() {
    if (this.disabled || !this.deviceId || this.targetPort <= 0) return false;
    const bin = findAwdlBridgeBinary({ dataDir: this.dataDir });
    if (!bin) return false;

    this._stopped = false;
    try {
      const child = spawn(bin, ['--name', this.deviceId, '--target-port', String(this.targetPort)], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.proc = child;

      child.stdout?.on('data', (chunk) => {
        const line = String(chunk || '');
        const match = line.match(/AWDL_READY port=(\d+)/);
        if (match) {
          this.ready = true;
          this.port = Number(match[1]) || 0;
        }
      });

      child.on('exit', () => {
        this.ready = false;
        this.port = 0;
        if (this.proc === child) this.proc = null;
      });

      child.on('error', () => {
        this.ready = false;
        if (this.proc === child) this.proc = null;
      });
      return true;
    } catch {
      return false;
    }
  }

  stop() {
    this._stopped = true;
    this.ready = false;
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      try { p.stdin?.end(); } catch {}
      try { p.kill('SIGTERM'); } catch {}
    }
  }
}
