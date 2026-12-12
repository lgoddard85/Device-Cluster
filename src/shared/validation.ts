import type {
  ClientWsMessage,
  ComputeJob,
  DevicePlatform,
  NodePowerMode,
  ProgramKind,
} from './types.ts';

const VALID_PLATFORMS = new Set<DevicePlatform>(['chromebook', 'android', 'desktop', 'ios']);
const VALID_POWER_MODES = new Set<NodePowerMode>(['active', 'paused', 'charging-only']);
const VALID_PROGRAMS = new Set<ProgramKind>([
  'prime-sieve',
  'monte-carlo-pi',
  'mandelbrot-tiles',
  'hash-search',
  'webgpu-matmul',
  'custom-js',
]);
const VALID_SIGNAL_TYPES = new Set(['offer', 'answer', 'ice', 'ping', 'pong']);

export const MAX_CUSTOM_CODE_BYTES = 65_536;
export const MAX_CHUNK_DATA_BYTES = 262_144;
export const MAX_WS_PAYLOAD_BYTES = 1_048_576;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function sanitizeDurationMs(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(1, Math.min(600_000, Math.round(value)));
}

export function sanitizeClusterId(raw: string): string {
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
  return cleaned.slice(0, 24) || 'HOME-GRID';
}

export function validateClientMessage(
  raw: unknown,
): { ok: true; msg: ClientWsMessage } | { ok: false; error: string } {
  if (!isRecord(raw) || typeof raw.type !== 'string' || !isRecord(raw.payload)) {
    return { ok: false, error: 'Malformed message envelope' };
  }

  const p = raw.payload;

  switch (raw.type) {
    case 'node:register': {
      if (typeof p.clusterId !== 'string' || typeof p.nodeId !== 'string') {
        return { ok: false, error: 'Invalid clusterId or nodeId' };
      }
      const cleanNodeId = p.nodeId.trim();
      if (!cleanNodeId || cleanNodeId.length > 64 || !/^[a-zA-Z0-9_-]+$/.test(cleanNodeId)) {
        return { ok: false, error: 'Invalid nodeId format' };
      }
      if (typeof p.name !== 'string') {
        return { ok: false, error: 'Device name must be a string' };
      }
      if (typeof p.platform !== 'string' || !VALID_PLATFORMS.has(p.platform as DevicePlatform)) {
        return { ok: false, error: 'Unsupported device platform' };
      }
      const cores = asFiniteNumber(p.cores);
      const activeThreads = asFiniteNumber(p.activeThreads);
      if (cores === null || activeThreads === null) {
        return { ok: false, error: 'Invalid core or thread count' };
      }
      const powerMode =
        typeof p.powerMode === 'string' && VALID_POWER_MODES.has(p.powerMode as NodePowerMode)
          ? (p.powerMode as NodePowerMode)
          : 'active';

      return {
        ok: true,
        msg: {
          type: 'node:register',
          payload: {
            token: typeof p.token === 'string' ? p.token.slice(0, 128) : undefined,
            clusterId: sanitizeClusterId(p.clusterId),
            nodeId: cleanNodeId,
            name: p.name.trim().slice(0, 40) || 'Device Node',
            platform: p.platform as DevicePlatform,
            cores: Math.max(1, Math.min(64, Math.floor(cores))),
            activeThreads: Math.max(0, Math.min(16, Math.floor(activeThreads))),
            memoryGb:
              p.memoryGb === null || p.memoryGb === undefined
                ? null
                : Math.max(0, Math.min(1024, asFiniteNumber(p.memoryGb) ?? 0)),
            batteryLevel:
              p.batteryLevel === null || p.batteryLevel === undefined
                ? null
                : Math.max(0, Math.min(1, asFiniteNumber(p.batteryLevel) ?? 0)),
            isCharging: typeof p.isCharging === 'boolean' ? p.isCharging : null,
            wakeLockActive: Boolean(p.wakeLockActive),
            powerMode,
            acceptsCustomCode: Boolean(p.acceptsCustomCode),
            gpuAvailable: Boolean(p.gpuAvailable),
            isLocalPeer: Boolean(p.isLocalPeer),
          },
        },
      };
    }

    case 'node:update': {
      const update: Extract<ClientWsMessage, { type: 'node:update' }>['payload'] = {};
      if (p.name !== undefined) {
        if (typeof p.name !== 'string') return { ok: false, error: 'Invalid name' };
        const trimmed = p.name.trim().slice(0, 40);
        if (trimmed) update.name = trimmed;
      }
      if (p.activeThreads !== undefined) {
        const t = asFiniteNumber(p.activeThreads);
        if (t === null) return { ok: false, error: 'Invalid activeThreads' };
        update.activeThreads = Math.max(0, Math.min(16, Math.floor(t)));
      }
      if (p.batteryLevel !== undefined) {
        if (p.batteryLevel === null) {
          update.batteryLevel = null;
        } else {
          const b = asFiniteNumber(p.batteryLevel);
          if (b === null) return { ok: false, error: 'Invalid batteryLevel' };
          update.batteryLevel = Math.max(0, Math.min(1, b));
        }
      }
      if (p.isCharging !== undefined) {
        if (p.isCharging !== null && typeof p.isCharging !== 'boolean') {
          return { ok: false, error: 'Invalid isCharging' };
        }
        update.isCharging = p.isCharging;
      }
      if (p.wakeLockActive !== undefined) {
        if (typeof p.wakeLockActive !== 'boolean') return { ok: false, error: 'Invalid wakeLockActive' };
        update.wakeLockActive = p.wakeLockActive;
      }
      if (p.powerMode !== undefined) {
        if (typeof p.powerMode !== 'string' || !VALID_POWER_MODES.has(p.powerMode as NodePowerMode)) {
          return { ok: false, error: 'Invalid powerMode' };
        }
        update.powerMode = p.powerMode as NodePowerMode;
      }
      if (p.acceptsCustomCode !== undefined) {
        if (typeof p.acceptsCustomCode !== 'boolean') return { ok: false, error: 'Invalid acceptsCustomCode' };
        update.acceptsCustomCode = p.acceptsCustomCode;
      }
      if (p.gpuAvailable !== undefined) {
        if (typeof p.gpuAvailable !== 'boolean') return { ok: false, error: 'Invalid gpuAvailable' };
        update.gpuAvailable = p.gpuAvailable;
      }
      return { ok: true, msg: { type: 'node:update', payload: update } };
    }

    case 'job:submit': {
      if (typeof p.programKind !== 'string' || !VALID_PROGRAMS.has(p.programKind as ProgramKind)) {
        return { ok: false, error: 'Unsupported programKind' };
      }
      if (typeof p.title !== 'string') {
        return { ok: false, error: 'Job title must be a string' };
      }
      if (!isRecord(p.params)) {
        return { ok: false, error: 'Job params must be an object' };
      }

      const programKind = p.programKind as ProgramKind;
      const sanitizedParams: Record<string, number | string> = {};
      for (const [k, v] of Object.entries(p.params)) {
        if (typeof v === 'number') {
          if (!Number.isFinite(v)) return { ok: false, error: `Param ${k} must be finite` };
          sanitizedParams[k] = v;
        } else if (typeof v === 'string') {
          sanitizedParams[k] = v.slice(0, 256);
        } else {
          return { ok: false, error: `Unsupported param type for ${k}` };
        }
      }

      if (programKind === 'mandelbrot-tiles') {
        sanitizedParams.width = Math.max(160, Math.min(1920, Math.floor(Number(sanitizedParams.width ?? 960))));
        sanitizedParams.height = Math.max(120, Math.min(1280, Math.floor(Number(sanitizedParams.height ?? 640))));
        sanitizedParams.tileSize = Math.max(32, Math.min(256, Math.floor(Number(sanitizedParams.tileSize ?? 64))));
        sanitizedParams.maxIter = Math.max(32, Math.min(4096, Math.floor(Number(sanitizedParams.maxIter ?? 384))));
      } else if (programKind === 'prime-sieve') {
        const rangeStart = Math.max(2, Math.min(14_999_900, Math.floor(Number(sanitizedParams.rangeStart ?? 2))));
        const rangeEnd = Math.floor(Number(sanitizedParams.rangeEnd ?? 1_500_000));
        if (rangeEnd <= rangeStart) {
          return { ok: false, error: 'Range End must be greater than Range Start' };
        }
        if (rangeEnd > 15_000_000) {
          return { ok: false, error: 'Range End exceeds maximum limit of 15,000,000' };
        }
        sanitizedParams.rangeStart = rangeStart;
        sanitizedParams.rangeEnd = rangeEnd;
        sanitizedParams.chunks = Math.max(1, Math.min(240, Math.floor(Number(sanitizedParams.chunks ?? 32))));
      } else if (programKind === 'monte-carlo-pi') {
        const totalSamples = Math.floor(Number(sanitizedParams.totalSamples ?? 24_000_000));
        if (totalSamples < 10_000 || totalSamples > 100_000_000) {
          return { ok: false, error: 'Total Samples must be between 10,000 and 100,000,000' };
        }
        sanitizedParams.totalSamples = totalSamples;
        sanitizedParams.chunks = Math.max(1, Math.min(240, Math.floor(Number(sanitizedParams.chunks ?? 32))));
      } else if (programKind === 'hash-search') {
        const maxNonces = Math.floor(Number(sanitizedParams.maxNonces ?? 400_000));
        if (maxNonces < 1_000 || maxNonces > 2_000_000) {
          return { ok: false, error: 'Nonce search space must be between 1,000 and 2,000,000' };
        }
        sanitizedParams.prefixText = String(sanitizedParams.prefixText ?? 'pocketgrid-block-01').slice(0, 128);
        sanitizedParams.zeroCount = Math.max(1, Math.min(6, Math.floor(Number(sanitizedParams.zeroCount ?? 4))));
        sanitizedParams.maxNonces = maxNonces;
        sanitizedParams.chunks = Math.max(1, Math.min(120, Math.floor(Number(sanitizedParams.chunks ?? 24))));
      } else if (programKind === 'webgpu-matmul') {
        const matrixSize = Math.floor(Number(sanitizedParams.N ?? 512));
        if (matrixSize < 16 || matrixSize > 2048) {
          return { ok: false, error: 'Matrix size N must be between 16 and 2048' };
        }
        sanitizedParams.N = matrixSize;
        sanitizedParams.chunks = Math.max(1, Math.min(64, Math.floor(Number(sanitizedParams.chunks ?? 16))));
        if (sanitizedParams.seed !== undefined) {
          sanitizedParams.seed = (Math.floor(Number(sanitizedParams.seed)) >>> 0) || 20261212;
        } else {
          sanitizedParams.seed = 20261212;
        }
      } else if (programKind === 'custom-js') {
        if (typeof p.customCode !== 'string' || !p.customCode.trim()) {
          return { ok: false, error: 'Custom JavaScript code is required' };
        }
        if (p.customCode.length > MAX_CUSTOM_CODE_BYTES) {
          return { ok: false, error: 'Custom JavaScript exceeds 64 KB limit' };
        }
        sanitizedParams.chunks = Math.max(1, Math.min(128, Math.floor(Number(sanitizedParams.chunks ?? 16))));
        sanitizedParams.iterations = Math.max(
          1,
          Math.min(2_000_000, Math.floor(Number(sanitizedParams.iterations ?? 250_000))),
        );
      }

      let targetNodeIds: string[] | undefined;
      if (p.targetNodeIds !== undefined) {
        if (!Array.isArray(p.targetNodeIds) || p.targetNodeIds.length > 64) {
          return { ok: false, error: 'targetNodeIds must be an array of at most 64 node IDs' };
        }
        const cleanedTargets: string[] = [];
        for (const item of p.targetNodeIds) {
          if (typeof item !== 'string' || !item.trim() || item.length > 64 || !/^[a-zA-Z0-9_-]+$/.test(item.trim())) {
            return { ok: false, error: 'Invalid nodeId in targetNodeIds' };
          }
          cleanedTargets.push(item.trim());
        }
        if (cleanedTargets.length > 0) {
          targetNodeIds = cleanedTargets;
        }
      }

      let clientRequestId: string | undefined;
      if (p.clientRequestId !== undefined) {
        if (typeof p.clientRequestId !== 'string' || p.clientRequestId.length > 64) {
          return { ok: false, error: 'Invalid clientRequestId' };
        }
        const trimmedReqId = p.clientRequestId.trim();
        if (trimmedReqId) clientRequestId = trimmedReqId;
      }

      return {
        ok: true,
        msg: {
          type: 'job:submit',
          payload: {
            programKind,
            title: (p.title.trim() || programKind).slice(0, 80),
            params: sanitizedParams,
            customCode: programKind === 'custom-js' ? String(p.customCode) : undefined,
            targetNodeIds,
            clientRequestId,
          },
        },
      };
    }

    case 'job:cancel': {
      if (typeof p.jobId !== 'string' || !p.jobId.trim() || p.jobId.length > 64) {
        return { ok: false, error: 'Invalid jobId' };
      }
      return { ok: true, msg: { type: 'job:cancel', payload: { jobId: p.jobId } } };
    }

    case 'chunk:complete': {
      if (typeof p.jobId !== 'string' || !p.jobId.trim() || p.jobId.length > 64) {
        return { ok: false, error: 'Invalid jobId in chunk:complete' };
      }
      if (typeof p.chunkIndex !== 'number' || !Number.isInteger(p.chunkIndex) || p.chunkIndex < 0) {
        return { ok: false, error: 'Invalid chunkIndex' };
      }
      if (p.assignmentId !== undefined && typeof p.assignmentId !== 'string') {
        return { ok: false, error: 'Invalid assignmentId' };
      }
      const durationMs = sanitizeDurationMs(p.durationMs);
      if (durationMs === null) {
        return { ok: false, error: 'Invalid durationMs' };
      }
      return {
        ok: true,
        msg: {
          type: 'chunk:complete',
          payload: {
            jobId: p.jobId,
            chunkIndex: p.chunkIndex,
            assignmentId: typeof p.assignmentId === 'string' ? p.assignmentId.slice(0, 64) : undefined,
            durationMs,
            data: p.data,
          },
        },
      };
    }

    case 'chunk:error': {
      if (typeof p.jobId !== 'string' || !p.jobId.trim() || p.jobId.length > 64) {
        return { ok: false, error: 'Invalid jobId in chunk:error' };
      }
      if (typeof p.chunkIndex !== 'number' || !Number.isInteger(p.chunkIndex) || p.chunkIndex < 0) {
        return { ok: false, error: 'Invalid chunkIndex' };
      }
      if (typeof p.error !== 'string') {
        return { ok: false, error: 'Invalid error string' };
      }
      if (p.assignmentId !== undefined && typeof p.assignmentId !== 'string') {
        return { ok: false, error: 'Invalid assignmentId' };
      }
      return {
        ok: true,
        msg: {
          type: 'chunk:error',
          payload: {
            jobId: p.jobId,
            chunkIndex: p.chunkIndex,
            assignmentId: typeof p.assignmentId === 'string' ? p.assignmentId.slice(0, 64) : undefined,
            error: p.error.slice(0, 300),
          },
        },
      };
    }

    case 'discovery:announce': {
      if (
        typeof p.nodeId !== 'string' ||
        typeof p.name !== 'string' ||
        typeof p.platform !== 'string' ||
        !VALID_PLATFORMS.has(p.platform as DevicePlatform) ||
        typeof p.cores !== 'number' ||
        !Number.isFinite(p.cores) ||
        typeof p.clusterId !== 'string' ||
        !isRecord(p.signingPublicJwk) ||
        !isRecord(p.ecdhPublicJwk) ||
        typeof p.fingerprint !== 'string' ||
        typeof p.autoApproveSameCluster !== 'boolean' ||
        typeof p.timestamp !== 'number' ||
        !Number.isFinite(p.timestamp) ||
        typeof p.signature !== 'string'
      ) {
        return { ok: false, error: 'Malformed discovery beacon' };
      }
      return {
        ok: true,
        msg: {
          type: 'discovery:announce',
          payload: {
            nodeId: p.nodeId.trim().slice(0, 64),
            name: p.name.trim().slice(0, 40) || 'Device Node',
            platform: p.platform as DevicePlatform,
            cores: Math.max(1, Math.min(64, Math.floor(p.cores))),
            clusterId: sanitizeClusterId(p.clusterId),
            signingPublicJwk: p.signingPublicJwk as JsonWebKey,
            ecdhPublicJwk: p.ecdhPublicJwk as JsonWebKey,
            fingerprint: p.fingerprint.slice(0, 128),
            autoApproveSameCluster: p.autoApproveSameCluster,
            timestamp: p.timestamp,
            signature: p.signature.slice(0, 512),
            isLocalPeer: Boolean(p.isLocalPeer),
          },
        },
      };
    }

    case 'p2p:pair-request': {
      if (typeof p.targetNodeId !== 'string' || typeof p.targetClusterId !== 'string') {
        return { ok: false, error: 'Invalid pair request' };
      }
      return {
        ok: true,
        msg: {
          type: 'p2p:pair-request',
          payload: {
            targetNodeId: p.targetNodeId.slice(0, 64),
            targetClusterId: sanitizeClusterId(p.targetClusterId),
          },
        },
      };
    }

    case 'p2p:pair-response': {
      if (
        typeof p.targetNodeId !== 'string' ||
        typeof p.accepted !== 'boolean' ||
        typeof p.clusterId !== 'string'
      ) {
        return { ok: false, error: 'Invalid pair response' };
      }
      return {
        ok: true,
        msg: {
          type: 'p2p:pair-response',
          payload: {
            targetNodeId: p.targetNodeId.slice(0, 64),
            accepted: p.accepted,
            clusterId: sanitizeClusterId(p.clusterId),
          },
        },
      };
    }

    case 'p2p:rtc-signal': {
      if (
        typeof p.targetNodeId !== 'string' ||
        typeof p.signalType !== 'string' ||
        !VALID_SIGNAL_TYPES.has(p.signalType)
      ) {
        return { ok: false, error: 'Invalid rtc signal' };
      }
      return {
        ok: true,
        msg: {
          type: 'p2p:rtc-signal',
          payload: {
            targetNodeId: p.targetNodeId.slice(0, 64),
            signalType: p.signalType as 'offer' | 'answer' | 'ice' | 'ping' | 'pong',
            data: p.data,
          },
        },
      };
    }

    default:
      return { ok: false, error: `Unknown message type: ${String(raw.type)}` };
  }
}

