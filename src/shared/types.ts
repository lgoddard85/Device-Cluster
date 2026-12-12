export type DevicePlatform = 'chromebook' | 'android' | 'desktop' | 'ios';

export type NodePowerMode = 'active' | 'paused' | 'charging-only';

export type ProgramKind =
  | 'prime-sieve'
  | 'monte-carlo-pi'
  | 'mandelbrot-tiles'
  | 'hash-search'
  | 'webgpu-matmul'
  | 'custom-js';

export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface ClusterNode {
  id: string;
  name: string;
  clusterId: string;
  platform: DevicePlatform;
  cores: number;
  activeThreads: number;
  memoryGb: number | null;
  batteryLevel: number | null;
  isCharging: boolean | null;
  wakeLockActive: boolean;
  powerMode: NodePowerMode;
  acceptsCustomCode: boolean;
  gpuAvailable?: boolean;
  throughputScore: number; // normalized work-rate weight
  completedChunks: number;
  avgChunkMs: number;
  inFlightChunks: number;
  joinedAt: number;
  lastSeenAt: number;
  isLocalPeer?: boolean;
}

export interface ProgramParamField {
  key: string;
  label: string;
  type: 'number' | 'text';
  min?: number;
  max?: number;
  step?: number;
  defaultValue: number | string;
  options?: Array<{ label: string; value: number | string }>;
}

export interface ComputeProgramPreset {
  kind: ProgramKind;
  title: string;
  subtitle: string;
  description: string;
  fields: ProgramParamField[];
}

export interface WorkChunk {
  jobId: string;
  chunkIndex: number;
  totalChunks: number;
  kind: ProgramKind;
  payload: Record<string, number | string>;
  customCode?: string;
  assignmentId?: string;
  attempt?: number;
}

export interface ChunkResultPayload {
  jobId: string;
  chunkIndex: number;
  assignmentId?: string;
  nodeId: string;
  durationMs: number;
  data: unknown;
}

export interface NodeContribution {
  nodeId: string;
  nodeName: string;
  platform: DevicePlatform;
  chunks: number;
  totalMs: number;
}

export interface JobResultSummary {
  headline: string;
  details: Array<{ label: string; value: string }>;
  primeSample?: number[];
  piEstimate?: number;
  piError?: number;
  hashMatch?: { nonce: number; hash: string };
  customOutput?: unknown;
  mandelbrotCompletedTiles?: number;
  matmulSummary?: {
    matrixSize: number;
    checksum: number;
    totalGflops: number;
    wallSeconds: number;
    deviceGflops?: Array<{ nodeId: string; nodeName: string; gflops: number; rows: number }>;
  };
}

export interface ComputeJob {
  id: string;
  clusterId: string;
  programKind: ProgramKind;
  title: string;
  params: Record<string, number | string>;
  customCode?: string;
  targetNodeIds?: string[];
  clientRequestId?: string;
  status: JobStatus;
  totalChunks: number;
  completedChunks: number;
  failedChunks: number;
  retryCount?: number;
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  submittedByNodeId: string;
  nodeContributions: Record<string, NodeContribution>;
  resultSummary?: JobResultSummary;
  errorMessage?: string;
  waitingReason?: string;
  mandelbrotMeta?: {
    width: number;
    height: number;
    tileSize: number;
    cols: number;
    rows: number;
  };
}

export interface MandelbrotTileEvent {
  jobId: string;
  nodeId: string;
  nodeName: string;
  platform: DevicePlatform;
  tileCol: number;
  tileRow: number;
  pxWidth: number;
  pxHeight: number;
  rgbaBase64: string;
  rgba?: number[];
}

export interface DiscoveredPeer {
  nodeId: string;
  name: string;
  platform: DevicePlatform;
  cores: number;
  clusterId: string;
  fingerprint: string;
  signingPublicJwk: JsonWebKey;
  ecdhPublicJwk: JsonWebKey;
  autoApproveSameCluster: boolean;
  signature: string;
  timestamp: number;
  subnetGroup: string;
  verified?: boolean;
  sasCode?: string;
  p2pStatus?: 'idle' | 'pairing' | 'connecting' | 'connected' | 'relay' | 'rejected';
  p2pRttMs?: number | null;
  isLocalPeer?: boolean;
}

export interface PairingRequestEvent {
  fromNodeId: string;
  fromName: string;
  fromPlatform: DevicePlatform;
  fromFingerprint: string;
  fromEcdhPublicJwk: JsonWebKey;
  targetClusterId: string;
  sasCode?: string;
}

