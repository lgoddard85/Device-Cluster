import type { ComputeProgramPreset } from './types';

export const PROGRAM_PRESETS: ComputeProgramPreset[] = [
  {
    kind: 'mandelbrot-tiles',
    title: 'Mandelbrot Set Tile Renderer',
    subtitle: 'Parallel 2D Fractal Geometry',
    description:
      'Partitions a high-resolution complex plane into pixel tiles and dispatches each tile to connected Android and Chromebook worker threads.',
    fields: [
      { key: 'width', label: 'Canvas Width (px)', type: 'number', min: 320, max: 1600, step: 160, defaultValue: 960 },
      { key: 'height', label: 'Canvas Height (px)', type: 'number', min: 240, max: 1200, step: 120, defaultValue: 640 },
      { key: 'tileSize', label: 'Tile Size (px)', type: 'number', min: 32, max: 160, step: 16, defaultValue: 64 },
      { key: 'maxIter', label: 'Max Iterations', type: 'number', min: 64, max: 2048, step: 64, defaultValue: 384 },
    ],
  },
  {
    kind: 'prime-sieve',
    title: 'Distributed Prime Search',
    subtitle: 'Number Theory Range Partition',
    description:
      'Splits an integer range across every active device in the cluster to count all prime numbers and isolate the highest primes.',
    fields: [
      { key: 'rangeStart', label: 'Range Start', type: 'number', min: 2, max: 10_000_000, step: 1000, defaultValue: 2 },
      { key: 'rangeEnd', label: 'Range End', type: 'number', min: 10_000, max: 15_000_000, step: 100_000, defaultValue: 1_500_000 },
      { key: 'chunks', label: 'Work Units', type: 'number', min: 8, max: 120, step: 4, defaultValue: 32 },
    ],
  },
  {
    kind: 'monte-carlo-pi',
    title: 'Monte Carlo Pi Estimator',
    subtitle: 'Stochastic Parallel Sampling',
    description:
      'Runs deterministic PRNG dart-throw trials across independent devices and reduces hit ratios into a high-precision Pi approximation.',
    fields: [
      { key: 'totalSamples', label: 'Total Samples', type: 'number', min: 1_000_000, max: 100_000_000, step: 5_000_000, defaultValue: 24_000_000 },
      { key: 'chunks', label: 'Work Units', type: 'number', min: 8, max: 120, step: 4, defaultValue: 32 },
    ],
  },
  {
    kind: 'hash-search',
    title: 'SHA-256 Prefix Miner',
    subtitle: 'Cryptographic Nonce Search',
    description:
      'Searches a nonce interval across devices to find a SHA-256 digest starting with the requested number of leading hexadecimal zeros.',
    fields: [
      { key: 'prefixText', label: 'Payload Seed', type: 'text', defaultValue: 'pocketgrid-block-01' },
      { key: 'zeroCount', label: 'Leading Zeros (Hex)', type: 'number', min: 2, max: 5, step: 1, defaultValue: 4 },
      { key: 'maxNonces', label: 'Nonce Search Space', type: 'number', min: 50_000, max: 2_000_000, step: 50_000, defaultValue: 400_000 },
      { key: 'chunks', label: 'Work Units', type: 'number', min: 8, max: 80, step: 4, defaultValue: 24 },
    ],
  },
  {
    kind: 'custom-js',
    title: 'Custom JavaScript Map-Reduce',
    subtitle: 'Sandboxed Worker Kernel',
    description:
      'Write a JavaScript mapChunk(chunkIndex, totalChunks, params) function that runs inside isolated Web Workers on each connected device.',
    fields: [
      { key: 'chunks', label: 'Work Units', type: 'number', min: 4, max: 64, step: 4, defaultValue: 16 },
      { key: 'iterations', label: 'Iterations / Chunk', type: 'number', min: 10_000, max: 2_000_000, step: 50_000, defaultValue: 250_000 },
    ],
  },
];

export const DEFAULT_CUSTOM_JS_CODE = `// Runs in isolated Web Workers across your Chromebook & Android devices.
// Must define mapChunk(chunkIndex, totalChunks, params) returning a JSON-serializable value.
function mapChunk(chunkIndex, totalChunks, params) {
  const iterations = Number(params.iterations) || 250000;
  let sum = 0;
  const offset = chunkIndex * iterations;
  for (let i = 1; i <= iterations; i++) {
    const n = offset + i;
    sum += 1 / (n * n);
  }
  return { partialBaselSum: sum, termsProcessed: iterations };
}`;

