import test from 'node:test';
import assert from 'node:assert/strict';
import { computeBenchmarkMetrics } from './benchmarks.ts';
import {
  aggregateJobResult,
  computeChunkTimeoutMs,
  computeNodeWeight,
  createChunksForJob,
  isNodeEligibleForWork,
  selectBestNodeForChunk,
  shouldRetryChunk,
  updateThroughputScore,
} from './scheduler.ts';
import type { ClusterNode } from './types.ts';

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
    acceptsCustomCode: false,
    throughputScore: 1.0,
    completedChunks: 0,
    avgChunkMs: 120,
    inFlightChunks: 0,
    joinedAt: 1000,
    lastSeenAt: 1000,
    ...overrides,
  };
}

test('isNodeEligibleForWork respects power modes, custom-js opt-in, and gpuAvailable', () => {
  assert.equal(isNodeEligibleForWork(makeNode({ powerMode: 'active' })), true);
  assert.equal(isNodeEligibleForWork(makeNode({ powerMode: 'paused' })), false);
  assert.equal(isNodeEligibleForWork(makeNode({ powerMode: 'charging-only', isCharging: false })), false);
  assert.equal(isNodeEligibleForWork(makeNode({ powerMode: 'charging-only', isCharging: null })), false);
  assert.equal(isNodeEligibleForWork(makeNode({ powerMode: 'charging-only', isCharging: true })), true);
  assert.equal(isNodeEligibleForWork(makeNode({ powerMode: 'active', activeThreads: 0 })), false);

  // custom-js requires explicit acceptsCustomCode opt-in
  assert.equal(isNodeEligibleForWork(makeNode({ acceptsCustomCode: false }), 'custom-js'), false);
  assert.equal(isNodeEligibleForWork(makeNode({ acceptsCustomCode: true }), 'custom-js'), true);

  // webgpu-matmul strictly requires gpuAvailable
  assert.equal(isNodeEligibleForWork(makeNode({ gpuAvailable: false }), 'webgpu-matmul'), false);
  assert.equal(isNodeEligibleForWork(makeNode({ gpuAvailable: undefined }), 'webgpu-matmul'), false);
  assert.equal(isNodeEligibleForWork(makeNode({ gpuAvailable: true }), 'webgpu-matmul'), true);
});

test('selectBestNodeForChunk routes proportionally, caps tail hoarding, and obeys targetNodeIds', () => {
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

  const first = selectBestNodeForChunk([phone, chromebook], {});
  assert.equal(first?.id, 'cb');

  const next = selectBestNodeForChunk([phone, chromebook], { cb: 6, ph: 0 });
  assert.equal(next?.id, 'ph');

  const full = selectBestNodeForChunk([phone, chromebook], { cb: 6, ph: 2 });
  assert.equal(full, null);

  // targetNodeIds pins selection strictly to listed nodes
  const pinnedPhone = selectBestNodeForChunk([phone, chromebook], {}, { targetNodeIds: ['ph'] });
  assert.equal(pinnedPhone?.id, 'ph');
  const pinnedBusy = selectBestNodeForChunk([phone, chromebook], { ph: 2 }, { targetNodeIds: ['ph'] });
  assert.equal(pinnedBusy, null);

  // Tail chunk cap limits each node to max 2 in-flight during the last 20% of a multi-node job
  const tailBlocked = selectBestNodeForChunk(
    [phone, chromebook],
    { cb: 2, ph: 2 },
    { programKind: 'mandelbrot-tiles', remainingPending: 3, totalChunks: 40 },
  );
  assert.equal(tailBlocked, null);
});

test('createChunksForJob enforces server bounds and contiguous indices', () => {
  const primeJob = createChunksForJob('job-1', 'prime-sieve', {
    rangeStart: 2,
    rangeEnd: 99_000_000, // clamped to 15M max
    chunks: 10,
  });
  assert.equal(primeJob.chunks.length, 10);
  assert.equal(primeJob.chunks[0].payload.start, 2);
  assert.equal(primeJob.chunks[9].payload.end, 15_000_000);

  const mandelJob = createChunksForJob('job-2', 'mandelbrot-tiles', {
    width: 320,
    height: 240,
    tileSize: 64,
    maxIter: 128,
  });
  assert.equal(mandelJob.mandelbrotMeta?.cols, 5);
  assert.equal(mandelJob.mandelbrotMeta?.rows, 4);
  assert.equal(mandelJob.chunks.length, 20);

  // Hash-search with more requested chunks than nonces maintains contiguous chunkIndex < totalChunks
  const hashJob = createChunksForJob('job-3', 'hash-search', {
    prefixText: 'test',
    zeroCount: 2,
    maxNonces: 1000,
    chunks: 20,
  });
  assert.equal(hashJob.chunks.length, 20);
  hashJob.chunks.forEach((c, idx) => {
    assert.equal(c.chunkIndex, idx);
    assert.equal(c.totalChunks, 20);
  });
});

