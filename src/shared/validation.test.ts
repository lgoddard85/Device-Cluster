import test from 'node:test';
import assert from 'node:assert/strict';
import { validateClientMessage, validateMandelbrotTilePayload } from './validation.ts';
import { uint8ToBase64 } from './kernels.ts';

test('validateClientMessage rejects malformed types and excessive job limits', () => {
  assert.equal(
    validateClientMessage({
      type: 'node:register',
      payload: {
        clusterId: 'HOME-GRID',
        nodeId: 'n1',
        name: 123, // non-string
        platform: 'android',
        cores: 4,
        activeThreads: 2,
        powerMode: 'active',
      },
    }).ok,
    false,
  );

  assert.equal(
    validateClientMessage({
      type: 'job:submit',
      payload: {
        programKind: 'prime-sieve',
        title: 'Big Prime',
        params: { rangeStart: 2, rangeEnd: 100_000_000, chunks: 32 },
      },
    }).ok,
    false,
  );

  assert.equal(
    validateClientMessage({
      type: 'job:submit',
      payload: {
        programKind: 'custom-js',
        title: 'Oversized JS',
        params: { chunks: 4 },
        customCode: 'x'.repeat(70_000),
      },
    }).ok,
    false,
  );

  assert.equal(
    validateClientMessage({
      type: 'chunk:complete',
      payload: {
        jobId: 'job-1',
        chunkIndex: 0,
        durationMs: Number.NaN,
        data: {},
      },
    }).ok,
    false,
  );
});

test('validateMandelbrotTilePayload checks dimensions and base64 RGBA byte length', () => {
  const meta = { width: 128, height: 128, tileSize: 64, cols: 2, rows: 2 };
  const validBytes = new Uint8Array(64 * 64 * 4);
  const okRes = validateMandelbrotTilePayload(
    {
      tileCol: 0,
      tileRow: 0,
      pxWidth: 64,
      pxHeight: 64,
      rgbaBase64: uint8ToBase64(validBytes),
    },
    meta,
  );
  assert.equal(okRes.ok, true);

  const wrongSize = validateMandelbrotTilePayload(
    {
      tileCol: 0,
      tileRow: 0,
      pxWidth: 64,
      pxHeight: 64,
      rgbaBase64: uint8ToBase64(new Uint8Array(10)),
    },
    meta,
  );
  assert.equal(wrongSize.ok, false);

  const outOfBounds = validateMandelbrotTilePayload(
    {
      tileCol: 3,
      tileRow: 0,
      pxWidth: 64,
      pxHeight: 64,
      rgbaBase64: uint8ToBase64(validBytes),
    },
    meta,
  );
  assert.equal(outOfBounds.ok, false);
});

test('validateClientMessage validates webgpu-matmul, gpuAvailable, targetNodeIds, and clientRequestId', () => {
  const regRes = validateClientMessage({
    type: 'node:register',
    payload: {
      clusterId: 'GRID',
      nodeId: 'gpu-node-1',
      name: 'Chromebook',
      platform: 'chromebook',
      cores: 8,
      activeThreads: 4,
      powerMode: 'active',
      gpuAvailable: true,
    },
  });
  assert.equal(regRes.ok, true);
  if (regRes.ok && regRes.msg.type === 'node:register') {
    assert.equal(regRes.msg.payload.gpuAvailable, true);
  }

  const submitOk = validateClientMessage({
    type: 'job:submit',
    payload: {
      programKind: 'webgpu-matmul',
      title: 'Matmul Bench',
      params: { N: 1024, chunks: 16, seed: 20261212 },
      targetNodeIds: ['gpu-node-1'],
      clientRequestId: 'bench-a-123',
    },
  });
  assert.equal(submitOk.ok, true);
  if (submitOk.ok && submitOk.msg.type === 'job:submit') {
    assert.deepEqual(submitOk.msg.payload.targetNodeIds, ['gpu-node-1']);
    assert.equal(submitOk.msg.payload.clientRequestId, 'bench-a-123');
    assert.equal(submitOk.msg.payload.params.N, 1024);
  }

  const badMatrix = validateClientMessage({
    type: 'job:submit',
    payload: {
      programKind: 'webgpu-matmul',
      title: 'Too Large Matmul',
      params: { N: 8192, chunks: 16 },
    },
  });
  assert.equal(badMatrix.ok, false);

  const badTargets = validateClientMessage({
    type: 'job:submit',
    payload: {
      programKind: 'prime-sieve',
      title: 'Bad Targets',
      params: { rangeStart: 2, rangeEnd: 1000, chunks: 4 },
      targetNodeIds: ['bad node id!'],
    },
  });
  assert.equal(badTargets.ok, false);
});
