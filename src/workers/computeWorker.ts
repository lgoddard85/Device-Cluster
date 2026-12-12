import {
  executeHashSearchChunk,
  executeMandelbrotTile,
  executeMonteCarloPiChunk,
  executePrimeChunk,
} from '../shared/kernels';
import type { WorkChunk } from '../shared/types';

self.onmessage = (event: MessageEvent<WorkChunk>) => {
  const chunk = event.data;
  const start = performance.now();

  try {
    let data: unknown;

    if (chunk.kind === 'prime-sieve') {
      data = executePrimeChunk(
        Number(chunk.payload.start),
        Number(chunk.payload.end),
      );
    } else if (chunk.kind === 'monte-carlo-pi') {
      data = executeMonteCarloPiChunk(
        Number(chunk.payload.samples),
        Number(chunk.payload.seed),
      );
    } else if (chunk.kind === 'mandelbrot-tiles') {
      data = executeMandelbrotTile(
        Number(chunk.payload.tileCol),
        Number(chunk.payload.tileRow),
        Number(chunk.payload.tileSize),
        Number(chunk.payload.width),
        Number(chunk.payload.height),
        Number(chunk.payload.maxIter),
      );
    } else if (chunk.kind === 'hash-search') {
      data = executeHashSearchChunk(
        String(chunk.payload.prefixText),
        Number(chunk.payload.zeroCount),
        Number(chunk.payload.nonceStart),
        Number(chunk.payload.nonceEnd),
      );
    } else if (chunk.kind === 'custom-js') {
      const code = chunk.customCode || '';
      const runner = new Function(
        'chunkIndex',
        'totalChunks',
        'params',
        `"use strict";\n${code}\nif (typeof mapChunk !== 'function') { throw new Error('Custom program must define function mapChunk(chunkIndex, totalChunks, params)'); }\nreturn mapChunk(chunkIndex, totalChunks, params);`,
      );
      data = runner(chunk.chunkIndex, chunk.totalChunks, chunk.payload);
    } else {
      throw new Error(`Unsupported program kind: ${String(chunk.kind)}`);
    }

    const durationMs = Math.max(1, Math.round(performance.now() - start));
    self.postMessage({
      jobId: chunk.jobId,
      chunkIndex: chunk.chunkIndex,
      durationMs,
      data,
    });
  } catch (err) {
    self.postMessage({
      jobId: chunk.jobId,
      chunkIndex: chunk.chunkIndex,
      error: err instanceof Error ? err.message : 'Worker execution failed',
    });
  }
};
