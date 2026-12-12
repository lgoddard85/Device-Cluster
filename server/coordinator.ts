import crypto from 'crypto';
import type http from 'http';
import { WebSocket } from 'ws';
import type { MdnsDiscoveryBroadcaster, MdnsStatus } from './mdns.ts';
import { verifyDiscoveryBeacon } from '../src/shared/p2pCrypto.ts';
import {
  aggregateJobResult,
  computeChunkTimeoutMs,
  computeChunkWorkFactor,
  createChunksForJob,
  isNodeEligibleForWork,
  MAX_CHUNK_ATTEMPTS,
  selectBestNodeForChunk,
  shouldRetryChunk,
  updateThroughputScore,
} from '../src/shared/scheduler.ts';
import type {
  ClientWsMessage,
  ClusterNode,
  ClusterSnapshot,
  ComputeJob,
  DiscoveredPeer,
  MandelbrotTileEvent,
  ServerWsMessage,
  WorkChunk,
} from '../src/shared/types.ts';
import {
  MAX_CHUNK_DATA_BYTES,
  sanitizeClusterId,
  validateClientMessage,
  validateMandelbrotTilePayload,
} from '../src/shared/validation.ts';

export const MAX_JOBS_PER_ROOM = 25;
export const MAX_JOB_ARTIFACTS_RETAINED = 5;
export const BEACON_MAX_SKEW_MS = 5 * 60_000;
export const NODE_STALE_TIMEOUT_MS = 45_000;

export interface CoordinatorSocket {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  ping?(): void;
  terminate?(): void;
}

export interface ServerNodeEntry {
  node: ClusterNode;
  ws: CoordinatorSocket;
  connId: string;
  missedPongs: number;
  lastPingSentAt?: number;
}

export interface InFlightChunkEntry {
  chunk: WorkChunk;
  nodeId: string;
  assignmentId: string;
  assignedAt: number;
}

export interface ServerJobEntry {
  job: ComputeJob;
  pendingChunks: WorkChunk[];
  inFlight: Map<number, InFlightChunkEntry>;
  completedResults: Array<{
    chunkIndex: number;
    data: unknown;
    durationMs: number;
    nodeId?: string;
    nodeName?: string;
  }>;
  mandelbrotTiles: MandelbrotTileEvent[];
}

export interface ClusterRoom {
  clusterId: string;
  nodes: Map<string, ServerNodeEntry>;
  jobs: Map<string, ServerJobEntry>;
  jobOrder: string[];
  schedulerCursor: number;
  emptySince: number | null;
}

interface NearbyBeaconEntry {
  peer: DiscoveredPeer;
  ws: CoordinatorSocket;
  connId: string;
}

export interface ConnectionContext {
  connId: string;
  ws: CoordinatorSocket;
  subnetGroup: string;
  authenticated: boolean;
  boundClusterId: string | null;
  boundNodeId: string | null;
  jobSubmitTimestamps: number[];
}

export interface CoordinatorOptions {
  token: string;
  isEnvToken: boolean;
  mdns?: Pick<MdnsDiscoveryBroadcaster, 'getStatus' | 'setClusterId'>;
  now?: () => number;
}

export function isLoopbackAddress(rawIp: string | undefined): boolean {
  if (!rawIp) return false;
  const ip = rawIp.replace(/^::ffff:/, '').trim();
  return ip === '127.0.0.1' || ip === '::1';
}

export function resolveSubnetGroup(req: http.IncomingMessage): string {
  const trustProxy = process.env.TRUST_PROXY === '1';
  const fwd = trustProxy ? req.headers['x-forwarded-for'] : undefined;
  const rawIp = Array.isArray(fwd)
    ? fwd[0]
    : typeof fwd === 'string'
      ? fwd.split(',')[0].trim()
      : req.socket?.remoteAddress || '127.0.0.1';

  const ip = rawIp.replace(/^::ffff:/, '');
  if (
    ip === '127.0.0.1' ||
    ip === '::1' ||
    ip.startsWith('192.168.') ||
    ip.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
  ) {
    return 'local-lan';
  }
  const parts = ip.split('.');
  if (parts.length === 4) {
    return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
  }
  return ip;
}

