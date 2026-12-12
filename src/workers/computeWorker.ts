import {
  executeHashSearchChunk,
  executeMandelbrotTile,
  executeMonteCarloPiChunk,
  executePrimeChunk,
  uint8ToBase64,
} from '../shared/kernels.ts';
import type { WorkChunk } from '../shared/types.ts';
import { executeWebGpuMatmulChunk } from './webgpuMatmul.ts';

self.onmessage = async (event: MessageEvent<WorkChunk>) => {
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
      const tile = executeMandelbrotTile(
        Number(chunk.payload.tileCol),
        Number(chunk.payload.tileRow),
        Number(chunk.payload.tileSize),
        Number(chunk.payload.width),
        Number(chunk.payload.height),
        Number(chunk.payload.maxIter),
      );
      data = {
        tileCol: tile.tileCol,
        tileRow: tile.tileRow,
        pxWidth: tile.pxWidth,
        pxHeight: tile.pxHeight,
        rgbaBase64: uint8ToBase64(tile.rgba),
      };
    } else if (chunk.kind === 'hash-search') {
      data = executeHashSearchChunk(
        String(chunk.payload.prefixText),
        Number(chunk.payload.zeroCount),
        Number(chunk.payload.nonceStart),
        Number(chunk.payload.nonceEnd),
      );
    } else if (chunk.kind === 'webgpu-matmul') {
      data = await executeWebGpuMatmulChunk(
        Number(chunk.payload.N),
        Number(chunk.payload.rowStart),
        Number(chunk.payload.rowEnd),
        Number(chunk.payload.seed),
      );
    } else if (chunk.kind === 'custom-js') {
      const code = chunk.customCode || '';
      const runner = new Function(
        'chunkIndex',
        'totalChunks',
        'params',
        `"use strict";\n${code}\nif (typeof mapChunk !== 'function') { throw new Error('Custom program must define function mapChunk(chunkIndex, totalChunks, params)'); }\nreturn mapChunk(chunkIndex, totalChunks, params);`,
      );
      const output = runner(chunk.chunkIndex, chunk.totalChunks, chunk.payload);
      if (
        output !== null &&
        typeof output === 'object' &&
        typeof (output as PromiseLike<unknown>).then === 'function'
      ) {
        throw new Error(
          'mapChunk must return synchronously; async functions and Promises are not supported.',
        );
      }
      data = output;
    } else {
      throw new Error(`Unsupported program kind: ${String(chunk.kind)}`);
    }

    const durationMs = Math.max(1, Math.round(performance.now() - start));
    self.postMessage({
      jobId: chunk.jobId,
      chunkIndex: chunk.chunkIndex,
      assignmentId: chunk.assignmentId,
      durationMs,
      data,
    });
  } catch (err) {
    self.postMessage({
      jobId: chunk.jobId,
      chunkIndex: chunk.chunkIndex,
      assignmentId: chunk.assignmentId,
      error: err instanceof Error ? err.message : 'Worker execution failed',
    });
  }
};
