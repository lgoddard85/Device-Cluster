import type {
  ClusterNode,
  JobResultSummary,
  ProgramKind,
  WorkChunk,
} from './types.ts';

export const MAX_CHUNK_ATTEMPTS = 3;

export function isNodeEligibleForWork(node: ClusterNode, programKind?: ProgramKind): boolean {
  if (node.activeThreads <= 0) return false;
  if (node.powerMode === 'paused') return false;
  if (node.powerMode === 'charging-only' && node.isCharging !== true) {
    return false;
  }
  if (programKind === 'custom-js' && !node.acceptsCustomCode) {
    return false;
  }
  if (programKind === 'webgpu-matmul' && !node.gpuAvailable) {
    return false;
  }
  return true;
}

export function maxConcurrentForNode(
  node: ClusterNode,
  opts?: { programKind?: ProgramKind; remainingPending?: number; totalChunks?: number; eligibleNodeCount?: number },
): number {
  if (!isNodeEligibleForWork(node, opts?.programKind)) return 0;
  const threads = Math.max(1, Math.min(16, Math.floor(node.activeThreads)));
  if (
    opts &&
    typeof opts.remainingPending === 'number' &&
    typeof opts.totalChunks === 'number' &&
    (opts.eligibleNodeCount ?? 1) > 1 &&
    opts.totalChunks >= 12 &&
    opts.remainingPending <= Math.max(4, Math.ceil(opts.totalChunks * 0.2))
  ) {
    return Math.min(threads, 2);
  }
  return threads;
}

export function computeNodeWeight(node: ClusterNode): number {
  const threads = Math.max(1, Math.min(16, node.activeThreads));
  const rawScore = Number.isFinite(node.throughputScore) ? node.throughputScore : 1.0;
  const speedMultiplier = Math.max(0.4, Math.min(4.0, rawScore || 1.0));
  return Number((threads * speedMultiplier).toFixed(3));
}

export function selectBestNodeForChunk(
  nodes: ClusterNode[],
  inFlightByNode: Record<string, number>,
  opts?: {
    programKind?: ProgramKind;
    remainingPending?: number;
    totalChunks?: number;
    targetNodeIds?: string[];
  },
): ClusterNode | null {
  const targetSet =
    opts?.targetNodeIds && opts.targetNodeIds.length > 0 ? new Set(opts.targetNodeIds) : null;
  const candidateNodes = targetSet ? nodes.filter((n) => targetSet.has(n.id)) : nodes;

  const eligibleCount = opts?.programKind
    ? candidateNodes.filter((n) => isNodeEligibleForWork(n, opts.programKind)).length
    : candidateNodes.filter((n) => isNodeEligibleForWork(n)).length;

  let bestNode: ClusterNode | null = null;
  let bestLoadRatio = Infinity;

  for (const node of candidateNodes) {
    const cap = maxConcurrentForNode(node, {
      programKind: opts?.programKind,
      remainingPending: opts?.remainingPending,
      totalChunks: opts?.totalChunks,
      eligibleNodeCount: eligibleCount,
    });
    if (cap <= 0) continue;

    const inFlight = inFlightByNode[node.id] ?? 0;
    if (inFlight >= cap) continue;

    const weight = computeNodeWeight(node);
    const loadRatio = (inFlight + 0.1) / weight;

    if (loadRatio < bestLoadRatio) {
      bestLoadRatio = loadRatio;
      bestNode = node;
    }
  }

  return bestNode;
}

export function updateThroughputScore(
  currentScore: number,
  durationMs: number,
  completedChunks: number,
  workFactor = 1.0,
): number {
  const safeCurrent = Number.isFinite(currentScore) && currentScore > 0 ? currentScore : 1.0;
  const safeDuration = Number.isFinite(durationMs) ? Math.max(1, Math.min(600_000, durationMs)) : 120;
  const safeWork = Number.isFinite(workFactor) ? Math.max(0.1, Math.min(10.0, workFactor)) : 1.0;
  const normalizedMs = Math.max(5, Math.min(60_000, safeDuration / safeWork));
  // Reference baseline: 120ms normalized chunk => 1.0x
  const instantScore = Math.max(0.4, Math.min(4.0, 120 / normalizedMs));
  if (completedChunks <= 1) {
    return Number(instantScore.toFixed(2));
  }
  const next = safeCurrent * 0.75 + instantScore * 0.25;
  return Number(next.toFixed(2));
}

