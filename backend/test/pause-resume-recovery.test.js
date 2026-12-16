import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import {
  setTorrentPaused,
  installSwarmPipelineAccelerator,
  updateCriticalFrontier,
  updateStreamingWindow,
} from '../lib/torrents.js';

test('setTorrentPaused preserves known peers and resets queue on pause, then redials on resume', () => {
  const redialedPeers = [];
  const destroyedWires = [];
  const destroyedPeers = [];
  let pauseCalled = false;
  let resumeCalled = false;
  let announceStarted = false;

  const mockTorrent = {
    paused: false,
    _pausedManually: false,
    _knownPeers: new Set(['1.1.1.1:51413']),
    wires: [
      { remoteAddress: '2.2.2.2', remotePort: 6881, destroy: () => destroyedWires.push('2.2.2.2:6881') },
    ],
    _peers: new Map([
      ['3.3.3.3:8000', { addr: '3.3.3.3:8000', destroy: () => destroyedPeers.push('3.3.3.3:8000') }],
    ]),
    _queue: ['old-queued-peer'],
    _numPending: 15,
    pause: () => { pauseCalled = true; },
    resume: () => { resumeCalled = true; },
    addPeer: (addr) => { redialedPeers.push(addr); return true; },
    discovery: {
      tracker: {
        _trackers: [{ announce: () => { announceStarted = true; } }],
        _defaultAnnounceOpts: (o) => o,
      },
    },
  };

  // 1. Pause
  setTorrentPaused(mockTorrent, true);
  assert.equal(pauseCalled, true);
  assert.equal(mockTorrent._pausedManually, true);
  assert.equal(destroyedWires.length, 1);
  assert.equal(destroyedPeers.length, 1);
  assert.equal(mockTorrent._queue.length, 0);
  assert.equal(mockTorrent._numPending, 0);
  assert.equal(mockTorrent._peers.size, 0);

  // Verify all peers were captured into knownPeers before destruction
  assert.ok(mockTorrent._knownPeers.has('1.1.1.1:51413'));
  assert.ok(mockTorrent._knownPeers.has('2.2.2.2:6881'));
  assert.ok(mockTorrent._knownPeers.has('3.3.3.3:8000'));

  // 2. Resume
  setTorrentPaused(mockTorrent, false);
  assert.equal(resumeCalled, true);
  assert.equal(mockTorrent._pausedManually, false);
  assert.ok(redialedPeers.includes('1.1.1.1:51413'));
  assert.ok(redialedPeers.includes('2.2.2.2:6881'));
  assert.ok(redialedPeers.includes('3.3.3.3:8000'));
  assert.equal(announceStarted, true);
});

test('installSwarmPipelineAccelerator boosts pipeline speed lookups while preserving real downloadSpeed for ranker/telemetry', () => {
  const wire = {
    type: 'tcp',
    downloadSpeed: () => 20 * 1024, // 20 KB/s real speed
  };

  const observedUpdateSpeeds = [];
  const observedRequestSpeeds = [];

  const mockTorrent = {
    _updateWire(w) {
      // Simulate getBlockPipelineLength min & max (first 2 calls), then speedRanker (3rd call)
      observedUpdateSpeeds.push(w.downloadSpeed());
      observedUpdateSpeeds.push(w.downloadSpeed());
      observedUpdateSpeeds.push(w.downloadSpeed());
      this._request(w, 0, false);
    },
    _request(w) {
      // Simulate getBlockPipelineLength max (1st call), then _hotswap (2nd call)
      observedRequestSpeeds.push(w.downloadSpeed());
      observedRequestSpeeds.push(w.downloadSpeed());
    },
  };

  installSwarmPipelineAccelerator(mockTorrent);
  mockTorrent._updateWire(wire);

  // First 2 calls in _updateWire are boosted to >= 256 KB/s; 3rd call (speedRanker) sees real 20 KB/s
  assert.equal(observedUpdateSpeeds[0], 256 * 1024);
  assert.equal(observedUpdateSpeeds[1], 256 * 1024);
  assert.equal(observedUpdateSpeeds[2], 20 * 1024);

  // First call in _request is boosted to >= 256 KB/s; 2nd call (_hotswap) sees real 20 KB/s
  assert.equal(observedRequestSpeeds[0], 256 * 1024);
  assert.equal(observedRequestSpeeds[1], 20 * 1024);

  // Outside _updateWire, telemetry always sees real 20 KB/s
  assert.equal(wire.downloadSpeed(), 20 * 1024);

  // Calling wire.downloadSpeed(bytes) forwards incoming block byte recording to the underlying throughput() function
  let recordedBytes = 0;
  const recordingWire = {
    type: 'tcp',
    downloadSpeed(bytes) {
      if (typeof bytes === 'number') recordedBytes += bytes;
      return recordedBytes;
    },
  };
  mockTorrent._updateWire(recordingWire);
  recordingWire.downloadSpeed(16384);
  assert.equal(recordedBytes, 16384);
  assert.equal(recordingWire.downloadSpeed(), 16384);
});

test('updateCriticalFrontier marks rolling window of unverified sequential pieces as critical', () => {
  const verified = new Set([0, 1, 2]);
  const mockTorrent = {
    destroyed: false,
    ready: true,
    pieces: new Array(20).fill({}),
    _critical: new Array(20).fill(false),
    bitfield: {
      get: (i) => verified.has(i),
    },
  };

  updateCriticalFrontier(mockTorrent, 4);
  assert.equal(mockTorrent._frontierCursor, 3);
  assert.deepEqual(mockTorrent._critical.slice(0, 8), [false, false, false, true, true, true, true, false]);
});

