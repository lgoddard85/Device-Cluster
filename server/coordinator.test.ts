import test from 'node:test';
import assert from 'node:assert/strict';
import type http from 'http';
import { WebSocket } from 'ws';
import { ClusterCoordinator, type CoordinatorSocket } from './coordinator.ts';
import type { ServerWsMessage } from '../src/shared/types.ts';

class MockSocket implements CoordinatorSocket {
  public readyState: number = WebSocket.OPEN;
  public messages: ServerWsMessage[] = [];
  public closedCode?: number;

  send(data: string) {
    this.messages.push(JSON.parse(data) as ServerWsMessage);
  }

  close(code?: number) {
    this.closedCode = code;
    this.readyState = WebSocket.CLOSED;
  }
}

function fakeReq(remoteAddress = '127.0.0.1'): http.IncomingMessage {
  return {
    headers: {},
    socket: { remoteAddress },
  } as unknown as http.IncomingMessage;
}

test('ClusterCoordinator enforces token auth and custom-code opt-in', async () => {
  const coord = new ClusterCoordinator({ token: 'secret-token-123', isEnvToken: true });

  // Bad token is rejected
  const badWs = new MockSocket();
  const badCtx = coord.createConnection(badWs, fakeReq());
  await coord.handleRawMessage(
    badCtx.connId,
    JSON.stringify({
      type: 'node:register',
      payload: {
        token: 'wrong',
        clusterId: 'GRID',
        nodeId: 'bad-node',
        name: 'Intruder',
        platform: 'desktop',
        cores: 4,
        activeThreads: 2,
        memoryGb: 8,
        batteryLevel: null,
        isCharging: null,
        wakeLockActive: false,
        powerMode: 'active',
      },
    }),
  );
  assert.equal(badWs.closedCode, 4001);
  assert.equal(badWs.messages[0]?.type, 'error');

  // Valid node without custom-js opt-in does not receive custom-js chunks until opted in
  const goodWs = new MockSocket();
  const goodCtx = coord.createConnection(goodWs, fakeReq());
  await coord.handleRawMessage(
    goodCtx.connId,
    JSON.stringify({
      type: 'node:register',
      payload: {
        token: 'secret-token-123',
        clusterId: 'GRID',
        nodeId: 'worker-1',
        name: 'Chromebook',
        platform: 'chromebook',
        cores: 4,
        activeThreads: 2,
        memoryGb: 8,
        batteryLevel: null,
        isCharging: null,
        wakeLockActive: false,
        powerMode: 'active',
        acceptsCustomCode: false,
      },
    }),
  );

  await coord.handleRawMessage(
    goodCtx.connId,
    JSON.stringify({
      type: 'job:submit',
      payload: {
        programKind: 'custom-js',
        title: 'Custom Test',
        params: { chunks: 2, iterations: 10 },
        customCode: 'function mapChunk() { return { ok: 1 }; }',
      },
    }),
  );

  assert.equal(
    goodWs.messages.some((m) => m.type === 'chunk:assign'),
    false,
  );
  const room = coord.clusters.get('GRID')!;
  const job = Array.from(room.jobs.values())[0].job;
  assert.equal(job.status, 'queued');
  assert.ok(job.waitingReason);

  // Opting in immediately dispatches custom-js chunks
  await coord.handleRawMessage(
    goodCtx.connId,
    JSON.stringify({ type: 'node:update', payload: { acceptsCustomCode: true } }),
  );
  assert.equal(
    goodWs.messages.some((m) => m.type === 'chunk:assign'),
    true,
  );
});