export function computeChunkTimeoutMs(avgChunkMs: number): number {
  const safeAvg = Number.isFinite(avgChunkMs) && avgChunkMs > 0 ? avgChunkMs : 120;
  return Math.max(30_000, Math.round(4 * safeAvg));
}

export function shouldRetryChunk(attempts: number, maxAttempts = MAX_CHUNK_ATTEMPTS): boolean {
  return attempts < maxAttempts;
}

function hashSeed(index: number): number {
  let x = (index + 1) ^ 0x9e3779b9;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return (x ^ (x >>> 16)) >>> 0 || 104729;
}

export function computeChunkWorkFactor(chunk: WorkChunk): number {
  if (chunk.kind === 'mandelbrot-tiles') {
    const tileSize = Math.max(32, Number(chunk.payload.tileSize) || 64);
    const maxIter = Math.max(32, Number(chunk.payload.maxIter) || 384);
    return Math.max(0.25, Math.min(8, (tileSize * tileSize * maxIter) / (64 * 64 * 384)));
  }
  if (chunk.kind === 'prime-sieve') {
    const span = Math.max(1, Number(chunk.payload.end) - Number(chunk.payload.start) + 1);
    return Math.max(0.25, Math.min(8, span / 50_000));
  }
  if (chunk.kind === 'monte-carlo-pi') {
    const samples = Math.max(1, Number(chunk.payload.samples) || 750_000);
    return Math.max(0.25, Math.min(8, samples / 750_000));
  }
  if (chunk.kind === 'hash-search') {
    const span = Math.max(1, Number(chunk.payload.nonceEnd) - Number(chunk.payload.nonceStart) + 1);
    return Math.max(0.25, Math.min(8, span / 20_000));
  }
  if (chunk.kind === 'webgpu-matmul') {
    const n = Math.max(16, Number(chunk.payload.N) || 512);
    const rows = Math.max(1, Number(chunk.payload.rowEnd) - Number(chunk.payload.rowStart));
    return Math.max(0.25, Math.min(8, (rows * n * n) / (32 * 512 * 512)));
  }
  return 1.0;
}

