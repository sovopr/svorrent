// Svorrent Background Silent Auto-Updater
// Silently checks GitHub Releases (/releases/latest), verifies SHA-256 digests,
// downloads updates in the background, and applies updates on restart.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

export const MAC_LSREGISTER_BIN =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

const STALE_MAC_APP_PATH_RE = new RegExp(
  [
    '/\\.Svorrent-update\\.',
    '/svorrent-update-mount\\.',
    '/Volumes/Svorrent',
    '/AppTranslocation/',
    '/\\.Trash/',
    '/Library/Caches/Svorrent/',
    '/DerivedData/',
    '/SimDerivedData/',
    '/SimTestDerivedData/',
    '/dist-app/',
    '/dist-ios/',
  ].join('|'),
  'i'
);

const DUPLICATE_MAC_APP_NAME_RE = /^svorrent(?:\s+\d+|\s*\(\d+\)|\s+copy(?:\s+\d+)?|-old)\.app$/i;
const ANY_SVORRENT_MAC_APP_NAME_RE = /^svorrent(?:\s+\d+|\s*\(\d+\)|\s+copy(?:\s+\d+)?|-old)?\.app$/i;

function extractSvorrentPathsFromLaunchServicesBlock(block, foundSet) {
  if (!block) return;
  const isSvorrentBundle =
    /(?:^|\n)\s*(?:identifier|bundle id|codeInfoID):\s*com\.sovopr\.svorrent\b/i.test(block) ||
    /CFBundleIdentifier\s*=\s*"?com\.sovopr\.svorrent"?/i.test(block);
  const lines = block.split('\n');
  for (const line of lines) {
    const m = line.match(/^\s*path:\s+(.+?)(?:\s+\(0x[0-9a-f]+\))?\s*$/i);
    if (!m) continue;
    const candidate = m[1].trim();
    if (!candidate.startsWith('/')) continue;
    const base = path.posix.basename(candidate);
    if ((isSvorrentBundle && base.toLowerCase().endsWith('.app')) || ANY_SVORRENT_MAC_APP_NAME_RE.test(base)) {
      foundSet.add(candidate);
    }
  }
}

export function parseLaunchServicesSvorrentPaths(dumpText) {
  if (typeof dumpText !== 'string' || !dumpText) return [];
  const found = new Set();
  const blocks = dumpText.split(/\r?\n-{10,}\r?\n/);
  for (const block of blocks) {
    extractSvorrentPathsFromLaunchServicesBlock(block, found);
  }
  return Array.from(found);
}

function streamLaunchServicesSvorrentPaths(lsregisterBin, timeoutMs = 30000) {
  return new Promise((resolve) => {
    const found = new Set();
    let buffer = '';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (buffer) {
        extractSvorrentPathsFromLaunchServicesBlock(buffer, found);
        buffer = '';
      }
      resolve(Array.from(found));
    };

    let child;
    try {
      child = spawn(lsregisterBin, ['-dump'], { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolve([]);
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {}
      finish();
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      const parts = buffer.split(/\r?\n-{10,}\r?\n/);
      buffer = parts.pop() || '';
      for (const block of parts) {
        extractSvorrentPathsFromLaunchServicesBlock(block, found);
      }
    });
    child.on('error', finish);
    child.on('close', finish);
  });
}

export function resolveRunningMacAppPath(backendDir = resolveBackendDir()) {
  if (typeof backendDir !== 'string' || !backendDir) return null;
  const normalized = backendDir.replace(/\\/g, '/');
  const match = normalized.match(/^(.*?\.app)(?:\/|$)/i);
  return match ? match[1] : null;
}

export function shouldUnregisterDuplicateMacApp(
  candidatePath,
  { canonicalAppPath = '/Applications/Svorrent.app', runningAppPath = null, existsSyncFn = fs.existsSync } = {}
) {
  if (typeof candidatePath !== 'string' || !candidatePath.startsWith('/')) return false;
  const normalizedCandidate = path.posix.normalize(candidatePath).replace(/\/+$/, '');
  const normalizedCanonical = path.posix.normalize(canonicalAppPath).replace(/\/+$/, '');
  if (normalizedCandidate === normalizedCanonical) return false;
  if (runningAppPath) {
    const normalizedRunning = path.posix.normalize(runningAppPath).replace(/\/+$/, '');
    if (normalizedCandidate === normalizedRunning) return false;
  }
  if (!existsSyncFn(normalizedCandidate)) return true;
  if (DUPLICATE_MAC_APP_NAME_RE.test(path.posix.basename(normalizedCandidate))) return true;
  return STALE_MAC_APP_PATH_RE.test(normalizedCandidate);
}

function isSvorrentAppBundle(bundlePath, fsModule = fs) {
  try {
    const plistPath = path.join(bundlePath, 'Contents', 'Info.plist');
    if (!fsModule.existsSync(plistPath)) return false;
    const raw = fsModule.readFileSync(plistPath, 'utf8');
    return raw.includes('com.sovopr.svorrent');
  } catch {
    return false;
  }
}

