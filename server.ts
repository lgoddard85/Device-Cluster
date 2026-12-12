import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';
import { MdnsDiscoveryBroadcaster } from './server/mdns';
import { verifyDiscoveryBeacon } from './src/shared/p2pCrypto';
import {
  aggregateJobResult,
  createChunksForJob,
  isNodeEligibleForWork,
  selectBestNodeForChunk,
  updateThroughputScore,
} from './src/shared/scheduler';
import type {
  ClientWsMessage,
  ClusterNode,
  ClusterSnapshot,
  ComputeJob,
  DiscoveredPeer,
  MandelbrotTileEvent,
  ServerWsMessage,
  WorkChunk,
} from './src/shared/types';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

interface ServerNodeEntry {
  node: ClusterNode;
  ws: WebSocket;
}

interface InFlightChunkEntry {
  chunk: WorkChunk;
  nodeId: string;
  assignedAt: number;
}

interface ServerJobEntry {
  job: ComputeJob;
  pendingChunks: WorkChunk[];
  inFlight: Map<number, InFlightChunkEntry>;
  completedResults: Array<{ chunkIndex: number; data: unknown; durationMs: number }>;
  mandelbrotTiles: MandelbrotTileEvent[];
}

interface ClusterRoom {
  clusterId: string;
  nodes: Map<string, ServerNodeEntry>;
  jobs: Map<string, ServerJobEntry>;
  jobOrder: string[];
}

interface NearbyBeaconEntry {
  peer: DiscoveredPeer;
  ws: WebSocket;
}

const clusters = new Map<string, ClusterRoom>();
const nearbyBeacons = new Map<string, NearbyBeaconEntry>();
const activeSocketsByNodeId = new Map<string, WebSocket>();

function sanitizeClusterId(raw: string): string {
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
  return cleaned.slice(0, 24) || 'HOME-GRID';
}

function resolveSubnetGroup(req: http.IncomingMessage): string {
  const fwd = req.headers['x-forwarded-for'];
  const rawIp = Array.isArray(fwd)
    ? fwd[0]
    : typeof fwd === 'string'
      ? fwd.split(',')[0].trim()
      : req.socket.remoteAddress || '127.0.0.1';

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

function getOrCreateRoom(clusterId: string): ClusterRoom {
  const id = sanitizeClusterId(clusterId);
  let room = clusters.get(id);
  if (!room) {
    room = {
      clusterId: id,
      nodes: new Map(),
      jobs: new Map(),
      jobOrder: [],
    };
    clusters.set(id, room);
  }
  return room;
}

function sendWs(ws: WebSocket, msg: ServerWsMessage) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function buildSnapshot(room: ClusterRoom): ClusterSnapshot {
  const nodes = Array.from(room.nodes.values()).map((entry) => ({ ...entry.node }));
  const recentIds = room.jobOrder.slice(-15).reverse();
  const jobs = recentIds
    .map((id) => room.jobs.get(id)?.job)
    .filter((j): j is ComputeJob => Boolean(j));

  return {
    clusterId: room.clusterId,
    nodes,
    jobs,
    serverTime: Date.now(),
  };
}

function broadcastState(room: ClusterRoom) {
  const msg: ServerWsMessage = {
    type: 'cluster:state',
    payload: buildSnapshot(room),
  };
  const encoded = JSON.stringify(msg);
  for (const entry of room.nodes.values()) {
    if (entry.ws.readyState === WebSocket.OPEN) {
      entry.ws.send(encoded);
    }
  }
}

function broadcastJobUpdate(room: ClusterRoom, job: ComputeJob) {
  const msg: ServerWsMessage = {
    type: 'job:updated',
    payload: job,
  };
  const encoded = JSON.stringify(msg);
  for (const entry of room.nodes.values()) {
    if (entry.ws.readyState === WebSocket.OPEN) {
      entry.ws.send(encoded);
    }
  }
}

function broadcastDiscoveryForSubnet(subnetGroup: string, mdns: MdnsDiscoveryBroadcaster) {
  const peersInSubnet = Array.from(nearbyBeacons.values())
    .filter((b) => b.peer.subnetGroup === subnetGroup && b.ws.readyState === WebSocket.OPEN)
    .map((b) => b.peer);

  const msg: ServerWsMessage = {
    type: 'discovery:peers',
    payload: {
      peers: peersInSubnet,
      mdns: mdns.getStatus(),
    },
  };
  const encoded = JSON.stringify(msg);

  for (const entry of nearbyBeacons.values()) {
    if (entry.peer.subnetGroup === subnetGroup && entry.ws.readyState === WebSocket.OPEN) {
      entry.ws.send(encoded);
    }
  }
}

function reclaimChunksFromNode(room: ClusterRoom, nodeId: string) {
  const nodeEntry = room.nodes.get(nodeId);
  for (const jobEntry of room.jobs.values()) {
    if (jobEntry.job.status !== 'running' && jobEntry.job.status !== 'queued') continue;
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
      }
    }
  }
  if (nodeEntry) {
    nodeEntry.node.inFlightChunks = 0;
  }
}