export function createChunksForJob(
  jobId: string,
  kind: ProgramKind,
  params: Record<string, number | string>,
  customCode?: string,
): {
  chunks: WorkChunk[];
  mandelbrotMeta?: {
    width: number;
    height: number;
    tileSize: number;
    cols: number;
    rows: number;
  };
} {
  if (kind === 'mandelbrot-tiles') {
    const width = Math.max(160, Math.min(1920, Math.floor(Number(params.width) || 960)));
    const height = Math.max(120, Math.min(1280, Math.floor(Number(params.height) || 640)));
    const tileSize = Math.max(32, Math.min(256, Math.floor(Number(params.tileSize) || 64)));
    const maxIter = Math.max(32, Math.min(4096, Math.floor(Number(params.maxIter) || 384)));
    const cols = Math.ceil(width / tileSize);
    const rows = Math.ceil(height / tileSize);
    const totalChunks = cols * rows;
    const chunks: WorkChunk[] = [];

    let idx = 0;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        chunks.push({
          jobId,
          chunkIndex: idx++,
          totalChunks,
          kind,
          payload: {
            tileCol: col,
            tileRow: row,
            tileSize,
            width,
            height,
            maxIter,
          },
          attempt: 0,
        });
      }
    }
    return {
      chunks,
      mandelbrotMeta: { width, height, tileSize, cols, rows },
    };
  }

  if (kind === 'prime-sieve') {
    const start = Math.max(2, Math.min(14_999_900, Math.floor(Number(params.rangeStart) || 2)));
    const rawEnd = Math.floor(Number(params.rangeEnd) || 1_500_000);
    const end = Math.max(start + 100, Math.min(15_000_000, rawEnd));
    const requestedChunks = Math.max(1, Math.min(240, Math.floor(Number(params.chunks) || 32)));
    const span = end - start + 1;
    const step = Math.ceil(span / requestedChunks);
    const chunks: WorkChunk[] = [];

    let cursor = start;
    let index = 0;
    while (cursor <= end) {
      const chunkEnd = Math.min(end, cursor + step - 1);
      chunks.push({
        jobId,
        chunkIndex: index++,
        totalChunks: 0,
        kind,
        payload: { start: cursor, end: chunkEnd },
        attempt: 0,
      });
      cursor = chunkEnd + 1;
    }
    for (const c of chunks) c.totalChunks = chunks.length;
    return { chunks };
  }

  if (kind === 'monte-carlo-pi') {
    const totalSamples = Math.max(
      10_000,
      Math.min(100_000_000, Math.floor(Number(params.totalSamples) || 24_000_000)),
    );
    const totalChunks = Math.max(1, Math.min(240, Math.floor(Number(params.chunks) || 32)));
    const baseSamples = Math.floor(totalSamples / totalChunks);
    const remainder = totalSamples % totalChunks;
    const chunks: WorkChunk[] = [];

    for (let i = 0; i < totalChunks; i++) {
      chunks.push({
        jobId,
        chunkIndex: i,
        totalChunks,
        kind,
        payload: {
          samples: baseSamples + (i < remainder ? 1 : 0),
          seed: hashSeed(i),
        },
        attempt: 0,
      });
    }
    return { chunks };
  }

  if (kind === 'hash-search') {
    const prefixText = String(params.prefixText || 'pocketgrid-block-01').slice(0, 128);
    const zeroCount = Math.max(1, Math.min(6, Math.floor(Number(params.zeroCount) || 4)));
    const maxNonces = Math.max(1000, Math.min(2_000_000, Math.floor(Number(params.maxNonces) || 400_000)));
    const requestedChunks = Math.max(1, Math.min(120, Math.floor(Number(params.chunks) || 24)));
    const actualChunks = Math.min(requestedChunks, maxNonces);
    const baseCount = Math.floor(maxNonces / actualChunks);
    const remainder = maxNonces % actualChunks;
    const chunks: WorkChunk[] = [];

    let cursor = 0;
    for (let i = 0; i < actualChunks; i++) {
      const count = baseCount + (i < remainder ? 1 : 0);
      const nonceStart = cursor;
      const nonceEnd = cursor + count - 1;
      cursor += count;
      chunks.push({
        jobId,
        chunkIndex: i,
        totalChunks: actualChunks,
        kind,
        payload: { prefixText, zeroCount, nonceStart, nonceEnd },
        attempt: 0,
      });
    }
    return { chunks };
  }

  if (kind === 'webgpu-matmul') {
    const matrixSize = Math.max(16, Math.min(2048, Math.floor(Number(params.N) || 512)));
    const seed = Number.isFinite(Number(params.seed))
      ? (Math.floor(Number(params.seed)) >>> 0) || 20261212
      : 20261212;
    const requestedRowBlock = Math.floor(Number(params.rowBlockSize) || 0);
    const chunks: WorkChunk[] = [];

    if (requestedRowBlock > 0) {
      const blockSize = Math.max(1, Math.min(matrixSize, requestedRowBlock));
      let rowStart = 0;
      let idx = 0;
      while (rowStart < matrixSize) {
        const rowEnd = Math.min(matrixSize, rowStart + blockSize);
        chunks.push({
          jobId,
          chunkIndex: idx++,
          totalChunks: 0,
          kind,
          payload: { N: matrixSize, rowStart, rowEnd, seed },
          attempt: 0,
        });
        rowStart = rowEnd;
      }
      for (const c of chunks) c.totalChunks = chunks.length;
      return { chunks };
    }

    const requestedChunks = Math.max(1, Math.min(64, Math.floor(Number(params.chunks) || 16)));
    const actualChunks = Math.min(requestedChunks, matrixSize);
    const baseRows = Math.floor(matrixSize / actualChunks);
    const remainder = matrixSize % actualChunks;
    let cursor = 0;
    for (let i = 0; i < actualChunks; i++) {
      const rows = baseRows + (i < remainder ? 1 : 0);
      const rowStart = cursor;
      const rowEnd = cursor + rows;
      cursor = rowEnd;
      chunks.push({
        jobId,
        chunkIndex: i,
        totalChunks: actualChunks,
        kind,
        payload: { N: matrixSize, rowStart, rowEnd, seed },
        attempt: 0,
      });
    }
    return { chunks };
  }

  // custom-js
  const totalChunks = Math.max(1, Math.min(128, Math.floor(Number(params.chunks) || 16)));
  const safeCustomCode = typeof customCode === 'string' ? customCode.slice(0, 65_536) : '';
  const chunks: WorkChunk[] = [];
  for (let i = 0; i < totalChunks; i++) {
    chunks.push({
      jobId,
      chunkIndex: i,
      totalChunks,
      kind: 'custom-js',
      payload: { ...params },
      customCode: safeCustomCode,
      attempt: 0,
    });
  }
  return { chunks };
}