export function timingSafeTokenMatch(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const DEFAULT_MDNS_STATUS: MdnsStatus = {
  mode: 'beacon-only',
  serviceType: '_pocketgrid._tcp.local',
  instanceName: 'pocketgrid-host',
  localIp: '127.0.0.1',
  port: 3000,
  clusterId: 'HOME-GRID',
  peers: [],
};

export class ClusterCoordinator {
  public readonly clusters = new Map<string, ClusterRoom>();
  public readonly nearbyBeacons = new Map<string, NearbyBeaconEntry>();
  public readonly activeSocketsByNodeId = new Map<string, { ws: CoordinatorSocket; connId: string; subnetGroup: string }>();
  public readonly connections = new Map<string, ConnectionContext>();

  private readonly token: string;
  private readonly isEnvToken: boolean;
  private organizerClaimed = false;
  private readonly mdns?: Pick<MdnsDiscoveryBroadcaster, 'getStatus' | 'setClusterId'>;
  private readonly now: () => number;

  constructor(opts: CoordinatorOptions) {
    this.token = opts.token;
    this.isEnvToken = opts.isEnvToken;
    this.mdns = opts.mdns;
    this.now = opts.now ?? (() => Date.now());
  }

  public verifyToken(candidate: string | undefined | null): boolean {
    if (!candidate || typeof candidate !== 'string') return false;
    return timingSafeTokenMatch(this.token, candidate.trim());
  }

  public canAutoBootstrap(req: http.IncomingMessage): boolean {
    if (this.isEnvToken) return false;
    const isDirectLoopback =
      !req.headers['x-forwarded-for'] && isLoopbackAddress(req.socket?.remoteAddress);
    if (isDirectLoopback) return true;
    if (!this.organizerClaimed) return true;
    return false;
  }

  public claimBootstrapToken(req: http.IncomingMessage): {
    token: string;
    claimed: boolean;
  } | null {
    if (!this.canAutoBootstrap(req)) {
      return null;
    }
    this.organizerClaimed = true;
    return { token: this.token, claimed: true };
  }

  public getClusterCount(): number {
    return this.clusters.size;
  }

  public sendWs(ws: CoordinatorSocket, msg: ServerWsMessage) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  public getOrCreateRoom(clusterId: string): ClusterRoom {
    const id = sanitizeClusterId(clusterId);
    let room = this.clusters.get(id);
    if (!room) {
      room = {
        clusterId: id,
        nodes: new Map(),
        jobs: new Map(),
        jobOrder: [],
        schedulerCursor: 0,
        emptySince: null,
      };
      this.clusters.set(id, room);
    }
    room.emptySince = null;
    return room;
  }

  public buildSnapshot(room: ClusterRoom): ClusterSnapshot {
    const nodes = Array.from(room.nodes.values()).map((entry) => ({ ...entry.node }));
    const recentIds = room.jobOrder.slice(-15).reverse();
    const jobs = recentIds
      .map((id) => room.jobs.get(id)?.job)
      .filter((j): j is ComputeJob => Boolean(j));

    return {
      clusterId: room.clusterId,
      nodes,
      jobs,
      serverTime: this.now(),
    };
  }

  public broadcastState(room: ClusterRoom) {
    const encoded = JSON.stringify({
      type: 'cluster:state',
      payload: this.buildSnapshot(room),
    } satisfies ServerWsMessage);
    for (const entry of room.nodes.values()) {
      if (entry.ws.readyState === WebSocket.OPEN) {
        entry.ws.send(encoded);
      }
    }
  }

  public broadcastJobUpdate(room: ClusterRoom, job: ComputeJob) {
    const encoded = JSON.stringify({
      type: 'job:updated',
      payload: job,
    } satisfies ServerWsMessage);
    for (const entry of room.nodes.values()) {
      if (entry.ws.readyState === WebSocket.OPEN) {
        entry.ws.send(encoded);
      }
    }
  }

  public broadcastDiscoveryForSubnet(subnetGroup: string) {
    const peersInSubnet = Array.from(this.nearbyBeacons.values())
      .filter((b) => b.peer.subnetGroup === subnetGroup && b.ws.readyState === WebSocket.OPEN)
      .map((b) => b.peer);

    const encoded = JSON.stringify({
      type: 'discovery:peers',
      payload: {
        peers: peersInSubnet,
        mdns: this.mdns?.getStatus() ?? DEFAULT_MDNS_STATUS,
      },
    } satisfies ServerWsMessage);

    for (const entry of this.nearbyBeacons.values()) {
      if (entry.peer.subnetGroup === subnetGroup && entry.ws.readyState === WebSocket.OPEN) {
        entry.ws.send(encoded);
      }
    }
  }

  public reclaimChunksFromNode(room: ClusterRoom, nodeId: string, onlyIneligible = false) {
    const nodeEntry = room.nodes.get(nodeId);
    for (const jobEntry of room.jobs.values()) {
      if (jobEntry.job.status !== 'running' && jobEntry.job.status !== 'queued') continue;
      if (onlyIneligible && nodeEntry && isNodeEligibleForWork(nodeEntry.node, jobEntry.job.programKind)) {
        continue;
      }
      const toReclaim: number[] = [];
      for (const [chunkIdx, inf] of jobEntry.inFlight.entries()) {
        if (inf.nodeId === nodeId) {
          toReclaim.push(chunkIdx);
        }
      }
      for (const chunkIdx of toReclaim) {
        const inf = jobEntry.inFlight.get(chunkIdx);
        if (inf) {
          jobEntry.inFlight.delete(chunkIdx);
          jobEntry.pendingChunks.unshift(inf.chunk);
          if (nodeEntry && nodeEntry.node.inFlightChunks > 0) {
            nodeEntry.node.inFlightChunks--;
          }
        }
      }
    }
    if (nodeEntry && !onlyIneligible) {
      nodeEntry.node.inFlightChunks = 0;
    }
  }

  public evictOldJobs(room: ClusterRoom) {
    // Drop heavy tile/result payloads for all but the 5 newest jobs (when finished)
    const keepArtifactsStart = Math.max(0, room.jobOrder.length - MAX_JOB_ARTIFACTS_RETAINED);
    for (let i = 0; i < keepArtifactsStart; i++) {
      const id = room.jobOrder[i];
      const entry = room.jobs.get(id);
      if (
        entry &&
        (entry.job.status === 'completed' ||
          entry.job.status === 'failed' ||
          entry.job.status === 'cancelled')
      ) {
        entry.mandelbrotTiles = [];
        entry.completedResults = [];
      }
    }

    // Evict oldest finished jobs if count exceeds MAX_JOBS_PER_ROOM
    while (room.jobOrder.length > MAX_JOBS_PER_ROOM) {
      const idx = room.jobOrder.findIndex((id) => {
        const st = room.jobs.get(id)?.job.status;
        return st === 'completed' || st === 'failed' || st === 'cancelled';
      });
      const removeIdx = idx !== -1 ? idx : 0;
      const [evictedId] = room.jobOrder.splice(removeIdx, 1);
      if (evictedId) {
        room.jobs.delete(evictedId);
      }
    }
  }

  public scheduleClusterWork(room: ClusterRoom) {
    const allNodes = Array.from(room.nodes.values()).map((e) => e.node);
    const inFlightMap: Record<string, number> = {};
    for (const n of allNodes) {
      inFlightMap[n.id] = n.inFlightChunks;
    }

    const activeJobs = room.jobOrder
      .map((id) => room.jobs.get(id))
      .filter(
        (j): j is ServerJobEntry =>
          Boolean(j && (j.job.status === 'queued' || j.job.status === 'running')),
      );

    let anyAssigned = false;
    let stateDirty = false;

    if (activeJobs.length > 0) {
      // Round-robin dispatch across active jobs so one job does not monopolize the cluster
      let progress = true;
      let startOffset = room.schedulerCursor % activeJobs.length;

      while (progress) {
        progress = false;
        for (let offset = 0; offset < activeJobs.length; offset++) {
          const jobIdx = (startOffset + offset) % activeJobs.length;
          const jobEntry = activeJobs[jobIdx];
          if (jobEntry.pendingChunks.length === 0) continue;

          const chosen = selectBestNodeForChunk(allNodes, inFlightMap, {
            programKind: jobEntry.job.programKind,
            remainingPending: jobEntry.pendingChunks.length,
            totalChunks: jobEntry.job.totalChunks,
            targetNodeIds: jobEntry.job.targetNodeIds,
          });
          if (!chosen) continue;

          const nodeEntry = room.nodes.get(chosen.id);
          if (!nodeEntry || nodeEntry.ws.readyState !== WebSocket.OPEN) continue;

          // Only shift after confirming an eligible node with an OPEN socket
          const chunk = jobEntry.pendingChunks.shift()!;
          const assignmentId = crypto.randomUUID();
          const assignedChunk: WorkChunk = {
            ...chunk,
            assignmentId,
            attempt: chunk.attempt ?? 0,
          };

          if (jobEntry.job.status === 'queued') {
            jobEntry.job.status = 'running';
            jobEntry.job.startedAt = this.now();
          }
          if (jobEntry.job.waitingReason) {
            jobEntry.job.waitingReason = undefined;
            stateDirty = true;
          }

          jobEntry.inFlight.set(chunk.chunkIndex, {
            chunk: assignedChunk,
            nodeId: chosen.id,
            assignmentId,
            assignedAt: this.now(),
          });

          nodeEntry.node.inFlightChunks++;
          inFlightMap[chosen.id] = nodeEntry.node.inFlightChunks;
          anyAssigned = true;
          progress = true;
          room.schedulerCursor = (jobIdx + 1) % activeJobs.length;

          this.sendWs(nodeEntry.ws, {
            type: 'chunk:assign',
            payload: assignedChunk,
          });
        }
        startOffset = room.schedulerCursor % activeJobs.length;
      }

      // Update waitingReason or fail WebGPU jobs if no GPU-capable candidate nodes remain
      for (const jobEntry of activeJobs) {
        const targetSet =
          jobEntry.job.targetNodeIds && jobEntry.job.targetNodeIds.length > 0
            ? new Set(jobEntry.job.targetNodeIds)
            : null;
        const candidateNodes = targetSet
          ? allNodes.filter((n) => targetSet.has(n.id))
          : allNodes;

        if (
          jobEntry.job.programKind === 'webgpu-matmul' &&
          jobEntry.pendingChunks.length > 0 &&
          jobEntry.inFlight.size === 0 &&
          !candidateNodes.some((n) => Boolean(n.gpuAvailable))
        ) {
          jobEntry.job.status = 'failed';
          jobEntry.job.completedAt = this.now();
          jobEntry.job.waitingReason = undefined;
          jobEntry.job.errorMessage = targetSet
            ? 'WebGPU Matrix Multiply failed: no targeted device has WebGPU GPU compute available (requires HTTPS or localhost).'
            : 'WebGPU Matrix Multiply failed: no connected device in the cluster has WebGPU GPU compute available (requires HTTPS or localhost).';
          jobEntry.pendingChunks = [];
          stateDirty = true;
          continue;
        }

        if (jobEntry.pendingChunks.length > 0 && jobEntry.inFlight.size === 0) {
          const hasEligible = candidateNodes.some((n) =>
            isNodeEligibleForWork(n, jobEntry.job.programKind),
          );
          let reason: string | undefined;
          if (!hasEligible) {
            if (jobEntry.job.programKind === 'custom-js') {
              reason =
                'Queued — waiting for a device to enable "Allow remote custom code" in Device Controls.';
            } else if (jobEntry.job.programKind === 'webgpu-matmul') {
              reason =
                'Queued — waiting for a WebGPU-capable device to become active (resume worker or connect charger).';
            } else if (targetSet) {
              reason = 'Queued — waiting for targeted device(s) to become active.';
            }
          }
          if (jobEntry.job.waitingReason !== reason) {
            jobEntry.job.waitingReason = reason;
            stateDirty = true;
          }
        } else if (jobEntry.job.waitingReason) {
          jobEntry.job.waitingReason = undefined;
          stateDirty = true;
        }
      }
    }

    if (anyAssigned || stateDirty) {
      this.broadcastState(room);
    }
  }

  private handleChunkFailure(
    room: ClusterRoom,
    jobEntry: ServerJobEntry,
    chunkIndex: number,
    reason: string,
  ): boolean {
    const inf = jobEntry.inFlight.get(chunkIndex);
    if (!inf) return false;
    jobEntry.inFlight.delete(chunkIndex);

    const holder = room.nodes.get(inf.nodeId);
    if (holder && holder.node.inFlightChunks > 0) {
      holder.node.inFlightChunks--;
    }

    jobEntry.job.failedChunks++;
    const nextAttempt = (inf.chunk.attempt ?? 0) + 1;

    if (shouldRetryChunk(nextAttempt, MAX_CHUNK_ATTEMPTS)) {
      jobEntry.job.retryCount = (jobEntry.job.retryCount ?? 0) + 1;
      const retriedChunk: WorkChunk = {
        ...inf.chunk,
        attempt: nextAttempt,
        assignmentId: undefined,
      };
      jobEntry.pendingChunks.push(retriedChunk);
      return false;
    }

    // Retries exhausted -> fail job and release ALL other holders' in-flight counts
    jobEntry.job.status = 'failed';
    jobEntry.job.completedAt = this.now();
    jobEntry.job.errorMessage = `${reason} (after ${MAX_CHUNK_ATTEMPTS} attempts)`;
    jobEntry.pendingChunks = [];
    for (const otherInf of jobEntry.inFlight.values()) {
      const otherHolder = room.nodes.get(otherInf.nodeId);
      if (otherHolder && otherHolder.node.inFlightChunks > 0) {
        otherHolder.node.inFlightChunks--;
      }
    }
    jobEntry.inFlight.clear();
    return true;
  }

  public sweepTimedOutChunks(): number {
    const currentTime = this.now();
    let reclaimedCount = 0;

    for (const room of this.clusters.values()) {
      let roomChanged = false;
      for (const jobEntry of room.jobs.values()) {
        if (jobEntry.job.status !== 'running') continue;
        const timedOutIndices: number[] = [];
        for (const [chunkIdx, inf] of jobEntry.inFlight.entries()) {
          const holder = room.nodes.get(inf.nodeId);
          const timeoutMs = computeChunkTimeoutMs(holder?.node.avgChunkMs ?? 0);
          if (currentTime - inf.assignedAt > timeoutMs) {
            timedOutIndices.push(chunkIdx);
          }
        }
        for (const chunkIdx of timedOutIndices) {
          this.handleChunkFailure(room, jobEntry, chunkIdx, 'Chunk timed out on worker');
          reclaimedCount++;
          roomChanged = true;
        }
      }
      if (roomChanged) {
        this.broadcastState(room);
        this.scheduleClusterWork(room);
      }
    }

    return reclaimedCount;
  }

  public sweepHeartbeatsAndIdleRooms() {
    const currentTime = this.now();

    for (const room of this.clusters.values()) {
      const staleNodes: ServerNodeEntry[] = [];
      for (const entry of room.nodes.values()) {
        if (
          entry.missedPongs >= 2 ||
          currentTime - entry.node.lastSeenAt > NODE_STALE_TIMEOUT_MS
        ) {
          staleNodes.push(entry);
        } else if (entry.ws.readyState === WebSocket.OPEN && entry.ws.ping) {
          entry.missedPongs++;
          entry.lastPingSentAt = currentTime;
          try {
            entry.ws.ping();
          } catch {
            // ignore
          }
        }
      }

      for (const stale of staleNodes) {
        try {
          stale.ws.terminate?.();
          stale.ws.close(4003, 'Heartbeat timeout');
        } catch {
          // ignore
        }
        this.handleDisconnect(stale.connId);
      }
    }

    // Delete empty idle rooms
    for (const [clusterId, room] of this.clusters.entries()) {
      if (room.nodes.size === 0) {
        if (room.emptySince === null) {
          room.emptySince = currentTime;
        } else if (room.jobs.size === 0 || currentTime - room.emptySince > 120_000) {
          this.clusters.delete(clusterId);
        }
      }
    }
  }

  public createConnection(ws: CoordinatorSocket, req: http.IncomingMessage): ConnectionContext {
    const connId = crypto.randomUUID();
    const ctx: ConnectionContext = {
      connId,
      ws,
      subnetGroup: resolveSubnetGroup(req),
      authenticated: false,
      boundClusterId: null,
      boundNodeId: null,
      jobSubmitTimestamps: [],
    };
    this.connections.set(connId, ctx);
    return ctx;
  }

  public recordPong(connId: string) {
    const ctx = this.connections.get(connId);
    if (!ctx || !ctx.boundClusterId || !ctx.boundNodeId) return;
    const room = this.clusters.get(ctx.boundClusterId);
    const entry = room?.nodes.get(ctx.boundNodeId);
    if (entry && entry.connId === connId) {
      entry.missedPongs = 0;
      entry.node.lastSeenAt = this.now();
    }
  }

  public async handleRawMessage(connId: string, rawText: string) {
    const ctx = this.connections.get(connId);
    if (!ctx) return;

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      this.sendWs(ctx.ws, {
        type: 'error',
        payload: { message: 'Invalid JSON payload', code: 'INVALID_PAYLOAD' },
      });
      return;
    }

    const validated = validateClientMessage(parsedJson);
    if (!validated.ok) {
      this.sendWs(ctx.ws, {
        type: 'error',
        payload: { message: validated.error, code: 'INVALID_PAYLOAD' },
      });
      return;
    }

    await this.handleValidatedMessage(ctx, validated.msg);
  }

  private async handleValidatedMessage(ctx: ConnectionContext, msg: ClientWsMessage) {
    if (msg.type === 'node:register') {
      const p = msg.payload;
      if (!this.verifyToken(p.token)) {
        this.sendWs(ctx.ws, {
          type: 'error',
          payload: {
            message: 'Cluster access token is missing or invalid.',
            code: 'AUTH_INVALID',
          },
        });
        ctx.authenticated = false;
        ctx.ws.close(4001, 'Unauthorized');
        return;
      }

      ctx.authenticated = true;

      if (ctx.boundClusterId && ctx.boundNodeId) {
        const prevRoom = this.clusters.get(ctx.boundClusterId);
        if (prevRoom) {
          const prevEntry = prevRoom.nodes.get(ctx.boundNodeId);
          if (prevEntry && prevEntry.connId === ctx.connId) {
            this.reclaimChunksFromNode(prevRoom, ctx.boundNodeId);
            prevRoom.nodes.delete(ctx.boundNodeId);
            this.broadcastState(prevRoom);
            this.scheduleClusterWork(prevRoom);
          }
        }
      }

      const safeClusterId = sanitizeClusterId(p.clusterId);
      const room = this.getOrCreateRoom(safeClusterId);
      const existing = room.nodes.get(p.nodeId);

      // Cleanly replace any prior socket using the same nodeId without corrupting in-flight counts
      if (existing && existing.connId !== ctx.connId) {
        this.reclaimChunksFromNode(room, p.nodeId);
        room.nodes.delete(p.nodeId);
        try {
          existing.ws.close(4002, 'Replaced by newer connection');
        } catch {
          // ignore
        }
      }

      ctx.boundClusterId = safeClusterId;
      ctx.boundNodeId = p.nodeId;
      this.activeSocketsByNodeId.set(p.nodeId, {
        ws: ctx.ws,
        connId: ctx.connId,
        subnetGroup: ctx.subnetGroup,
      });

      const currentTime = this.now();
      const node: ClusterNode = {
        id: p.nodeId,
        name: p.name,
        clusterId: safeClusterId,
        platform: p.platform,
        cores: p.cores,
        activeThreads: p.activeThreads,
        memoryGb: p.memoryGb,
        batteryLevel: p.batteryLevel,
        isCharging: p.isCharging,
        wakeLockActive: p.wakeLockActive,
        powerMode: p.powerMode,
        acceptsCustomCode: Boolean(p.acceptsCustomCode),
        gpuAvailable: Boolean(p.gpuAvailable),
        throughputScore: existing?.node.throughputScore ?? 1.0,
        completedChunks: existing?.node.completedChunks ?? 0,
        avgChunkMs: existing?.node.avgChunkMs ?? 0,
        inFlightChunks: 0,
        joinedAt: existing?.node.joinedAt ?? currentTime,
        lastSeenAt: currentTime,
        isLocalPeer: Boolean(p.isLocalPeer),
      };

      room.nodes.set(p.nodeId, {
        node,
        ws: ctx.ws,
        connId: ctx.connId,
        missedPongs: 0,
      });

      if (!p.isLocalPeer) {
        this.mdns?.setClusterId(safeClusterId);
      }

      this.broadcastState(room);
      this.scheduleClusterWork(room);
      return;
    }

    // All non-registration messages require an authenticated, registered socket
    if (!ctx.authenticated || !ctx.boundNodeId) {
      this.sendWs(ctx.ws, {
        type: 'error',
        payload: { message: 'Authentication required before sending commands.', code: 'AUTH_REQUIRED' },
      });
      return;
    }

    if (msg.type === 'discovery:announce') {
      const p = msg.payload;
      if (p.nodeId !== ctx.boundNodeId) {
        this.sendWs(ctx.ws, {
          type: 'error',
          payload: { message: 'Discovery beacon nodeId mismatch.' },
        });
        return;
      }

      const currentTime = this.now();
      if (Math.abs(currentTime - p.timestamp) > BEACON_MAX_SKEW_MS) {
        this.sendWs(ctx.ws, {
          type: 'error',
          payload: { message: 'Rejected stale discovery beacon timestamp.' },
        });
        return;
      }

      const valid = await verifyDiscoveryBeacon(
        {
          nodeId: p.nodeId,
          name: p.name,
          platform: p.platform,
          cores: p.cores,
          clusterId: sanitizeClusterId(p.clusterId),
          signingPublicJwk: p.signingPublicJwk,
          ecdhPublicJwk: p.ecdhPublicJwk,
          fingerprint: p.fingerprint,
          autoApproveSameCluster: p.autoApproveSameCluster,
          timestamp: p.timestamp,
        },
        p.signature,
      );

      if (!valid) {
        this.sendWs(ctx.ws, {
          type: 'error',
          payload: { message: 'Rejected unverified discovery beacon signature.' },
        });
        return;
      }

      const peer: DiscoveredPeer = {
        nodeId: p.nodeId,
        name: p.name,
        platform: p.platform,
        cores: p.cores,
        clusterId: sanitizeClusterId(p.clusterId),
        fingerprint: p.fingerprint,
        signingPublicJwk: p.signingPublicJwk,
        ecdhPublicJwk: p.ecdhPublicJwk,
        autoApproveSameCluster: Boolean(p.autoApproveSameCluster),
        signature: p.signature,
        timestamp: p.timestamp,
        subnetGroup: ctx.subnetGroup,
        verified: true,
        isLocalPeer: Boolean(p.isLocalPeer),
      };

      this.nearbyBeacons.set(p.nodeId, { peer, ws: ctx.ws, connId: ctx.connId });
      this.broadcastDiscoveryForSubnet(ctx.subnetGroup);
      return;
    }

    if (msg.type === 'p2p:pair-request') {
      const target = this.nearbyBeacons.get(msg.payload.targetNodeId);
      const sender = this.nearbyBeacons.get(ctx.boundNodeId);
      if (!target || !sender || target.ws.readyState !== WebSocket.OPEN) return;
      if (target.peer.subnetGroup !== sender.peer.subnetGroup) return;

      this.sendWs(target.ws, {
        type: 'p2p:pair-request',
        payload: {
          fromNodeId: ctx.boundNodeId,
          fromName: sender.peer.name,
          fromPlatform: sender.peer.platform,
          fromFingerprint: sender.peer.fingerprint,
          fromEcdhPublicJwk: sender.peer.ecdhPublicJwk,
          targetClusterId: msg.payload.targetClusterId,
        },
      });
      return;
    }

    if (msg.type === 'p2p:pair-response') {
      const target = this.activeSocketsByNodeId.get(msg.payload.targetNodeId);
      if (!target || target.ws.readyState !== WebSocket.OPEN) return;
      if (target.subnetGroup !== ctx.subnetGroup) return;
      this.sendWs(target.ws, {
        type: 'p2p:pair-response',
        payload: {
          fromNodeId: ctx.boundNodeId,
          accepted: msg.payload.accepted,
          clusterId: msg.payload.clusterId,
        },
      });
      return;
    }

    if (msg.type === 'p2p:rtc-signal') {
      const target = this.activeSocketsByNodeId.get(msg.payload.targetNodeId);
      if (!target || target.ws.readyState !== WebSocket.OPEN) return;
      if (target.subnetGroup !== ctx.subnetGroup) return;
      this.sendWs(target.ws, {
        type: 'p2p:rtc-signal',
        payload: {
          fromNodeId: ctx.boundNodeId,
          signalType: msg.payload.signalType,
          data: msg.payload.data,
        },
      });
      return;
    }

    if (!ctx.boundClusterId) return;
    const room = this.clusters.get(ctx.boundClusterId);
    if (!room) return;
    const nodeEntry = room.nodes.get(ctx.boundNodeId);
    if (!nodeEntry || nodeEntry.connId !== ctx.connId) return;

    nodeEntry.node.lastSeenAt = this.now();
    nodeEntry.missedPongs = 0;

    if (msg.type === 'node:update') {
      const u = msg.payload;
      if (u.name !== undefined) nodeEntry.node.name = u.name;
      if (u.activeThreads !== undefined) {
        nodeEntry.node.activeThreads = Math.max(0, Math.min(nodeEntry.node.cores, u.activeThreads));
      }
      if (u.batteryLevel !== undefined) nodeEntry.node.batteryLevel = u.batteryLevel;
      if (u.isCharging !== undefined) nodeEntry.node.isCharging = u.isCharging;
      if (u.wakeLockActive !== undefined) nodeEntry.node.wakeLockActive = u.wakeLockActive;
      if (u.powerMode !== undefined) nodeEntry.node.powerMode = u.powerMode;
      if (u.acceptsCustomCode !== undefined) nodeEntry.node.acceptsCustomCode = u.acceptsCustomCode;
      if (u.gpuAvailable !== undefined) nodeEntry.node.gpuAvailable = u.gpuAvailable;

      this.reclaimChunksFromNode(room, ctx.boundNodeId, true);

      this.broadcastState(room);
      this.scheduleClusterWork(room);
      return;
    }

    if (msg.type === 'job:submit') {
      const currentTime = this.now();
      ctx.jobSubmitTimestamps = ctx.jobSubmitTimestamps.filter((ts) => currentTime - ts < 10_000);
      if (ctx.jobSubmitTimestamps.length >= 10) {
        this.sendWs(ctx.ws, {
          type: 'error',
          payload: { message: 'Rate limit: too many jobs submitted in 10 seconds.', code: 'RATE_LIMIT' },
        });
        return;
      }
      ctx.jobSubmitTimestamps.push(currentTime);

      const { programKind, title, params, customCode, targetNodeIds, clientRequestId } = msg.payload;
      const jobId = `job-${currentTime.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

      const allNodes = Array.from(room.nodes.values()).map((e) => e.node);
      const targetSet =
        targetNodeIds && targetNodeIds.length > 0 ? new Set(targetNodeIds) : null;
      const candidateNodes = targetSet
        ? allNodes.filter((n) => targetSet.has(n.id))
        : allNodes;

      if (programKind === 'webgpu-matmul' && !candidateNodes.some((n) => Boolean(n.gpuAvailable))) {
        const failedJob: ComputeJob = {
          id: jobId,
          clusterId: room.clusterId,
          programKind,
          title,
          params,
          targetNodeIds,
          clientRequestId,
          status: 'failed',
          totalChunks: 0,
          completedChunks: 0,
          failedChunks: 0,
          retryCount: 0,
          createdAt: currentTime,
          completedAt: currentTime,
          submittedByNodeId: ctx.boundNodeId,
          nodeContributions: {},
          errorMessage: targetSet
            ? 'WebGPU Matrix Multiply failed: no targeted device has WebGPU GPU compute available (requires HTTPS or localhost with a WebGPU adapter).'
            : 'WebGPU Matrix Multiply failed: no connected device in this cluster has WebGPU GPU compute available (requires HTTPS or localhost with a WebGPU adapter).',
        };
        room.jobs.set(jobId, {
          job: failedJob,
          pendingChunks: [],
          inFlight: new Map(),
          completedResults: [],
          mandelbrotTiles: [],
        });
        room.jobOrder.push(jobId);
        this.evictOldJobs(room);
        this.broadcastState(room);
        return;
      }

      const { chunks, mandelbrotMeta } = createChunksForJob(jobId, programKind, params, customCode);

      const job: ComputeJob = {
        id: jobId,
        clusterId: room.clusterId,
        programKind,
        title,
        params,
        customCode,
        targetNodeIds,
        clientRequestId,
        status: 'queued',
        totalChunks: chunks.length,
        completedChunks: 0,
        failedChunks: 0,
        retryCount: 0,
        createdAt: currentTime,
        submittedByNodeId: ctx.boundNodeId,
        nodeContributions: {},
        mandelbrotMeta,
      };

      room.jobs.set(jobId, {
        job,
        pendingChunks: chunks,
        inFlight: new Map(),
        completedResults: [],
        mandelbrotTiles: [],
      });
      room.jobOrder.push(jobId);
      this.evictOldJobs(room);

      this.broadcastState(room);
      this.scheduleClusterWork(room);
      return;
    }

    if (msg.type === 'job:cancel') {
      const jobEntry = room.jobs.get(msg.payload.jobId);
      if (!jobEntry) return;
      if (jobEntry.job.status === 'queued' || jobEntry.job.status === 'running') {
        jobEntry.job.status = 'cancelled';
        jobEntry.job.completedAt = this.now();
        jobEntry.job.waitingReason = undefined;
        jobEntry.pendingChunks = [];
        for (const inf of jobEntry.inFlight.values()) {
          const holder = room.nodes.get(inf.nodeId);
          if (holder && holder.node.inFlightChunks > 0) {
            holder.node.inFlightChunks--;
          }
        }
        jobEntry.inFlight.clear();
        this.broadcastState(room);
      }
      return;
    }

    if (msg.type === 'chunk:complete') {
      const { jobId, chunkIndex, assignmentId, durationMs, data } = msg.payload;
      const jobEntry = room.jobs.get(jobId);
      if (!jobEntry) return;
      if (jobEntry.job.status !== 'running' && jobEntry.job.status !== 'queued') {
        return;
      }

      const inFlight = jobEntry.inFlight.get(chunkIndex);
      if (!inFlight) return;
      if (inFlight.nodeId !== ctx.boundNodeId) return;
      if (inFlight.assignmentId !== assignmentId) return;

      if (jobEntry.job.programKind === 'mandelbrot-tiles' && jobEntry.job.mandelbrotMeta) {
        const validTile = validateMandelbrotTilePayload(data, jobEntry.job.mandelbrotMeta);
        if (!validTile.ok) {
          const failed = this.handleChunkFailure(room, jobEntry, chunkIndex, validTile.error);
          if (failed) {
            this.broadcastState(room);
          } else {
            this.broadcastJobUpdate(room, jobEntry.job);
            this.scheduleClusterWork(room);
          }
          return;
        }

        jobEntry.inFlight.delete(chunkIndex);
        if (nodeEntry.node.inFlightChunks > 0) nodeEntry.node.inFlightChunks--;

        const tileEvent: MandelbrotTileEvent = {
          jobId,
          nodeId: ctx.boundNodeId,
          nodeName: nodeEntry.node.name,
          platform: nodeEntry.node.platform,
          tileCol: validTile.tileCol,
          tileRow: validTile.tileRow,
          pxWidth: validTile.pxWidth,
          pxHeight: validTile.pxHeight,
          rgbaBase64: validTile.rgbaBase64,
        };
        jobEntry.mandelbrotTiles.push(tileEvent);
        const encodedTile = JSON.stringify({
          type: 'mandelbrot:tile',
          payload: tileEvent,
        } satisfies ServerWsMessage);
        for (const entry of room.nodes.values()) {
          if (entry.ws.readyState === WebSocket.OPEN) {
            entry.ws.send(encodedTile);
          }
        }
        jobEntry.completedResults.push({
          chunkIndex,
          data: { ok: true },
          durationMs,
          nodeId: ctx.boundNodeId,
          nodeName: nodeEntry.node.name,
        });
      } else {
        const serializedSize = JSON.stringify(data ?? null).length;
        if (serializedSize > MAX_CHUNK_DATA_BYTES) {
          const failed = this.handleChunkFailure(
            room,
            jobEntry,
            chunkIndex,
            'Chunk output exceeded 256 KB limit',
          );
          if (failed) {
            this.broadcastState(room);
          } else {
            this.broadcastJobUpdate(room, jobEntry.job);
            this.scheduleClusterWork(room);
          }
          return;
        }
        jobEntry.inFlight.delete(chunkIndex);
        if (nodeEntry.node.inFlightChunks > 0) nodeEntry.node.inFlightChunks--;
        jobEntry.completedResults.push({
          chunkIndex,
          data,
          durationMs,
          nodeId: ctx.boundNodeId,
          nodeName: nodeEntry.node.name,
        });
      }

      const workFactor = computeChunkWorkFactor(inFlight.chunk);
      nodeEntry.node.completedChunks++;
      nodeEntry.node.throughputScore = updateThroughputScore(
        nodeEntry.node.throughputScore,
        durationMs,
        nodeEntry.node.completedChunks,
        workFactor,
      );
      const nPrev = nodeEntry.node.completedChunks - 1;
      nodeEntry.node.avgChunkMs = Math.round(
        (nodeEntry.node.avgChunkMs * nPrev + durationMs) / nodeEntry.node.completedChunks,
      );

      const contrib = jobEntry.job.nodeContributions[ctx.boundNodeId] ?? {
        nodeId: ctx.boundNodeId,
        nodeName: nodeEntry.node.name,
        platform: nodeEntry.node.platform,
        chunks: 0,
        totalMs: 0,
      };
      contrib.chunks++;
      contrib.totalMs += Math.round(durationMs);
      jobEntry.job.nodeContributions[ctx.boundNodeId] = contrib;

      jobEntry.job.completedChunks++;

      if (
        jobEntry.pendingChunks.length === 0 &&
        jobEntry.inFlight.size === 0 &&
        jobEntry.job.completedChunks >= jobEntry.job.totalChunks
      ) {
        const completedAt = this.now();
        jobEntry.job.status = 'completed';
        jobEntry.job.completedAt = completedAt;
        const wallMs = Math.max(1, completedAt - (jobEntry.job.startedAt ?? jobEntry.job.createdAt));
        jobEntry.job.resultSummary = aggregateJobResult(
          jobEntry.job.programKind,
          jobEntry.job.params,
          jobEntry.completedResults,
          { wallMs },
        );
        this.broadcastState(room);
      } else {
        this.broadcastJobUpdate(room, jobEntry.job);
      }

      this.scheduleClusterWork(room);
      return;
    }

    if (msg.type === 'chunk:error') {
      const { jobId, chunkIndex, assignmentId, error } = msg.payload;
      const jobEntry = room.jobs.get(jobId);
      if (!jobEntry) return;
      if (jobEntry.job.status !== 'running' && jobEntry.job.status !== 'queued') return;

      const inFlight = jobEntry.inFlight.get(chunkIndex);
      if (!inFlight) return;
      if (inFlight.nodeId !== ctx.boundNodeId) return;
      if (inFlight.assignmentId !== assignmentId) return;

      const failed = this.handleChunkFailure(room, jobEntry, chunkIndex, error);
      if (failed) {
        this.broadcastState(room);
      } else {
        this.broadcastJobUpdate(room, jobEntry.job);
        this.scheduleClusterWork(room);
      }
    }
  }

  public handleDisconnect(connId: string) {
    const ctx = this.connections.get(connId);
    if (!ctx) return;
    this.connections.delete(connId);

    if (ctx.boundNodeId) {
      const sockRef = this.activeSocketsByNodeId.get(ctx.boundNodeId);
      if (sockRef && sockRef.connId === connId) {
        this.activeSocketsByNodeId.delete(ctx.boundNodeId);
      }

      const beacon = this.nearbyBeacons.get(ctx.boundNodeId);
      if (beacon && beacon.connId === connId) {
        this.nearbyBeacons.delete(ctx.boundNodeId);
        this.broadcastDiscoveryForSubnet(beacon.peer.subnetGroup);
      }
    }

    if (!ctx.boundClusterId || !ctx.boundNodeId) return;
    const room = this.clusters.get(ctx.boundClusterId);
    if (!room) return;

    const currentNode = room.nodes.get(ctx.boundNodeId);
    // Prevent stale closing socket from evicting a newer live connection with the same nodeId
    if (!currentNode || currentNode.connId !== connId) return;

    this.reclaimChunksFromNode(room, ctx.boundNodeId);
    room.nodes.delete(ctx.boundNodeId);
    if (room.nodes.size === 0) {
      room.emptySince = this.now();
    }
    this.broadcastState(room);
    this.scheduleClusterWork(room);
  }
}
