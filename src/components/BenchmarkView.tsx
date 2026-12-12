import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Gauge, Play, RotateCcw, Square, Trash2 } from 'lucide-react';
import {
  BENCHMARK_KERNELS,
  computeBenchmarkMetrics,
  getBenchmarkPreset,
  type BenchmarkDeviceStat,
  type BenchmarkKernel,
  type BenchmarkSize,
  type SavedBenchmarkRun,
} from '../shared/benchmarks.ts';
import { isNodeEligibleForWork } from '../shared/scheduler.ts';
import type { ClusterNode, ComputeJob, ProgramKind } from '../shared/types.ts';
import { getPlatformLabel } from '../utils/deviceInfo';

const BENCHMARK_STORAGE_KEY = 'pocketgrid_benchmark_runs_v1';
const MAX_SAVED_BENCHMARKS = 30;

interface BenchmarkViewProps {
  selfNodeId: string;
  nodes: ClusterNode[];
  jobs: ComputeJob[];
  gpuAvailable: boolean;
  isSecureContext: boolean;
  onSubmitJob: (
    kind: ProgramKind,
    title: string,
    params: Record<string, number | string>,
    customCode?: string,
    options?: { targetNodeIds?: string[]; clientRequestId?: string },
  ) => boolean;
  onCancelJob: (jobId: string) => boolean;
  onGoToCluster: () => void;
  onGoToPair: () => void;
}

interface ActiveRunState {
  phase: 'phase-a' | 'phase-b';
  mode: 'full' | 'solo-only';
  kernel: BenchmarkKernel;
  size: BenchmarkSize;
  phaseAReqId: string;
  phaseAStartMs: number;
  phaseAMs?: number;
  phaseBReqId?: string;
  phaseBStartMs?: number;
}

function loadSavedRuns(): SavedBenchmarkRun[] {
  try {
    const raw = localStorage.getItem(BENCHMARK_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SavedBenchmarkRun[]) : [];
  } catch {
    return [];
  }
}

function persistSavedRuns(runs: SavedBenchmarkRun[]) {
  try {
    localStorage.setItem(
      BENCHMARK_STORAGE_KEY,
      JSON.stringify(runs.slice(0, MAX_SAVED_BENCHMARKS)),
    );
  } catch {
    // ignore storage quota errors
  }
}

function buildDeviceStats(
  job: ComputeJob,
  nodes: ClusterNode[],
): BenchmarkDeviceStat[] {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  return Object.values(job.nodeContributions)
    .map((contrib) => {
      const node = nodeMap.get(contrib.nodeId);
      return {
        nodeId: contrib.nodeId,
        name: contrib.nodeName,
        platform: contrib.platform,
        cores: node?.cores ?? 1,
        chunks: contrib.chunks,
        totalMs: contrib.totalMs,
        gpuAvailable: node?.gpuAvailable,
        isLocalPeer: node?.isLocalPeer,
      };
    })
    .sort((a, b) => b.chunks - a.chunks || b.totalMs - a.totalMs);
}

