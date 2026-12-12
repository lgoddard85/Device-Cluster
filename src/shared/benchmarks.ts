import type { DevicePlatform, ProgramKind } from './types.ts';

export type BenchmarkKernel = Exclude<ProgramKind, 'custom-js'>;
export type BenchmarkSize = 'small' | 'medium' | 'large';

export interface BenchmarkKernelConfig {
  kind: BenchmarkKernel;
  label: string;
  shortLabel: string;
  description: string;
  requiresGpu?: boolean;
  presets: Record<
    BenchmarkSize,
    {
      label: string;
      summary: string;
      params: Record<string, number | string>;
    }
  >;
}

export const BENCHMARK_KERNELS: BenchmarkKernelConfig[] = [
  {
    kind: 'prime-sieve',
    label: 'Distributed Prime Search',
    shortLabel: 'Prime Sieve',
    description: 'Segmented sieve prime counting across integer partitions.',
    presets: {
      small: {
        label: 'Small',
        summary: '2 – 1,000,000 (24 chunks)',
        params: { rangeStart: 2, rangeEnd: 1_000_000, chunks: 24 },
      },
      medium: {
        label: 'Medium',
        summary: '2 – 4,000,000 (32 chunks)',
        params: { rangeStart: 2, rangeEnd: 4_000_000, chunks: 32 },
      },
      large: {
        label: 'Large',
        summary: '2 – 10,000,000 (48 chunks)',
        params: { rangeStart: 2, rangeEnd: 10_000_000, chunks: 48 },
      },
    },
  },
  {
    kind: 'monte-carlo-pi',
    label: 'Monte Carlo Pi Estimator',
    shortLabel: 'Monte Carlo Pi',
    description: 'Stochastic xorshift PRNG sampling reduced into a Pi estimate.',
    presets: {
      small: {
        label: 'Small',
        summary: '12M trials (24 chunks)',
        params: { totalSamples: 12_000_000, chunks: 24 },
      },
      medium: {
        label: 'Medium',
        summary: '36M trials (32 chunks)',
        params: { totalSamples: 36_000_000, chunks: 32 },
      },
      large: {
        label: 'Large',
        summary: '72M trials (48 chunks)',
        params: { totalSamples: 72_000_000, chunks: 48 },
      },
    },
  },
  {
    kind: 'hash-search',
    label: 'SHA-256 Prefix Miner',
    shortLabel: 'SHA-256 Search',
    description: 'Deterministic nonce hashing across fixed search intervals.',
    presets: {
      small: {
        label: 'Small',
        summary: '300k nonces · 4 zeros (24 chunks)',
        params: {
          prefixText: 'pocketgrid-bench-v1',
          zeroCount: 4,
          maxNonces: 300_000,
          chunks: 24,
        },
      },
      medium: {
        label: 'Medium',
        summary: '800k nonces · 4 zeros (32 chunks)',
        params: {
          prefixText: 'pocketgrid-bench-v1',
          zeroCount: 4,
          maxNonces: 800_000,
          chunks: 32,
        },
      },
      large: {
        label: 'Large',
        summary: '1.6M nonces · 5 zeros (48 chunks)',
        params: {
          prefixText: 'pocketgrid-bench-v1',
          zeroCount: 5,
          maxNonces: 1_600_000,
          chunks: 48,
        },
      },
    },
  },
  {
    kind: 'mandelbrot-tiles',
    label: 'Mandelbrot Set Tile Renderer',
    shortLabel: 'Mandelbrot',
    description: 'Parallel 2D complex-plane fractal tile rendering.',
    presets: {
      small: {
        label: 'Small',
        summary: '640 × 480 px · 256 iter (80 tiles)',
        params: { width: 640, height: 480, tileSize: 64, maxIter: 256 },
      },
      medium: {
        label: 'Medium',
        summary: '960 × 640 px · 512 iter (150 tiles)',
        params: { width: 960, height: 640, tileSize: 64, maxIter: 512 },
      },
      large: {
        label: 'Large',
        summary: '1280 × 800 px · 1024 iter (260 tiles)',
        params: { width: 1280, height: 800, tileSize: 64, maxIter: 1024 },
      },
    },
  },
  {
    kind: 'webgpu-matmul',
    label: 'WebGPU Matrix Multiply',
    shortLabel: 'WebGPU Matmul',
    description: 'Deterministic FP32 N×N matrix multiplication via WGSL compute shaders.',
    requiresGpu: true,
    presets: {
      small: {
        label: 'Small',
        summary: '512 × 512 FP32 (16 row blocks)',
        params: { N: 512, chunks: 16, seed: 20261212 },
      },
      medium: {
        label: 'Medium',
        summary: '1024 × 1024 FP32 (16 row blocks)',
        params: { N: 1024, chunks: 16, seed: 20261212 },
      },
      large: {
        label: 'Large',
        summary: '2048 × 2048 FP32 (32 row blocks)',
        params: { N: 2048, chunks: 32, seed: 20261212 },
      },
    },
  },
];

export interface BenchmarkDeviceStat {
  nodeId: string;
  name: string;
  platform: DevicePlatform;
  cores: number;
  chunks: number;
  totalMs: number;
  gpuAvailable?: boolean;
  isLocalPeer?: boolean;
}

export interface SavedBenchmarkRun {
  id: string;
  date: string;
  kernel: BenchmarkKernel;
  size: BenchmarkSize;
  soloMs: number;
  clusterMs: number | null;
  speedup: number | null;
  parallelEfficiency: number | null;
  devices: BenchmarkDeviceStat[];
  headline?: string;
}

export function computeBenchmarkMetrics(
  soloMs: number,
  clusterMs: number | null,
  contributingDevices: number,
): { speedup: number | null; parallelEfficiency: number | null } {
  if (clusterMs === null || clusterMs <= 0 || soloMs <= 0) {
    return { speedup: null, parallelEfficiency: null };
  }
  const speedup = Number((soloMs / clusterMs).toFixed(2));
  const parallelEfficiency =
    contributingDevices > 0 ? Number((speedup / contributingDevices).toFixed(3)) : null;
  return { speedup, parallelEfficiency };
}

export function getBenchmarkPreset(
  kernel: BenchmarkKernel,
  size: BenchmarkSize,
): { label: string; summary: string; params: Record<string, number | string> } {
  const cfg = BENCHMARK_KERNELS.find((k) => k.kind === kernel) ?? BENCHMARK_KERNELS[0];
  return cfg.presets[size];
}
