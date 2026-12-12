import { useCallback, useEffect, useRef, useState } from 'react';
import {
  deriveSasCode,
  formatShortFingerprint,
  generateNodeIdentity,
  signDiscoveryBeacon,
  verifyDiscoveryBeacon,
  type DiscoveryBeaconPayload,
  type NodeCryptoIdentity,
} from '../shared/p2pCrypto.ts';
import type {
  ClientWsMessage,
  ClusterNode,
  ComputeJob,
  DiscoveredPeer,
  MandelbrotTileEvent,
  MdnsStatusPayload,
  NodePowerMode,
  PairingRequestEvent,
  ProgramKind,
  ServerWsMessage,
  WorkChunk,
} from '../shared/types.ts';
import {
  detectDevicePlatform,
  getInitialClusterId,
  getOrCreateNodeId,
  getStoredDeviceName,
} from '../utils/deviceInfo';
import { loadOrCreateNodeIdentity } from '../utils/keyStore';

export const MAX_LOCAL_SIMULATED_PEERS = 4;
const WORKER_WATCHDOG_TIMEOUT_MS = 120_000;
const MAX_CACHED_TILE_JOBS = 3;

interface WorkerResponseMsg {
  jobId: string;
  chunkIndex: number;
  assignmentId?: string;
  durationMs?: number;
  data?: unknown;
  error?: string;
}

interface WorkerSlot {
  worker: Worker;
  busy: boolean;
  chunk: WorkChunk | null;
  startedAt: number | null;
  retiring: boolean;
}

interface BatteryManagerLike extends EventTarget {
  level: number;
  charging: boolean;
}

interface WakeLockSentinelLike {
  release: () => Promise<void>;
  addEventListener: (type: string, listener: () => void) => void;
}

interface LocalPeerHandle {
  id: string;
  name: string;
  ws: WebSocket;
  slots: WorkerSlot[];
  queue: WorkChunk[];
  rtcMap: Map<string, { pc: RTCPeerConnection; pendingIce: RTCIceCandidateInit[]; makingOffer: boolean }>;
  identity: NodeCryptoIdentity | null;
}

interface RtcPeerEntry {
  pc: RTCPeerConnection;
  dc: RTCDataChannel | null;
  pendingIce: RTCIceCandidateInit[];
  fallbackTimer?: number;
  makingOffer: boolean;
}

function readTokenFromHash(): string {
  if (typeof window === 'undefined') return '';
  try {
    const rawHash = window.location.hash.startsWith('#')
      ? window.location.hash.slice(1)
      : window.location.hash;
    const params = new URLSearchParams(rawHash);
    return (params.get('token') ?? '').trim();
  } catch {
    return '';
  }
}

function writeTokenToHash(token: string) {
  if (typeof window === 'undefined' || !token) return;
  try {
    const url = new URL(window.location.href);
    const hashParams = new URLSearchParams(url.hash.startsWith('#') ? url.hash.slice(1) : url.hash);
    hashParams.set('token', token);
    url.hash = hashParams.toString();
    window.history.replaceState({}, '', url.toString());
  } catch {
    // ignore history errors
  }
}

function getInitialCustomCodePreference(): boolean {
  try {
    return localStorage.getItem('pocketgrid_accepts_custom_code') === 'true';
  } catch {
    return false;
  }
}

function mergeTilesDedup(
  existing: MandelbrotTileEvent[],
  incoming: MandelbrotTileEvent[],
): MandelbrotTileEvent[] {
  if (incoming.length === 0) return existing;
  const map = new Map<string, MandelbrotTileEvent>();
  for (const t of existing) {
    map.set(`${t.tileCol}:${t.tileRow}`, t);
  }
  for (const t of incoming) {
    map.set(`${t.tileCol}:${t.tileRow}`, t);
  }
  return Array.from(map.values());
}

function capTileJobsMap(
  next: Record<string, MandelbrotTileEvent[]>,
  latestJobId: string,
  orderRef: string[],
): Record<string, MandelbrotTileEvent[]> {
  const filteredOrder = orderRef.filter((id) => id !== latestJobId);
  filteredOrder.push(latestJobId);
  while (filteredOrder.length > MAX_CACHED_TILE_JOBS) {
    const oldest = filteredOrder.shift();
    if (oldest) {
      delete next[oldest];
    }
  }
  orderRef.length = 0;
  orderRef.push(...filteredOrder);
  return next;
}