export function aggregateJobResult(
  kind: ProgramKind,
  params: Record<string, number | string>,
  results: Array<{ chunkIndex: number; data: unknown; durationMs: number; nodeId?: string; nodeName?: string }>,
  opts?: { wallMs?: number },
): JobResultSummary {
  if (kind === 'prime-sieve') {
    let totalPrimes = 0;
    const tailPrimes: number[] = [];
    for (const r of results) {
      const d = r.data as { count?: number; largestPrimes?: number[] } | undefined;
      if (d) {
        totalPrimes += Number.isFinite(d.count) ? Number(d.count) : 0;
        if (Array.isArray(d.largestPrimes)) {
          for (const p of d.largestPrimes) {
            if (typeof p === 'number' && Number.isFinite(p)) tailPrimes.push(p);
          }
        }
      }
    }
    tailPrimes.sort((a, b) => b - a);
    const primeSample = tailPrimes.slice(0, 5);
    return {
      headline: `${totalPrimes.toLocaleString()} primes discovered`,
      details: [
        {
          label: 'Range Evaluated',
          value: `${Number(params.rangeStart ?? 2).toLocaleString()} – ${Number(params.rangeEnd ?? 0).toLocaleString()}`,
        },
        { label: 'Largest Prime', value: primeSample[0] ? primeSample[0].toLocaleString() : 'None' },
        { label: 'Chunks Aggregated', value: String(results.length) },
      ],
      primeSample,
    };
  }

  if (kind === 'monte-carlo-pi') {
    let inside = 0;
    let total = 0;
    for (const r of results) {
      const d = r.data as { insideCircle?: number; totalSamples?: number } | undefined;
      if (d) {
        inside += Number.isFinite(d.insideCircle) ? Number(d.insideCircle) : 0;
        total += Number.isFinite(d.totalSamples) ? Number(d.totalSamples) : 0;
      }
    }
    const piEstimate = total > 0 ? (4 * inside) / total : 0;
    const piError = Math.abs(Math.PI - piEstimate);
    return {
      headline: `π ≈ ${piEstimate.toFixed(7)}`,
      details: [
        { label: 'Total Trials', value: total.toLocaleString() },
        { label: 'Inside Quadrant', value: inside.toLocaleString() },
        { label: 'Absolute Error', value: piError.toExponential(3) },
      ],
      piEstimate,
      piError,
    };
  }

  if (kind === 'mandelbrot-tiles') {
    const totalComputeMs = results.reduce((acc, r) => acc + (Number.isFinite(r.durationMs) ? r.durationMs : 0), 0);
    return {
      headline: `${results.length} fractal tiles rendered`,
      details: [
        { label: 'Resolution', value: `${params.width ?? 960} × ${params.height ?? 640} px` },
        { label: 'Max Iterations', value: String(params.maxIter ?? 384) },
        { label: 'Aggregate CPU Time', value: `${(totalComputeMs / 1000).toFixed(2)}s` },
      ],
      mandelbrotCompletedTiles: results.length,
    };
  }

  if (kind === 'hash-search') {
    let totalChecked = 0;
    let match: { nonce: number; hash: string } | undefined;
    for (const r of results) {
      const d = r.data as { found?: boolean; nonce?: number; hash?: string; checked?: number } | undefined;
      if (d) {
        totalChecked += Number.isFinite(d.checked) ? Number(d.checked) : 0;
        if (d.found && typeof d.nonce === 'number' && typeof d.hash === 'string' && (!match || d.nonce < match.nonce)) {
          match = { nonce: d.nonce, hash: d.hash };
        }
      }
    }
    return {
      headline: match ? `Valid nonce found: ${match.nonce.toLocaleString()}` : 'No matching nonce in range',
      details: [
        { label: 'Hashes Evaluated', value: totalChecked.toLocaleString() },
        { label: 'Leading Zeros', value: `${params.zeroCount ?? 4} hex digits` },
        { label: 'Digest', value: match ? `${match.hash.slice(0, 18)}…` : 'None' },
      ],
      hashMatch: match,
    };
  }

  if (kind === 'webgpu-matmul') {
    const matrixSize = Math.max(16, Math.floor(Number(params.N) || 512));
    let totalChecksum = 0;
    let totalDurationMs = 0;
    const perNode = new Map<string, { nodeName: string; rows: number }>();

    for (const r of results) {
      totalDurationMs += Number.isFinite(r.durationMs) ? r.durationMs : 0;
      const d = r.data as { checksum?: number; rows?: number } | undefined;
      if (d) {
        if (typeof d.checksum === 'number' && Number.isFinite(d.checksum)) {
          totalChecksum += d.checksum;
        }
        if (r.nodeId && typeof d.rows === 'number' && Number.isFinite(d.rows)) {
          const prev = perNode.get(r.nodeId) ?? {
            nodeName: r.nodeName ?? r.nodeId,
            rows: 0,
          };
          prev.rows += d.rows;
          perNode.set(r.nodeId, prev);
        }
      }
    }

    const wallMs = opts?.wallMs && opts.wallMs > 0 ? opts.wallMs : Math.max(1, totalDurationMs);
    const wallSeconds = Math.max(0.001, wallMs / 1000);
    const totalFlops = 2 * matrixSize * matrixSize * matrixSize;
    const totalGflops = totalFlops / (wallSeconds * 1e9);

    const deviceGflops = Array.from(perNode.entries()).map(([nodeId, info]) => {
      const devFlops = 2 * info.rows * matrixSize * matrixSize;
      return {
        nodeId,
        nodeName: info.nodeName,
        rows: info.rows,
        gflops: Number((devFlops / (wallSeconds * 1e9)).toFixed(2)),
      };
    });

    return {
      headline: `${totalGflops.toFixed(2)} GFLOPS · ${matrixSize}×${matrixSize}`,
      details: [
        { label: 'Matrix Size', value: `${matrixSize} × ${matrixSize} FP32` },
        { label: 'Output Checksum', value: totalChecksum.toFixed(4) },
        { label: 'Total Throughput', value: `${totalGflops.toFixed(2)} GFLOPS` },
      ],
      matmulSummary: {
        matrixSize,
        checksum: totalChecksum,
        totalGflops: Number(totalGflops.toFixed(2)),
        wallSeconds: Number(wallSeconds.toFixed(3)),
        deviceGflops: deviceGflops.length > 0 ? deviceGflops : undefined,
      },
    };
  }

  // custom-js aggregation: copy before sorting so caller array is never mutated
  const ordered = [...results].sort((a, b) => a.chunkIndex - b.chunkIndex);
  const numericSums: Record<string, number> = {};
  const rawOutputs: unknown[] = [];
  for (const r of ordered) {
    if (rawOutputs.length < 12) rawOutputs.push(r.data);
    if (r.data && typeof r.data === 'object' && !Array.isArray(r.data)) {
      for (const [k, v] of Object.entries(r.data as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isFinite(v)) {
          numericSums[k] = (numericSums[k] ?? 0) + v;
        }
      }
    }
  }
  const sumEntries = Object.entries(numericSums);
  return {
    headline:
      sumEntries.length > 0
        ? `${sumEntries[0][0]} = ${sumEntries[0][1].toFixed(6)}`
        : `${results.length} worker chunks reduced`,
    details:
      sumEntries.length > 0
        ? sumEntries.slice(0, 4).map(([label, val]) => ({
            label,
            value: Number.isInteger(val) ? val.toLocaleString() : val.toFixed(6),
          }))
        : [{ label: 'Chunks Returned', value: String(results.length) }],
    customOutput: sumEntries.length > 0 ? numericSums : rawOutputs,
  };
}
