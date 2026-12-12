import { useCallback, useEffect, useRef, useState } from 'react';
import {
  deriveSasCode,
  generateNodeIdentity,
  signDiscoveryBeacon,
  verifyDiscoveryBeacon,
  type DiscoveryBeaconPayload,
  type NodeCryptoIdentity,
} from '../shared/p2pCrypto';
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
} from '../shared/types';
import {
  detectDevicePlatform,
  getInitialClusterId,
  getOrCreateNodeId,
  getStoredDeviceName,
} from '../utils/deviceInfo';

interface WorkerResponseMsg {
  jobId: string;
  chunkIndex: number;
  durationMs?: number;
  data?: unknown;
  error?: string;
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
  workers: Worker[];
  busy: boolean[];
  queue: WorkChunk[];
  rtcMap: Map<string, { pc: RTCPeerConnection; pendingIce: RTCIceCandidateInit[] }>;
  identity: NodeCryptoIdentity | null;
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

  const [clusterId, setClusterIdState] = useState<string>(() => getInitialClusterId());
  const [deviceName, setDeviceNameState] = useState<string>(() =>
    getStoredDeviceName(platform, hardwareCores),
  );
  const [activeThreads, setActiveThreadsState] = useState<number>(() =>
    Math.max(1, Math.min(8, Math.ceil(hardwareCores / 2))),
  );
  const [powerMode, setPowerModeState] = useState<NodePowerMode>('active');
  const [batteryLevel, setBatteryLevel] = useState<number | null>(null);
  const [isCharging, setIsCharging] = useState<boolean | null>(null);
  const [wakeLockActive, setWakeLockActive] = useState<boolean>(false);
  const [wakeLockSupported, setWakeLockSupported] = useState<boolean>(false);

  const [connectionState, setConnectionState] = useState<'connecting' | 'connected' | 'reconnecting'>('connecting');
  const [nodes, setNodes] = useState<ClusterNode[]>([]);
  const [jobs, setJobs] = useState<ComputeJob[]>([]);
  const [tilesByJob, setTilesByJob] = useState<Record<string, MandelbrotTileEvent[]>>({});
  const [lastError, setLastError] = useState<string | null>(null);
  const [localPeerIds, setLocalPeerIds] = useState<string[]>([]);

  // P2P Discovery & WebRTC Mesh state
  const [identity, setIdentity] = useState<NodeCryptoIdentity | null>(null);
  const [autoApproveNearby, setAutoApproveNearby] = useState<boolean>(false);
  const [discoveredPeers, setDiscoveredPeers] = useState<DiscoveredPeer[]>([]);
  const [mdnsStatus, setMdnsStatus] = useState<MdnsStatusPayload | null>(null);
  const [incomingPairRequests, setIncomingPairRequests] = useState<PairingRequestEvent[]>([]);
  const [p2pStatusByNode, setP2pStatusByNode] = useState<
    Record<string, { status: 'idle' | 'pairing' | 'connecting' | 'connected' | 'relay' | 'rejected'; rttMs: number | null }>
  >({});

