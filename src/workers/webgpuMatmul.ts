import { fillMatmulMatrixA, fillMatmulMatrixB } from '../shared/kernels.ts';

interface GpuBufferLike {
  mapAsync(mode: number): Promise<void>;
  getMappedRange(): ArrayBuffer;
  unmap(): void;
  destroy(): void;
}

interface GpuComputePassEncoderLike {
  setPipeline(pipeline: unknown): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  dispatchWorkgroups(x: number, y?: number, z?: number): void;
  end(): void;
}

interface GpuCommandEncoderLike {
  beginComputePass(): GpuComputePassEncoderLike;
  copyBufferToBuffer(
    source: GpuBufferLike,
    sourceOffset: number,
    destination: GpuBufferLike,
    destinationOffset: number,
    size: number,
  ): void;
  finish(): unknown;
}

interface GpuDeviceLike {
  lost: Promise<{ reason?: string; message?: string }>;
  queue: {
    writeBuffer(buffer: GpuBufferLike, bufferOffset: number, data: ArrayBufferView | ArrayBuffer): void;
    submit(commandBuffers: unknown[]): void;
  };
  createShaderModule(descriptor: { code: string }): unknown;
  createComputePipeline(descriptor: {
    layout: 'auto';
    compute: { module: unknown; entryPoint: string };
  }): { getBindGroupLayout(index: number): unknown };
  createBuffer(descriptor: { size: number; usage: number }): GpuBufferLike;
  createBindGroup(descriptor: {
    layout: unknown;
    entries: Array<{ binding: number; resource: { buffer: GpuBufferLike } }>;
  }): unknown;
  createCommandEncoder(): GpuCommandEncoderLike;
}

interface GpuAdapterLike {
  requestDevice(): Promise<GpuDeviceLike>;
}

interface NavigatorGpuLike {
  requestAdapter(options?: { powerPreference?: 'high-performance' | 'low-power' }): Promise<GpuAdapterLike | null>;
}

const GPU_USAGE_MAP_READ = 0x0001;
const GPU_USAGE_COPY_SRC = 0x0004;
const GPU_USAGE_COPY_DST = 0x0008;
const GPU_USAGE_UNIFORM = 0x0040;
const GPU_USAGE_STORAGE = 0x0080;
const GPU_MAP_MODE_READ = 0x0001;

const WGSL_MATMUL_SHADER = /* wgsl */ `
struct Params {
  M: u32,
  N: u32,
  _pad0: u32,
  _pad1: u32,
};

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> A: array<f32>;
@group(0) @binding(2) var<storage, read> B: array<f32>;
@group(0) @binding(3) var<storage, read_write> C: array<f32>;

var<workgroup> tileA: array<f32, 64>;
var<workgroup> tileB: array<f32, 64>;

@compute @workgroup_size(8, 8, 1)
fn main(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let row = gid.y;
  let col = gid.x;
  let N = params.N;
  let M = params.M;
  var acc: f32 = 0.0;

  let numTiles = (N + 7u) / 8u;
  for (var t: u32 = 0u; t < numTiles; t = t + 1u) {
    let aCol = t * 8u + lid.x;
    if (row < M && aCol < N) {
      tileA[lid.y * 8u + lid.x] = A[row * N + aCol];
    } else {
      tileA[lid.y * 8u + lid.x] = 0.0;
    }

    let bRow = t * 8u + lid.y;
    if (bRow < N && col < N) {
      tileB[lid.y * 8u + lid.x] = B[bRow * N + col];
    } else {
      tileB[lid.y * 8u + lid.x] = 0.0;
    }

    workgroupBarrier();

    for (var k: u32 = 0u; k < 8u; k = k + 1u) {
      acc = acc + tileA[lid.y * 8u + k] * tileB[k * 8u + lid.x];
    }

    workgroupBarrier();
  }

  if (row < M && col < N) {
    C[row * N + col] = acc;
  }
}
`;

interface WebGpuWorkerContext {
  device: GpuDeviceLike;
  pipeline: { getBindGroupLayout(index: number): unknown };
  cachedBKey: string | null;
  cachedBBuffer: GpuBufferLike | null;
}

let cachedContextPromise: Promise<WebGpuWorkerContext> | null = null;

function resetWebGpuCache(ctx?: WebGpuWorkerContext) {
  if (ctx?.cachedBBuffer) {
    try {
      ctx.cachedBBuffer.destroy();
    } catch {
      // ignore
    }
    ctx.cachedBBuffer = null;
    ctx.cachedBKey = null;
  }
  cachedContextPromise = null;
}