test('webgpu-matmul row-block planner covers [0, N) contiguously across N and chunk sizes', () => {
  const cases: Array<{ N: number; chunks?: number; rowBlockSize?: number; expectedCount: number }> = [
    { N: 512, chunks: 16, expectedCount: 16 },
    { N: 1024, chunks: 24, expectedCount: 24 },
    { N: 2048, chunks: 32, expectedCount: 32 },
    { N: 512, rowBlockSize: 100, expectedCount: 6 },
    { N: 17, chunks: 32, expectedCount: 17 },
  ];

  for (const tc of cases) {
    const { chunks } = createChunksForJob('job-gpu', 'webgpu-matmul', {
      N: tc.N,
      ...(tc.chunks ? { chunks: tc.chunks } : {}),
      ...(tc.rowBlockSize ? { rowBlockSize: tc.rowBlockSize } : {}),
      seed: 98765,
    });
    assert.equal(chunks.length, tc.expectedCount);

    let expectedRow = 0;
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      assert.equal(c.chunkIndex, i);
      assert.equal(c.totalChunks, chunks.length);
      assert.equal(c.payload.N, tc.N);
      assert.equal(c.payload.seed, 98765);
      assert.equal(c.payload.rowStart, expectedRow);
      assert.ok(Number(c.payload.rowEnd) > Number(c.payload.rowStart));
      expectedRow = Number(c.payload.rowEnd);
    }
    assert.equal(expectedRow, tc.N);
  }
});

test('aggregateJobResult combines outputs, webgpu-matmul checksums, and GFLOPS without mutating caller array', () => {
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

  const input = [
    { chunkIndex: 1, data: { partialSum: 0.75, termsProcessed: 100 }, durationMs: 11 },
    { chunkIndex: 0, data: { partialSum: 1.25, termsProcessed: 100 }, durationMs: 10 },
  ];
  const customSummary = aggregateJobResult('custom-js', {}, input);
  assert.equal(customSummary.headline, 'partialSum = 2.000000');
  assert.equal(input[0].chunkIndex, 1); // original array order preserved

  // webgpu-matmul checksum + 2*N^3 / wallSeconds GFLOPS + per-device breakdown
  const matmulSummary = aggregateJobResult(
    'webgpu-matmul',
    { N: 1024 },
    [
      { chunkIndex: 0, data: { checksum: 12.5, rows: 512 }, durationMs: 400, nodeId: 'cb', nodeName: 'Chromebook' },
      { chunkIndex: 1, data: { checksum: -2.25, rows: 512 }, durationMs: 500, nodeId: 'ph', nodeName: 'Pixel' },
    ],
    { wallMs: 500 },
  );
  const expectedGflops = (2 * 1024 * 1024 * 1024) / (0.5 * 1e9);
  assert.equal(matmulSummary.matmulSummary?.matrixSize, 1024);
  assert.equal(matmulSummary.matmulSummary?.checksum, 10.25);
  assert.equal(matmulSummary.matmulSummary?.totalGflops, Number(expectedGflops.toFixed(2)));
  assert.equal(matmulSummary.matmulSummary?.deviceGflops?.length, 2);
  assert.equal(matmulSummary.matmulSummary?.deviceGflops?.[0].gflops, Number((expectedGflops / 2).toFixed(2)));
});

test('computeBenchmarkMetrics reports speedup and parallel efficiency cleanly', () => {
  const m = computeBenchmarkMetrics(4000, 1600, 2);
  assert.equal(m.speedup, 2.5);
  assert.equal(m.parallelEfficiency, 1.25);

  const soloOnly = computeBenchmarkMetrics(2000, null, 1);
  assert.equal(soloOnly.speedup, null);
  assert.equal(soloOnly.parallelEfficiency, null);
});

test('updateThroughputScore smooths latency and rejects NaN inputs', () => {
  const fast = updateThroughputScore(1.0, 40, 1);
  assert.ok(fast > 1.5);
  const smoothed = updateThroughputScore(fast, 120, 5);
  assert.ok(smoothed < fast && smoothed > 1.0);
  assert.equal(Number.isFinite(updateThroughputScore(NaN, NaN, 2)), true);
});

test('chunk timeout and retry helpers enforce bounds', () => {
  assert.equal(computeChunkTimeoutMs(100), 30_000);
  assert.equal(computeChunkTimeoutMs(15_000), 60_000);
  assert.equal(shouldRetryChunk(1, 3), true);
  assert.equal(shouldRetryChunk(2, 3), true);
  assert.equal(shouldRetryChunk(3, 3), false);
});
