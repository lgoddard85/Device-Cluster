import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregateJobResult,
  computeNodeWeight,
  createChunksForJob,
  isNodeEligibleForWork,
  selectBestNodeForChunk,
  updateThroughputScore,
} from './scheduler';
import type { ClusterNode } from './types';

function makeNode(overrides: Partial<ClusterNode> = {}): ClusterNode {
  return {
    id: 'node-1',
    name: 'Pixel 8',
    clusterId: 'GRID-1000',
    platform: 'android',
    cores: 8,
    activeThreads: 4,
    memoryGb: 8,
    batteryLevel: 0.85,
    isCharging: false,
    wakeLockActive: true,
    powerMode: 'active',
    throughputScore: 1.0,
    completedChunks: 0,
    avgChunkMs: 120,
    inFlightChunks: 0,
    joinedAt: 1000,
    lastSeenAt: 1000,
    ...overrides,
  };
}

test('isNodeEligibleForWork respects active, paused, and charging-only power modes', () => {
  assert.equal(isNodeEligibleForWork(makeNode({ powerMode: 'active' })), true);
  assert.equal(isNodeEligibleForWork(makeNode({ powerMode: 'paused' })), false);
  assert.equal(isNodeEligibleForWork(makeNode({ powerMode: 'charging-only', isCharging: false })), false);
  assert.equal(isNodeEligibleForWork(makeNode({ powerMode: 'charging-only', isCharging: null })), false);
  assert.equal(isNodeEligibleForWork(makeNode({ powerMode: 'charging-only', isCharging: true })), true);
  assert.equal(isNodeEligibleForWork(makeNode({ powerMode: 'active', activeThreads: 0 })), false);
});

test('selectBestNodeForChunk routes proportionally to higher-weight node and enforces thread caps', () => {
  const chromebook = makeNode({
    id: 'cb',
    name: 'Acer Chromebook Plus',
    platform: 'chromebook',
    cores: 8,
    activeThreads: 6,
    throughputScore: 2.0,
  });
  const phone = makeNode({
    id: 'ph',
    name: 'Pixel 7a',
    platform: 'android',
    cores: 8,
    activeThreads: 2,
    throughputScore: 0.8,
  });

  assert.ok(computeNodeWeight(chromebook) > computeNodeWeight(phone));

  // Idle cluster picks the faster Chromebook first
  const first = selectBestNodeForChunk([phone, chromebook], {});
  assert.equal(first?.id, 'cb');

  // When Chromebook hits its activeThreads cap (6), work routes to the Android phone
  const next = selectBestNodeForChunk([phone, chromebook], { cb: 6, ph: 0 });
  assert.equal(next?.id, 'ph');

  // When both are saturated, returns null
  const full = selectBestNodeForChunk([phone, chromebook], { cb: 6, ph: 2 });
  assert.equal(full, null);
});

test('createChunksForJob partitions primes and Mandelbrot tiles accurately', () => {
  const primeJob = createChunksForJob('job-1', 'prime-sieve', {
    rangeStart: 2,
    rangeEnd: 1000,
    chunks: 10,
  });
  assert.equal(primeJob.chunks.length, 10);
  assert.equal(primeJob.chunks[0].payload.start, 2);
  assert.equal(primeJob.chunks[9].payload.end, 1000);

  const mandelJob = createChunksForJob('job-2', 'mandelbrot-tiles', {
    width: 320,
    height: 240,
    tileSize: 64,
    maxIter: 128,
  });
  assert.equal(mandelJob.mandelbrotMeta?.cols, 5);
  assert.equal(mandelJob.mandelbrotMeta?.rows, 4);
  assert.equal(mandelJob.chunks.length, 20);
});

test('aggregateJobResult combines prime counts and custom numeric sums', () => {
  const primeSummary = aggregateJobResult(
    'prime-sieve',
    { rangeStart: 2, rangeEnd: 100 },
    [
      { chunkIndex: 0, data: { count: 15, largestPrimes: [43, 47] }, durationMs: 12 },
      { chunkIndex: 1, data: { count: 10, largestPrimes: [89, 97] }, durationMs: 14 },
    ],
  );
  assert.equal(primeSummary.headline, '25 primes discovered');
  assert.deepEqual(primeSummary.primeSample, [97, 89, 47, 43]);

  const customSummary = aggregateJobResult(
    'custom-js',
    {},
    [
      { chunkIndex: 0, data: { partialSum: 1.25, termsProcessed: 100 }, durationMs: 10 },
      { chunkIndex: 1, data: { partialSum: 0.75, termsProcessed: 100 }, durationMs: 11 },
    ],
  );
  assert.equal(customSummary.headline, 'partialSum = 2.000000');
});

test('updateThroughputScore smooths latency measurements', () => {
  const fast = updateThroughputScore(1.0, 40, 1);
  assert.ok(fast > 1.5);
  const smoothed = updateThroughputScore(fast, 120, 5);
  assert.ok(smoothed < fast && smoothed > 1.0);
});