  const wsRef = useRef<WebSocket | null>(null);
  const workersRef = useRef<Worker[]>([]);
  const workerBusyRef = useRef<boolean[]>([]);
  const chunkQueueRef = useRef<WorkChunk[]>([]);
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);
  const localPeersRef = useRef<Map<string, LocalPeerHandle>>(new Map());
  const fetchedTileJobsRef = useRef<Set<string>>(new Set());
  const rtcPeersRef = useRef<
    Map<
      string,
      {
        pc: RTCPeerConnection;
        dc: RTCDataChannel | null;
        pendingIce: RTCIceCandidateInit[];
        fallbackTimer?: number;
      }
    >
  >(new Map());
  const identityRef = useRef<NodeCryptoIdentity | null>(null);
  identityRef.current = identity;

  const latestConfigRef = useRef({
    clusterId,
    deviceName,
    activeThreads,
    powerMode,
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
    batteryLevel,
    isCharging,
    wakeLockActive,
    autoApproveNearby,
  };

  // Generate ECDSA + ECDH P-256 identity on startup
  useEffect(() => {
    let active = true;
    generateNodeIdentity()
      .then((id) => {
        if (active) setIdentity(id);
      })
      .catch(() => {
        // SubtleCrypto unavailable only on non-HTTPS non-localhost origins
      });
    return () => {
      active = false;
    };
  }, []);

  const sendWs = useCallback((msg: ClientWsMessage) => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(msg));
    }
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

  // WebRTC PeerConnection helper for direct DTLS-encrypted P2P DataChannels (with WS Relay fallback)
  const setupRtcPeer = useCallback(
    (remoteNodeId: string, isInitiator: boolean) => {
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
      const entry: {
        pc: RTCPeerConnection;
        dc: RTCDataChannel | null;
        pendingIce: RTCIceCandidateInit[];
        fallbackTimer?: number;
      } = { pc, dc: null, pendingIce: [] };
      rtcPeersRef.current.set(remoteNodeId, entry);

      setP2pStatusByNode((prev) => ({
        ...prev,
        [remoteNodeId]: { status: 'connecting', rttMs: prev[remoteNodeId]?.rttMs ?? null },
      }));

      // Fallback to coordinator WebSocket relay if UDP/ICE is blocked on restricted networks
      entry.fallbackTimer = window.setTimeout(() => {
        if (!entry.dc || entry.dc.readyState !== 'open') {
          setP2pStatusByNode((prev) => {
            if (prev[remoteNodeId]?.status === 'connected') return prev;
            return {
              ...prev,
              [remoteNodeId]: { status: 'relay', rttMs: prev[remoteNodeId]?.rttMs ?? null },
            };
          });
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
    const workers = workersRef.current;
    const busy = workerBusyRef.current;
    const queue = chunkQueueRef.current;

    while (queue.length > 0) {
      const freeIdx = busy.findIndex((b) => !b);
      if (freeIdx === -1 || !workers[freeIdx]) break;
      const nextChunk = queue.shift()!;
      busy[freeIdx] = true;
      workers[freeIdx].postMessage(nextChunk);
    }
  }, []);

  // Maintain Web Worker pool matching activeThreads
  useEffect(() => {
    const targetCount = Math.max(1, Math.min(16, activeThreads));
    const current = workersRef.current;

    while (current.length < targetCount) {
      const workerIdx = current.length;
      const worker = new Worker(new URL('../workers/computeWorker.ts', import.meta.url), {
        type: 'module',
      });
      worker.onmessage = (ev: MessageEvent<WorkerResponseMsg>) => {
        workerBusyRef.current[workerIdx] = false;
        const { jobId, chunkIndex, durationMs, data, error } = ev.data;
        if (error) {
          sendWs({
            type: 'chunk:error',
            payload: { jobId, chunkIndex, error },
          });
        } else {
          sendWs({
            type: 'chunk:complete',
            payload: {
              jobId,
              chunkIndex,
              durationMs: durationMs ?? 1,
              data,
            },
          });
        }
        dispatchQueuedChunks();
      };
      worker.onerror = (err) => {
        workerBusyRef.current[workerIdx] = false;
        setLastError(err.message || 'Compute worker encountered an error');
        dispatchQueuedChunks();
      };
      current.push(worker);
      workerBusyRef.current.push(false);
    }

    while (current.length > targetCount) {
      const removed = current.pop();
      workerBusyRef.current.pop();
      removed?.terminate();
    }

    dispatchQueuedChunks();
  }, [activeThreads, dispatchQueuedChunks, sendWs]);

  // Cleanup workers, peers, and WebRTC channels on unmount
  useEffect(() => {
    return () => {
      for (const w of workersRef.current) {
        w.terminate();
      }
      workersRef.current = [];
      workerBusyRef.current = [];
      for (const peer of localPeersRef.current.values()) {
        peer.ws.close();
        for (const w of peer.workers) w.terminate();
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
    if (typeof nav.getBattery !== 'function') return;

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

    nav.getBattery().then((bat) => {
      batteryObj = bat;
      syncBattery();
      bat.addEventListener('levelchange', syncBattery);
      bat.addEventListener('chargingchange', syncBattery);
    }).catch(() => {
      // Ignore
    });

    return () => {
      if (batteryObj) {
        batteryObj.removeEventListener('levelchange', syncBattery);
        batteryObj.removeEventListener('chargingchange', syncBattery);
      }
    };
  }, [sendWs]);

  useEffect(() => {
    setWakeLockSupported(typeof navigator !== 'undefined' && 'wakeLock' in navigator);
  }, []);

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
      setLastError('Screen Wake Lock requires active tab visibility on this device.');
    }
  }, [sendWs]);

  // Primary WebSocket connection with automatic reconnect
  useEffect(() => {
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
          setTilesByJob((prev) => ({
            ...prev,
            [tile.jobId]: mergeTilesDedup(prev[tile.jobId] ?? [], [tile]),
          }));
        } else if (msg.type === 'discovery:peers') {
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
          setDiscoveredPeers(verifiedPeers);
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
              await entry.pc.setRemoteDescription(new RTCSessionDescription(sig.data as RTCSessionDescriptionInit));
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
              await entry.pc.setRemoteDescription(new RTCSessionDescription(sig.data as RTCSessionDescriptionInit));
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
          setLastError(msg.payload.message);
        }
      };

      ws.onclose = () => {
        if (closedByCleanup) return;
        setConnectionState('reconnecting');
        attempt++;
        const delay = Math.min(5000, 500 * attempt);
        reconnectTimer = window.setTimeout(connect, delay);
      };
    };

    connect();

    return () => {
      closedByCleanup = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      wsRef.current?.close();
    };
  }, [announceDiscoveryBeacon, clusterId, dispatchQueuedChunks, hardwareCores, memoryGb, nodeId, platform, sendWs, setupRtcPeer]);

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

  const switchCluster = useCallback((nextClusterId: string) => {
    const cleaned = nextClusterId.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 24);
    if (!cleaned) return false;
    try {
      localStorage.setItem('pocketgrid_cluster_id', cleaned);
      const url = new URL(window.location.href);
      url.searchParams.set('cluster', cleaned);
      window.history.replaceState({}, '', url.toString());
    } catch {
      // ignore
    }
    for (const peer of localPeersRef.current.values()) {
      peer.ws.close();
      for (const w of peer.workers) w.terminate();
      for (const rtc of peer.rtcMap.values()) rtc.pc.close();
    }
    localPeersRef.current.clear();
    setLocalPeerIds([]);
    fetchedTileJobsRef.current.clear();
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
    ) => {
      setLastError(null);
      sendWs({
        type: 'job:submit',
        payload: { programKind, title, params, customCode },
      });
    },
    [sendWs],
  );

  const cancelJob = useCallback(
    (jobId: string) => {
      sendWs({ type: 'job:cancel', payload: { jobId } });
    },
    [sendWs],
  );

  const loadTilesForJob = useCallback(
    async (jobId: string) => {
      if (fetchedTileJobsRef.current.has(jobId)) return;
      fetchedTileJobsRef.current.add(jobId);
      try {
        const res = await fetch(
          `/api/clusters/${encodeURIComponent(clusterId)}/jobs/${encodeURIComponent(jobId)}/tiles`,
        );
        if (!res.ok) return;
        const json = (await res.json()) as { tiles?: MandelbrotTileEvent[] };
        if (json.tiles && json.tiles.length > 0) {
          setTilesByJob((prev) => ({
            ...prev,
            [jobId]: mergeTilesDedup(prev[jobId] ?? [], json.tiles!),
          }));
        }
      } catch {
        // ignore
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

  // Real independent WebSocket + Web Worker + ECDSA/ECDH + WebRTC DataChannel peer
  const spawnLocalPeer = useCallback(() => {
    const peerIndex = localPeersRef.current.size + 1;
    const peerId = `peer-${Math.random().toString(36).slice(2, 7)}`;
    const peerName = `Local Android Peer #${peerIndex}`;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}/ws`);

    const peerThreads = 2;
    const workers: Worker[] = [];
    const busy: boolean[] = [];
    const queue: WorkChunk[] = [];
    const rtcMap = new Map<string, { pc: RTCPeerConnection; pendingIce: RTCIceCandidateInit[] }>();

    const handle: LocalPeerHandle = {
      id: peerId,
      name: peerName,
      ws,
      workers,
      busy,
      queue,
      rtcMap,
      identity: null,
    };

    const dispatchPeerQueue = () => {
      while (queue.length > 0) {
        const idx = busy.findIndex((b) => !b);
        if (idx === -1 || !workers[idx]) break;
        const chunk = queue.shift()!;
        busy[idx] = true;
        workers[idx].postMessage(chunk);
      }
    };

    for (let i = 0; i < peerThreads; i++) {
      const w = new Worker(new URL('../workers/computeWorker.ts', import.meta.url), {
        type: 'module',
      });
      w.onmessage = (ev: MessageEvent<WorkerResponseMsg>) => {
        busy[i] = false;
        if (ws.readyState === WebSocket.OPEN) {
          if (ev.data.error) {
            ws.send(
              JSON.stringify({
                type: 'chunk:error',
                payload: {
                  jobId: ev.data.jobId,
                  chunkIndex: ev.data.chunkIndex,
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
                  durationMs: ev.data.durationMs ?? 1,
                  data: ev.data.data,
                },
              } satisfies ClientWsMessage),
            );
          }
        }
        dispatchPeerQueue();
      };
      workers.push(w);
      busy.push(false);
    }

    ws.onopen = async () => {
      ws.send(
        JSON.stringify({
          type: 'node:register',
          payload: {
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
            isLocalPeer: true,
          },
        } satisfies ClientWsMessage),
      );

      try {
        const peerCrypto = await generateNodeIdentity();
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
          autoApproveSameCluster: true,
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
        // ignore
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
            rtcEntry = { pc, pendingIce: [] };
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

    localPeersRef.current.set(peerId, handle);
    setLocalPeerIds(Array.from(localPeersRef.current.keys()));
  }, []);

  const removeLocalPeers = useCallback(() => {
    for (const peer of localPeersRef.current.values()) {
      peer.ws.close();
      for (const w of peer.workers) w.terminate();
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
    deviceName,
    activeThreads,
    powerMode,
    batteryLevel,
    isCharging,
    wakeLockActive,
    wakeLockSupported,
    connectionState,
    nodes,
    jobs,
    tilesByJob,
    lastError,
    localPeerCount: localPeerIds.length,
    identityFingerprint: identity?.fingerprint ?? null,
    autoApproveNearby,
    discoveredPeers: enrichedDiscoveredPeers,
    mdnsStatus,
    incomingPairRequests,
    setAutoApproveNearby,
    updateDeviceName,
    updateActiveThreads,
    updatePowerMode,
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
