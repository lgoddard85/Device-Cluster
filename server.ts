import 'dotenv/config';
import crypto from 'crypto';
import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';
import { ClusterCoordinator } from './server/coordinator.ts';
import { MdnsDiscoveryBroadcaster } from './server/mdns.ts';
import { MAX_WS_PAYLOAD_BYTES, sanitizeClusterId } from './src/shared/validation.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

async function startServer() {
  const envToken = process.env.POCKETGRID_TOKEN?.trim() || '';
  const isEnvToken = Boolean(envToken);
  const clusterToken = envToken || crypto.randomBytes(12).toString('base64url');
  const coordinatorFingerprint = crypto
    .createHash('sha256')
    .update(`pocketgrid-${crypto.randomBytes(16).toString('hex')}`)
    .digest('hex')
    .slice(0, 12)
    .toUpperCase()
    .match(/.{1,2}/g)!
    .join(':');

  const mdns = new MdnsDiscoveryBroadcaster({
    instanceName: `pocketgrid-${crypto.randomBytes(3).toString('hex')}`,
    port: PORT,
    fingerprint: coordinatorFingerprint,
    clusterId: 'HOME-GRID',
  });
  mdns.start();

  const coordinator = new ClusterCoordinator({
    token: clusterToken,
    isEnvToken,
    mdns,
  });

  if (isEnvToken) {
    console.log('PocketGrid cluster authentication enforced via POCKETGRID_TOKEN environment variable.');
  } else {
    console.log(`PocketGrid session token: ${clusterToken}`);
  }

  const app = express();
  app.use(express.json({ limit: '256kb' }));

  const extractBearerToken = (req: express.Request): string | null => {
    const auth = req.headers.authorization;
    if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
      return auth.slice(7).trim();
    }
    return null;
  };

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.post('/api/auth/bootstrap', (req, res) => {
    const result = coordinator.claimBootstrapToken(req);
    if (!result) {
      res.status(401).json({
        error: 'Cluster access token is required. Open the Cluster Join Link (#token=...) or enter the coordinator token.',
        isEnvToken,
      });
      return;
    }
    res.json({
      token: result.token,
      isEnvToken,
    });
  });

  app.get('/api/discovery/status', (req, res) => {
    if (!coordinator.verifyToken(extractBearerToken(req))) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    res.json({
      mdns: mdns.getStatus(),
      nearbyCount: coordinator.nearbyBeacons.size,
      clusters: coordinator.getClusterCount(),
    });
  });

  app.get('/api/clusters/:clusterId/jobs/:jobId/tiles', (req, res) => {
    if (!coordinator.verifyToken(extractBearerToken(req))) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const room = coordinator.clusters.get(sanitizeClusterId(req.params.clusterId));
    if (!room) {
      res.status(404).json({ error: 'Cluster room not found', tiles: [] });
      return;
    }
    const jobEntry = room.jobs.get(req.params.jobId);
    if (!jobEntry) {
      res.status(404).json({ error: 'Job tiles no longer retained or not found', tiles: [] });
      return;
    }
    res.json({ tiles: jobEntry.mandelbrotTiles });
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  });

  wss.on('connection', (ws, req) => {
    const ctx = coordinator.createConnection(ws, req);

    ws.on('pong', () => {
      coordinator.recordPong(ctx.connId);
    });

    ws.on('message', (raw) => {
      void coordinator.handleRawMessage(ctx.connId, raw.toString()).catch((err) => {
        console.error('Unhandled coordinator message error:', err);
        coordinator.sendWs(ws, {
          type: 'error',
          payload: { message: 'Coordinator failed to process message' },
        });
      });
    });

    ws.on('close', () => {
      coordinator.handleDisconnect(ctx.connId);
    });

    ws.on('error', () => {
      coordinator.handleDisconnect(ctx.connId);
    });
  });

  const chunkSweepTimer = setInterval(() => {
    coordinator.sweepTimedOutChunks();
  }, 5_000);

  const heartbeatTimer = setInterval(() => {
    coordinator.sweepHeartbeatsAndIdleRooms();
  }, 15_000);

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

  const shutdown = () => {
    clearInterval(chunkSweepTimer);
    clearInterval(heartbeatTimer);
    mdns.stop();
    wss.close();
    server.close(() => process.exit(0));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`PocketGrid coordinator listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start PocketGrid server:', err);
  process.exit(1);
});