test('installSwarmPipelineAccelerator bounds slow peers, preserves reqq batching, cancels hotswaps, and enforces seeder maxConns', () => {
  // 1. Slow proven peer should not inflate pipeline to 256 KB/s
  const slowWire = {
    type: 'tcp',
    downloaded: 128 * 1024,
    downloadSpeed: () => 2 * 1024,
  };
  // 2. Fast peer with reqq=250 should keep min lookup below reqq while max lookup scales up
  const fastWire = {
    type: 'tcp',
    downloaded: 10 * 1024 * 1024,
    peerExtendedHandshake: { reqq: 250 },
    downloadSpeed: () => 6 * 1024 * 1024,
  };

  const speeds = [];
  let drainCalls = 0;
  const mockTorrent = new EventEmitter();
  mockTorrent.done = true;
  mockTorrent.maxConns = 15;
  mockTorrent._numConns = 15;
  mockTorrent._numPending = 0;
  mockTorrent.pieces = [{ _cancellations: [0, 0, 1] }];
  mockTorrent._updateWire = function (w) {
    speeds.push([w.downloadSpeed(), w.downloadSpeed(), w.downloadSpeed()]);
  };
  mockTorrent._request = function () {};
  mockTorrent._drain = function () {
    drainCalls++;
  };

  installSwarmPipelineAccelerator(mockTorrent);
  mockTorrent._updateWire(slowWire);
  mockTorrent._updateWire(fastWire);

  // Slow peer capped to 32 KB/s instead of 256 KB/s
  assert.equal(speeds[0][0], 32 * 1024);
  assert.equal(speeds[0][1], 32 * 1024);
  assert.equal(speeds[0][2], 2 * 1024);

  // Fast peer min lookup capped so 2 + ceil(0.5 * minSpeed / 16384) <= floor(250 * 0.6) = 150
  const minBlocks = 2 + Math.ceil((0.5 * speeds[1][0]) / 16384);
  const maxBlocks = Math.min(250, 2 + Math.ceil((1.0 * speeds[1][1]) / 16384));
  assert.ok(minBlocks < maxBlocks, `expected minBlocks (${minBlocks}) < maxBlocks (${maxBlocks})`);
  assert.equal(speeds[1][2], 6 * 1024 * 1024);

  // Hotswap sends wire.cancel and deduplicates piece._cancellations
  const cancelled = [];
  const coldWire = {
    destroyed: false,
    requests: [
      { piece: 0, offset: 0, length: 16384 },
      { piece: 0, offset: 16384, length: 16384 },
      { piece: 2, offset: 0, length: 16384 },
    ],
    cancel: (piece, offset, length) => cancelled.push({ piece, offset, length }),
  };
  mockTorrent.emit('hotswap', coldWire, fastWire, 0);
  assert.deepEqual(cancelled, [
    { piece: 0, offset: 0, length: 16384 },
    { piece: 0, offset: 16384, length: 16384 },
  ]);
  assert.deepEqual(mockTorrent.pieces[0]._cancellations, [0, 1]);

  // Completed torrent honors torrent.maxConns inside _drain; active downloads are not capped
  mockTorrent._drain();
  assert.equal(drainCalls, 0);
  mockTorrent.done = false;
  mockTorrent._drain();
  assert.equal(drainCalls, 1);
});

test('updateStreamingWindow slides priority-3 sequential lookahead ahead of playback cursor', () => {
  const verified = new Set([0, 1, 2]);
  const selected = [];
  const deselected = [];
  const mockTorrent = {
    destroyed: false,
    ready: true,
    pieceLength: 4 * 1024 * 1024, // 4 MB pieces -> 96 MB target = 24 pieces
    pieces: new Array(100).fill({}),
    _primaryStartPiece: 0,
    _primaryEndPiece: 99,
    bitfield: {
      get: (i) => verified.has(i),
    },
    _select: (from, to, priority, _notify, isStream) => {
      selected.push({ from, to, priority, isStream });
    },
    _deselect: (from, to, isStream) => {
      deselected.push({ from, to, isStream });
    },
  };

  updateStreamingWindow(mockTorrent);
  assert.deepEqual(selected, [{ from: 3, to: 26, priority: 3, isStream: true }]);
  assert.deepEqual(deselected, []);

  // Small advance (+1 piece) does not churn selections
  verified.add(3);
  updateStreamingWindow(mockTorrent);
  assert.equal(selected.length, 1);

  // Advancing past slideStep (24 / 4 = 6 pieces) slides the window forward cleanly
  for (let i = 4; i <= 9; i++) verified.add(i);
  updateStreamingWindow(mockTorrent);
  assert.deepEqual(deselected, [{ from: 3, to: 26, isStream: true }]);
  assert.deepEqual(selected[1], { from: 10, to: 33, priority: 3, isStream: true });

  // Completing all primary pieces removes the streaming window cleanly
  for (let i = 10; i < 100; i++) verified.add(i);
  updateStreamingWindow(mockTorrent);
  assert.deepEqual(deselected[1], { from: 10, to: 33, isStream: true });
  assert.equal(mockTorrent._streamingSelection, null);
});
