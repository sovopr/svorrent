import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TorrentArchive } from '../lib/archive.js';
import { FolderScanner } from '../lib/scanner.js';
import { scoreSearchResult, rerankSearchResults } from '../lib/indexer.js';
import { createFallbackRateLimiter } from '../lib/rate-limit.js';

test('TorrentArchive safely handles valid infoHashes and blocks traversal inputs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svorrent-archive-sec-'));
  try {
    const archive = new TorrentArchive(dir);
    const validHash = 'a'.repeat(40);
    archive.save({
      infoHash: validHash,
      name: 'Test Movie',
      magnetURI: `magnet:?xt=urn:btih:${validHash}`,
      path: dir,
      length: 1024,
      files: [{ name: 'movie.mkv', path: 'movie.mkv', length: 1024 }],
    });

    const loaded = archive.get(validHash);
    assert.equal(loaded?.infoHash, validHash);
    assert.equal(loaded?.name, 'Test Movie');

    // Traversal and malformed hashes must return null / no-op without touching outside files
    const outsideFile = path.join(dir, 'keep.json');
    fs.writeFileSync(outsideFile, '{"keep":true}');
    assert.equal(archive.get('../keep'), null);
    assert.equal(archive.get('../../etc/passwd'), null);
    archive.remove('../keep');
    assert.equal(fs.existsSync(outsideFile), true);

    archive.remove(validHash);
    assert.equal(archive.get(validHash), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FolderScanner.deleteItem blocks traversal paths and deletes valid direct children', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svorrent-scanner-sec-'));
  const dlDir = path.join(dir, 'downloads');
  fs.mkdirSync(dlDir, { recursive: true });
  const outside = path.join(dir, 'outside.txt');
  const inside = path.join(dlDir, 'sample.mkv');
  fs.writeFileSync(outside, 'keep');
  fs.writeFileSync(inside, 'video');

  try {
    const scanner = new FolderScanner(dlDir, () => ({ torrents: [] }), () => ({ findMatchForDiskItem: () => null }));
    for (const bad of ['', '.', '..', '../outside.txt', 'sub/file.mkv', 'sub\\file.mkv', 'bad\0name']) {
      assert.throws(() => scanner.deleteItem(bad), /single file or folder name/i);
    }
    assert.equal(fs.existsSync(outside), true);

    const res = scanner.deleteItem('sample.mkv');
    assert.equal(res.success, true);
    assert.equal(fs.existsSync(inside), false);
    assert.equal(fs.existsSync(outside), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('scoreSearchResult and rerankSearchResults bound query token iteration safely', () => {
  const longQuery = Array.from({ length: 120 }, (_, i) => `tok${i}`).join(' ');
  const item = { title: 'tok0 tok1 1080p BluRay x265', seeds: 10, peers: 2 };
  const score = scoreSearchResult(item, longQuery);
  assert.equal(typeof score, 'number');

  // Forged object with huge .length must not throw or stall
  const forged = { length: 1_000_000_000 };
  assert.equal(typeof scoreSearchResult(item, forged), 'number');
  const reranked = rerankSearchResults([item, { title: 'Other 720p', seeds: 5, peers: 1 }], forged);
  assert.equal(reranked.length, 2);
});

test('createFallbackRateLimiter enforces request caps and express-rate-limit loads cleanly', async () => {
  const limiter = createFallbackRateLimiter({ windowMs: 60_000, limit: 2 });
  let nextCount = 0;
  let lastStatus = null;
  let retryAfter = null;
  const req = { ip: '127.0.0.1' };
  const res = {
    set(name, value) {
      if (name === 'Retry-After') retryAfter = value;
    },
    status(code) {
      lastStatus = code;
      return {
        json() {},
      };
    },
  };

  limiter(req, res, () => { nextCount++; });
  limiter(req, res, () => { nextCount++; });
  limiter(req, res, () => { nextCount++; });

  assert.equal(nextCount, 2);
  assert.equal(lastStatus, 429);
  assert.ok(Number(retryAfter) >= 1);

  // Older installed app bundles running in-app Integrate link their existing node_modules
  // before a new dependency is installed; verify express-rate-limit whenever it is present.
  const hasExpressRateLimit = fs.existsSync(
    new URL('../node_modules/express-rate-limit/package.json', import.meta.url)
  );
  if (hasExpressRateLimit) {
    const { rateLimit } = await import('express-rate-limit');
    assert.equal(typeof rateLimit, 'function');
    const mw = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false });
    assert.equal(typeof mw, 'function');
  }
});

test('shell command wrappers avoid bash -c and cmd /c invocations', () => {
  const playabilitySrc = fs.readFileSync(new URL('../lib/playability.js', import.meta.url), 'utf8');
  assert.equal(playabilitySrc.includes("spawn('cmd'"), false, 'playability.js must not invoke cmd /c');
  assert.ok(playabilitySrc.includes('rundll32.exe'), 'Expected Windows shell-free fallback');

  const updaterSrc = fs.readFileSync(new URL('../lib/updater.js', import.meta.url), 'utf8');
  assert.equal(updaterSrc.includes("'-c', relaunchScript"), false, 'updater.js must not invoke bash -c for relaunch');
  assert.ok(updaterSrc.includes('relaunch-macos-app.sh'), 'Expected dedicated relaunch-macos-app.sh helper');
  assert.equal(fs.existsSync(new URL('../scripts/relaunch-macos-app.sh', import.meta.url)), true);
});