export function useClusterClient() {
  const platform = useRef(detectDevicePlatform()).current;
  const hardwareCores = useRef(
    typeof navigator !== 'undefined' ? Math.max(1, navigator.hardwareConcurrency || 4) : 4,
  ).current;
  const memoryGb = useRef<number | null>(
    typeof navigator !== 'undefined' && 'deviceMemory' in navigator
      ? Number((navigator as unknown as { deviceMemory?: number }).deviceMemory ?? 0) || null
      : null,
  ).current;

  const nodeId = useRef(getOrCreateNodeId()).current;

  const [clusterToken, setClusterToken] = useState<string>(() => readTokenFromHash());
  const [authReady, setAuthReady] = useState<boolean>(() => Boolean(readTokenFromHash()));
  const [authRequired, setAuthRequired] = useState<boolean>(false);

  const [clusterId, setClusterIdState] = useState<string>(() => getInitialClusterId());
  const [deviceName, setDeviceNameState] = useState<string>(() =>
    getStoredDeviceName(platform, hardwareCores),
  );
  const [activeThreads, setActiveThreadsState] = useState<number>(() =>
    Math.max(1, Math.min(8, Math.ceil(hardwareCores / 2))),
  );
  const [powerMode, setPowerModeState] = useState<NodePowerMode>('active');
  const [acceptsCustomCode, setAcceptsCustomCodeState] = useState<boolean>(() =>
    getInitialCustomCodePreference(),
  );
  const [batteryLevel, setBatteryLevel] = useState<number | null>(null);
  const [batterySupported, setBatterySupported] = useState<boolean>(false);
  const [isCharging, setIsCharging] = useState<boolean | null>(null);
  const [wakeLockActive, setWakeLockActive] = useState<boolean>(false);
  const [wakeLockSupported, setWakeLockSupported] = useState<boolean>(false);
  const isSecureContext =
    typeof window === 'undefined' ? true : window.isSecureContext;
  const [gpuAvailable, setGpuAvailable] = useState<boolean>(false);
  const [gpuChecked, setGpuChecked] = useState<boolean>(false);

  const [connectionState, setConnectionState] = useState<
    'connecting' | 'connected' | 'reconnecting' | 'auth-required'
  >('connecting');
  const [nodes, setNodes] = useState<ClusterNode[]>([]);
  const [jobs, setJobs] = useState<ComputeJob[]>([]);
  const [tilesByJob, setTilesByJob] = useState<Record<string, MandelbrotTileEvent[]>>({});
  const [lastError, setLastError] = useState<string | null>(null);
  const [localPeerIds, setLocalPeerIds] = useState<string[]>([]);

  // P2P Discovery & Identity state
  const [identity, setIdentity] = useState<NodeCryptoIdentity | null>(null);
  const [identityPersisted, setIdentityPersisted] = useState<boolean>(false);
  const [identityNotice, setIdentityNotice] = useState<string | null>(null);
  const [autoApproveNearby, setAutoApproveNearby] = useState<boolean>(false);
  const [discoveredPeers, setDiscoveredPeers] = useState<DiscoveredPeer[]>([]);
  const [mdnsStatus, setMdnsStatus] = useState<MdnsStatusPayload | null>(null);
  const [incomingPairRequests, setIncomingPairRequests] = useState<PairingRequestEvent[]>([]);
  const [p2pStatusByNode, setP2pStatusByNode] = useState<
    Record<string, { status: 'idle' | 'pairing' | 'connecting' | 'connected' | 'relay' | 'rejected'; rttMs: number | null }>
  >({});

  const wsRef = useRef<WebSocket | null>(null);
  const tokenRef = useRef<string>(clusterToken);
  tokenRef.current = clusterToken;

  const workerSlotsRef = useRef<WorkerSlot[]>([]);
  const chunkQueueRef = useRef<WorkChunk[]>([]);
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);
  const localPeersRef = useRef<Map<string, LocalPeerHandle>>(new Map());
  const fetchedTileJobsRef = useRef<Set<string>>(new Set());
  const tileJobOrderRef = useRef<string[]>([]);
  const discoverySeqRef = useRef<number>(0);
  const rtcPeersRef = useRef<Map<string, RtcPeerEntry>>(new Map());
  const identityRef = useRef<NodeCryptoIdentity | null>(null);
  identityRef.current = identity;

  const latestConfigRef = useRef({
    clusterId,
    deviceName,
    activeThreads,
    powerMode,
    acceptsCustomCode,
    gpuAvailable,
    batteryLevel,
    isCharging,
    wakeLockActive,
    autoApproveNearby,
  });
  latestConfigRef.current = {
    clusterId,
    deviceName,
    activeThreads,
    powerMode,
    acceptsCustomCode,
    gpuAvailable,
    batteryLevel,
    isCharging,
    wakeLockActive,
    autoApproveNearby,
  };

  // Bootstrap coordinator session token if URL fragment has no #token=
  useEffect(() => {
    if (clusterToken) {
      setAuthReady(true);
      setAuthRequired(false);
      return;
    }

    let active = true;
    fetch('/api/auth/bootstrap', { method: 'POST' })
      .then(async (res) => {
        if (!active) return;
        if (res.ok) {
          const data = (await res.json()) as { token?: string };
          if (data.token) {
            setClusterToken(data.token);
            tokenRef.current = data.token;
            writeTokenToHash(data.token);
            setAuthRequired(false);
            setAuthReady(true);
            return;
          }
        }
        setAuthRequired(true);
        setAuthReady(true);
        setConnectionState('auth-required');
      })
      .catch(() => {
        if (!active) return;
        setAuthRequired(true);
        setAuthReady(true);
        setConnectionState('auth-required');
      });

    return () => {
      active = false;
    };
  }, [clusterToken]);

  // Load or generate persistent non-extractable ECDSA + ECDH P-256 identity in IndexedDB
  useEffect(() => {
    let active = true;
    loadOrCreateNodeIdentity().then((res) => {
      if (!active) return;
      setIdentity(res.identity);
      setIdentityPersisted(res.persisted);
      setIdentityNotice(res.notice);
    });
    return () => {
      active = false;
    };
  }, []);

  const sendWs = useCallback((msg: ClientWsMessage): boolean => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }, []);

  const announceDiscoveryBeacon = useCallback(async () => {
    const id = identityRef.current;
    if (!id || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
    const cfg = latestConfigRef.current;
    const payload: DiscoveryBeaconPayload = {
      nodeId,
      name: cfg.deviceName,
      platform,
      cores: hardwareCores,
      clusterId: cfg.clusterId,
      signingPublicJwk: id.signingPublicJwk,
      ecdhPublicJwk: id.ecdhPublicJwk,
      fingerprint: id.fingerprint,
      autoApproveSameCluster: cfg.autoApproveNearby,
      timestamp: Date.now(),
    };
    const signature = await signDiscoveryBeacon(payload, id.signingPrivateKey);
    sendWs({
      type: 'discovery:announce',
      payload: { ...payload, signature },
    });
  }, [hardwareCores, nodeId, platform, sendWs]);

  // Re-announce signed discovery beacon whenever identity or device metadata updates
  useEffect(() => {
    if (connectionState === 'connected' && identity) {
      void announceDiscoveryBeacon();
    }
  }, [announceDiscoveryBeacon, autoApproveNearby, clusterId, connectionState, deviceName, identity]);

  // WebRTC PeerConnection helper with glare rollback & honest pong-verified WS relay fallback
  const setupRtcPeer = useCallback(
    (remoteNodeId: string, isInitiator: boolean): RtcPeerEntry => {
      const existing = rtcPeersRef.current.get(remoteNodeId);
      if (existing) {
        if (existing.fallbackTimer !== undefined) window.clearTimeout(existing.fallbackTimer);
        existing.pc.close();
        rtcPeersRef.current.delete(remoteNodeId);
      }

      const isLocalOrigin =
        window.location.hostname === 'localhost' ||
        window.location.hostname === '127.0.0.1' ||
        window.location.hostname.startsWith('192.168.') ||
        window.location.hostname.startsWith('10.');

      const pc = new RTCPeerConnection({
        iceServers: isLocalOrigin ? [] : [{ urls: 'stun:stun.l.google.com:19302' }],
      });
      const entry: RtcPeerEntry = { pc, dc: null, pendingIce: [], makingOffer: false };
      rtcPeersRef.current.set(remoteNodeId, entry);

      setP2pStatusByNode((prev) => ({
        ...prev,
        [remoteNodeId]: { status: 'connecting', rttMs: prev[remoteNodeId]?.rttMs ?? null },
      }));

      // Probe WS relay RTT after 2.5s if WebRTC DataChannel has not opened;
      // status upgrades to 'relay' ONLY when a real 'pong' returns.
      entry.fallbackTimer = window.setTimeout(() => {
        if (!entry.dc || entry.dc.readyState !== 'open') {
          sendWs({
            type: 'p2p:rtc-signal',
            payload: {
              targetNodeId: remoteNodeId,
              signalType: 'ping',
              data: { sentAt: performance.now() },
            },
          });
        }
      }, 2500);

      const wireDataChannel = (dc: RTCDataChannel) => {
        entry.dc = dc;
        dc.onopen = () => {
          if (entry.fallbackTimer !== undefined) {
            window.clearTimeout(entry.fallbackTimer);
            entry.fallbackTimer = undefined;
          }
          setP2pStatusByNode((prev) => ({
            ...prev,
            [remoteNodeId]: { status: 'connected', rttMs: prev[remoteNodeId]?.rttMs ?? null },
          }));
          try {
            dc.send(JSON.stringify({ type: 'p2p:ping', sentAt: performance.now() }));
          } catch {
            // ignore
          }
        };
        dc.onmessage = (ev) => {
          try {
            const parsed = JSON.parse(String(ev.data)) as {
              type: string;
              sentAt?: number;
            };
            if (parsed.type === 'p2p:ping') {
              dc.send(JSON.stringify({ type: 'p2p:pong', sentAt: parsed.sentAt }));
            } else if (parsed.type === 'p2p:pong' && typeof parsed.sentAt === 'number') {
              const rtt = Math.max(1, Math.round(performance.now() - parsed.sentAt));
              setP2pStatusByNode((prev) => ({
                ...prev,
                [remoteNodeId]: { status: 'connected', rttMs: rtt },
              }));
            }
          } catch {
            // ignore
          }
        };
        dc.onclose = () => {
          setP2pStatusByNode((prev) => ({
            ...prev,
            [remoteNodeId]: { status: 'idle', rttMs: null },
          }));
        };
      };

      pc.onicecandidate = (ev) => {
        if (ev.candidate) {
          sendWs({
            type: 'p2p:rtc-signal',
            payload: {
              targetNodeId: remoteNodeId,
              signalType: 'ice',
              data: ev.candidate.toJSON(),
            },
          });
        }
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'connected') {
          if (entry.fallbackTimer !== undefined) {
            window.clearTimeout(entry.fallbackTimer);
            entry.fallbackTimer = undefined;
          }
          setP2pStatusByNode((prev) => ({
            ...prev,
            [remoteNodeId]: { status: 'connected', rttMs: prev[remoteNodeId]?.rttMs ?? null },
          }));
        } else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          setP2pStatusByNode((prev) => {
            if (prev[remoteNodeId]?.status === 'relay') return prev;
            return {
              ...prev,
              [remoteNodeId]: { status: 'idle', rttMs: null },
            };
          });
        }
      };

      if (isInitiator) {
        const dc = pc.createDataChannel('pocketgrid-p2p', { ordered: true });
        wireDataChannel(dc);
        entry.makingOffer = true;
        pc.createOffer()
          .then((offer) => pc.setLocalDescription(offer).then(() => offer))
          .then((offer) => {
            sendWs({
              type: 'p2p:rtc-signal',
              payload: {
                targetNodeId: remoteNodeId,
                signalType: 'offer',
                data: offer,
              },
            });
          })
          .catch(() => {
            // ignore SDP errors
          })
          .finally(() => {
            entry.makingOffer = false;
          });
      } else {
        pc.ondatachannel = (ev) => {
          wireDataChannel(ev.channel);
        };
      }

      return entry;
    },
    [sendWs],
  );

  const dispatchQueuedChunks = useCallback(() => {
    const slots = workerSlotsRef.current;
    const queue = chunkQueueRef.current;

    while (queue.length > 0) {
      const slot = slots.find((s) => !s.busy && !s.retiring);
      if (!slot) break;
      const nextChunk = queue.shift()!;
      slot.busy = true;
      slot.chunk = nextChunk;
      slot.startedAt = Date.now();
      slot.worker.postMessage(nextChunk);
    }
  }, []);

  const createWorkerSlot = useCallback((): WorkerSlot => {
    const slot: WorkerSlot = {
      worker: new Worker(new URL('../workers/computeWorker.ts', import.meta.url), {
        type: 'module',
      }),
      busy: false,
      chunk: null,
      startedAt: null,
      retiring: false,
    };

    const retireOrContinue = () => {
      if (slot.retiring) {
        slot.worker.terminate();
        const idx = workerSlotsRef.current.indexOf(slot);
        if (idx !== -1) {
          workerSlotsRef.current.splice(idx, 1);
        }
      } else {
        dispatchQueuedChunks();
      }
    };

    slot.worker.onmessage = (ev: MessageEvent<WorkerResponseMsg>) => {
      const finishedChunk = slot.chunk;
      slot.busy = false;
      slot.chunk = null;
      slot.startedAt = null;

      const { jobId, chunkIndex, assignmentId, durationMs, data, error } = ev.data;
      if (error) {
        sendWs({
          type: 'chunk:error',
          payload: {
            jobId,
            chunkIndex,
            assignmentId: assignmentId ?? finishedChunk?.assignmentId,
            error,
          },
        });
      } else {
        sendWs({
          type: 'chunk:complete',
          payload: {
            jobId,
            chunkIndex,
            assignmentId: assignmentId ?? finishedChunk?.assignmentId,
            durationMs: durationMs ?? 1,
            data,
          },
        });
      }

      retireOrContinue();
    };

    slot.worker.onerror = (err) => {
      const failedChunk = slot.chunk;
      slot.busy = false;
      slot.chunk = null;
      slot.startedAt = null;

      if (failedChunk) {
        sendWs({
          type: 'chunk:error',
          payload: {
            jobId: failedChunk.jobId,
            chunkIndex: failedChunk.chunkIndex,
            assignmentId: failedChunk.assignmentId,
            error: err.message || 'Compute worker crashed',
          },
        });
      }
      setLastError(err.message || 'Compute worker encountered an error');

      slot.worker.terminate();
      const idx = workerSlotsRef.current.indexOf(slot);
      if (slot.retiring) {
        if (idx !== -1) workerSlotsRef.current.splice(idx, 1);
      } else if (idx !== -1) {
        workerSlotsRef.current[idx] = createWorkerSlot();
        dispatchQueuedChunks();
      }
    };

    return slot;
  }, [dispatchQueuedChunks, sendWs]);

  // Maintain Web Worker pool matching activeThreads with graceful retirement
  useEffect(() => {
    const targetCount = Math.max(1, Math.min(16, activeThreads));
    const slots = workerSlotsRef.current;

    // Un-retire existing idle/busy workers if user slides threads back up
    for (const slot of slots) {
      slot.retiring = false;
    }

    const activeSlotsCount = () => slots.filter((s) => !s.retiring).length;

    while (activeSlotsCount() < targetCount) {
      slots.push(createWorkerSlot());
    }

    for (let i = slots.length - 1; i >= 0 && activeSlotsCount() > targetCount; i--) {
      const slot = slots[i];
      if (!slot.retiring) {
        if (!slot.busy) {
          slot.worker.terminate();
          slots.splice(i, 1);
        } else {
          slot.retiring = true;
        }
      }
    }

    dispatchQueuedChunks();
  }, [activeThreads, createWorkerSlot, dispatchQueuedChunks]);

  // Client worker watchdog: terminate and respawn workers running > 120s
  useEffect(() => {
    const timer = window.setInterval(() => {
      const now = Date.now();
      const slots = workerSlotsRef.current;
      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i];
        if (slot.busy && slot.startedAt !== null && now - slot.startedAt > WORKER_WATCHDOG_TIMEOUT_MS) {
          const hungChunk = slot.chunk;
          slot.worker.terminate();
          slot.busy = false;
          slot.chunk = null;
          slot.startedAt = null;

          if (hungChunk) {
            sendWs({
              type: 'chunk:error',
              payload: {
                jobId: hungChunk.jobId,
                chunkIndex: hungChunk.chunkIndex,
                assignmentId: hungChunk.assignmentId,
                error: 'Worker exceeded 120s watchdog timeout',
              },
            });
          }

          if (slot.retiring) {
            slots.splice(i, 1);
            i--;
          } else {
            slots[i] = createWorkerSlot();
          }
          dispatchQueuedChunks();
        }
      }
    }, 5_000);

    return () => window.clearInterval(timer);
  }, [createWorkerSlot, dispatchQueuedChunks, sendWs]);

  // Cleanup workers, peers, and WebRTC channels on unmount
  useEffect(() => {
    return () => {
      for (const slot of workerSlotsRef.current) {
        slot.worker.terminate();
      }
      workerSlotsRef.current = [];
      for (const peer of localPeersRef.current.values()) {
        peer.ws.close();
        for (const s of peer.slots) s.worker.terminate();
        for (const rtc of peer.rtcMap.values()) rtc.pc.close();
      }
      localPeersRef.current.clear();
      for (const rtc of rtcPeersRef.current.values()) {
        if (rtc.fallbackTimer !== undefined) window.clearTimeout(rtc.fallbackTimer);
        rtc.pc.close();
      }
      rtcPeersRef.current.clear();
    };
  }, []);

  // Monitor Battery Status API if supported
  useEffect(() => {
    const nav = navigator as unknown as {
      getBattery?: () => Promise<BatteryManagerLike>;
    };
    if (typeof nav.getBattery !== 'function') {
      setBatterySupported(false);
      return;
    }

    setBatterySupported(true);
    let batteryObj: BatteryManagerLike | null = null;
    const syncBattery = () => {
      if (!batteryObj) return;
      const level = Number(batteryObj.level.toFixed(2));
      const charging = Boolean(batteryObj.charging);
      setBatteryLevel(level);
      setIsCharging(charging);
      sendWs({
        type: 'node:update',
        payload: { batteryLevel: level, isCharging: charging },
      });
    };

    nav.getBattery()
      .then((bat) => {
        batteryObj = bat;
        syncBattery();
        bat.addEventListener('levelchange', syncBattery);
        bat.addEventListener('chargingchange', syncBattery);
      })
      .catch(() => {
        setBatterySupported(false);
      });

    return () => {
      if (batteryObj) {
        batteryObj.removeEventListener('levelchange', syncBattery);
        batteryObj.removeEventListener('chargingchange', syncBattery);
      }
    };
  }, [sendWs]);

  useEffect(() => {
    setWakeLockSupported(
      typeof navigator !== 'undefined' &&
        typeof window !== 'undefined' &&
        window.isSecureContext &&
        'wakeLock' in navigator,
    );
  }, []);

  // Probe real WebGPU adapter availability (only true in secure context with a working adapter)
  useEffect(() => {
    let active = true;
    const navGpu =
      typeof navigator !== 'undefined'
        ? (
            navigator as unknown as {
              gpu?: {
                requestAdapter?: (opts?: { powerPreference?: string }) => Promise<unknown | null>;
              };
            }
          ).gpu
        : undefined;

    if (!isSecureContext || !navGpu || typeof navGpu.requestAdapter !== 'function') {
      setGpuAvailable(false);
      setGpuChecked(true);
      return;
    }

    navGpu
      .requestAdapter({ powerPreference: 'high-performance' })
      .then((adapter) => {
        if (!active) return;
        const available = Boolean(adapter);
        setGpuAvailable(available);
        setGpuChecked(true);
        sendWs({ type: 'node:update', payload: { gpuAvailable: available } });
      })
      .catch(() => {
        if (!active) return;
        setGpuAvailable(false);
        setGpuChecked(true);
        sendWs({ type: 'node:update', payload: { gpuAvailable: false } });
      });

    return () => {
      active = false;
    };
  }, [isSecureContext, sendWs]);

  const toggleWakeLock = useCallback(async () => {
    const nav = navigator as unknown as {
      wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinelLike> };
    };
    if (!nav.wakeLock) return;

    if (wakeLockRef.current) {
      try {
        await wakeLockRef.current.release();
      } catch {
        // ignore
      }
      wakeLockRef.current = null;
      setWakeLockActive(false);
      sendWs({ type: 'node:update', payload: { wakeLockActive: false } });
      return;
    }

    try {
      const sentinel = await nav.wakeLock.request('screen');
      wakeLockRef.current = sentinel;
      setWakeLockActive(true);
      sendWs({ type: 'node:update', payload: { wakeLockActive: true } });
      sentinel.addEventListener('release', () => {
        wakeLockRef.current = null;
        setWakeLockActive(false);
        sendWs({ type: 'node:update', payload: { wakeLockActive: false } });
      });
    } catch {
      setLastError('Screen Wake Lock requires active tab visibility on HTTPS or localhost.');
    }
  }, [sendWs]);

  // Primary WebSocket connection with automatic reconnect
  useEffect(() => {
    if (!authReady || !clusterToken) {
      if (authRequired) setConnectionState('auth-required');
      return;
    }

    let closedByCleanup = false;
    let reconnectTimer: number | null = null;
    let attempt = 0;

    const connect = () => {
      if (closedByCleanup) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${proto}//${window.location.host}/ws`;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;
      setConnectionState(attempt === 0 ? 'connecting' : 'reconnecting');

      ws.onopen = () => {
        attempt = 0;
        setConnectionState('connected');
        setLastError(null);
        const cfg = latestConfigRef.current;
        ws.send(
          JSON.stringify({
            type: 'node:register',
            payload: {
              token: tokenRef.current,
              clusterId: cfg.clusterId,
              nodeId,
              name: cfg.deviceName,
              platform,
              cores: hardwareCores,
              activeThreads: cfg.activeThreads,
              memoryGb,
              batteryLevel: cfg.batteryLevel,
              isCharging: cfg.isCharging,
              wakeLockActive: cfg.wakeLockActive,
              powerMode: cfg.powerMode,
              acceptsCustomCode: cfg.acceptsCustomCode,
              gpuAvailable: cfg.gpuAvailable,
            },
          } satisfies ClientWsMessage),
        );
        void announceDiscoveryBeacon();
      };

      ws.onmessage = async (event) => {
        let msg: ServerWsMessage;
        try {
          msg = JSON.parse(String(event.data)) as ServerWsMessage;
        } catch {
          return;
        }

        if (msg.type === 'cluster:state') {
          setNodes(msg.payload.nodes);
          setJobs(msg.payload.jobs);
        } else if (msg.type === 'job:updated') {
          const updated = msg.payload;
          setJobs((prev) => {
            const idx = prev.findIndex((j) => j.id === updated.id);
            if (idx === -1) return [updated, ...prev];
            const copy = [...prev];
            copy[idx] = updated;
            return copy;
          });
        } else if (msg.type === 'chunk:assign') {
          chunkQueueRef.current.push(msg.payload);
          dispatchQueuedChunks();
        } else if (msg.type === 'mandelbrot:tile') {
          const tile = msg.payload;
          setTilesByJob((prev) => {
            const updated = {
              ...prev,
              [tile.jobId]: mergeTilesDedup(prev[tile.jobId] ?? [], [tile]),
            };
            return capTileJobsMap(updated, tile.jobId, tileJobOrderRef.current);
          });
        } else if (msg.type === 'discovery:peers') {
          const seq = ++discoverySeqRef.current;
          setMdnsStatus(msg.payload.mdns);
          const id = identityRef.current;
          const verifiedPeers: DiscoveredPeer[] = [];
          for (const peer of msg.payload.peers) {
            if (peer.nodeId === nodeId) continue;
            const ok = await verifyDiscoveryBeacon(
              {
                nodeId: peer.nodeId,
                name: peer.name,
                platform: peer.platform,
                cores: peer.cores,
                clusterId: peer.clusterId,
                signingPublicJwk: peer.signingPublicJwk,
                ecdhPublicJwk: peer.ecdhPublicJwk,
                fingerprint: peer.fingerprint,
                autoApproveSameCluster: peer.autoApproveSameCluster,
                timestamp: peer.timestamp,
              },
              peer.signature,
            );
            if (!ok) continue;

            let sasCode: string | undefined;
            if (id && peer.ecdhPublicJwk) {
              try {
                sasCode = await deriveSasCode(
                  id.ecdhPrivateKey,
                  peer.ecdhPublicJwk,
                  id.fingerprint,
                  peer.fingerprint,
                );
              } catch {
                // ignore
              }
            }
            verifiedPeers.push({
              ...peer,
              verified: true,
              sasCode,
            });
          }
          if (seq === discoverySeqRef.current) {
            setDiscoveredPeers(verifiedPeers);
          }
        } else if (msg.type === 'p2p:pair-request') {
          const req = msg.payload;
          const id = identityRef.current;
          let sasCode: string | undefined;
          if (id && req.fromEcdhPublicJwk) {
            try {
              sasCode = await deriveSasCode(
                id.ecdhPrivateKey,
                req.fromEcdhPublicJwk,
                id.fingerprint,
                req.fromFingerprint,
              );
            } catch {
              // ignore
            }
          }
          if (latestConfigRef.current.autoApproveNearby) {
            sendWs({
              type: 'p2p:pair-response',
              payload: {
                targetNodeId: req.fromNodeId,
                accepted: true,
                clusterId: req.targetClusterId,
              },
            });
            if (req.targetClusterId !== latestConfigRef.current.clusterId) {
              switchCluster(req.targetClusterId);
            }
          } else {
            setIncomingPairRequests((prev) => {
              if (prev.some((p) => p.fromNodeId === req.fromNodeId)) return prev;
              return [...prev, { ...req, sasCode }];
            });
          }
        } else if (msg.type === 'p2p:pair-response') {
          const resp = msg.payload;
          if (resp.accepted) {
            setupRtcPeer(resp.fromNodeId, true);
          } else {
            setP2pStatusByNode((prev) => ({
              ...prev,
              [resp.fromNodeId]: { status: 'rejected', rttMs: null },
            }));
          }
        } else if (msg.type === 'p2p:rtc-signal') {
          const sig = msg.payload;
          if (sig.signalType === 'ping') {
            sendWs({
              type: 'p2p:rtc-signal',
              payload: {
                targetNodeId: sig.fromNodeId,
                signalType: 'pong',
                data: sig.data,
              },
            });
            return;
          }
          if (sig.signalType === 'pong') {
            const payloadData = sig.data as { sentAt?: number } | undefined;
            if (payloadData && typeof payloadData.sentAt === 'number') {
              const rtt = Math.max(1, Math.round(performance.now() - payloadData.sentAt));
              setP2pStatusByNode((prev) => ({
                ...prev,
                [sig.fromNodeId]: {
                  status: prev[sig.fromNodeId]?.status === 'connected' ? 'connected' : 'relay',
                  rttMs: rtt,
                },
              }));
            }
            return;
          }
          let entry = rtcPeersRef.current.get(sig.fromNodeId);
          if (!entry && sig.signalType === 'offer') {
            entry = setupRtcPeer(sig.fromNodeId, false);
          }
          if (!entry) return;
          try {
            if (sig.signalType === 'offer') {
              const polite = nodeId.localeCompare(sig.fromNodeId) < 0;
              const offerCollision =
                entry.makingOffer || entry.pc.signalingState !== 'stable';
              if (offerCollision && !polite) {
                return;
              }
              if (offerCollision && polite) {
                await entry.pc.setLocalDescription({ type: 'rollback' });
              }
              await entry.pc.setRemoteDescription(
                new RTCSessionDescription(sig.data as RTCSessionDescriptionInit),
              );
              for (const cand of entry.pendingIce.splice(0)) {
                await entry.pc.addIceCandidate(new RTCIceCandidate(cand));
              }
              const answer = await entry.pc.createAnswer();
              await entry.pc.setLocalDescription(answer);
              sendWs({
                type: 'p2p:rtc-signal',
                payload: {
                  targetNodeId: sig.fromNodeId,
                  signalType: 'answer',
                  data: answer,
                },
              });
            } else if (sig.signalType === 'answer') {
              await entry.pc.setRemoteDescription(
                new RTCSessionDescription(sig.data as RTCSessionDescriptionInit),
              );
              for (const cand of entry.pendingIce.splice(0)) {
                await entry.pc.addIceCandidate(new RTCIceCandidate(cand));
              }
            } else if (sig.signalType === 'ice' && sig.data) {
              const cand = sig.data as RTCIceCandidateInit;
              if (entry.pc.remoteDescription) {
                await entry.pc.addIceCandidate(new RTCIceCandidate(cand));
              } else {
                entry.pendingIce.push(cand);
              }
            }
          } catch {
            // ignore transient ICE race
          }
        } else if (msg.type === 'error') {
          if (msg.payload.code === 'AUTH_INVALID' || msg.payload.code === 'AUTH_REQUIRED') {
            setAuthRequired(true);
            setConnectionState('auth-required');
          }
          setLastError(msg.payload.message);
        }
      };

      ws.onclose = (closeEvent) => {
        chunkQueueRef.current = [];
        if (closedByCleanup) return;
        if (closeEvent.code === 4001) {
          setAuthRequired(true);
          setConnectionState('auth-required');
          return;
        }
        setConnectionState('reconnecting');
        attempt++;
        const delay = Math.min(5000, 500 * attempt);
        reconnectTimer = window.setTimeout(connect, delay);
      };
    };

    connect();

    return () => {
      closedByCleanup = true;
      chunkQueueRef.current = [];
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      wsRef.current?.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    announceDiscoveryBeacon,
    authReady,
    authRequired,
    clusterId,
    clusterToken,
    dispatchQueuedChunks,
    hardwareCores,
    memoryGb,
    nodeId,
    platform,
    sendWs,
    setupRtcPeer,
  ]);

  const submitClusterToken = useCallback((rawToken: string) => {
    const cleaned = rawToken.trim();
    if (!cleaned) return false;
    setLastError(null);
    setAuthRequired(false);
    setAuthReady(true);
    setClusterToken(cleaned);
    tokenRef.current = cleaned;
    writeTokenToHash(cleaned);
    return true;
  }, []);

  const updateDeviceName = useCallback(
    (name: string) => {
      const cleaned = name.trim().slice(0, 40);
      if (!cleaned) return;
      setDeviceNameState(cleaned);
      try {
        localStorage.setItem('pocketgrid_device_name', cleaned);
      } catch {
        // ignore
      }
      sendWs({ type: 'node:update', payload: { name: cleaned } });
    },
    [sendWs],
  );

  const updateActiveThreads = useCallback(
    (threads: number) => {
      const clamped = Math.max(1, Math.min(hardwareCores, Math.floor(threads)));
      setActiveThreadsState(clamped);
      sendWs({ type: 'node:update', payload: { activeThreads: clamped } });
    },
    [hardwareCores, sendWs],
  );

  const updatePowerMode = useCallback(
    (mode: NodePowerMode) => {
      setPowerModeState(mode);
      sendWs({ type: 'node:update', payload: { powerMode: mode } });
    },
    [sendWs],
  );

  const updateAcceptsCustomCode = useCallback(
    (accepted: boolean) => {
      setAcceptsCustomCodeState(accepted);
      try {
        localStorage.setItem('pocketgrid_accepts_custom_code', String(accepted));
      } catch {
        // ignore
      }
      sendWs({ type: 'node:update', payload: { acceptsCustomCode: accepted } });
    },
    [sendWs],
  );

  const switchCluster = useCallback((nextClusterId: string) => {
    const cleaned = nextClusterId.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 24);
    if (!cleaned) return false;
    chunkQueueRef.current = [];
    try {
      localStorage.setItem('pocketgrid_cluster_id', cleaned);
      const url = new URL(window.location.href);
      url.searchParams.set('cluster', cleaned);
      window.history.replaceState({}, '', url.toString());
    } catch {
      // ignore
    }
    for (const peer of localPeersRef.current.values()) {
      peer.queue = [];
      peer.ws.close();
      for (const s of peer.slots) s.worker.terminate();
      for (const rtc of peer.rtcMap.values()) rtc.pc.close();
    }
    localPeersRef.current.clear();
    setLocalPeerIds([]);
    fetchedTileJobsRef.current.clear();
    tileJobOrderRef.current = [];
    setTilesByJob({});
    setClusterIdState(cleaned);
    return true;
  }, []);

  const submitJob = useCallback(
    (
      programKind: ProgramKind,
      title: string,
      params: Record<string, number | string>,
      customCode?: string,
      options?: { targetNodeIds?: string[]; clientRequestId?: string },
    ): boolean => {
      setLastError(null);
      const sent = sendWs({
        type: 'job:submit',
        payload: {
          programKind,
          title,
          params,
          customCode,
          targetNodeIds: options?.targetNodeIds,
          clientRequestId: options?.clientRequestId,
        },
      });
      if (!sent) {
        setLastError('Cannot submit job while disconnected from the coordinator.');
        return false;
      }
      return true;
    },
    [sendWs],
  );

  const cancelJob = useCallback(
    (jobId: string): boolean => {
      const sent = sendWs({ type: 'job:cancel', payload: { jobId } });
      if (!sent) {
        setLastError('Cannot cancel job while disconnected from the coordinator.');
        return false;
      }
      return true;
    },
    [sendWs],
  );

  const loadTilesForJob = useCallback(
    async (jobId: string) => {
      if (fetchedTileJobsRef.current.has(jobId) || !tokenRef.current) return;
      fetchedTileJobsRef.current.add(jobId);
      try {
        const res = await fetch(
          `/api/clusters/${encodeURIComponent(clusterId)}/jobs/${encodeURIComponent(jobId)}/tiles`,
          {
            headers: {
              Authorization: `Bearer ${tokenRef.current}`,
            },
          },
        );
        if (!res.ok) {
          fetchedTileJobsRef.current.delete(jobId);
          return;
        }
        const json = (await res.json()) as { tiles?: MandelbrotTileEvent[] };
        if (json.tiles && json.tiles.length > 0) {
          setTilesByJob((prev) => {
            const updated = {
              ...prev,
              [jobId]: mergeTilesDedup(prev[jobId] ?? [], json.tiles!),
            };
            return capTileJobsMap(updated, jobId, tileJobOrderRef.current);
          });
        }
      } catch {
        fetchedTileJobsRef.current.delete(jobId);
      }
    },
    [clusterId],
  );

  const requestPairPeer = useCallback(
    (targetNodeId: string) => {
      setP2pStatusByNode((prev) => ({
        ...prev,
        [targetNodeId]: { status: 'pairing', rttMs: null },
      }));
      sendWs({
        type: 'p2p:pair-request',
        payload: {
          targetNodeId,
          targetClusterId: latestConfigRef.current.clusterId,
        },
      });
    },
    [sendWs],
  );

  const respondPairRequest = useCallback(
    (req: PairingRequestEvent, accepted: boolean) => {
      setIncomingPairRequests((prev) => prev.filter((p) => p.fromNodeId !== req.fromNodeId));
      sendWs({
        type: 'p2p:pair-response',
        payload: {
          targetNodeId: req.fromNodeId,
          accepted,
          clusterId: req.targetClusterId,
        },
      });
      if (accepted && req.targetClusterId !== latestConfigRef.current.clusterId) {
        switchCluster(req.targetClusterId);
      }
    },
    [sendWs, switchCluster],
  );

  const pingP2PPeer = useCallback(
    (targetNodeId: string) => {
      const entry = rtcPeersRef.current.get(targetNodeId);
      if (entry?.dc && entry.dc.readyState === 'open') {
        entry.dc.send(JSON.stringify({ type: 'p2p:ping', sentAt: performance.now() }));
      } else {
        sendWs({
          type: 'p2p:rtc-signal',
          payload: {
            targetNodeId,
            signalType: 'ping',
            data: { sentAt: performance.now() },
          },
        });
      }
    },
    [sendWs],
  );

  // Simulated local peer (capped at 4; carries coordinator token and echoes assignmentId)
  const spawnLocalPeer = useCallback(() => {
    if (localPeersRef.current.size >= MAX_LOCAL_SIMULATED_PEERS) {
      setLastError(`Maximum of ${MAX_LOCAL_SIMULATED_PEERS} simulated local peers reached.`);
      return;
    }
    if (!tokenRef.current) {
      setLastError('Enter a valid cluster token before adding a local test peer.');
      return;
    }

    const peerIndex = localPeersRef.current.size + 1;
    const peerId = `peer-${Math.random().toString(36).slice(2, 7)}`;
    const peerName = `Simulated Android #${peerIndex}`;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}/ws`);

    const peerThreads = 2;
    const slots: WorkerSlot[] = [];
    const queue: WorkChunk[] = [];
    const rtcMap = new Map<
      string,
      { pc: RTCPeerConnection; pendingIce: RTCIceCandidateInit[]; makingOffer: boolean }
    >();

    const handle: LocalPeerHandle = {
      id: peerId,
      name: peerName,
      ws,
      slots,
      queue,
      rtcMap,
      identity: null,
    };

    const dispatchPeerQueue = () => {
      while (queue.length > 0) {
        const freeSlot = slots.find((s) => !s.busy);
        if (!freeSlot) break;
        const chunk = queue.shift()!;
        freeSlot.busy = true;
        freeSlot.chunk = chunk;
        freeSlot.startedAt = Date.now();
        freeSlot.worker.postMessage(chunk);
      }
    };

    for (let i = 0; i < peerThreads; i++) {
      const w = new Worker(new URL('../workers/computeWorker.ts', import.meta.url), {
        type: 'module',
      });
      const slot: WorkerSlot = {
        worker: w,
        busy: false,
        chunk: null,
        startedAt: null,
        retiring: false,
      };
      w.onmessage = (ev: MessageEvent<WorkerResponseMsg>) => {
        const finished = slot.chunk;
        slot.busy = false;
        slot.chunk = null;
        slot.startedAt = null;
        if (ws.readyState === WebSocket.OPEN) {
          if (ev.data.error) {
            ws.send(
              JSON.stringify({
                type: 'chunk:error',
                payload: {
                  jobId: ev.data.jobId,
                  chunkIndex: ev.data.chunkIndex,
                  assignmentId: ev.data.assignmentId ?? finished?.assignmentId,
                  error: ev.data.error,
                },
              } satisfies ClientWsMessage),
            );
          } else {
            ws.send(
              JSON.stringify({
                type: 'chunk:complete',
                payload: {
                  jobId: ev.data.jobId,
                  chunkIndex: ev.data.chunkIndex,
                  assignmentId: ev.data.assignmentId ?? finished?.assignmentId,
                  durationMs: ev.data.durationMs ?? 1,
                  data: ev.data.data,
                },
              } satisfies ClientWsMessage),
            );
          }
        }
        dispatchPeerQueue();
      };
      w.onerror = (err) => {
        const failed = slot.chunk;
        slot.busy = false;
        slot.chunk = null;
        slot.startedAt = null;
        if (failed && ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'chunk:error',
              payload: {
                jobId: failed.jobId,
                chunkIndex: failed.chunkIndex,
                assignmentId: failed.assignmentId,
                error: err.message || 'Simulated peer worker crashed',
              },
            } satisfies ClientWsMessage),
          );
        }
        dispatchPeerQueue();
      };
      slots.push(slot);
    }

    ws.onopen = async () => {
      ws.send(
        JSON.stringify({
          type: 'node:register',
          payload: {
            token: tokenRef.current,
            clusterId: latestConfigRef.current.clusterId,
            nodeId: peerId,
            name: peerName,
            platform: 'android',
            cores: 4,
            activeThreads: peerThreads,
            memoryGb: 6,
            batteryLevel: 0.92,
            isCharging: true,
            wakeLockActive: true,
            powerMode: 'active',
            acceptsCustomCode: false,
            gpuAvailable: false,
            isLocalPeer: true,
          },
        } satisfies ClientWsMessage),
      );

      try {
        const peerCrypto = await generateNodeIdentity({ extractable: false });
        handle.identity = peerCrypto;
        const beacon: DiscoveryBeaconPayload = {
          nodeId: peerId,
          name: peerName,
          platform: 'android',
          cores: 4,
          clusterId: latestConfigRef.current.clusterId,
          signingPublicJwk: peerCrypto.signingPublicJwk,
          ecdhPublicJwk: peerCrypto.ecdhPublicJwk,
          fingerprint: peerCrypto.fingerprint,
          autoApproveSameCluster: false,
          timestamp: Date.now(),
        };
        const signature = await signDiscoveryBeacon(beacon, peerCrypto.signingPrivateKey);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'discovery:announce',
              payload: { ...beacon, signature, isLocalPeer: true },
            } satisfies ClientWsMessage),
          );
        }
      } catch {
        // ignore if SubtleCrypto unavailable in insecure origin
      }
    };

    ws.onmessage = async (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as ServerWsMessage;
        if (msg.type === 'chunk:assign') {
          queue.push(msg.payload);
          dispatchPeerQueue();
        } else if (msg.type === 'p2p:pair-request') {
          ws.send(
            JSON.stringify({
              type: 'p2p:pair-response',
              payload: {
                targetNodeId: msg.payload.fromNodeId,
                accepted: true,
                clusterId: msg.payload.targetClusterId,
              },
            } satisfies ClientWsMessage),
          );
        } else if (msg.type === 'p2p:rtc-signal') {
          const sig = msg.payload;
          if (sig.signalType === 'ping') {
            ws.send(
              JSON.stringify({
                type: 'p2p:rtc-signal',
                payload: {
                  targetNodeId: sig.fromNodeId,
                  signalType: 'pong',
                  data: sig.data,
                },
              } satisfies ClientWsMessage),
            );
            return;
          }
          let rtcEntry = rtcMap.get(sig.fromNodeId);
          if (!rtcEntry && sig.signalType === 'offer') {
            const isLocalOrigin =
              window.location.hostname === 'localhost' ||
              window.location.hostname === '127.0.0.1' ||
              window.location.hostname.startsWith('192.168.') ||
              window.location.hostname.startsWith('10.');
            const pc = new RTCPeerConnection({
              iceServers: isLocalOrigin ? [] : [{ urls: 'stun:stun.l.google.com:19302' }],
            });
            rtcEntry = { pc, pendingIce: [], makingOffer: false };
            rtcMap.set(sig.fromNodeId, rtcEntry);
            pc.onicecandidate = (iceEv) => {
              if (iceEv.candidate && ws.readyState === WebSocket.OPEN) {
                ws.send(
                  JSON.stringify({
                    type: 'p2p:rtc-signal',
                    payload: {
                      targetNodeId: sig.fromNodeId,
                      signalType: 'ice',
                      data: iceEv.candidate.toJSON(),
                    },
                  } satisfies ClientWsMessage),
                );
              }
            };
            pc.ondatachannel = (dcEv) => {
              const dc = dcEv.channel;
              dc.onmessage = (mEv) => {
                try {
                  const p = JSON.parse(String(mEv.data)) as { type: string; sentAt?: number };
                  if (p.type === 'p2p:ping') {
                    dc.send(JSON.stringify({ type: 'p2p:pong', sentAt: p.sentAt }));
                  }
                } catch {
                  // ignore
                }
              };
            };
          }
          if (!rtcEntry) return;
          if (sig.signalType === 'offer') {
            await rtcEntry.pc.setRemoteDescription(
              new RTCSessionDescription(sig.data as RTCSessionDescriptionInit),
            );
            for (const cand of rtcEntry.pendingIce.splice(0)) {
              await rtcEntry.pc.addIceCandidate(new RTCIceCandidate(cand));
            }
            const answer = await rtcEntry.pc.createAnswer();
            await rtcEntry.pc.setLocalDescription(answer);
            ws.send(
              JSON.stringify({
                type: 'p2p:rtc-signal',
                payload: {
                  targetNodeId: sig.fromNodeId,
                  signalType: 'answer',
                  data: answer,
                },
              } satisfies ClientWsMessage),
            );
          } else if (sig.signalType === 'ice' && sig.data) {
            const cand = sig.data as RTCIceCandidateInit;
            if (rtcEntry.pc.remoteDescription) {
              await rtcEntry.pc.addIceCandidate(new RTCIceCandidate(cand));
            } else {
              rtcEntry.pendingIce.push(cand);
            }
          }
        }
      } catch {
        // ignore
      }
    };

    ws.onclose = () => {
      queue.length = 0;
    };

    localPeersRef.current.set(peerId, handle);
    setLocalPeerIds(Array.from(localPeersRef.current.keys()));
  }, []);

  const removeLocalPeers = useCallback(() => {
    for (const peer of localPeersRef.current.values()) {
      peer.queue = [];
      peer.ws.close();
      for (const s of peer.slots) s.worker.terminate();
      for (const rtc of peer.rtcMap.values()) rtc.pc.close();
    }
    localPeersRef.current.clear();
    setLocalPeerIds([]);
  }, []);

  const selfNode = nodes.find((n) => n.id === nodeId) ?? null;

  const enrichedDiscoveredPeers = discoveredPeers.map((p) => ({
    ...p,
    p2pStatus: p2pStatusByNode[p.nodeId]?.status ?? 'idle',
    p2pRttMs: p2pStatusByNode[p.nodeId]?.rttMs ?? null,
  }));

  return {
    nodeId,
    selfNode,
    platform,
    hardwareCores,
    memoryGb,
    clusterId,
    clusterToken,
    authRequired,
    deviceName,
    activeThreads,
    powerMode,
    acceptsCustomCode,
    batteryLevel,
    batterySupported,
    isCharging,
    wakeLockActive,
    wakeLockSupported,
    isSecureContext,
    gpuAvailable,
    gpuChecked,
    connectionState,
    nodes,
    jobs,
    tilesByJob,
    lastError,
    localPeerCount: localPeerIds.length,
    identityFingerprint: identity ? formatShortFingerprint(identity.fingerprint) : null,
    identityFullFingerprint: identity?.fingerprint ?? null,
    identityPersisted,
    identityNotice,
    autoApproveNearby,
    discoveredPeers: enrichedDiscoveredPeers,
    mdnsStatus,
    incomingPairRequests,
    setAutoApproveNearby,
    submitClusterToken,
    updateDeviceName,
    updateActiveThreads,
    updatePowerMode,
    updateAcceptsCustomCode,
    toggleWakeLock,
    switchCluster,
    submitJob,
    cancelJob,
    loadTilesForJob,
    requestPairPeer,
    respondPairRequest,
    pingP2PPeer,
    spawnLocalPeer,
    removeLocalPeers,
  };
}