test('ClusterCoordinator enforces assignee, assignmentId, retries, timeout sweep, and duplicate nodeId safety', async () => {
  let fakeNow = 1_000_000;
  const coord = new ClusterCoordinator({
    token: 'tok-1',
    isEnvToken: true,
    now: () => fakeNow,
  });

  const ws1 = new MockSocket();
  const ctx1 = coord.createConnection(ws1, fakeReq());
  await coord.handleRawMessage(
    ctx1.connId,
    JSON.stringify({
      type: 'node:register',
      payload: {
        token: 'tok-1',
        clusterId: 'ROOM-A',
        nodeId: 'node-a',
        name: 'Device A',
        platform: 'chromebook',
        cores: 4,
        activeThreads: 1,
        memoryGb: 8,
        batteryLevel: null,
        isCharging: null,
        wakeLockActive: false,
        powerMode: 'active',
      },
    }),
  );

  const ws2 = new MockSocket();
  const ctx2 = coord.createConnection(ws2, fakeReq());
  await coord.handleRawMessage(
    ctx2.connId,
    JSON.stringify({
      type: 'node:register',
      payload: {
        token: 'tok-1',
        clusterId: 'ROOM-A',
        nodeId: 'node-b',
        name: 'Device B',
        platform: 'android',
        cores: 4,
        activeThreads: 1,
        memoryGb: 4,
        batteryLevel: 0.9,
        isCharging: true,
        wakeLockActive: true,
        powerMode: 'active',
      },
    }),
  );

  // Submit a 2-chunk prime job
  await coord.handleRawMessage(
    ctx1.connId,
    JSON.stringify({
      type: 'job:submit',
      payload: {
        programKind: 'prime-sieve',
        title: 'Primes',
        params: { rangeStart: 2, rangeEnd: 200, chunks: 2 },
      },
    }),
  );

  const assign1 = ws1.messages.find((m) => m.type === 'chunk:assign');
  assert.ok(assign1 && assign1.type === 'chunk:assign');
  const assignedChunk1 = assign1.payload;
  assert.ok(assignedChunk1.assignmentId);

  // Wrong node attempting to complete node-a's chunk is ignored
  await coord.handleRawMessage(
    ctx2.connId,
    JSON.stringify({
      type: 'chunk:complete',
      payload: {
        jobId: assignedChunk1.jobId,
        chunkIndex: assignedChunk1.chunkIndex,
        assignmentId: assignedChunk1.assignmentId,
        durationMs: 10,
        data: { count: 999, largestPrimes: [999] },
      },
    }),
  );
  const room = coord.clusters.get('ROOM-A')!;
  const jobEntry = room.jobs.get(assignedChunk1.jobId)!;
  assert.equal(jobEntry.job.completedChunks, 0);

  // Wrong assignmentId from the right node is ignored
  await coord.handleRawMessage(
    ctx1.connId,
    JSON.stringify({
      type: 'chunk:complete',
      payload: {
        jobId: assignedChunk1.jobId,
        chunkIndex: assignedChunk1.chunkIndex,
        assignmentId: 'wrong-assignment-id',
        durationMs: 10,
        data: { count: 25, largestPrimes: [97] },
      },
    }),
  );
  assert.equal(jobEntry.job.completedChunks, 0);

  // One chunk:error retries the chunk instead of failing the job
  await coord.handleRawMessage(
    ctx1.connId,
    JSON.stringify({
      type: 'chunk:error',
      payload: {
        jobId: assignedChunk1.jobId,
        chunkIndex: assignedChunk1.chunkIndex,
        assignmentId: assignedChunk1.assignmentId,
        error: 'transient hiccup',
      },
    }),
  );
  assert.equal(jobEntry.job.status, 'running');
  assert.equal(jobEntry.job.retryCount, 1);

  // Advance clock > 30s and sweep timed out chunks
  fakeNow += 35_000;
  const reclaimed = coord.sweepTimedOutChunks();
  assert.ok(reclaimed >= 1);

  // Duplicate nodeId reconnect does not let old closing socket evict the new socket
  const ws1Reconnect = new MockSocket();
  const ctx1New = coord.createConnection(ws1Reconnect, fakeReq());
  await coord.handleRawMessage(
    ctx1New.connId,
    JSON.stringify({
      type: 'node:register',
      payload: {
        token: 'tok-1',
        clusterId: 'ROOM-A',
        nodeId: 'node-a',
        name: 'Device A',
        platform: 'chromebook',
        cores: 4,
        activeThreads: 1,
        memoryGb: 8,
        batteryLevel: null,
        isCharging: null,
        wakeLockActive: false,
        powerMode: 'active',
      },
    }),
  );
  coord.handleDisconnect(ctx1.connId); // stale socket closes
  assert.ok(room.nodes.get('node-a'));
  assert.equal(room.nodes.get('node-a')?.connId, ctx1New.connId);
});

