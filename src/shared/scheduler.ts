import type {
  ClusterNode,
  JobResultSummary,
  ProgramKind,
  WorkChunk,
} from './types';

export function isNodeEligibleForWork(node: ClusterNode): boolean {
  if (node.activeThreads <= 0) return false;
  if (node.powerMode === 'paused') return false;
  if (node.powerMode === 'charging-only') {
    return node.isCharging === true;
  }
  return true;
}

export function maxConcurrentForNode(node: ClusterNode): number {
  if (!isNodeEligibleForWork(node)) return 0;
  return Math.max(1, Math.min(16, Math.floor(node.activeThreads)));
}

export function computeNodeWeight(node: ClusterNode): number {
  const threads = Math.max(1, Math.min(16, node.activeThreads));
  const speedMultiplier = Math.max(0.4, Math.min(4.0, node.throughputScore || 1.0));
  return Number((threads * speedMultiplier).toFixed(3));
}

export function selectBestNodeForChunk(
  nodes: ClusterNode[],
  inFlightByNode: Record<string, number>,
): ClusterNode | null {
  let bestNode: ClusterNode | null = null;
  let bestLoadRatio = Infinity;

  for (const node of nodes) {
    const cap = maxConcurrentForNode(node);
    if (cap <= 0) continue;

    const inFlight = inFlightByNode[node.id] ?? 0;
    if (inFlight >= cap) continue;

    const weight = computeNodeWeight(node);
    // Slight preference for idle or higher-capacity nodes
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
): number {
  const clampedMs = Math.max(5, Math.min(60_000, durationMs));
  // Reference baseline: 120ms per chunk => 1.0x
  const instantScore = Math.max(0.4, Math.min(4.0, 120 / clampedMs));
  if (completedChunks <= 1) {
    return Number(instantScore.toFixed(2));
  }
  // Exponential moving average
  const next = currentScore * 0.75 + instantScore * 0.25;
  return Number(next.toFixed(2));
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
    const width = Math.max(160, Math.min(1920, Number(params.width) || 960));
    const height = Math.max(120, Math.min(1280, Number(params.height) || 640));
    const tileSize = Math.max(32, Math.min(256, Number(params.tileSize) || 64));
    const maxIter = Math.max(32, Math.min(4096, Number(params.maxIter) || 384));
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
        });
      }
    }
    return {
      chunks,
      mandelbrotMeta: { width, height, tileSize, cols, rows },
    };
  }

  if (kind === 'prime-sieve') {
    const start = Math.max(2, Math.floor(Number(params.rangeStart) || 2));
    const end = Math.max(start + 100, Math.floor(Number(params.rangeEnd) || 1_500_000));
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
      });
      cursor = chunkEnd + 1;
    }
    for (const c of chunks) c.totalChunks = chunks.length;
    return { chunks };
  }

  if (kind === 'monte-carlo-pi') {
    const totalSamples = Math.max(10_000, Math.floor(Number(params.totalSamples) || 24_000_000));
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
          seed: 10_4729 + i * 7919,
        },
      });
    }
    return { chunks };
  }

  if (kind === 'hash-search') {
    const prefixText = String(params.prefixText || 'pocketgrid-block-01');
    const zeroCount = Math.max(1, Math.min(6, Math.floor(Number(params.zeroCount) || 4)));
    const maxNonces = Math.max(1000, Math.floor(Number(params.maxNonces) || 400_000));
    const totalChunks = Math.max(1, Math.min(120, Math.floor(Number(params.chunks) || 24)));
    const step = Math.ceil(maxNonces / totalChunks);
    const chunks: WorkChunk[] = [];

    for (let i = 0; i < totalChunks; i++) {
      const nonceStart = i * step;
      const nonceEnd = Math.min(maxNonces - 1, nonceStart + step - 1);
      if (nonceStart <= nonceEnd) {
        chunks.push({
          jobId,
          chunkIndex: i,
          totalChunks: 0,
          kind,
          payload: { prefixText, zeroCount, nonceStart, nonceEnd },
        });
      }
    }
    for (const c of chunks) c.totalChunks = chunks.length;
    return { chunks };
  }

  // custom-js
  const totalChunks = Math.max(1, Math.min(128, Math.floor(Number(params.chunks) || 16)));
  const chunks: WorkChunk[] = [];
  for (let i = 0; i < totalChunks; i++) {
    chunks.push({
      jobId,
      chunkIndex: i,
      totalChunks,
      kind: 'custom-js',
      payload: { ...params },
      customCode,
    });
  }
  return { chunks };
}

export function aggregateJobResult(
  kind: ProgramKind,
  params: Record<string, number | string>,
  results: Array<{ chunkIndex: number; data: unknown; durationMs: number }>,
): JobResultSummary {
  if (kind === 'prime-sieve') {
    let totalPrimes = 0;
    const tailPrimes: number[] = [];
    for (const r of results) {
      const d = r.data as { count?: number; largestPrimes?: number[] } | undefined;
      if (d) {
        totalPrimes += d.count ?? 0;
        if (Array.isArray(d.largestPrimes)) {
          tailPrimes.push(...d.largestPrimes);
        }
      }
    }
    tailPrimes.sort((a, b) => b - a);
    const primeSample = tailPrimes.slice(0, 5);
    return {
      headline: `${totalPrimes.toLocaleString()} primes discovered`,
      details: [
        { label: 'Range Evaluated', value: `${Number(params.rangeStart ?? 2).toLocaleString()} – ${Number(params.rangeEnd ?? 0).toLocaleString()}` },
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
        inside += d.insideCircle ?? 0;
        total += d.totalSamples ?? 0;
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
    const totalComputeMs = results.reduce((acc, r) => acc + r.durationMs, 0);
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
        totalChecked += d.checked ?? 0;
        if (d.found && d.nonce !== undefined && d.hash && (!match || d.nonce < match.nonce)) {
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

  // custom-js aggregation: sum numeric fields or collect outputs
  const numericSums: Record<string, number> = {};
  const rawOutputs: unknown[] = [];
  for (const r of results.sort((a, b) => a.chunkIndex - b.chunkIndex)) {
    rawOutputs.push(r.data);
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
    customOutput: sumEntries.length > 0 ? numericSums : rawOutputs.slice(0, 12),
  };
}