export interface MdnsStatusPayload {
  mode: 'multicast-active' | 'beacon-only';
  serviceType: string;
  instanceName: string;
  localIp: string;
  port: number;
  clusterId?: string;
  peers: Array<{
    instanceName: string;
    host: string;
    port: number;
    clusterId: string;
    fingerprint: string;
    protocol: string;
    lastSeenAt: number;
  }>;
}

export interface ClusterSnapshot {
  clusterId: string;
  nodes: ClusterNode[];
  jobs: ComputeJob[];
  serverTime: number;
}

// Client -> Server WebSocket messages
export type ClientWsMessage =
  | {
      type: 'node:register';
      payload: {
        token?: string;
        clusterId: string;
        nodeId: string;
        name: string;
        platform: DevicePlatform;
        cores: number;
        activeThreads: number;
        memoryGb: number | null;
        batteryLevel: number | null;
        isCharging: boolean | null;
        wakeLockActive: boolean;
        powerMode: NodePowerMode;
        acceptsCustomCode?: boolean;
        gpuAvailable?: boolean;
        isLocalPeer?: boolean;
      };
    }
  | {
      type: 'node:update';
      payload: Partial<
        Pick<
          ClusterNode,
          | 'name'
          | 'activeThreads'
          | 'batteryLevel'
          | 'isCharging'
          | 'wakeLockActive'
          | 'powerMode'
          | 'acceptsCustomCode'
          | 'gpuAvailable'
        >
      >;
    }
  | {
      type: 'job:submit';
      payload: {
        programKind: ProgramKind;
        title: string;
        params: Record<string, number | string>;
        customCode?: string;
        targetNodeIds?: string[];
        clientRequestId?: string;
      };
    }
  | {
      type: 'job:cancel';
      payload: { jobId: string };
    }
  | {
      type: 'chunk:complete';
      payload: {
        jobId: string;
        chunkIndex: number;
        assignmentId?: string;
        durationMs: number;
        data: unknown;
      };
    }
  | {
      type: 'chunk:error';
      payload: {
        jobId: string;
        chunkIndex: number;
        assignmentId?: string;
        error: string;
      };
    }
  | {
      type: 'discovery:announce';
      payload: {
        nodeId: string;
        name: string;
        platform: DevicePlatform;
        cores: number;
        clusterId: string;
        signingPublicJwk: JsonWebKey;
        ecdhPublicJwk: JsonWebKey;
        fingerprint: string;
        autoApproveSameCluster: boolean;
        timestamp: number;
        signature: string;
        isLocalPeer?: boolean;
      };
    }
  | {
      type: 'p2p:pair-request';
      payload: {
        targetNodeId: string;
        targetClusterId: string;
      };
    }
  | {
      type: 'p2p:pair-response';
      payload: {
        targetNodeId: string;
        accepted: boolean;
        clusterId: string;
      };
    }
  | {
      type: 'p2p:rtc-signal';
      payload: {
        targetNodeId: string;
        signalType: 'offer' | 'answer' | 'ice' | 'ping' | 'pong';
        data: unknown;
      };
    };

// Server -> Client WebSocket messages
export type ServerWsMessage =
  | {
      type: 'cluster:state';
      payload: ClusterSnapshot;
    }
  | {
      type: 'chunk:assign';
      payload: WorkChunk;
    }
  | {
      type: 'mandelbrot:tile';
      payload: MandelbrotTileEvent;
    }
  | {
      type: 'job:updated';
      payload: ComputeJob;
    }
  | {
      type: 'discovery:peers';
      payload: {
        peers: DiscoveredPeer[];
        mdns: MdnsStatusPayload;
      };
    }
  | {
      type: 'p2p:pair-request';
      payload: {
        fromNodeId: string;
        fromName: string;
        fromPlatform: DevicePlatform;
        fromFingerprint: string;
        fromEcdhPublicJwk: JsonWebKey;
        targetClusterId: string;
      };
    }
  | {
      type: 'p2p:pair-response';
      payload: {
        fromNodeId: string;
        accepted: boolean;
        clusterId: string;
      };
    }
  | {
      type: 'p2p:rtc-signal';
      payload: {
        fromNodeId: string;
        signalType: 'offer' | 'answer' | 'ice' | 'ping' | 'pong';
        data: unknown;
      };
    }
  | {
      type: 'error';
      payload: { message: string; code?: string };
    };