export const BenchmarkView: React.FC<BenchmarkViewProps> = ({
  selfNodeId,
  nodes,
  jobs,
  gpuAvailable,
  isSecureContext,
  onSubmitJob,
  onCancelJob,
  onGoToCluster,
  onGoToPair,
}) => {
  const [selectedKernel, setSelectedKernel] = useState<BenchmarkKernel>('prime-sieve');
  const [selectedSize, setSelectedSize] = useState<BenchmarkSize>('small');
  const [activeRun, setActiveRun] = useState<ActiveRunState | null>(null);
  const [lastResult, setLastResult] = useState<SavedBenchmarkRun | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [history, setHistory] = useState<SavedBenchmarkRun[]>(() => loadSavedRuns());
  const [nowTick, setNowTick] = useState(() => performance.now());

  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;

  const kernelConfig =
    BENCHMARK_KERNELS.find((k) => k.kind === selectedKernel) ?? BENCHMARK_KERNELS[0];
  const preset = getBenchmarkPreset(selectedKernel, selectedSize);

  const selfNode = nodes.find((n) => n.id === selfNodeId) ?? null;

  const eligibleNodesForKernel = useMemo(
    () =>
      nodes.filter((n) =>
        selectedKernel === 'webgpu-matmul'
          ? isNodeEligibleForWork(n, 'webgpu-matmul')
          : isNodeEligibleForWork(n),
      ),
    [nodes, selectedKernel],
  );

  const localEligible = selfNode
    ? selectedKernel === 'webgpu-matmul'
      ? isNodeEligibleForWork(selfNode, 'webgpu-matmul')
      : isNodeEligibleForWork(selfNode)
    : false;

  const canRunClusterPhase = localEligible && eligibleNodesForKernel.length >= 2;

  const liveJob = useMemo(() => {
    if (!activeRun) return null;
    const reqId =
      activeRun.phase === 'phase-a' ? activeRun.phaseAReqId : activeRun.phaseBReqId;
    if (!reqId) return null;
    return jobs.find((j) => j.clientRequestId === reqId) ?? null;
  }, [activeRun, jobs]);

  // Smooth elapsed timer only while a benchmark phase is actively running
  useEffect(() => {
    if (!activeRun) return;
    setNowTick(performance.now());
    const id = window.setInterval(() => setNowTick(performance.now()), 200);
    return () => window.clearInterval(id);
  }, [activeRun]);

  // Observe cluster.jobs updates pushed over WebSocket (zero extra polling)
  useEffect(() => {
    if (!activeRun || !liveJob) return;

    if (liveJob.status === 'failed' || liveJob.status === 'cancelled') {
      setRunError(
        liveJob.errorMessage ||
          `Benchmark stopped during ${activeRun.phase === 'phase-a' ? 'Phase A (Solo)' : 'Phase B (Cluster)'}.`,
      );
      setActiveRun(null);
      return;
    }

    if (liveJob.status !== 'completed') return;

    if (activeRun.phase === 'phase-a') {
      const soloMs = Math.max(1, Math.round(performance.now() - activeRun.phaseAStartMs));

      if (activeRun.mode === 'solo-only') {
        const devices = buildDeviceStats(liveJob, nodesRef.current);
        const run: SavedBenchmarkRun = {
          id: activeRun.phaseAReqId,
          date: new Date().toISOString(),
          kernel: activeRun.kernel,
          size: activeRun.size,
          soloMs,
          clusterMs: null,
          speedup: null,
          parallelEfficiency: null,
          devices,
          headline: liveJob.resultSummary?.headline,
        };
        setLastResult(run);
        setHistory((prev) => {
          const next = [run, ...prev].slice(0, MAX_SAVED_BENCHMARKS);
          persistSavedRuns(next);
          return next;
        });
        setActiveRun(null);
        return;
      }

      // Advance to Phase B (Cluster) with identical preset params
      const nextPreset = getBenchmarkPreset(activeRun.kernel, activeRun.size);
      const nextCfg =
        BENCHMARK_KERNELS.find((k) => k.kind === activeRun.kernel) ?? BENCHMARK_KERNELS[0];
      const phaseBReqId = `bench-b-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const phaseBStartMs = performance.now();

      const ok = onSubmitJob(
        activeRun.kernel,
        `Benchmark Cluster · ${nextCfg.shortLabel} (${nextPreset.label})`,
        { ...nextPreset.params },
        undefined,
        { clientRequestId: phaseBReqId },
      );

      if (!ok) {
        setRunError('Failed to start Phase B (Cluster) job while disconnected.');
        setActiveRun(null);
        return;
      }

      setActiveRun({
        ...activeRun,
        phase: 'phase-b',
        phaseAMs: soloMs,
        phaseBReqId,
        phaseBStartMs,
      });
      return;
    }

    if (activeRun.phase === 'phase-b') {
      const soloMs = activeRun.phaseAMs ?? 1;
      const clusterMs = Math.max(
        1,
        Math.round(performance.now() - (activeRun.phaseBStartMs ?? performance.now())),
      );
      const devices = buildDeviceStats(liveJob, nodesRef.current);
      const { speedup, parallelEfficiency } = computeBenchmarkMetrics(
        soloMs,
        clusterMs,
        devices.length,
      );

      const run: SavedBenchmarkRun = {
        id: activeRun.phaseBReqId ?? activeRun.phaseAReqId,
        date: new Date().toISOString(),
        kernel: activeRun.kernel,
        size: activeRun.size,
        soloMs,
        clusterMs,
        speedup,
        parallelEfficiency,
        devices,
        headline: liveJob.resultSummary?.headline,
      };
      setLastResult(run);
      setHistory((prev) => {
        const next = [run, ...prev].slice(0, MAX_SAVED_BENCHMARKS);
        persistSavedRuns(next);
        return next;
      });
      setActiveRun(null);
    }
  }, [activeRun, liveJob, onSubmitJob]);

  const startBenchmark = (mode: 'full' | 'solo-only') => {
    setRunError(null);
    if (!localEligible) {
      if (selectedKernel === 'webgpu-matmul') {
        setRunError(
          !isSecureContext
            ? "WebGPU needs a secure context (HTTPS) — this device can't use its GPU over plain http://."
            : 'No WebGPU GPU adapter detected on this device; solo WebGPU benchmark cannot run.',
        );
      } else {
        setRunError('Resume this device worker (Active or Charging) before running a solo benchmark.');
      }
      return;
    }

    const phaseAReqId = `bench-a-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const phaseAStartMs = performance.now();
    const ok = onSubmitJob(
      selectedKernel,
      `Benchmark Solo · ${kernelConfig.shortLabel} (${preset.label})`,
      { ...preset.params },
      undefined,
      { targetNodeIds: [selfNodeId], clientRequestId: phaseAReqId },
    );
    if (!ok) {
      setRunError('Cannot start benchmark while disconnected from the cluster coordinator.');
      return;
    }

    setActiveRun({
      phase: 'phase-a',
      mode,
      kernel: selectedKernel,
      size: selectedSize,
      phaseAReqId,
      phaseAStartMs,
    });
  };

  const handleCancelActive = () => {
    if (liveJob) {
      onCancelJob(liveJob.id);
    }
    setActiveRun(null);
    setRunError('Benchmark run cancelled.');
  };

  const handleClearHistory = () => {
    setHistory([]);
    try {
      localStorage.removeItem(BENCHMARK_STORAGE_KEY);
    } catch {
      // ignore
    }
  };

  const activePhaseStart =
    activeRun?.phase === 'phase-a'
      ? activeRun.phaseAStartMs
      : (activeRun?.phaseBStartMs ?? nowTick);
  const liveElapsedSec = activeRun
    ? Math.max(0, (nowTick - activePhaseStart) / 1000).toFixed(1)
    : '0.0';

  const workingNodes = useMemo(
    () =>
      nodes.filter((n) => {
        if (n.inFlightChunks > 0) return true;
        if (liveJob && liveJob.nodeContributions[n.id]) return true;
        return false;
      }),
    [liveJob, nodes],
  );

  const webgpuBlockedMessage =
    selectedKernel === 'webgpu-matmul'
      ? !isSecureContext
        ? "WebGPU needs a secure context (HTTPS) — this device can't use its GPU over plain http://."
        : !gpuAvailable
          ? 'No WebGPU GPU adapter was detected on this device. Solo and cluster WebGPU benchmarks require at least one device with a working WebGPU adapter over HTTPS or localhost.'
          : null
      : null;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-xs font-medium text-slate-500">
            Performance Verification
            <span aria-hidden="true"> · </span>
            <span className="tabular-nums">
              {eligibleNodesForKernel.length} eligible{' '}
              {eligibleNodesForKernel.length === 1 ? 'device' : 'devices'}
            </span>
          </p>
          <h1 className="mt-1 font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
            Solo vs Cluster Benchmark
          </h1>
        </div>
        <div className="flex items-center gap-2 text-xs text-slate-500">
          <Gauge className="h-4 w-4 text-slate-400 shrink-0" aria-hidden="true" />
          <span>Fixed presets ensure comparable runs across devices and sessions</span>
        </div>
      </div>

      {/* Configuration Panel */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 sm:p-6 space-y-5">
        <div className="space-y-2">
          <span className="block text-xs font-medium text-slate-700">
            1. Choose Compute Kernel
          </span>
          <div
            role="radiogroup"
            aria-label="Benchmark compute kernel"
            className="grid grid-cols-2 gap-2 lg:grid-cols-5"
          >
            {BENCHMARK_KERNELS.map((k) => {
              const selected = selectedKernel === k.kind;
              return (
                <button
                  key={k.kind}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={Boolean(activeRun)}
                  onClick={() => {
                    setSelectedKernel(k.kind);
                    setRunError(null);
                  }}
                  className={`flex flex-col items-start rounded-xl border p-3 text-left transition-colors cursor-pointer disabled:opacity-60 ${
                    selected
                      ? 'border-blue-600 bg-blue-50/70'
                      : 'border-slate-200 bg-white hover:bg-slate-50'
                  }`}
                >
                  <span className="text-[11px] font-medium text-slate-500">
                    {k.requiresGpu ? 'WebGPU Compute' : 'CPU Workers'}
                  </span>
                  <span className="mt-0.5 text-xs sm:text-sm font-semibold text-slate-900">
                    {k.shortLabel}
                  </span>
                </button>
              );
            })}
          </div>
          <p className="text-xs text-slate-600">{kernelConfig.description}</p>
        </div>

        <div className="space-y-2">
          <span className="block text-xs font-medium text-slate-700">
            2. Fixed Workload Size
          </span>
          <div
            role="radiogroup"
            aria-label="Benchmark workload size"
            className="grid grid-cols-1 gap-2 sm:grid-cols-3"
          >
            {(['small', 'medium', 'large'] as const).map((sz) => {
              const p = kernelConfig.presets[sz];
              const selected = selectedSize === sz;
              return (
                <button
                  key={sz}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={Boolean(activeRun)}
                  onClick={() => {
                    setSelectedSize(sz);
                    setRunError(null);
                  }}
                  className={`flex flex-col items-start rounded-xl border p-3 text-left transition-colors cursor-pointer disabled:opacity-60 ${
                    selected
                      ? 'border-blue-600 bg-blue-50/70'
                      : 'border-slate-200 bg-white hover:bg-slate-50'
                  }`}
                >
                  <span className="text-xs font-semibold text-slate-900">{p.label}</span>
                  <span className="mt-0.5 font-mono text-[11px] text-slate-500 tabular-nums">
                    {p.summary}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* WebGPU Secure Context / Availability Notice */}
        {webgpuBlockedMessage && (
          <div
            role="status"
            className="flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 text-amber-700 shrink-0" aria-hidden="true" />
            <div>
              <p className="font-semibold">WebGPU Unavailable on This Device</p>
              <p className="mt-0.5">{webgpuBlockedMessage}</p>
            </div>
          </div>
        )}

        {/* Single-Device Honesty Notice */}
        {eligibleNodesForKernel.length <= 1 && !webgpuBlockedMessage && (
          <div
            role="status"
            className="flex flex-col gap-2 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700 sm:flex-row sm:items-center sm:justify-between"
          >
            <div>
              <span className="font-semibold text-slate-900">
                Only {eligibleNodesForKernel.length} eligible device connected:
              </span>{' '}
              Phase B (Cluster) cannot beat solo on a single device and is disabled.{' '}
              {selectedKernel === 'webgpu-matmul'
                ? 'Connect 2+ WebGPU-capable devices on HTTPS or localhost to benchmark multi-GPU scaling.'
                : 'Pair another phone/laptop or add a simulated local peer to test cluster speedup.'}
            </div>
            {selectedKernel !== 'webgpu-matmul' && (
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={onGoToPair}
                  className="rounded-md border border-slate-200 bg-white px-2.5 py-1.5 font-medium text-slate-800 hover:bg-slate-100 cursor-pointer whitespace-nowrap"
                >
                  Pair Device
                </button>
                <button
                  type="button"
                  onClick={onGoToCluster}
                  className="rounded-md border border-slate-200 bg-white px-2.5 py-1.5 font-medium text-slate-800 hover:bg-slate-100 cursor-pointer whitespace-nowrap"
                >
                  Cluster Overview
                </button>
              </div>
            )}
          </div>
        )}

        {/* Thermal & Run Variance Honesty Note */}
        <p className="text-xs text-slate-500">
          Heads up: Mobile phones and fanless laptops thermally throttle under sustained load, so repeat runs naturally vary by 5–20%. Let warm devices cool briefly between comparison runs.
        </p>

        {runError && (
          <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs font-medium text-red-700">
            {runError}
          </div>
        )}

        {/* Launch Actions */}
        <div className="flex flex-wrap items-center justify-end gap-3 border-t border-slate-200 pt-4">
          <button
            type="button"
            disabled={Boolean(activeRun) || !localEligible}
            onClick={() => startBenchmark('solo-only')}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap cursor-pointer"
          >
            <Play className="h-4 w-4" aria-hidden="true" />
            <span>Run Solo Baseline</span>
          </button>

          <button
            type="button"
            disabled={Boolean(activeRun) || !canRunClusterPhase}
            title={
              !canRunClusterPhase
                ? 'Requires at least 2 eligible connected devices for Phase B (Cluster)'
                : undefined
            }
            onClick={() => startBenchmark('full')}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-blue-600 px-5 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap cursor-pointer"
          >
            <Play className="h-4 w-4" aria-hidden="true" />
            <span>Run Solo + Cluster Benchmark</span>
          </button>
        </div>
      </section>

      {/* Live Progress Panel */}
      {activeRun && (
        <section
          aria-live="polite"
          className="rounded-xl border border-blue-200 bg-white p-5 sm:p-6 space-y-4"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="text-xs font-semibold uppercase tracking-wide text-blue-600">
                {activeRun.phase === 'phase-a'
                  ? 'Phase A of ' + (activeRun.mode === 'full' ? '2' : '1') + ' · Solo (Pinned to This Device)'
                  : 'Phase B of 2 · Cluster (All Eligible Devices)'}
              </div>
              <h2 className="mt-1 text-base font-semibold text-slate-900">
                {BENCHMARK_KERNELS.find((k) => k.kind === activeRun.kernel)?.label} ({preset.label})
              </h2>
            </div>

            <button
              type="button"
              onClick={handleCancelActive}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-red-200 bg-red-50 px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-100 cursor-pointer"
            >
              <Square className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Cancel Run</span>
            </button>
          </div>

          {activeRun.phase === 'phase-b' && activeRun.phaseAMs !== undefined && (
            <div className="text-xs text-slate-600 tabular-nums">
              Phase A (Solo) finished in{' '}
              <span className="font-mono font-semibold text-slate-900">
                {(activeRun.phaseAMs / 1000).toFixed(2)}s
              </span>
              . Running identical workload across cluster…
            </div>
          )}

          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs text-slate-600 tabular-nums">
              <span>
                {liveJob
                  ? `${liveJob.completedChunks} / ${liveJob.totalChunks} chunks completed`
                  : 'Dispatching chunks…'}
              </span>
              <span className="font-mono text-slate-900">{liveElapsedSec}s elapsed</span>
            </div>
            <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-100">
              <div
                className="h-full bg-blue-600 transition-all duration-150"
                style={{
                  width: `${
                    liveJob && liveJob.totalChunks > 0
                      ? Math.round((liveJob.completedChunks / liveJob.totalChunks) * 100)
                      : 5
                  }%`,
                }}
              />
            </div>
          </div>

          {workingNodes.length > 0 && (
            <div className="border-t border-slate-100 pt-3">
              <p className="text-xs font-medium text-slate-600">Devices Working</p>
              <div className="mt-2 flex flex-wrap gap-2">
                {workingNodes.map((n) => {
                  const doneChunks = liveJob?.nodeContributions[n.id]?.chunks ?? 0;
                  return (
                    <div
                      key={n.id}
                      className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs text-slate-800 tabular-nums"
                    >
                      <span className="font-medium">{n.name}</span>
                      <span className="text-slate-400"> · </span>
                      <span className="font-mono">
                        {doneChunks} done
                        {n.inFlightChunks > 0 ? ` · ${n.inFlightChunks} active` : ''}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </section>
      )}

      {/* Results Screen */}
      {lastResult && !activeRun && (
        <section
          aria-labelledby="benchmark-results-heading"
          className="rounded-xl border border-slate-200 bg-white p-5 sm:p-6 space-y-6"
          data-testid="benchmark-results"
        >
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 pb-4">
            <div>
              <p className="text-xs font-medium text-slate-500">
                Benchmark Results
                {lastResult.headline ? ` · ${lastResult.headline}` : ''}
              </p>
              <h2 id="benchmark-results-heading" className="mt-1 text-lg font-semibold text-slate-900">
                {BENCHMARK_KERNELS.find((k) => k.kind === lastResult.kernel)?.label} ·{' '}
                {lastResult.size.charAt(0).toUpperCase() + lastResult.size.slice(1)}
              </h2>
            </div>

            <button
              type="button"
              disabled={!localEligible}
              onClick={() => startBenchmark(canRunClusterPhase ? 'full' : 'solo-only')}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Run Again</span>
            </button>
          </div>

          {/* 4-Card Summary */}
          <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
            <div className="rounded-lg bg-slate-50 p-3.5 sm:p-4">
              <p className="text-xs font-medium text-slate-500">Solo Time (Phase A)</p>
              <p className="mt-1.5 font-mono text-xl sm:text-2xl font-semibold text-slate-900 tabular-nums">
                {(lastResult.soloMs / 1000).toFixed(2)}s
              </p>
            </div>

            <div className="rounded-lg bg-slate-50 p-3.5 sm:p-4">
              <p className="text-xs font-medium text-slate-500">Cluster Time (Phase B)</p>
              <p className="mt-1.5 font-mono text-xl sm:text-2xl font-semibold text-slate-900 tabular-nums whitespace-nowrap">
                {lastResult.clusterMs !== null
                  ? `${(lastResult.clusterMs / 1000).toFixed(2)}s`
                  : 'Solo only'}
              </p>
            </div>

            <div className="rounded-lg bg-slate-50 p-3.5 sm:p-4">
              <p className="text-xs font-medium text-slate-500">Cluster Speedup</p>
              <p
                className={`mt-1.5 font-mono text-xl sm:text-2xl font-semibold tabular-nums ${
                  lastResult.speedup !== null && lastResult.speedup >= 1.05
                    ? 'text-emerald-700'
                    : 'text-slate-900'
                }`}
              >
                {lastResult.speedup !== null ? `${lastResult.speedup.toFixed(2)}×` : '—'}
              </p>
            </div>

            <div className="rounded-lg bg-slate-50 p-3.5 sm:p-4">
              <p className="text-xs font-medium text-slate-500">Parallel Efficiency</p>
              <p className="mt-1.5 font-mono text-xl sm:text-2xl font-semibold text-slate-900 tabular-nums">
                {lastResult.parallelEfficiency !== null
                  ? `${Math.round(lastResult.parallelEfficiency * 100)}%`
                  : '—'}
              </p>
              {lastResult.parallelEfficiency !== null && (
                <p className="mt-0.5 text-[11px] text-slate-500 tabular-nums">
                  {lastResult.speedup?.toFixed(2)}× ÷ {lastResult.devices.length} devices
                </p>
              )}
            </div>
          </div>

          {/* Plain CSS Bar Chart */}
          <div className="space-y-3">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
              Wall-Clock Comparison (Shorter Bar is Faster)
            </h3>
            {(() => {
              const maxMs = Math.max(lastResult.soloMs, lastResult.clusterMs ?? 0, 1);
              const soloPct = Math.max(4, Math.round((lastResult.soloMs / maxMs) * 100));
              const clusterPct =
                lastResult.clusterMs !== null
                  ? Math.max(4, Math.round((lastResult.clusterMs / maxMs) * 100))
                  : null;
              return (
                <div className="space-y-3 rounded-lg border border-slate-200 p-4">
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-slate-700">Phase A — Solo (Local Device)</span>
                      <span className="font-mono font-semibold text-slate-900 tabular-nums">
                        {(lastResult.soloMs / 1000).toFixed(2)}s
                      </span>
                    </div>
                    <div className="h-4 w-full overflow-hidden rounded bg-slate-100">
                      <div
                        className="h-full rounded bg-slate-700 transition-all duration-300"
                        style={{ width: `${soloPct}%` }}
                      />
                    </div>
                  </div>

                  {clusterPct !== null && lastResult.clusterMs !== null && (
                    <div className="space-y-1">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-medium text-slate-700">
                          Phase B — Cluster ({lastResult.devices.length} devices)
                        </span>
                        <span className="font-mono font-semibold text-slate-900 tabular-nums">
                          {(lastResult.clusterMs / 1000).toFixed(2)}s
                        </span>
                      </div>
                      <div className="h-4 w-full overflow-hidden rounded bg-slate-100">
                        <div
                          className={`h-full rounded transition-all duration-300 ${
                            lastResult.clusterMs < lastResult.soloMs
                              ? 'bg-emerald-600'
                              : 'bg-blue-600'
                          }`}
                          style={{ width: `${clusterPct}%` }}
                        />
                      </div>
                    </div>
                  )}
                </div>
              );
            })()}
          </div>

          {/* Per-Device Contribution Table */}
          <div className="space-y-2">
            <h3 className="text-sm font-semibold text-slate-900">
              Per-Device Contribution
            </h3>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500">
                    <th className="py-2 pr-4 font-medium">Device</th>
                    <th className="py-2 px-3 font-medium">Platform</th>
                    <th className="py-2 px-3 text-right font-medium">Cores</th>
                    <th className="py-2 px-3 text-right font-medium">Chunks</th>
                    <th className="py-2 pl-3 text-right font-medium">Compute Time</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {lastResult.devices.map((d) => (
                    <tr key={d.nodeId}>
                      <td className="py-2.5 pr-4 font-medium text-slate-900">
                        <span>{d.name}</span>
                        {d.isLocalPeer && (
                          <span className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
                            Simulated
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600">
                        {getPlatformLabel(d.platform)}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono text-slate-700 tabular-nums">
                        {d.cores}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono text-slate-900 tabular-nums">
                        {d.chunks}
                      </td>
                      <td className="py-2.5 pl-3 text-right font-mono text-slate-700 tabular-nums">
                        {(d.totalMs / 1000).toFixed(2)}s
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      )}

      {/* Saved Run History */}
      <section
        aria-labelledby="benchmark-history-heading"
        className="rounded-xl border border-slate-200 bg-white"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div>
            <h2 id="benchmark-history-heading" className="text-base font-semibold text-slate-900">
              Saved Benchmark History
            </h2>
            <p className="text-xs text-slate-500">
              Stored locally in this browser to compare cluster speedups over time.
            </p>
          </div>
          {history.length > 0 && (
            <button
              type="button"
              onClick={handleClearHistory}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-red-50 hover:text-red-700 hover:border-red-200 cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Clear History</span>
            </button>
          )}
        </div>

        {history.length === 0 ? (
          <div className="px-5 py-8 text-center text-sm text-slate-500">
            No benchmark runs saved yet. Run a benchmark above to record your baseline.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500">
                  <th className="px-5 py-3 font-medium">Date</th>
                  <th className="px-4 py-3 font-medium">Kernel</th>
                  <th className="px-4 py-3 font-medium">Size</th>
                  <th className="px-4 py-3 font-medium">Devices</th>
                  <th className="px-4 py-3 text-right font-medium">Solo</th>
                  <th className="px-4 py-3 text-right font-medium">Cluster</th>
                  <th className="px-5 py-3 text-right font-medium">Speedup</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {history.map((run) => {
                  const kLabel =
                    BENCHMARK_KERNELS.find((k) => k.kind === run.kernel)?.shortLabel ??
                    run.kernel;
                  const dt = new Date(run.date);
                  const dateText = Number.isNaN(dt.getTime())
                    ? run.date
                    : dt.toLocaleString(undefined, {
                        month: 'short',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                      });
                  return (
                    <tr
                      key={run.id}
                      onClick={() => setLastResult(run)}
                      className="hover:bg-slate-50/70 cursor-pointer transition-colors"
                    >
                      <td className="px-5 py-3 text-slate-600 whitespace-nowrap">{dateText}</td>
                      <td className="px-4 py-3 font-medium text-slate-900 whitespace-nowrap">
                        {kLabel}
                      </td>
                      <td className="px-4 py-3 capitalize text-slate-600">{run.size}</td>
                      <td className="px-4 py-3 text-slate-600">
                        <span className="font-mono text-slate-900">{run.devices.length}</span>
                        <span className="text-slate-400"> · </span>
                        <span className="truncate">
                          {run.devices.map((d) => d.name).join(', ')}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-slate-900 tabular-nums whitespace-nowrap">
                        {(run.soloMs / 1000).toFixed(2)}s
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-slate-900 tabular-nums whitespace-nowrap">
                        {run.clusterMs !== null ? `${(run.clusterMs / 1000).toFixed(2)}s` : '—'}
                      </td>
                      <td className="px-5 py-3 text-right font-mono font-semibold text-slate-900 tabular-nums whitespace-nowrap">
                        {run.speedup !== null ? `${run.speedup.toFixed(2)}×` : 'Solo'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
};