function scheduleClusterWork(room: ClusterRoom) {
  const allNodes = Array.from(room.nodes.values()).map((e) => e.node);
  const inFlightMap: Record<string, number> = {};
  for (const n of allNodes) {
    inFlightMap[n.id] = n.inFlightChunks;
  }

  let anyAssigned = false;

  for (const jobId of room.jobOrder) {
    const jobEntry = room.jobs.get(jobId);
    if (!jobEntry) continue;
    if (jobEntry.job.status !== 'queued' && jobEntry.job.status !== 'running') continue;

    while (jobEntry.pendingChunks.length > 0) {
      const chosen = selectBestNodeForChunk(allNodes, inFlightMap);
      if (!chosen) break;

      const chunk = jobEntry.pendingChunks.shift()!;
      const nodeEntry = room.nodes.get(chosen.id);
      if (!nodeEntry || nodeEntry.ws.readyState !== WebSocket.OPEN) continue;

      if (jobEntry.job.status === 'queued') {
        jobEntry.job.status = 'running';
        jobEntry.job.startedAt = Date.now();
      }

      jobEntry.inFlight.set(chunk.chunkIndex, {
        chunk,
        nodeId: chosen.id,
        assignedAt: Date.now(),
      });

      nodeEntry.node.inFlightChunks++;
      inFlightMap[chosen.id] = nodeEntry.node.inFlightChunks;
      anyAssigned = true;

      sendWs(nodeEntry.ws, {
        type: 'chunk:assign',
        payload: chunk,
      });
    }
  }

  if (anyAssigned) {
    broadcastState(room);
  }
}