export function validateMandelbrotTilePayload(
  data: unknown,
  meta: NonNullable<ComputeJob['mandelbrotMeta']>,
):
  | {
      ok: true;
      tileCol: number;
      tileRow: number;
      pxWidth: number;
      pxHeight: number;
      rgbaBase64: string;
    }
  | { ok: false; error: string } {
  if (!isRecord(data)) {
    return { ok: false, error: 'Mandelbrot tile payload must be an object' };
  }
  const tileCol = data.tileCol;
  const tileRow = data.tileRow;
  const pxWidth = data.pxWidth;
  const pxHeight = data.pxHeight;

  if (
    typeof tileCol !== 'number' ||
    !Number.isInteger(tileCol) ||
    tileCol < 0 ||
    tileCol >= meta.cols ||
    typeof tileRow !== 'number' ||
    !Number.isInteger(tileRow) ||
    tileRow < 0 ||
    tileRow >= meta.rows
  ) {
    return { ok: false, error: 'Mandelbrot tile coordinates out of range' };
  }

  if (
    typeof pxWidth !== 'number' ||
    !Number.isInteger(pxWidth) ||
    pxWidth < 1 ||
    pxWidth > meta.tileSize ||
    typeof pxHeight !== 'number' ||
    !Number.isInteger(pxHeight) ||
    pxHeight < 1 ||
    pxHeight > meta.tileSize
  ) {
    return { ok: false, error: 'Invalid Mandelbrot tile dimensions' };
  }

  if (
    tileCol * meta.tileSize + pxWidth > meta.width ||
    tileRow * meta.tileSize + pxHeight > meta.height
  ) {
    return { ok: false, error: 'Mandelbrot tile exceeds job canvas bounds' };
  }

  const expectedBytes = pxWidth * pxHeight * 4;

  if (typeof data.rgbaBase64 === 'string') {
    try {
      const bin = atob(data.rgbaBase64);
      if (bin.length !== expectedBytes) {
        return { ok: false, error: 'Mandelbrot base64 RGBA byte length mismatch' };
      }
      return {
        ok: true,
        tileCol,
        tileRow,
        pxWidth,
        pxHeight,
        rgbaBase64: data.rgbaBase64,
      };
    } catch {
      return { ok: false, error: 'Malformed base64 RGBA tile' };
    }
  }

  if (Array.isArray(data.rgba) && data.rgba.length === expectedBytes) {
    const bytes = new Uint8Array(expectedBytes);
    for (let i = 0; i < expectedBytes; i++) {
      const v = data.rgba[i];
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        return { ok: false, error: 'Invalid RGBA byte value' };
      }
      bytes[i] = Math.max(0, Math.min(255, Math.round(v)));
    }
    const chunkSize = 0x8000;
    const parts: string[] = [];
    for (let i = 0; i < bytes.length; i += chunkSize) {
      parts.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
    }
    return {
      ok: true,
      tileCol,
      tileRow,
      pxWidth,
      pxHeight,
      rgbaBase64: btoa(parts.join('')),
    };
  }

  return { ok: false, error: 'Missing valid Mandelbrot RGBA pixel buffer' };
}