test('ClusterCoordinator enforces targetNodeIds pinning and fails webgpu-matmul when no GPU device exists', async () => {
  const coord = new ClusterCoordinator({ token: 'tok-gpu', isEnvToken: true });

  // Node 1: CPU only (no WebGPU)
  const wsCpu = new MockSocket();
  const ctxCpu = coord.createConnection(wsCpu, fakeReq());
  await coord.handleRawMessage(
    ctxCpu.connId,
    JSON.stringify({
      type: 'node:register',
      payload: {
        token: 'tok-gpu',
        clusterId: 'GPU-GRID',
        nodeId: 'cpu-only',
        name: 'Phone HTTP',
        platform: 'android',
        cores: 8,
        activeThreads: 4,
        memoryGb: 8,
        batteryLevel: 0.9,
        isCharging: true,
        wakeLockActive: false,
        powerMode: 'active',
        gpuAvailable: false,
      },
    }),
  );

  // Submitting webgpu-matmul with zero GPU devices fails immediately with clear error
  await coord.handleRawMessage(
    ctxCpu.connId,
    JSON.stringify({
      type: 'job:submit',
      payload: {
        programKind: 'webgpu-matmul',
        title: 'No GPU Matmul',
        params: { N: 512, chunks: 4 },
        clientRequestId: 'req-no-gpu',
      },
    }),
  );
  const room = coord.clusters.get('GPU-GRID')!;
  const failedJob = Array.from(room.jobs.values()).find(
    (j) => j.job.clientRequestId === 'req-no-gpu',
  )?.job;
  assert.ok(failedJob);
  assert.equal(failedJob.status, 'failed');
  assert.match(failedJob.errorMessage ?? '', /WebGPU/i);
  assert.equal(
    wsCpu.messages.some((m) => m.type === 'chunk:assign' && m.payload.jobId === failedJob.id),
    false,
  );

  // Connect Node 2 with gpuAvailable: true
  const wsGpu = new MockSocket();
  const ctxGpu = coord.createConnection(wsGpu, fakeReq());
  await coord.handleRawMessage(
    ctxGpu.connId,
    JSON.stringify({
      type: 'node:register',
      payload: {
        token: 'tok-gpu',
        clusterId: 'GPU-GRID',
        nodeId: 'gpu-cb',
        name: 'Chromebook GPU',
        platform: 'chromebook',
        cores: 8,
        activeThreads: 4,
        memoryGb: 8,
        batteryLevel: null,
        isCharging: null,
        wakeLockActive: false,
        powerMode: 'active',
        gpuAvailable: true,
      },
    }),
  );

  // Submit webgpu-matmul -> only gpu-cb gets assigned chunks, never cpu-only
  await coord.handleRawMessage(
    ctxCpu.connId,
    JSON.stringify({
      type: 'job:submit',
      payload: {
        programKind: 'webgpu-matmul',
        title: 'GPU Matmul',
        params: { N: 512, chunks: 4 },
        clientRequestId: 'req-with-gpu',
      },
    }),
  );
  const gpuJob = Array.from(room.jobs.values()).find(
    (j) => j.job.clientRequestId === 'req-with-gpu',
  )?.job;
  assert.ok(gpuJob);
  assert.equal(gpuJob.status, 'running');
  assert.equal(
    wsCpu.messages.some((m) => m.type === 'chunk:assign' && m.payload.jobId === gpuJob.id),
    false,
  );
  assert.equal(
    wsGpu.messages.some((m) => m.type === 'chunk:assign' && m.payload.jobId === gpuJob.id),
    true,
  );

  // Submit prime-sieve pinned solely to cpu-only -> gpu-cb receives 0 chunks
  await coord.handleRawMessage(
    ctxCpu.connId,
    JSON.stringify({
      type: 'job:submit',
      payload: {
        programKind: 'prime-sieve',
        title: 'Solo Pinned Primes',
        params: { rangeStart: 2, rangeEnd: 500, chunks: 3 },
        targetNodeIds: ['cpu-only'],
        clientRequestId: 'req-solo-pin',
      },
    }),
  );
  const pinnedJob = Array.from(room.jobs.values()).find(
    (j) => j.job.clientRequestId === 'req-solo-pin',
  )?.job;
  assert.ok(pinnedJob);
  assert.equal(
    wsCpu.messages.some((m) => m.type === 'chunk:assign' && m.payload.jobId === pinnedJob.id),
    true,
  );
  assert.equal(
    wsGpu.messages.some((m) => m.type === 'chunk:assign' && m.payload.jobId === pinnedJob.id),
    false,
  );
});