export function isPrime(n: number): boolean {
  if (n < 2) return false;
  if (n === 2 || n === 3) return true;
  if (n % 2 === 0 || n % 3 === 0) return false;
  const limit = Math.floor(Math.sqrt(n));
  for (let i = 5; i <= limit; i += 6) {
    if (n % i === 0 || n % (i + 2) === 0) return false;
  }
  return true;
}

export function executePrimeChunk(
  start: number,
  end: number,
): { count: number; largestPrimes: number[] } {
  const safeStart = Math.max(2, Math.floor(start));
  const safeEnd = Math.floor(end);
  let count = 0;
  const largestPrimes: number[] = [];

  for (let n = safeStart; n <= safeEnd; n++) {
    if (isPrime(n)) {
      count++;
      if (largestPrimes.length < 5) {
        largestPrimes.push(n);
      } else {
        largestPrimes.shift();
        largestPrimes.push(n);
      }
    }
  }
  return { count, largestPrimes };
}

export function executeMonteCarloPiChunk(
  samples: number,
  seed: number,
): { insideCircle: number; totalSamples: number } {
  const totalSamples = Math.max(1, Math.floor(samples));
  let state = (seed ^ 0x9e3779b9) >>> 0;
  if (state === 0) state = 0x12345678;

  let insideCircle = 0;
  const invMax = 1 / 4294967296;

  for (let i = 0; i < totalSamples; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    const x = (state >>> 0) * invMax;

    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    const y = (state >>> 0) * invMax;

    if (x * x + y * y <= 1) {
      insideCircle++;
    }
  }

  return { insideCircle, totalSamples };
}

export function executeMandelbrotTile(
  tileCol: number,
  tileRow: number,
  tileSize: number,
  width: number,
  height: number,
  maxIter: number,
  centerX = -0.55,
  centerY = 0.0,
  zoom = 1.0,
): {
  tileCol: number;
  tileRow: number;
  pxWidth: number;
  pxHeight: number;
  rgba: number[];
} {
  const startX = tileCol * tileSize;
  const startY = tileRow * tileSize;
  const pxWidth = Math.min(tileSize, width - startX);
  const pxHeight = Math.min(tileSize, height - startY);
  const rgba: number[] = new Array(pxWidth * pxHeight * 4);

  const scale = 3.2 / (zoom * Math.min(width, height));
  const halfW = width * 0.5;
  const halfH = height * 0.5;

  let idx = 0;
  for (let py = 0; py < pxHeight; py++) {
    const cy = centerY + (startY + py - halfH) * scale;
    for (let px = 0; px < pxWidth; px++) {
      const cx = centerX + (startX + px - halfW) * scale;
      let zx = 0;
      let zy = 0;
      let iter = 0;

      while (zx * zx + zy * zy <= 4 && iter < maxIter) {
        const nextZx = zx * zx - zy * zy + cx;
        zy = 2 * zx * zy + cy;
        zx = nextZx;
        iter++;
      }

      if (iter === maxIter) {
        rgba[idx++] = 15;
        rgba[idx++] = 23;
        rgba[idx++] = 42;
        rgba[idx++] = 255;
      } else {
        const t = iter / maxIter;
        const r = Math.round(24 + 215 * Math.pow(t, 0.55));
        const g = Math.round(48 + 185 * Math.sin(t * Math.PI * 0.85));
        const b = Math.round(115 + 140 * (1 - t * 0.6));
        rgba[idx++] = Math.min(255, r);
        rgba[idx++] = Math.min(255, g);
        rgba[idx++] = Math.min(255, b);
        rgba[idx++] = 255;
      }
    }
  }

  return { tileCol, tileRow, pxWidth, pxHeight, rgba };
}

// Pure deterministic SHA-256 implementation for both Web Workers & Node tests
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256Hex(ascii: string): string {
  const bytes = new TextEncoder().encode(ascii);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((val) => val.toString(16).padStart(8, '0'))
    .join('');
}

export function executeHashSearchChunk(
  prefixText: string,
  zeroCount: number,
  nonceStart: number,
  nonceEnd: number,
): { found: boolean; nonce?: number; hash?: string; checked: number } {
  const targetPrefix = '0'.repeat(Math.max(1, Math.min(6, Math.floor(zeroCount))));
  let checked = 0;
  for (let nonce = nonceStart; nonce <= nonceEnd; nonce++) {
    checked++;
    const hash = sha256Hex(`${prefixText}:${nonce}`);
    if (hash.startsWith(targetPrefix)) {
      return { found: true, nonce, hash, checked };
    }
  }
  return { found: false, checked };
}