async function getWebGpuContext(): Promise<WebGpuWorkerContext> {
  if (cachedContextPromise) {
    return cachedContextPromise;
  }

  cachedContextPromise = (async () => {
    const scope = globalThis as unknown as {
      isSecureContext?: boolean;
      navigator?: { gpu?: NavigatorGpuLike };
    };

    if (scope.isSecureContext === false || !scope.navigator?.gpu) {
      throw new Error(
        'WebGPU requires a secure context (HTTPS or localhost) and navigator.gpu support.',
      );
    }

    const adapter = await scope.navigator.gpu.requestAdapter({
      powerPreference: 'high-performance',
    });
    if (!adapter) {
      throw new Error('No WebGPU GPU adapter is available on this device.');
    }

    const device = await adapter.requestDevice();
    const shaderModule = device.createShaderModule({ code: WGSL_MATMUL_SHADER });
    const pipeline = device.createComputePipeline({
      layout: 'auto',
      compute: {
        module: shaderModule,
        entryPoint: 'main',
      },
    });

    const ctx: WebGpuWorkerContext = {
      device,
      pipeline,
      cachedBKey: null,
      cachedBBuffer: null,
    };

    device.lost.then(() => {
      resetWebGpuCache(ctx);
    });

    return ctx;
  })().catch((err) => {
    cachedContextPromise = null;
    throw err;
  });

  return cachedContextPromise;
}

function getOrCreateMatrixBBuffer(
  ctx: WebGpuWorkerContext,
  n: number,
  seed: number,
): GpuBufferLike {
  const key = `${n}:${seed}`;
  if (ctx.cachedBKey === key && ctx.cachedBBuffer) {
    return ctx.cachedBBuffer;
  }
  if (ctx.cachedBBuffer) {
    try {
      ctx.cachedBBuffer.destroy();
    } catch {
      // ignore
    }
    ctx.cachedBBuffer = null;
    ctx.cachedBKey = null;
  }

  const bData = fillMatmulMatrixB(n, seed);
  const bBuffer = ctx.device.createBuffer({
    size: bData.byteLength,
    usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_DST,
  });
  ctx.device.queue.writeBuffer(bBuffer, 0, bData);
  ctx.cachedBKey = key;
  ctx.cachedBBuffer = bBuffer;
  return bBuffer;
}

export async function executeWebGpuMatmulChunk(
  matrixSize: number,
  rowStart: number,
  rowEnd: number,
  seed: number,
): Promise<{ checksum: number; rowStart: number; rowEnd: number; rows: number }> {
  const rows = Math.max(0, rowEnd - rowStart);
  if (rows <= 0) {
    return { checksum: 0, rowStart, rowEnd, rows: 0 };
  }

  const ctx = await getWebGpuContext();
  const { device, pipeline } = ctx;

  const aData = fillMatmulMatrixA(matrixSize, rowStart, rowEnd, seed);
  const bBuffer = getOrCreateMatrixBBuffer(ctx, matrixSize, seed);
  const outputBytes = rows * matrixSize * 4;

  const paramsBuffer = device.createBuffer({
    size: 16,
    usage: GPU_USAGE_UNIFORM | GPU_USAGE_COPY_DST,
  });
  const aBuffer = device.createBuffer({
    size: aData.byteLength,
    usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_DST,
  });
  const cBuffer = device.createBuffer({
    size: outputBytes,
    usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_SRC,
  });
  const stagingBuffer = device.createBuffer({
    size: outputBytes,
    usage: GPU_USAGE_MAP_READ | GPU_USAGE_COPY_DST,
  });

  let mapped = false;
  try {
    device.queue.writeBuffer(paramsBuffer, 0, new Uint32Array([rows, matrixSize, 0, 0]));
    device.queue.writeBuffer(aBuffer, 0, aData);

    const bindGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: paramsBuffer } },
        { binding: 1, resource: { buffer: aBuffer } },
        { binding: 2, resource: { buffer: bBuffer } },
        { binding: 3, resource: { buffer: cBuffer } },
      ],
    });

    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(Math.ceil(matrixSize / 8), Math.ceil(rows / 8), 1);
    pass.end();

    encoder.copyBufferToBuffer(cBuffer, 0, stagingBuffer, 0, outputBytes);
    device.queue.submit([encoder.finish()]);

    await stagingBuffer.mapAsync(GPU_MAP_MODE_READ);
    mapped = true;
    const output = new Float32Array(stagingBuffer.getMappedRange());
    let checksum = 0;
    for (let i = 0; i < output.length; i++) {
      checksum += output[i];
    }

    return { checksum, rowStart, rowEnd, rows };
  } finally {
    if (mapped) {
      try {
        stagingBuffer.unmap();
      } catch {
        // ignore
      }
    }
    for (const buf of [paramsBuffer, aBuffer, cBuffer, stagingBuffer]) {
      try {
        buf.destroy();
      } catch {
        // ignore
      }
    }
  }
}