async function startServer() {
  const mdns = new MdnsDiscoveryBroadcaster({
    instanceName: `pocketgrid-${Math.random().toString(36).slice(2, 6)}`,
    port: PORT,
    fingerprint: 'COORDINATOR-LAN',
  });
  mdns.start();

  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, clusters: clusters.size, mdns: mdns.getStatus().mode });
  });

  app.get('/api/discovery/status', (_req, res) => {
    res.json({
      mdns: mdns.getStatus(),
      nearbyCount: nearbyBeacons.size,
    });
  });

  app.get('/api/clusters/:clusterId/jobs/:jobId/tiles', (req, res) => {
    const room = clusters.get(sanitizeClusterId(req.params.clusterId));
    if (!room) {
      res.json({ tiles: [] });
      return;
    }
    const jobEntry = room.jobs.get(req.params.jobId);
    res.json({ tiles: jobEntry ? jobEntry.mandelbrotTiles : [] });
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (ws, req) => {
    const subnetGroup = resolveSubnetGroup(req);
    let boundClusterId: string | null = null;
    let boundNodeId: string | null = null;

    ws.on('message', async (raw) => {
      let msg: ClientWsMessage;
      try {
        msg = JSON.parse(raw.toString()) as ClientWsMessage;
      } catch {
        sendWs(ws, { type: 'error', payload: { message: 'Invalid JSON payload' } });
        return;
      }

      if (msg.type === 'node:register') {
        const {
          clusterId,
          nodeId,
          name,
          platform,
          cores,
          activeThreads,
          memoryGb,
          batteryLevel,
          isCharging,
          wakeLockActive,
          powerMode,
          isLocalPeer,
        } = msg.payload;

        if (boundClusterId && boundNodeId) {
          const prevRoom = clusters.get(boundClusterId);
          if (prevRoom) {
            reclaimChunksFromNode(prevRoom, boundNodeId);
            prevRoom.nodes.delete(boundNodeId);
            broadcastState(prevRoom);
            scheduleClusterWork(prevRoom);
          }
        }

        const safeClusterId = sanitizeClusterId(clusterId);
        const room = getOrCreateRoom(safeClusterId);
        boundClusterId = safeClusterId;
        boundNodeId = nodeId;
        activeSocketsByNodeId.set(nodeId, ws);

        const now = Date.now();
        const existing = room.nodes.get(nodeId);
        const node: ClusterNode = {
          id: nodeId,
          name: (name || 'Device Node').slice(0, 40),
          clusterId: safeClusterId,
          platform,
          cores: Math.max(1, Math.min(64, Math.floor(cores || 2))),
          activeThreads: Math.max(0, Math.min(16, Math.floor(activeThreads ?? 2))),
          memoryGb: memoryGb ?? null,
          batteryLevel: batteryLevel ?? null,
          isCharging: isCharging ?? null,
          wakeLockActive: Boolean(wakeLockActive),
          powerMode: powerMode || 'active',
          throughputScore: existing?.node.throughputScore ?? 1.0,
          completedChunks: existing?.node.completedChunks ?? 0,
          avgChunkMs: existing?.node.avgChunkMs ?? 0,
          inFlightChunks: 0,
          joinedAt: existing?.node.joinedAt ?? now,
          lastSeenAt: now,
          isLocalPeer: Boolean(isLocalPeer),
        };

        room.nodes.set(nodeId, { node, ws });
        broadcastState(room);
        scheduleClusterWork(room);
        return;
      }

      if (msg.type === 'discovery:announce') {
        const p = msg.payload;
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
          sendWs(ws, {
            type: 'error',
            payload: { message: 'Rejected unverified discovery beacon signature.' },
          });
          return;
        }

        boundNodeId = boundNodeId ?? p.nodeId;
        activeSocketsByNodeId.set(p.nodeId, ws);

        const peer: DiscoveredPeer = {
          nodeId: p.nodeId,
          name: p.name.slice(0, 40),
          platform: p.platform,
          cores: p.cores,
          clusterId: sanitizeClusterId(p.clusterId),
          fingerprint: p.fingerprint,
          signingPublicJwk: p.signingPublicJwk,
          ecdhPublicJwk: p.ecdhPublicJwk,
          autoApproveSameCluster: Boolean(p.autoApproveSameCluster),
          signature: p.signature,
          timestamp: p.timestamp,
          subnetGroup,
          verified: true,
          isLocalPeer: Boolean(p.isLocalPeer),
        };

        nearbyBeacons.set(p.nodeId, { peer, ws });
        broadcastDiscoveryForSubnet(subnetGroup, mdns);
        return;
      }

      if (!boundNodeId) return;

      if (msg.type === 'p2p:pair-request') {
        const target = nearbyBeacons.get(msg.payload.targetNodeId);
        const sender = nearbyBeacons.get(boundNodeId);
        if (!target || !sender || target.ws.readyState !== WebSocket.OPEN) return;
        if (target.peer.subnetGroup !== sender.peer.subnetGroup) return;

        sendWs(target.ws, {
          type: 'p2p:pair-request',
          payload: {
            fromNodeId: boundNodeId,
            fromName: sender.peer.name,
            fromPlatform: sender.peer.platform,
            fromFingerprint: sender.peer.fingerprint,
            fromEcdhPublicJwk: sender.peer.ecdhPublicJwk,
            targetClusterId: sanitizeClusterId(msg.payload.targetClusterId),
          },
        });
        return;
      }

      if (msg.type === 'p2p:pair-response') {
        const targetWs = activeSocketsByNodeId.get(msg.payload.targetNodeId);
        if (!targetWs || targetWs.readyState !== WebSocket.OPEN) return;
        sendWs(targetWs, {
          type: 'p2p:pair-response',
          payload: {
            fromNodeId: boundNodeId,
            accepted: Boolean(msg.payload.accepted),
            clusterId: sanitizeClusterId(msg.payload.clusterId),
          },
        });
        return;
      }

      if (msg.type === 'p2p:rtc-signal') {
        const targetWs = activeSocketsByNodeId.get(msg.payload.targetNodeId);
        if (!targetWs || targetWs.readyState !== WebSocket.OPEN) return;
        sendWs(targetWs, {
          type: 'p2p:rtc-signal',
          payload: {
            fromNodeId: boundNodeId,
            signalType: msg.payload.signalType,
            data: msg.payload.data,
          },
        });
        return;
      }

      if (!boundClusterId) return;
      const room = clusters.get(boundClusterId);
      if (!room) return;
      const nodeEntry = room.nodes.get(boundNodeId);
      if (!nodeEntry) return;

      nodeEntry.node.lastSeenAt = Date.now();

      if (msg.type === 'node:update') {
        const u = msg.payload;
        if (typeof u.name === 'string' && u.name.trim()) {
          nodeEntry.node.name = u.name.trim().slice(0, 40);
        }
        if (typeof u.activeThreads === 'number') {
          nodeEntry.node.activeThreads = Math.max(
            0,
            Math.min(nodeEntry.node.cores, Math.floor(u.activeThreads)),
          );
        }
        if (u.batteryLevel !== undefined) nodeEntry.node.batteryLevel = u.batteryLevel;
        if (u.isCharging !== undefined) nodeEntry.node.isCharging = u.isCharging;
        if (typeof u.wakeLockActive === 'boolean') nodeEntry.node.wakeLockActive = u.wakeLockActive;
        if (u.powerMode) nodeEntry.node.powerMode = u.powerMode;

        if (!isNodeEligibleForWork(nodeEntry.node)) {
          reclaimChunksFromNode(room, boundNodeId);
        }

        broadcastState(room);
        scheduleClusterWork(room);
        return;
      }

      if (msg.type === 'job:submit') {
        const { programKind, title, params, customCode } = msg.payload;
        const jobId = `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const { chunks, mandelbrotMeta } = createChunksForJob(
          jobId,
          programKind,
          params,
          customCode,
        );

        const job: ComputeJob = {
          id: jobId,
          clusterId: room.clusterId,
          programKind,
          title: (title || programKind).slice(0, 80),
          params,
          customCode,
          status: 'queued',
          totalChunks: chunks.length,
          completedChunks: 0,
          failedChunks: 0,
          createdAt: Date.now(),
          submittedByNodeId: boundNodeId,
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

        broadcastState(room);
        scheduleClusterWork(room);
        return;
      }

      if (msg.type === 'job:cancel') {
        const jobEntry = room.jobs.get(msg.payload.jobId);
        if (!jobEntry) return;
        if (jobEntry.job.status === 'queued' || jobEntry.job.status === 'running') {
          jobEntry.job.status = 'cancelled';
          jobEntry.job.completedAt = Date.now();
          jobEntry.pendingChunks = [];
          for (const inf of jobEntry.inFlight.values()) {
            const holder = room.nodes.get(inf.nodeId);
            if (holder && holder.node.inFlightChunks > 0) {
              holder.node.inFlightChunks--;
            }
          }
          jobEntry.inFlight.clear();
          broadcastState(room);
        }
        return;
      }

      if (msg.type === 'chunk:complete') {
        const { jobId, chunkIndex, durationMs, data } = msg.payload;
        const jobEntry = room.jobs.get(jobId);
        if (!jobEntry) return;
        if (jobEntry.job.status === 'cancelled' || jobEntry.job.status === 'completed') {
          if (nodeEntry.node.inFlightChunks > 0) nodeEntry.node.inFlightChunks--;
          return;
        }

        const inFlight = jobEntry.inFlight.get(chunkIndex);
        if (!inFlight) return;
        jobEntry.inFlight.delete(chunkIndex);

        if (nodeEntry.node.inFlightChunks > 0) {
          nodeEntry.node.inFlightChunks--;
        }

        nodeEntry.node.completedChunks++;
        nodeEntry.node.throughputScore = updateThroughputScore(
          nodeEntry.node.throughputScore,
          durationMs,
          nodeEntry.node.completedChunks,
        );
        const nPrev = nodeEntry.node.completedChunks - 1;
        nodeEntry.node.avgChunkMs = Math.round(
          (nodeEntry.node.avgChunkMs * nPrev + durationMs) / nodeEntry.node.completedChunks,
        );

        const contrib = jobEntry.job.nodeContributions[boundNodeId] ?? {
          nodeId: boundNodeId,
          nodeName: nodeEntry.node.name,
          platform: nodeEntry.node.platform,
          chunks: 0,
          totalMs: 0,
        };
        contrib.chunks++;
        contrib.totalMs += Math.round(durationMs);
        jobEntry.job.nodeContributions[boundNodeId] = contrib;

        jobEntry.job.completedChunks++;

        if (jobEntry.job.programKind === 'mandelbrot-tiles' && data && typeof data === 'object') {
          const tileData = data as {
            tileCol: number;
            tileRow: number;
            pxWidth: number;
            pxHeight: number;
            rgba: number[];
          };
          const tileEvent: MandelbrotTileEvent = {
            jobId,
            nodeId: boundNodeId,
            nodeName: nodeEntry.node.name,
            platform: nodeEntry.node.platform,
            tileCol: tileData.tileCol,
            tileRow: tileData.tileRow,
            pxWidth: tileData.pxWidth,
            pxHeight: tileData.pxHeight,
            rgba: tileData.rgba,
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
          jobEntry.completedResults.push({ chunkIndex, data: { ok: true }, durationMs });
        } else {
          jobEntry.completedResults.push({ chunkIndex, data, durationMs });
        }

        if (
          jobEntry.pendingChunks.length === 0 &&
          jobEntry.inFlight.size === 0 &&
          jobEntry.job.completedChunks >= jobEntry.job.totalChunks
        ) {
          jobEntry.job.status = 'completed';
          jobEntry.job.completedAt = Date.now();
          jobEntry.job.resultSummary = aggregateJobResult(
            jobEntry.job.programKind,
            jobEntry.job.params,
            jobEntry.completedResults,
          );
          broadcastState(room);
        } else {
          broadcastJobUpdate(room, jobEntry.job);
        }

        scheduleClusterWork(room);
        return;
      }

      if (msg.type === 'chunk:error') {
        const { jobId, chunkIndex, error } = msg.payload;
        const jobEntry = room.jobs.get(jobId);
        if (!jobEntry) return;
        jobEntry.inFlight.delete(chunkIndex);
        if (nodeEntry.node.inFlightChunks > 0) {
          nodeEntry.node.inFlightChunks--;
        }
        jobEntry.job.failedChunks++;
        jobEntry.job.status = 'failed';
        jobEntry.job.completedAt = Date.now();
        jobEntry.job.errorMessage = error;
        jobEntry.pendingChunks = [];
        broadcastState(room);
      }
    });

    ws.on('close', () => {
      if (boundNodeId) {
        activeSocketsByNodeId.delete(boundNodeId);
        const beacon = nearbyBeacons.get(boundNodeId);
        if (beacon) {
          nearbyBeacons.delete(boundNodeId);
          broadcastDiscoveryForSubnet(beacon.peer.subnetGroup, mdns);
        }
      }
      if (!boundClusterId || !boundNodeId) return;
      const room = clusters.get(boundClusterId);
      if (!room) return;
      reclaimChunksFromNode(room, boundNodeId);
      room.nodes.delete(boundNodeId);
      broadcastState(room);
      scheduleClusterWork(room);
    });
  });

  if (IS_PROD) {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`PocketGrid coordinator listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start PocketGrid server:', err);
  process.exit(1);
});