function safeRealpath(targetPath, fsModule = fs) {
  try {
    return typeof fsModule.realpathSync === 'function'
      ? fsModule.realpathSync(targetPath)
      : path.resolve(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export async function cleanupMacDuplicateRegistrations({
  canonicalAppPath = '/Applications/Svorrent.app',
  runningAppPath = null,
  applicationsDir = null,
  applicationsDirs = null,
  tmpDirs = Array.from(new Set([os.tmpdir(), '/tmp', '/private/tmp'])),
  cacheDir = null,
  preserveDmgPath = null,
  lsregisterBin = MAC_LSREGISTER_BIN,
  execFileAsyncFn = null,
  fsModule = fs,
  nowMs = Date.now(),
  minOrphanAgeMs = 10 * 60 * 1000,
} = {}) {
  const result = { unregistered: [], removedOrphans: [], removedDuplicates: [], removedCachedDmgs: [] };
  if (!fsModule.existsSync(lsregisterBin)) return result;

  const runExecFile = execFileAsyncFn || execFileAsync;
  const hasCanonical = fsModule.existsSync(canonicalAppPath) && isSvorrentAppBundle(canonicalAppPath, fsModule);
  const protectedPaths = new Set();
  for (const p of [canonicalAppPath, runningAppPath].filter(Boolean)) {
    protectedPaths.add(path.resolve(p));
    protectedPaths.add(safeRealpath(p, fsModule));
  }
  const isProtected = (targetPath) =>
    protectedPaths.has(path.resolve(targetPath)) || protectedPaths.has(safeRealpath(targetPath, fsModule));

  const appDirsToScan = Array.isArray(applicationsDirs)
    ? applicationsDirs
    : applicationsDir
      ? [applicationsDir]
      : Array.from(new Set(['/Applications', path.join(os.homedir(), 'Applications')]));
  const canonicalParentDir = safeRealpath(path.dirname(canonicalAppPath), fsModule);
  const seenAppDirs = new Set();

  // 1. Clean up orphaned .Svorrent-update.* folders and duplicate Svorrent builds
  //    (e.g., Svorrent 2.app, Svorrent (1).app, Svorrent copy.app, Svorrent-old.app,
  //     or secondary ~/Applications/Svorrent.app when /Applications/Svorrent.app is active)
  for (const appDir of appDirsToScan) {
    const resolvedAppDir = safeRealpath(appDir, fsModule);
    if (seenAppDirs.has(resolvedAppDir)) continue;
    seenAppDirs.add(resolvedAppDir);
    const isSecondaryAppDir = resolvedAppDir !== canonicalParentDir;
    try {
      const entries = fsModule.readdirSync(appDir);
      for (const name of entries) {
        const fullPath = path.join(appDir, name);
        if (name.startsWith('.Svorrent-update.')) {
          try {
            const stat = fsModule.statSync(fullPath);
            if (!stat.isDirectory() || (nowMs - stat.mtimeMs) < minOrphanAgeMs) continue;
            for (const sub of ['Svorrent.app', 'Svorrent-old.app']) {
              const subPath = safeRealpath(path.join(fullPath, sub), fsModule);
              try {
                await runExecFile(lsregisterBin, ['-u', subPath], { timeout: 5000 });
              } catch {}
            }
            fsModule.rmSync(fullPath, { recursive: true, force: true });
            result.removedOrphans.push(fullPath);
          } catch {}
        } else if (
          hasCanonical &&
          !isProtected(fullPath) &&
          (DUPLICATE_MAC_APP_NAME_RE.test(name) || (isSecondaryAppDir && /^svorrent\.app$/i.test(name))) &&
          isSvorrentAppBundle(fullPath, fsModule)
        ) {
          const realDupPath = safeRealpath(fullPath, fsModule);
          try {
            await runExecFile(lsregisterBin, ['-u', realDupPath], { timeout: 5000 });
          } catch {}
          try {
            fsModule.rmSync(fullPath, { recursive: true, force: true });
            result.removedDuplicates.push(fullPath);
          } catch {}
        }
      }
    } catch {}
  }

  // 2. Detach and remove orphaned temporary DMG update mounts (svorrent-update-mount.*)
  const seenTmpDirs = new Set();
  for (const tmpRoot of tmpDirs) {
    const resolvedTmpRoot = safeRealpath(tmpRoot, fsModule);
    if (seenTmpDirs.has(resolvedTmpRoot)) continue;
    seenTmpDirs.add(resolvedTmpRoot);
    try {
      const entries = fsModule.readdirSync(tmpRoot);
      for (const name of entries) {
        if (!name.startsWith('svorrent-update-mount.')) continue;
        const mountPath = path.join(tmpRoot, name);
        try {
          const stat = fsModule.statSync(mountPath);
          if (!stat.isDirectory() || (nowMs - stat.mtimeMs) < minOrphanAgeMs) continue;
          const realMountApp = safeRealpath(path.join(mountPath, 'Svorrent.app'), fsModule);
          try {
            await runExecFile(lsregisterBin, ['-u', realMountApp], { timeout: 5000 });
          } catch {}
          try {
            await runExecFile('hdiutil', ['detach', '-force', '-quiet', mountPath], { timeout: 8000 });
          } catch {}
          fsModule.rmSync(mountPath, { recursive: true, force: true });
          result.removedOrphans.push(mountPath);
        } catch {}
      }
    } catch {}
  }

  // 3. Remove stale cached Svorrent*.dmg installers once an update is no longer in progress
  const resolvedPreserveDmg = preserveDmgPath ? path.resolve(preserveDmgPath) : null;
  if (cacheDir && fsModule.existsSync(cacheDir)) {
    try {
      for (const name of fsModule.readdirSync(cacheDir)) {
        if (!/^Svorrent.*\.dmg(?:\.download)?$/i.test(name)) continue;
        const dmgPath = path.join(cacheDir, name);
        if (resolvedPreserveDmg && path.resolve(dmgPath) === resolvedPreserveDmg) continue;
        try {
          const stat = fsModule.statSync(dmgPath);
          if (stat.isFile() && (nowMs - stat.mtimeMs) >= minOrphanAgeMs) {
            fsModule.unlinkSync(dmgPath);
            result.removedCachedDmgs.push(dmgPath);
          }
        } catch {}
      }
    } catch {}
  }

  // 4. Unregister ghost or temporary Svorrent.app entries from LaunchServices
  try {
    let candidates = [];
    if (execFileAsyncFn) {
      const { stdout } = await execFileAsyncFn(lsregisterBin, ['-dump'], {
        timeout: 30000,
        maxBuffer: 128 * 1024 * 1024,
      });
      candidates = parseLaunchServicesSvorrentPaths(stdout || '');
    } else {
      candidates = await streamLaunchServicesSvorrentPaths(lsregisterBin, 30000);
    }
    for (const candidate of candidates) {
      if (
        !isProtected(candidate) &&
        shouldUnregisterDuplicateMacApp(candidate, {
          canonicalAppPath,
          runningAppPath,
          existsSyncFn: (p) => fsModule.existsSync(p),
        })
      ) {
        try {
          await runExecFile(lsregisterBin, ['-u', candidate], { timeout: 5000 });
          result.unregistered.push(candidate);
        } catch {}
      }
    }
  } catch {}

  // 5. Re-register canonical Svorrent.app if we pruned anything
  const prunedAny =
    result.unregistered.length > 0 ||
    result.removedOrphans.length > 0 ||
    result.removedDuplicates.length > 0;
  if (prunedAny && hasCanonical) {
    try {
      await runExecFile(lsregisterBin, ['-f', canonicalAppPath], { timeout: 5000 });
    } catch {}
  }

  return result;
}

function removePathIfExists(targetPath) {
  try {
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink() || stat.isFile()) {
      fs.unlinkSync(targetPath);
    } else {
      fs.rmSync(targetPath, { recursive: true, force: true });
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw err;
    }
  }
}

function replaceWithSymlink(target, linkPath, symlinkType) {
  removePathIfExists(linkPath);
  fs.symlinkSync(target, linkPath, symlinkType);
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function filesMatchIfPresent(pathA, pathB) {
  const hasA = fs.existsSync(pathA);
  const hasB = fs.existsSync(pathB);
  if (!hasA && !hasB) return true;
  if (!hasA || !hasB) return false;
  return fs.readFileSync(pathA, 'utf8') === fs.readFileSync(pathB, 'utf8');
}

function frontendDepsHaveRequiredBins(modulesDir, pkgJson, platform = process.platform) {
  try {
    if (!fs.statSync(modulesDir).isDirectory()) return false;
  } catch {
    return false;
  }

  const allDeps = {
    ...(pkgJson?.dependencies || {}),
    ...(pkgJson?.devDependencies || {}),
  };
  for (const depName of Object.keys(allDeps)) {
    const depDir = path.join(modulesDir, ...depName.split('/'));
    if (!fs.existsSync(depDir)) return false;
  }

  if (allDeps.vite) {
    if (!fs.existsSync(path.join(modulesDir, 'vite', 'bin', 'vite.js'))) {
      return false;
    }
    const viteBin = platform === 'win32'
      ? path.join(modulesDir, '.bin', 'vite.cmd')
      : path.join(modulesDir, '.bin', 'vite');
    if (!fs.existsSync(viteBin)) {
      return false;
    }
  }

  return true;
}

function resolveBackendDir() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

/**
 * Resolves a platform-safe `tar` executable (prefers Windows built-in bsdtar over GNU tar on PATH).
 * @returns {string}
 */
export function resolveTarBinary() {
  if (process.platform === 'win32') {
    const winTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (fs.existsSync(winTar)) return winTar;
  }
  return 'tar';
}

function readBundledPackageVersion() {
  try {
    const pkgPath = path.join(resolveBackendDir(), 'package.json');
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (typeof parsed?.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // Fall through if package.json cannot be read
  }
  return '0.0.0';
}

function combineSignals(primarySignal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (typeof AbortSignal.any === 'function' && primarySignal) {
    return AbortSignal.any([primarySignal, timeoutSignal]);
  }
  return primarySignal || timeoutSignal;
}

async function streamResponseToFile(response, fileStream, onChunk) {
  if (!response.body) {
    throw new Error('Response body is empty');
  }
  const reader = response.body.getReader();
  const readable = new Readable({
    async read() {
      try {
        const { done, value } = await reader.read();
        if (done) {
          this.push(null);
        } else {
          this.push(Buffer.from(value));
        }
      } catch (err) {
        this.destroy(err);
      }
    },
  });
  if (onChunk) {
    readable.on('data', onChunk);
  }
  await pipeline(readable, fileStream);
}

export function parseSemver(versionStr) {
  if (typeof versionStr !== 'string') return [0, 0, 0];
  const clean = versionStr.replace(/^v/i, '').trim();
  const parts = clean.split('.').map((p) => {
    const num = parseInt(p, 10);
    return Number.isFinite(num) ? num : 0;
  });
  while (parts.length < 3) parts.push(0);
  return parts.slice(0, 3);
}

export function isNewerVersion(currentVer, latestVer) {
  const [cMaj, cMin, cPat] = parseSemver(currentVer);
  const [lMaj, lMin, lPat] = parseSemver(latestVer);

  if (lMaj > cMaj) return true;
  if (lMaj < cMaj) return false;
  if (lMin > cMin) return true;
  if (lMin < cMin) return false;
  return lPat > cPat;
}

export class AutoUpdater {
  constructor(options = {}) {
    this.currentVersion = options.currentVersion || readBundledPackageVersion();
    this.currentCommit = options.currentCommit || null;
    this.platform = options.platform || process.platform;
    this.repo = options.repo || 'sovopr/svorrent';
    this.checkIntervalMs = options.checkIntervalMs || 6 * 60 * 60 * 1000; // 6 hours
    this.cacheDir = options.cacheDir || this.resolveCacheDir();
    this.state = {
      status: 'idle', // 'idle' | 'checking' | 'available' | 'downloading' | 'ready_to_install' | 'error'
      latestVersion: null,
      latestCommit: null,
      commitMessage: '',
      step: null,
      stagedSourceDir: null,
      releaseNotes: '',
      releaseUrl: null,
      assetName: null,
      assetPath: null,
      assetDigest: null,
      downloadProgress: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      lastChecked: null,
      error: null,
    };
    this.checkTimer = null;
    this.abortController = null;
    this._activeCheckPromise = null;
    this._activeIntegration = null;
  }

  ensureCacheDir() {
    fs.mkdirSync(this.cacheDir, { recursive: true });
    return this.cacheDir;
  }

  resolveCacheDir() {
    if (this.platform === 'darwin') {
      return path.join(os.homedir(), 'Library', 'Caches', 'Svorrent', 'updates');
    }
    if (this.platform === 'win32') {
      const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
      return path.join(base, 'Svorrent', 'updates');
    }
    return path.join(os.homedir(), '.cache', 'svorrent', 'updates');
  }

  start() {
    this.ensureCacheDir();
    if (this.platform === 'darwin') {
      const runningAppPath = resolveRunningMacAppPath();
      const canonicalAppPath = fs.existsSync('/Applications/Svorrent.app')
        ? '/Applications/Svorrent.app'
        : runningAppPath || '/Applications/Svorrent.app';
      cleanupMacDuplicateRegistrations({
        canonicalAppPath,
        runningAppPath,
        cacheDir: this.cacheDir,
        preserveDmgPath: this.state.assetPath,
      })
        .then((res) => {
          const total =
            res.removedOrphans.length +
            res.removedDuplicates.length +
            res.removedCachedDmgs.length +
            res.unregistered.length;
          if (total > 0) {
            console.log(
              `[Updater] Cleaned macOS duplicate/dead builds (${res.removedDuplicates.length} duplicate apps, ${res.removedOrphans.length} stale staging/mounts, ${res.removedCachedDmgs.length} cached DMGs, ${res.unregistered.length} ghost LaunchServices entries)`
            );
          }
        })
        .catch(() => {});
    }
    // Run an initial check 5 seconds after startup
    setTimeout(() => {
      this.checkForUpdates().catch(() => {});
    }, 5000);

    // Setup periodic check
    this.checkTimer = setInterval(() => {
      this.checkForUpdates().catch(() => {});
    }, this.checkIntervalMs);
  }

  stop() {
    if (this.checkTimer) clearInterval(this.checkTimer);
    if (this.abortController) this.abortController.abort();
  }

  getStatus() {
    const isNewerCommit = !!(
      this.currentCommit &&
      this.state.latestCommit &&
      this.state.latestCommit.toLowerCase() !== this.currentCommit.toLowerCase()
    );
    const isNewerRelease = this.state.latestVersion && !this.state.latestCommit
      ? isNewerVersion(this.currentVersion, this.state.latestVersion)
      : false;
    const isNewer = isNewerCommit || isNewerRelease;
    const ready = this.state.status === 'ready_to_install' && isNewer;
    return {
      currentVersion: this.currentVersion,
      currentCommit: this.currentCommit,
      channel: this.currentCommit ? 'main' : 'release',
      ...this.state,
      updateAvailable: isNewer && this.state.status !== 'error',
      readyToInstall: ready,
    };
  }

  async fetchLatestMainCommitAtomFallback() {
    const atomUrl = `https://github.com/${this.repo}/commits/main.atom`;
    const res = await fetch(atomUrl, {
      headers: { 'User-Agent': `Svorrent/${this.currentVersion}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      throw new Error(`GitHub commit feed responded with status ${res.status}`);
    }
    const xml = await res.text();
    const entryMatch = xml.match(/<entry>([\s\S]*?)<\/entry>/);
    if (!entryMatch) {
      throw new Error('Could not parse latest commit from GitHub feed');
    }
    const entry = entryMatch[1];
    const shaMatch = entry.match(/Commit\/([0-9a-fA-F]{40})/);
    if (!shaMatch) {
      throw new Error('Could not extract commit SHA from GitHub feed');
    }
    const titleMatch = entry.match(/<title>([\s\S]*?)<\/title>/);
    const rawTitle = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : 'New commit on main';
    const sha = shaMatch[1].toLowerCase();
    return {
      sha,
      message: rawTitle,
      url: `https://github.com/${this.repo}/commit/${sha}`,
    };
  }

  isNonRuntimeFile(filePath) {
    const normalized = String(filePath || '').trim().replace(/\\/g, '/');
    if (!normalized) return true;
    return /^(README(\.md)?|LICENSE(\.md|\.txt)?|\.gitignore|docs\/.*|\.github\/.*)$/i.test(normalized);
  }

  async hasRuntimeCodeChanges(fromSha, toSha, latestFiles = null) {
    if (fromSha && toSha && /^[0-9a-f]{40}$/i.test(fromSha) && /^[0-9a-f]{40}$/i.test(toSha)) {
      try {
        const res = await fetch(`https://api.github.com/repos/${this.repo}/compare/${fromSha}...${toSha}`, {
          headers: {
            'User-Agent': `Svorrent/${this.currentVersion}`,
            'Accept': 'application/vnd.github+json',
          },
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data?.files) && data.files.length > 0) {
            return data.files.some((f) => !this.isNonRuntimeFile(f?.filename));
          }
        }
      } catch {
        // Fall through to commit file list or default true
      }
    }

    if (Array.isArray(latestFiles) && latestFiles.length > 0) {
      return latestFiles.some((filename) => !this.isNonRuntimeFile(filename));
    }

    return true;
  }

  persistCurrentCommit(sha, backendDir = resolveBackendDir()) {
    this.currentCommit = sha;
    try {
      const currentBackendDir = backendDir;
      const currentAppRoot = path.resolve(currentBackendDir, '..');
      for (const buildInfoPath of [
        path.join(currentBackendDir, 'build-info.json'),
        path.join(currentAppRoot, 'build-info.json'),
      ]) {
        if (fs.existsSync(buildInfoPath)) {
          const existing = JSON.parse(fs.readFileSync(buildInfoPath, 'utf8'));
          existing.commit = sha;
          existing.updatedAt = new Date().toISOString();
          fs.writeFileSync(buildInfoPath, JSON.stringify(existing, null, 2) + '\n', 'utf8');
        }
      }
    } catch {
      // Ignore if read-only
    }
  }

  async fetchLatestMainCommit() {
    const res = await fetch(`https://api.github.com/repos/${this.repo}/commits/main`, {
      headers: {
        'User-Agent': `Svorrent/${this.currentVersion}`,
        'Accept': 'application/vnd.github+json',
      },
      signal: AbortSignal.timeout(10000),
    });

    if (res.status === 403 || res.status === 429) {
      return this.fetchLatestMainCommitAtomFallback();
    }
    if (!res.ok) {
      throw new Error(`GitHub Commits API responded with status ${res.status}`);
    }
    const data = await res.json();
    const sha = String(data.sha || '').toLowerCase();
    const firstLine = String(data.commit?.message || '')
      .split(/\r?\n/)[0]
      .trim();
    const files = Array.isArray(data.files)
      ? data.files.map((f) => f?.filename).filter(Boolean)
      : null;
    return {
      sha,
      message: firstLine || 'New commit on main',
      url: data.html_url || `https://github.com/${this.repo}/commit/${sha}`,
      files,
    };
  }

  async checkMainBranch() {
    const latest = await this.fetchLatestMainCommit();
    if (!latest?.sha || !/^[0-9a-f]{40}$/.test(latest.sha)) {
      throw new Error('Invalid commit SHA returned from GitHub');
    }

    const sha = latest.sha.toLowerCase();
    const shortSha = sha.slice(0, 7);

    if (sha === this.currentCommit.toLowerCase()) {
      this.state.status = 'idle';
      this.state.latestCommit = sha;
      this.state.commitMessage = latest.message || '';
      this.state.latestVersion = `${this.currentVersion} (${shortSha})`;
      this.state.step = null;
      return this.getStatus();
    }

    const hasCodeChanges = await this.hasRuntimeCodeChanges(this.currentCommit.toLowerCase(), sha, latest.files);
    if (!hasCodeChanges) {
      this.persistCurrentCommit(sha);
      this.state.status = 'idle';
      this.state.latestCommit = sha;
      this.state.commitMessage = latest.message || '';
      this.state.latestVersion = `${this.currentVersion} (${shortSha})`;
      this.state.step = null;
      return this.getStatus();
    }

    this.state.status = 'available';
    this.state.latestCommit = sha;
    this.state.commitMessage = latest.message || 'New code on main';
    this.state.latestVersion = `${this.currentVersion} (${shortSha})`;
    this.state.releaseNotes = latest.message || '';
    this.state.releaseUrl = latest.url;
    this.state.step = `Found new commit ${shortSha}: "${this.state.commitMessage}"`;

    this.integrateRepoCommit(sha).catch((err) => {
      console.error('[Updater] Background repo code integration failed:', err.message);
    });

    return this.getStatus();
  }

  async integrateRepoCommit(commitSha) {
    const normalizedSha = String(commitSha || '').toLowerCase();
    if (this._activeIntegration?.commitSha === normalizedSha) {
      return this._activeIntegration.promise;
    }

    const previous = this._activeIntegration;
    if (previous) {
      previous.superseded = true;
      previous.controller.abort(new Error('Superseded by newer commit'));
    }

    const controller = new AbortController();
    const token = {
      commitSha: normalizedSha,
      controller,
      superseded: false,
      promise: null,
    };
    const runPromise = this._executeIntegrateRepoCommit(normalizedSha, token, previous?.promise)
      .finally(() => {
        if (this._activeIntegration === token) {
          this._activeIntegration = null;
        }
        if (this.abortController === controller) {
          this.abortController = null;
        }
      });
    token.promise = runPromise;
    this._activeIntegration = token;
    this.abortController = controller;
    return runPromise;
  }

  ensureStagedFrontendDeps(stagedFrontendDir, currentAppRoot, symlinkType, npmBin, buildEnv, signal = null) {
    const stagedPkgPath = path.join(stagedFrontendDir, 'package.json');
    if (!fs.existsSync(stagedPkgPath)) return null;

    const stagedPkgJson = readJsonSafe(stagedPkgPath);
    const depCount =
      Object.keys(stagedPkgJson?.dependencies || {}).length +
      Object.keys(stagedPkgJson?.devDependencies || {}).length;
    if (depCount === 0) return null;

    const stagedFrontendModules = path.join(stagedFrontendDir, 'node_modules');
    if (
      fs.existsSync(stagedFrontendModules) &&
      frontendDepsHaveRequiredBins(stagedFrontendModules, stagedPkgJson, process.platform)
    ) {
      return null;
    }

    const stagedLockPath = path.join(stagedFrontendDir, 'package-lock.json');
    const localRepoFrontendModules = path.join(currentAppRoot, 'frontend', 'node_modules');
    const localRepoPkgPath = path.join(currentAppRoot, 'frontend', 'package.json');
    const localRepoLockPath = path.join(currentAppRoot, 'frontend', 'package-lock.json');
    if (
      fs.existsSync(localRepoFrontendModules) &&
      filesMatchIfPresent(localRepoPkgPath, stagedPkgPath) &&
      filesMatchIfPresent(localRepoLockPath, stagedLockPath) &&
      frontendDepsHaveRequiredBins(localRepoFrontendModules, stagedPkgJson, process.platform)
    ) {
      replaceWithSymlink(localRepoFrontendModules, stagedFrontendModules, symlinkType);
      return null;
    }

    const frontendDepsCache = path.join(this.cacheDir, 'frontend-deps');
    const cachedFrontendModules = path.join(frontendDepsCache, 'node_modules');
    const cachedPkgPath = path.join(frontendDepsCache, 'package.json');
    const cachedLockPath = path.join(frontendDepsCache, 'package-lock.json');
    const installStampPath = path.join(frontendDepsCache, '.svorrent-install-ok.json');

    const pkgMatches = filesMatchIfPresent(cachedPkgPath, stagedPkgPath);
    const lockMatches = filesMatchIfPresent(cachedLockPath, stagedLockPath);

    if (
      fs.existsSync(installStampPath) &&
      fs.existsSync(cachedFrontendModules) &&
      pkgMatches &&
      lockMatches &&
      frontendDepsHaveRequiredBins(cachedFrontendModules, stagedPkgJson, process.platform)
    ) {
      replaceWithSymlink(cachedFrontendModules, stagedFrontendModules, symlinkType);
      return null;
    }

    // Wipe incomplete/stale cache state so interrupted installs can never poison future attempts.
    removePathIfExists(installStampPath);
    removePathIfExists(cachedFrontendModules);
    fs.mkdirSync(frontendDepsCache, { recursive: true });
    fs.copyFileSync(stagedPkgPath, cachedPkgPath);
    if (fs.existsSync(stagedLockPath)) {
      fs.copyFileSync(stagedLockPath, cachedLockPath);
    } else {
      removePathIfExists(cachedLockPath);
    }

    const installEnv = {
      ...buildEnv,
      NODE_ENV: 'development',
      CI: 'true',
      npm_config_update_notifier: 'false',
    };

    return execFileAsync(npmBin, ['install', '--include=dev', '--no-audit', '--no-fund', '--ignore-scripts'], {
      cwd: frontendDepsCache,
      env: installEnv,
      shell: process.platform === 'win32',
      signal: signal || undefined,
      timeout: 180000,
    }).then(() => {
      if (fs.existsSync(cachedFrontendModules)) {
        if (!frontendDepsHaveRequiredBins(cachedFrontendModules, stagedPkgJson, process.platform)) {
          throw new Error('Frontend dependencies installed without required build tools');
        }
        fs.writeFileSync(
          installStampPath,
          `${JSON.stringify({ installedAt: new Date().toISOString() })}\n`,
          'utf8'
        );
        replaceWithSymlink(cachedFrontendModules, stagedFrontendModules, symlinkType);
      }
    }).catch((err) => {
      removePathIfExists(installStampPath);
      removePathIfExists(cachedFrontendModules);
      throw err;
    });
  }

  cleanupOldStageDirs(keepStageDir) {
    try {
      const keepName = path.basename(keepStageDir);
      for (const entry of fs.readdirSync(this.cacheDir)) {
        if (entry.startsWith('stage-') && entry !== keepName) {
          removePathIfExists(path.join(this.cacheDir, entry));
        }
      }
    } catch {}
  }

  async _executeIntegrateRepoCommit(commitSha, token, previousPromise = null) {
    if (previousPromise) {
      await previousPromise.catch(() => {});
    }
    if (token?.superseded || token?.controller?.signal?.aborted) {
      return this.getStatus();
    }

    const shortSha = commitSha.slice(0, 7);
    this.ensureCacheDir();
    this.state.status = 'downloading';
    this.state.error = null;
    this.state.downloadedBytes = 0;
    this.state.totalBytes = 0;
    this.state.downloadProgress = 10;
    this.state.step = `Downloading repo snapshot (${shortSha})…`;
    this.state.assetName = `main-${shortSha}.tar.gz`;

    const tarballPath = path.join(this.cacheDir, `repo-${shortSha}.tar.gz`);
    const stageDir = path.join(this.cacheDir, `stage-${shortSha}`);
    const hostIsWin = process.platform === 'win32';
    const npmBin = hostIsWin ? 'npm.cmd' : 'npm';
    const symlinkType = hostIsWin ? 'junction' : 'dir';
    const extraPaths = hostIsWin
      ? [path.dirname(process.execPath)]
      : ['/opt/homebrew/bin', '/usr/local/bin', path.dirname(process.execPath)];
    const buildEnv = {
      ...process.env,
      CI: 'true',
      npm_config_update_notifier: 'false',
      PATH: [...extraPaths, process.env.PATH || (hostIsWin ? '' : '/usr/bin:/bin:/usr/sbin:/sbin')]
        .filter(Boolean)
        .join(path.delimiter),
    };
    const signal = token?.controller?.signal;

    try {
      const tarballUrl = `https://codeload.github.com/${this.repo}/tar.gz/${commitSha}`;
      const response = await fetch(tarballUrl, {
        headers: { 'User-Agent': `Svorrent/${this.currentVersion}` },
        signal: combineSignals(signal, 120000),
      });

      if (!response.ok) {
        throw new Error(`Failed to fetch repo snapshot (${response.status})`);
      }

      const total = Number(response.headers.get('content-length')) || 0;
      this.state.totalBytes = total;
      let downloaded = 0;

      const fileStream = fs.createWriteStream(tarballPath);
      await streamResponseToFile(response, fileStream, (chunk) => {
        downloaded += chunk.length;
        this.state.downloadedBytes = downloaded;
        if (total > 0) {
          this.state.downloadProgress = Math.min(34, 10 + Math.round((downloaded / total) * 24));
        } else {
          // GitHub codeload omits Content-Length; ramp smoothly toward 34% as bytes arrive
          const estimated = Math.round(24 * (1 - Math.exp(-downloaded / (3 * 1024 * 1024))));
          this.state.downloadProgress = Math.min(34, Math.max(10, 10 + estimated));
        }
        const mb = (downloaded / (1024 * 1024)).toFixed(1);
        this.state.step = `Downloading repo snapshot (${shortSha} · ${mb} MB)…`;
      });

      this.state.downloadProgress = 35;
      this.state.step = `Extracting & preparing workspace (${shortSha})…`;

      removePathIfExists(stageDir);
      fs.mkdirSync(stageDir, { recursive: true });
      await execFileAsync(
        resolveTarBinary(),
        ['-xzf', path.basename(tarballPath), '-C', path.basename(stageDir), '--strip-components=1'],
        {
          cwd: this.cacheDir,
          env: buildEnv,
          signal,
          timeout: 30000,
        }
      );

      const currentBackendDir = resolveBackendDir();
      const currentAppRoot = path.resolve(currentBackendDir, '..');
      const stagedBackendDir = path.join(stageDir, 'backend');
      const stagedFrontendDir = path.join(stageDir, 'frontend');

      // Link or install backend node_modules
      const currentBackendModules = path.join(currentBackendDir, 'node_modules');
      const stagedBackendModules = path.join(stagedBackendDir, 'node_modules');
      if (fs.existsSync(currentBackendModules)) {
        replaceWithSymlink(currentBackendModules, stagedBackendModules, symlinkType);
      }

      // Prepare frontend dependencies
      this.state.downloadProgress = 55;
      this.state.step = `Preparing frontend dependencies (${shortSha})…`;

      const installPromise = this.ensureStagedFrontendDeps(
        stagedFrontendDir,
        currentAppRoot,
        symlinkType,
        npmBin,
        buildEnv,
        signal
      );
      if (installPromise) {
        await installPromise;
      }

      // Build frontend bundle
      this.state.downloadProgress = 68;
      this.state.step = `Compiling frontend bundle (${shortSha})…`;

      await execFileAsync(npmBin, ['run', 'build'], {
        cwd: stagedFrontendDir,
        env: buildEnv,
        shell: hostIsWin,
        signal,
        timeout: 60000,
      });

      if (!fs.existsSync(path.join(stagedFrontendDir, 'dist', 'index.html'))) {
        throw new Error('Frontend build did not produce dist/index.html');
      }

      // Build native macOS helpers (tether daemon + AirDrop P2P AWDL bridge) when available
      if (this.platform === 'darwin') {
        const currentBinDir = path.join(currentBackendDir, 'bin');
        const stagedBinDir = path.join(stagedBackendDir, 'bin');
        const hasTetherSrc = fs.existsSync(path.join(stagedBackendDir, 'tether', 'Makefile'));
        const awdlSrc = path.join(stagedBackendDir, 'awdl', 'svorrent-awdl.swift');
        const hasAwdlSrc = fs.existsSync(awdlSrc);

        if (hasTetherSrc || hasAwdlSrc) {
          this.state.downloadProgress = 76;
          this.state.step = `Building native helpers (${shortSha})…`;
          fs.mkdirSync(stagedBinDir, { recursive: true });
          if (fs.existsSync(currentBinDir)) {
            try {
              fs.cpSync(currentBinDir, stagedBinDir, { recursive: true, force: true, verbatimSymlinks: true });
            } catch {}
          }
          if (hasTetherSrc && fs.existsSync(currentBinDir)) {
            try {
              await execFileAsync('make', ['-C', path.join(stagedBackendDir, 'tether'), 'clean', 'all'], {
                env: buildEnv,
                signal,
                timeout: 30000,
              });
            } catch (tetherErr) {
              if (signal?.aborted) throw tetherErr;
              console.warn('[Updater] Native tether build warning:', tetherErr.message);
            }
          }
          if (hasAwdlSrc && fs.existsSync('/usr/bin/swiftc')) {
            try {
              const stagedAwdlBin = path.join(stagedBinDir, 'svorrent-awdl');
              await execFileAsync('/usr/bin/swiftc', ['-O', awdlSrc, '-o', stagedAwdlBin], {
                env: buildEnv,
                signal,
                timeout: 30000,
              });
              try {
                await execFileAsync('/usr/bin/codesign', ['--force', '--sign', '-', stagedAwdlBin], {
                  env: buildEnv,
                  signal,
                  timeout: 10000,
                });
              } catch {}
            } catch (awdlErr) {
              if (signal?.aborted) throw awdlErr;
              console.warn('[Updater] Native AWDL helper build warning:', awdlErr.message);
            }
          }
        }
      }

      // Run verification self-tests on the new backend code
      this.state.downloadProgress = 82;
      this.state.step = `Running verification tests on new code (${shortSha})…`;

      await execFileAsync(process.execPath, ['--check', path.join(stagedBackendDir, 'server.js')], {
        cwd: stagedBackendDir,
        env: buildEnv,
        signal,
        timeout: 15000,
      });

      await execFileAsync(process.execPath, ['--test'], {
        cwd: stagedBackendDir,
        env: buildEnv,
        signal,
        timeout: 90000,
      });

      // Stamp verified commit into build-info.json
      fs.writeFileSync(
        path.join(stagedBackendDir, 'build-info.json'),
        `${JSON.stringify({ commit: commitSha })}\n`,
        'utf8'
      );

      let stagedVersion = this.currentVersion;
      try {
        stagedVersion = JSON.parse(fs.readFileSync(path.join(stagedBackendDir, 'package.json'), 'utf8')).version || stagedVersion;
      } catch {}

      this.state.stagedSourceDir = stageDir;
      this.state.latestVersion = `${stagedVersion} (${shortSha})`;
      this.state.downloadProgress = 100;
      this.state.status = 'ready_to_install';
      this.state.step = `Verified (${shortSha}) — all checks passed, ready to integrate`;
      this.cleanupOldStageDirs(stageDir);
      console.log(`[Updater] Repo commit ${shortSha} verified and staged at ${stageDir}`);
    } catch (err) {
      if (token?.superseded) {
        return this.getStatus();
      }
      this.state.status = 'error';
      this.state.error = `Code verification failed: ${err.message}`;
      this.state.step = null;
      this.state.downloadProgress = 0;
      throw err;
    } finally {
      removePathIfExists(tarballPath);
    }
  }

  async fetchLatestReleaseFallback() {
    const webUrl = `https://github.com/${this.repo}/releases/latest`;
    const res = await fetch(webUrl, {
      method: 'HEAD',
      redirect: 'manual',
      headers: { 'User-Agent': `Svorrent/${this.currentVersion}` },
      signal: AbortSignal.timeout(10000),
    });
    const location = res.headers.get('location') || '';
    const match = location.match(/\/releases\/tag\/([^/?#]+)/);
    if (!match) {
      throw new Error('Could not resolve latest release tag from GitHub');
    }
    const tagName = decodeURIComponent(match[1]);
    const sumsUrl = `https://github.com/${this.repo}/releases/download/${tagName}/SHA256SUMS.txt`;
    const sumsRes = await fetch(sumsUrl, {
      headers: { 'User-Agent': `Svorrent/${this.currentVersion}` },
      signal: AbortSignal.timeout(10000),
    });
    const digests = new Map();
    if (sumsRes.ok) {
      const text = await sumsRes.text();
      for (const line of text.split(/\r?\n/)) {
        const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
        if (m) digests.set(m[2].trim(), `sha256:${m[1].toLowerCase()}`);
      }
    }
    const assetNames = ['Svorrent.dmg', 'Svorrent-Setup.exe', 'Svorrent-Windows-x64-Portable.zip'];
    return {
      tag_name: tagName,
      html_url: `https://github.com/${this.repo}/releases/tag/${tagName}`,
      body: '',
      assets: assetNames.map((name) => ({
        name,
        digest: digests.get(name) || null,
        browser_download_url: `https://github.com/${this.repo}/releases/download/${tagName}/${name}`,
      })),
    };
  }

  checkForUpdates() {
    if (this._activeCheckPromise) {
      return this._activeCheckPromise;
    }
    this._activeCheckPromise = this._runCheckForUpdates().finally(() => {
      this._activeCheckPromise = null;
    });
    return this._activeCheckPromise;
  }

  async _runCheckForUpdates() {
    const isNewer = this.getStatus().updateAvailable;
    if (this.state.status === 'ready_to_install' && !isNewer) {
      this.state.status = 'idle';
      this.state.assetPath = null;
      this.state.stagedSourceDir = null;
    }
    if (
      this.state.status === 'downloading' ||
      this._activeIntegration ||
      (this.state.status === 'ready_to_install' && isNewer)
    ) {
      return this.getStatus();
    }

    this.state.status = 'checking';
    this.state.error = null;
    this.state.downloadProgress = 0;
    this.state.step = 'Checking repository for recent code changes…';
    this.state.lastChecked = new Date().toISOString();

    try {
      if (this.currentCommit && /^[0-9a-f]{40}$/i.test(this.currentCommit)) {
        return await this.checkMainBranch();
      }

      const res = await fetch(`https://api.github.com/repos/${this.repo}/releases/latest`, {
        headers: {
          'User-Agent': `Svorrent/${this.currentVersion}`,
          'Accept': 'application/vnd.github+json',
        },
        signal: AbortSignal.timeout(10000),
      });

      let release;
      if (res.status === 403 || res.status === 429) {
        release = await this.fetchLatestReleaseFallback();
      } else if (!res.ok) {
        throw new Error(`GitHub Releases API responded with status ${res.status}`);
      } else {
        release = await res.json();
      }

      const tagName = release.tag_name || release.name || '';
      const newer = isNewerVersion(this.currentVersion, tagName);

      if (!newer) {
        this.state.status = 'idle';
        this.state.latestVersion = tagName;
        return this.getStatus();
      }

      this.state.status = 'available';
      this.state.latestVersion = tagName;
      this.state.releaseNotes = release.body || '';
      this.state.releaseUrl = release.html_url || '';

      const assets = release.assets || [];
      let targetAsset = null;

      if (this.platform === 'darwin') {
        targetAsset = assets.find((a) => a.name.endsWith('.dmg'));
      } else if (this.platform === 'win32') {
        targetAsset = assets.find((a) => a.name.endsWith('Setup.exe')) ||
                      assets.find((a) => a.name.endsWith('.exe'));
      }

      if (targetAsset && targetAsset.browser_download_url) {
        this.downloadUpdate(targetAsset).catch((err) => {
          console.error('[Updater] Background download failed:', err.message);
        });
      }

      return this.getStatus();
    } catch (err) {
      this.state.status = 'error';
      this.state.error = err.message;
      return this.getStatus();
    }
  }

  async downloadUpdate(asset) {
    this.ensureCacheDir();
    this.state.status = 'downloading';
    this.state.error = null;
    this.state.assetName = asset.name;
    this.state.assetDigest = asset.digest || null;
    this.state.totalBytes = asset.size || 0;
    this.state.downloadedBytes = 0;
    this.state.downloadProgress = 0;

    const targetFile = path.join(this.cacheDir, asset.name);
    const tempFile = `${targetFile}.download`;

    this.abortController = new AbortController();

    try {
      const response = await fetch(asset.browser_download_url, {
        headers: {
          'User-Agent': `Svorrent/${this.currentVersion}`,
        },
        signal: combineSignals(this.abortController.signal, 300000),
      });

      if (!response.ok) {
        throw new Error(`Download failed with status ${response.status}`);
      }

      const total = Number(response.headers.get('content-length')) || asset.size || 0;
      this.state.totalBytes = total;

      const fileStream = fs.createWriteStream(tempFile);
      const hash = createHash('sha256');

      await streamResponseToFile(response, fileStream, (chunk) => {
        hash.update(chunk);
        this.state.downloadedBytes += chunk.length;
        if (this.state.totalBytes > 0) {
          this.state.downloadProgress = Math.min(
            100,
            Math.round((this.state.downloadedBytes / this.state.totalBytes) * 100)
          );
        }
      });
      const computedDigest = `sha256:${hash.digest('hex')}`;
      if (this.state.assetDigest && computedDigest !== this.state.assetDigest) {
        throw new Error('Downloaded update failed SHA-256 verification');
      }
      if (!this.state.assetDigest) {
        this.state.assetDigest = computedDigest;
      }

      if (fs.existsSync(targetFile)) {
        fs.unlinkSync(targetFile);
      }
      fs.renameSync(tempFile, targetFile);

      this.state.assetPath = targetFile;
      this.state.status = 'ready_to_install';
      this.state.downloadProgress = 100;
      console.log(`[Updater] Update downloaded and ready to install: ${targetFile}`);
    } catch (err) {
      if (fs.existsSync(tempFile)) {
        try { fs.unlinkSync(tempFile); } catch {}
      }
      this.state.status = 'error';
      this.state.error = err.message;
      this.state.downloadProgress = 0;
      throw err;
    } finally {
      this.abortController = null;
    }
  }

  async applyStagedSourceUpdate() {
    const stageDir = this.state.stagedSourceDir;
    if (!stageDir || !fs.existsSync(stageDir)) {
      throw new Error('Staged source directory is missing');
    }

    const stagedBackend = path.join(stageDir, 'backend');
    const stagedFrontendDist = path.join(stageDir, 'frontend', 'dist');
    if (!fs.existsSync(path.join(stagedBackend, 'server.js')) || !fs.existsSync(path.join(stagedFrontendDist, 'index.html'))) {
      throw new Error('Staged code is incomplete and cannot be applied');
    }

    const currentBackendDir = resolveBackendDir();
    const currentAppRoot = path.resolve(currentBackendDir, '..');
    const targetFrontendDist = path.join(currentAppRoot, 'frontend', 'dist');

    console.log(`[Updater] Integrating verified repo code from ${stageDir} into ${currentAppRoot}...`);

    fs.mkdirSync(targetFrontendDist, { recursive: true });
    fs.cpSync(stagedFrontendDist, targetFrontendDist, { recursive: true, force: true });

    for (const file of ['server.js', 'package.json', 'build-info.json']) {
      const src = path.join(stagedBackend, file);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(currentBackendDir, file));
      }
    }

    for (const dir of ['lib', 'scripts', 'tether', 'awdl']) {
      const srcDir = path.join(stagedBackend, dir);
      if (fs.existsSync(srcDir)) {
        fs.cpSync(srcDir, path.join(currentBackendDir, dir), { recursive: true, force: true });
      }
    }

    const stagedTetherBin = path.join(stagedBackend, 'bin', 'svorrent-tetherd');
    const stagedAwdlBin = path.join(stagedBackend, 'bin', 'svorrent-awdl');
    const targetBinDir = path.join(currentBackendDir, 'bin');
    for (const [binName, srcBin] of [['svorrent-tetherd', stagedTetherBin], ['svorrent-awdl', stagedAwdlBin]]) {
      if (fs.existsSync(srcBin)) {
        fs.mkdirSync(targetBinDir, { recursive: true });
        fs.copyFileSync(srcBin, path.join(targetBinDir, binName));
        fs.chmodSync(path.join(targetBinDir, binName), 0o755);
      }
    }

    const appliedCommit = this.state.latestCommit;
    if (appliedCommit) {
      this.currentCommit = appliedCommit;
    }

    // If running inside a Windows installation (with Svorrent.exe), relaunch Svorrent.exe after exit
    const winLauncher = path.join(currentAppRoot, 'Svorrent.exe');
    if (this.platform === 'win32' && fs.existsSync(winLauncher)) {
      const logDir = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'Svorrent', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const logFd = fs.openSync(path.join(logDir, 'update.log'), 'a');
      const psScript = `Start-Sleep -Milliseconds 900; Start-Process -FilePath '${winLauncher.replace(/'/g, "''")}' -WorkingDirectory '${currentAppRoot.replace(/'/g, "''")}'`;
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript], {
        detached: true,
        stdio: ['ignore', logFd, logFd],
      });
      fs.closeSync(logFd);
      child.unref();

      setTimeout(() => {
        process.exit(0);
      }, 600);

      return {
        success: true,
        message: 'Integrated update and restarting Svorrent...',
      };
    }

    // If running inside /Applications/Svorrent.app on macOS, re-seal ad-hoc signature and relaunch
    const appIndex = currentBackendDir.indexOf('.app');
    const appPath = appIndex !== -1 ? currentBackendDir.slice(0, appIndex + 4) : path.resolve(currentBackendDir, '../../../../');
    if (this.platform === 'darwin' && appPath.endsWith('.app') && fs.existsSync(appPath)) {
      try {
        await execFileAsync('codesign', ['--force', '--sign', '-', appPath], { timeout: 15000 });
      } catch (err) {
        console.warn('[Updater] Ad-hoc re-sign warning:', err.message);
      }
      if (fs.existsSync(MAC_LSREGISTER_BIN)) {
        try {
          await execFileAsync(MAC_LSREGISTER_BIN, ['-f', appPath], { timeout: 5000 });
        } catch {}
      }
      cleanupMacDuplicateRegistrations({
        canonicalAppPath: appPath,
        runningAppPath: appPath,
        cacheDir: this.cacheDir,
        preserveDmgPath: this.state.assetPath,
      }).catch(() => {});

      const logDir = path.join(os.homedir(), 'Library', 'Logs', 'Svorrent');
      fs.mkdirSync(logDir, { recursive: true });
      const logFd = fs.openSync(path.join(logDir, 'update.log'), 'a');
      const relaunchScript = [
        'APP_PATH="$1"',
        'sleep 0.6',
        'osascript -e \'tell application id "com.sovopr.svorrent" to quit\' >/dev/null 2>&1 || true',
        'for i in 1 2 3 4 5 6 7 8 9 10; do pgrep -x Svorrent >/dev/null 2>&1 || break; sleep 0.25; done',
        'if pgrep -x Svorrent >/dev/null 2>&1; then pkill -TERM -x Svorrent >/dev/null 2>&1 || true; sleep 0.5; pkill -KILL -x Svorrent >/dev/null 2>&1 || true; fi',
        'lsof -ti :3001 | xargs kill -9 2>/dev/null || true',
        'sleep 0.3',
        'open -g "$APP_PATH" || open "$APP_PATH"',
      ].join('; ');
      const helper = spawn('/bin/bash', ['-c', relaunchScript, '_', appPath], {
        detached: true,
        stdio: ['ignore', logFd, logFd],
      });
      fs.closeSync(logFd);
      helper.unref();

      setTimeout(() => {
        process.exit(0);
      }, 600);

      return {
        success: true,
        message: `Integrated commit ${(appliedCommit || '').slice(0, 7)} and restarting Svorrent...`,
      };
    }

    // If running from a local checkout while /Applications/Svorrent.app is also installed, sync it too
    if (this.platform === 'darwin' && fs.existsSync('/Applications/Svorrent.app/Contents/Resources/app/backend')) {
      try {
        const bundleAppRoot = '/Applications/Svorrent.app/Contents/Resources/app';
        fs.cpSync(stagedFrontendDist, path.join(bundleAppRoot, 'frontend', 'dist'), { recursive: true, force: true });
        for (const file of ['server.js', 'package.json', 'build-info.json']) {
          const src = path.join(stagedBackend, file);
          if (fs.existsSync(src)) fs.copyFileSync(src, path.join(bundleAppRoot, 'backend', file));
        }
        for (const dir of ['lib', 'scripts', 'tether', 'awdl']) {
          const srcDir = path.join(stagedBackend, dir);
          if (fs.existsSync(srcDir)) fs.cpSync(srcDir, path.join(bundleAppRoot, 'backend', dir), { recursive: true, force: true });
        }
        const bundleBinDir = path.join(bundleAppRoot, 'backend', 'bin');
        for (const [binName, srcBin] of [['svorrent-tetherd', stagedTetherBin], ['svorrent-awdl', stagedAwdlBin]]) {
          if (fs.existsSync(srcBin)) {
            fs.mkdirSync(bundleBinDir, { recursive: true });
            fs.copyFileSync(srcBin, path.join(bundleBinDir, binName));
            fs.chmodSync(path.join(bundleBinDir, binName), 0o755);
          }
        }
        await execFileAsync('codesign', ['--force', '--sign', '-', '/Applications/Svorrent.app'], { timeout: 15000 });
      } catch {}
    }

    this.state.status = 'idle';
    this.state.stagedSourceDir = null;
    this.state.step = 'Updated to latest repository code';

    setTimeout(() => {
      process.exit(0);
    }, 1000);

    return {
      success: true,
      message: `Integrated latest repository commit ${(appliedCommit || '').slice(0, 7)}. Restarting process...`,
    };
  }

  async applyUpdate() {
    if (this.state.status === 'ready_to_install' && this.state.stagedSourceDir && fs.existsSync(this.state.stagedSourceDir)) {
      return this.applyStagedSourceUpdate();
    }

    if (this.state.status !== 'ready_to_install' || !this.state.assetPath || !fs.existsSync(this.state.assetPath)) {
      throw new Error('No update is downloaded or ready to install');
    }

    const assetPath = this.state.assetPath;
    console.log(`[Updater] Applying update from ${assetPath}...`);

    if (this.platform === 'win32') {
      if (!/^sha256:[0-9a-f]{64}$/.test(this.state.assetDigest || '')) {
        throw new Error('The downloaded update is missing SHA-256 verification metadata');
      }
      const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
      const installer = path.join(backendDir, 'scripts', 'apply-windows-update.ps1');
      fs.accessSync(installer, fs.constants.R_OK);
      const appDir = path.resolve(backendDir, '..');
      const expectedDir = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Svorrent');
      if (path.normalize(appDir).toLowerCase() !== path.normalize(expectedDir).toLowerCase()) {
        throw new Error('Automatic installation requires Svorrent in its standard Windows location');
      }
      const logDir = path.join(process.env.LOCALAPPDATA, 'Svorrent', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const logFd = fs.openSync(path.join(logDir, 'update.log'), 'a');
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', installer, '-Installer', assetPath, '-Digest', this.state.assetDigest,
        '-ParentPid', String(process.pid), '-AppDir', appDir], {
        detached: true,
        stdio: ['ignore', logFd, logFd],
      });
      fs.closeSync(logFd);
      if (!child.pid) throw new Error('Could not start the Windows update installer');
      child.unref();

      setTimeout(() => {
        process.exit(0);
      }, 1000);
      return { success: true, message: 'Applying update and restarting Svorrent...' };
    }

    if (this.platform === 'darwin') {
      if (!/^sha256:[0-9a-f]{64}$/.test(this.state.assetDigest || '')) {
        throw new Error('The downloaded update is missing SHA-256 verification metadata');
      }
      const appPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../');
      if (!appPath.startsWith('/Applications/') || path.basename(appPath) !== 'Svorrent.app') {
        throw new Error('Automatic installation requires Svorrent in Applications');
      }
      const installer = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/apply-macos-update.sh');
      fs.accessSync(path.dirname(appPath), fs.constants.W_OK);
      fs.accessSync(installer, fs.constants.R_OK);
      const expectedVersion = (this.state.latestVersion || '').replace(/^v/i, '').trim();
      const logDir = path.join(os.homedir(), 'Library', 'Logs', 'Svorrent');
      fs.mkdirSync(logDir, { recursive: true });
      const logFd = fs.openSync(path.join(logDir, 'update.log'), 'a');
      const helper = spawn('/bin/bash', [installer, assetPath, this.state.assetDigest, expectedVersion, appPath], {
        detached: true,
        stdio: ['ignore', logFd, logFd],
      });
      fs.closeSync(logFd);
      if (!helper.pid) throw new Error('Could not start the macOS update installer');
      helper.unref();

      setTimeout(() => {
        process.exit(0);
      }, 1000);
      return { success: true, message: 'Applying update and restarting Svorrent...' };
    }

    return { success: false, message: 'Automatic in-place restart not supported on this platform' };
  }
}
