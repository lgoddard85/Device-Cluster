import test from 'node:test';
import assert from 'node:assert/strict';
import {
  executeHashSearchChunk,
  executeMandelbrotTile,
  executeMonteCarloPiChunk,
  executePrimeChunk,
  sha256Hex,
} from './kernels';

test('executePrimeChunk counts exact primes in [2, 100]', () => {
  const res = executePrimeChunk(2, 100);
  assert.equal(res.count, 25);
  assert.deepEqual(res.largestPrimes, [73, 79, 83, 89, 97]);
});

test('executeMonteCarloPiChunk produces deterministic accurate Pi estimate', () => {
  const res = executeMonteCarloPiChunk(250_000, 12345);
  assert.equal(res.totalSamples, 250_000);
  const pi = (4 * res.insideCircle) / res.totalSamples;
  assert.ok(Math.abs(pi - Math.PI) < 0.02, `Expected pi ~ 3.14, got ${pi}`);
});

test('executeMandelbrotTile generates exact RGBA buffer dimensions', () => {
  const tile = executeMandelbrotTile(0, 0, 32, 80, 50, 64);
  assert.equal(tile.pxWidth, 32);
  assert.equal(tile.pxHeight, 32);
  assert.equal(tile.rgba.length, 32 * 32 * 4);

  // Edge tile clips cleanly to remaining pixels
  const edgeTile = executeMandelbrotTile(2, 1, 32, 80, 50, 64);
  assert.equal(edgeTile.pxWidth, 16);
  assert.equal(edgeTile.pxHeight, 18);
  assert.equal(edgeTile.rgba.length, 16 * 18 * 4);
});

test('sha256Hex matches standard NIST vector and hash search finds matching nonce', () => {
  assert.equal(
    sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
  const res = executeHashSearchChunk('pocketgrid-test', 2, 0, 5000);
  assert.equal(res.found, true);
  assert.ok(typeof res.nonce === 'number');
  assert.ok(res.hash?.startsWith('00'));
});
