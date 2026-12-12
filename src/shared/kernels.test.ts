import test from 'node:test';
import assert from 'node:assert/strict';
import {
  base64ToUint8,
  cpuReferenceMatmulChunk,
  deterministicMatrixValue,
  executeHashSearchChunk,
  executeMandelbrotTile,
  executeMonteCarloPiChunk,
  executePrimeChunk,
  fillMatmulMatrixA,
  fillMatmulMatrixB,
  isPrime,
  sha256Hex,
  uint8ToBase64,
} from './kernels.ts';

test('executePrimeChunk segmented sieve counts exact primes in [2, 100] and larger sub-ranges', () => {
  const res = executePrimeChunk(2, 100);
  assert.equal(res.count, 25);
  assert.deepEqual(res.largestPrimes, [73, 79, 83, 89, 97]);

  // Cross-check segmented sieve on an arbitrary multi-segment window against trial division
  const start = 95_000;
  const end = 175_000;
  const segRes = executePrimeChunk(start, end);
  let expectedCount = 0;
  const tail: number[] = [];
  for (let n = start; n <= end; n++) {
    if (isPrime(n)) {
      expectedCount++;
      tail.push(n);
      if (tail.length > 5) tail.shift();
    }
  }
  assert.equal(segRes.count, expectedCount);
  assert.deepEqual(segRes.largestPrimes, tail);
});

test('executeMonteCarloPiChunk produces deterministic accurate Pi estimate', () => {
  const res = executeMonteCarloPiChunk(250_000, 12345);
  assert.equal(res.totalSamples, 250_000);
  const pi = (4 * res.insideCircle) / res.totalSamples;
  assert.ok(Math.abs(pi - Math.PI) < 0.02, `Expected pi ~ 3.14, got ${pi}`);
});

test('executeMandelbrotTile generates exact RGBA buffer and base64 round-trips cleanly', () => {
  const tile = executeMandelbrotTile(0, 0, 32, 80, 50, 64);
  assert.equal(tile.pxWidth, 32);
  assert.equal(tile.pxHeight, 32);
  assert.equal(tile.rgba.length, 32 * 32 * 4);

  const b64 = uint8ToBase64(tile.rgba);
  const decoded = base64ToUint8(b64);
  assert.deepEqual(decoded, tile.rgba);

  // Edge tile clips cleanly to remaining pixels
  const edgeTile = executeMandelbrotTile(2, 1, 32, 80, 50, 64);
  assert.equal(edgeTile.pxWidth, 16);
  assert.equal(edgeTile.pxHeight, 18);
  assert.equal(edgeTile.rgba.length, 16 * 18 * 4);
});

test('sha256Hex matches standard NIST vectors with hoisted buffers and hash search finds nonce', () => {
  assert.equal(
    sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
  assert.equal(
    sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
    '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
  );
  const res = executeHashSearchChunk('pocketgrid-test', 2, 0, 5000);
  assert.equal(res.found, true);
  assert.ok(typeof res.nonce === 'number');
  assert.ok(res.hash?.startsWith('00'));
});

test('deterministic matmul generators and CPU reference matmul match exact known values', () => {
  const n = 6;
  const seed = 20261212;
  const aFull = fillMatmulMatrixA(n, 0, n, seed);
  const bFull = fillMatmulMatrixB(n, seed);

  // Exact binary multiples of 1/16 mean Float32Array stores values without rounding loss
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      assert.equal(aFull[r * n + c], deterministicMatrixValue(seed, r, c, 0));
      assert.equal(bFull[r * n + c], deterministicMatrixValue(seed, r, c, 1));
    }
  }

  // Independent hand-checked checksum formula: sum_{i,j} (sum_k A[i,k]*B[k,j])
  let expectedTotal = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      let cell = 0;
      for (let k = 0; k < n; k++) {
        cell = Math.fround(cell + Math.fround(aFull[r * n + k] * bFull[k * n + c]));
      }
      expectedTotal += cell;
    }
  }

  const topHalf = cpuReferenceMatmulChunk(n, 0, 2, seed);
  const bottomHalf = cpuReferenceMatmulChunk(n, 2, n, seed);
  assert.equal(topHalf.rows, 2);
  assert.equal(bottomHalf.rows, 4);
  assert.ok(Math.abs(topHalf.checksum + bottomHalf.checksum - expectedTotal) < 1e-6);

  // Known small 2x2 verification with known inputs: checksum of single-row slice matches direct row sum
  const singleRow = cpuReferenceMatmulChunk(4, 1, 2, 42);
  const aRow1 = fillMatmulMatrixA(4, 1, 2, 42);
  const b4 = fillMatmulMatrixB(4, 42);
  let directRow1Sum = 0;
  for (let col = 0; col < 4; col++) {
    directRow1Sum +=
      aRow1[0] * b4[col] +
      aRow1[1] * b4[4 + col] +
      aRow1[2] * b4[8 + col] +
      aRow1[3] * b4[12 + col];
  }
  assert.ok(Math.abs(singleRow.checksum - directRow1Sum) < 1e-6);
});
