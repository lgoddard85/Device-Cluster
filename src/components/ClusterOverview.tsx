import React from 'react';
import { Laptop, Monitor, Play, Plus, Smartphone, Trash2 } from 'lucide-react';
import { MAX_LOCAL_SIMULATED_PEERS } from '../hooks/useClusterClient';
import { isNodeEligibleForWork } from '../shared/scheduler';
import type { ClusterNode, ComputeJob, DevicePlatform } from '../shared/types.ts';
import { getPlatformLabel } from '../utils/deviceInfo';

interface ClusterOverviewProps {
  clusterId: string;
  selfNodeId: string;
  nodes: ClusterNode[];
  jobs: ComputeJob[];
  localPeerCount: number;
  onQuickRunMandelbrot: () => void;
  onGoToPrograms: () => void;
  onInspectJob: (jobId: string) => void;
  onSpawnLocalPeer: () => void;
  onRemoveLocalPeers: () => void;
}

function PlatformIcon({ platform }: { platform: DevicePlatform }) {
  if (platform === 'android' || platform === 'ios') {
    return <Smartphone className="h-4 w-4 text-slate-500 shrink-0" aria-hidden="true" />;
  }
  if (platform === 'chromebook') {
    return <Laptop className="h-4 w-4 text-slate-500 shrink-0" aria-hidden="true" />;
  }
  return <Monitor className="h-4 w-4 text-slate-500 shrink-0" aria-hidden="true" />;
}

export const ClusterOverview: React.FC<ClusterOverviewProps> = ({
  clusterId,
  selfNodeId,
  nodes,
  jobs,
  localPeerCount,
  onQuickRunMandelbrot,
  onGoToPrograms,
  onInspectJob,
  onSpawnLocalPeer,
  onRemoveLocalPeers,
}) => {
  const realNodes = nodes.filter((n) => !n.isLocalPeer);
  const simulatedNodes = nodes.filter((n) => n.isLocalPeer);

  const activeRealNodes = realNodes.filter((n) => isNodeEligibleForWork(n));
  const activeSimNodes = simulatedNodes.filter((n) => isNodeEligibleForWork(n));

  const realPooledThreads = activeRealNodes.reduce((sum, n) => sum + n.activeThreads, 0);
  const simPooledThreads = activeSimNodes.reduce((sum, n) => sum + n.activeThreads, 0);
  const realTotalCores = realNodes.reduce((sum, n) => sum + n.cores, 0);

  const completedChunks = nodes.reduce((sum, n) => sum + n.completedChunks, 0);
  const runningJobs = jobs.filter((j) => j.status === 'running' || j.status === 'queued');
  const latestJob = jobs[0] ?? null;

  return (
    <div className="space-y-8">
      {/* Header & Primary Action */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-xs font-medium text-slate-500">
            Cluster Network
            <span aria-hidden="true"> · </span>
            <span className="font-mono text-slate-700">{clusterId}</span>
          </p>
          <h1 className="mt-1 font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
            Compute Mesh Overview
          </h1>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={onGoToPrograms}
            className="min-h-[42px] rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            Choose Program
          </button>
          <button
            type="button"
            onClick={onQuickRunMandelbrot}
            className="inline-flex min-h-[42px] items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Play className="h-4 w-4" aria-hidden="true" />
            <span>Run Fractal Benchmark</span>
          </button>
        </div>
      </div>

      {/* 4-Column Cluster KPI Strip */}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-xs font-medium text-slate-500">Connected Devices</p>
          <p className="mt-2 font-mono text-2xl font-semibold text-slate-900 tabular-nums" data-testid="metric-node-count">
            {realNodes.length}
          </p>
          <p className="mt-1 text-xs text-slate-500 tabular-nums">
            {activeRealNodes.length} ready
            {simulatedNodes.length > 0 ? ` · +${simulatedNodes.length} simulated` : ''}
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-xs font-medium text-slate-500">Pooled Worker Threads</p>
          <p className="mt-2 font-mono text-2xl font-semibold text-slate-900 tabular-nums" data-testid="metric-thread-count">
            {realPooledThreads}
          </p>
          <p className="mt-1 text-xs text-slate-500 tabular-nums">
            of {realTotalCores} real cores
            {simPooledThreads > 0 ? ` · +${simPooledThreads} sim` : ''}
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-xs font-medium text-slate-500">Tasks Completed</p>
          <p className="mt-2 font-mono text-2xl font-semibold text-slate-900 tabular-nums">
            {completedChunks.toLocaleString()}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            work units aggregated
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-xs font-medium text-slate-500">Active Jobs</p>
          <p className="mt-2 font-mono text-2xl font-semibold text-slate-900 tabular-nums">
            {runningJobs.length}
          </p>
          <p className="mt-1 text-xs text-slate-500 tabular-nums">
            {jobs.length} total in session
          </p>
        </div>
      </div>

      {/* Connected Devices Table */}
      <section aria-labelledby="connected-devices-heading" className="rounded-xl border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div>
            <h2 id="connected-devices-heading" className="text-base font-semibold text-slate-900">
              Connected Cluster Nodes
            </h2>
            <p className="text-xs text-slate-500">
              Workloads balance automatically by active threads and measured work throughput.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={localPeerCount >= MAX_LOCAL_SIMULATED_PEERS}
              onClick={onSpawnLocalPeer}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                {localPeerCount >= MAX_LOCAL_SIMULATED_PEERS
                  ? `Max ${MAX_LOCAL_SIMULATED_PEERS} Simulated`
                  : 'Add Local Peer'}
              </span>
            </button>
            {localPeerCount > 0 && (
              <button
                type="button"
                onClick={onRemoveLocalPeers}
                aria-label="Remove local simulated peers"
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-red-50 hover:text-red-700 hover:border-red-200 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Clear Peers ({localPeerCount})</span>
              </button>
            )}
          </div>
        </div>

        {nodes.length === 0 ? (
          <div className="px-5 py-10 text-center text-sm text-slate-500">
            Connecting this device to cluster {clusterId}…
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="px-5 py-3">Device</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Threads</th>
                  <th className="px-4 py-3 text-right">Speed Weight</th>
                  <th className="px-4 py-3 text-right">Avg Chunk</th>
                  <th className="px-5 py-3 text-right">Done / Active</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {nodes.map((node) => {
                  const eligible = isNodeEligibleForWork(node);
                  const isSelf = node.id === selfNodeId;
                  return (
                    <tr key={node.id} className="hover:bg-slate-50/60 transition-colors">
                      <td className="px-5 py-3.5">
                        <div className="flex items-center gap-3">
                          <PlatformIcon platform={node.platform} />
                          <div>
                            <div className="flex flex-wrap items-center gap-2 font-medium text-slate-900">
                              <span>{node.name}</span>
                              {isSelf && (
                                <span className="text-xs font-normal text-blue-600">
                                  This device
                                </span>
                              )}
                              {node.isLocalPeer && (
                                <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600">
                                  Simulated
                                </span>
                              )}
                            </div>
                            <div className="text-xs text-slate-500">
                              {getPlatformLabel(node.platform)}
                              {node.memoryGb ? ` · ${node.memoryGb} GB RAM` : ''}
                              {node.batteryLevel !== null
                                ? ` · ${Math.round(node.batteryLevel * 100)}%${node.isCharging ? ' charging' : ''}`
                                : ''}
                              {node.gpuAvailable ? ' · WebGPU ready' : ''}
                              {node.acceptsCustomCode ? ' · Custom JS enabled' : ''}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3.5 text-xs">
                        {eligible ? (
                          <span className="font-medium text-emerald-700">Ready</span>
                        ) : node.powerMode === 'paused' ? (
                          <span className="font-medium text-slate-500">Paused</span>
                        ) : (
                          <span className="font-medium text-amber-700">Waiting for Charger</span>
                        )}
                      </td>
                      <td className="px-4 py-3.5 text-right font-mono text-xs text-slate-900 tabular-nums">
                        {node.activeThreads} / {node.cores}
                      </td>
                      <td className="px-4 py-3.5 text-right font-mono text-xs text-slate-700 tabular-nums">
                        {node.throughputScore.toFixed(2)}×
                      </td>
                      <td className="px-4 py-3.5 text-right font-mono text-xs text-slate-600 tabular-nums">
                        {node.avgChunkMs > 0 ? `${node.avgChunkMs} ms` : '—'}
                      </td>
                      <td className="px-5 py-3.5 text-right font-mono text-xs text-slate-900 tabular-nums">
                        {node.completedChunks}
                        <span className="text-slate-400"> / </span>
                        <span className={node.inFlightChunks > 0 ? 'text-blue-600 font-semibold' : 'text-slate-500'}>
                          {node.inFlightChunks}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Latest Job Summary */}
      <section aria-labelledby="latest-job-heading" className="rounded-xl border border-slate-200 bg-white p-5">
        <div className="flex items-center justify-between gap-4">
          <h2 id="latest-job-heading" className="text-base font-semibold text-slate-900">
            Latest Compute Job
          </h2>
          {latestJob && (
            <button
              type="button"
              onClick={() => onInspectJob(latestJob.id)}
              className="text-xs font-medium text-blue-600 hover:text-blue-700 cursor-pointer"
            >
              Inspect Output
            </button>
          )}
        </div>

        {!latestJob ? (
          <div className="mt-4 flex flex-col items-start justify-between gap-4 rounded-lg bg-slate-50 p-4 sm:flex-row sm:items-center">
            <p className="text-sm text-slate-600">
              No compute jobs have been dispatched yet. Launch a distributed fractal render, prime search, or custom JavaScript kernel.
            </p>
            <button
              type="button"
              onClick={onGoToPrograms}
              className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap shrink-0 cursor-pointer"
            >
              Open Programs
            </button>
          </div>
        ) : (
          <div className="mt-4 space-y-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <div className="font-medium text-slate-900">{latestJob.title}</div>
                <div className="text-xs text-slate-500">
                  {latestJob.status === 'completed'
                    ? 'Completed'
                    : latestJob.status === 'running'
                      ? 'Running across cluster'
                      : latestJob.status === 'failed'
                        ? 'Failed'
                        : latestJob.status === 'cancelled'
                          ? 'Cancelled'
                          : 'Queued'}
                  <span aria-hidden="true"> · </span>
                  <span className="font-mono tabular-nums">
                    {latestJob.completedChunks} / {latestJob.totalChunks} chunks
                  </span>
                </div>
              </div>
              {latestJob.resultSummary && (
                <div className="font-mono text-sm font-semibold text-slate-900 tabular-nums">
                  {latestJob.resultSummary.headline}
                </div>
              )}
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
              <div
                className={`h-full transition-all duration-150 ${
                  latestJob.status === 'failed'
                    ? 'bg-red-600'
                    : latestJob.status === 'completed'
                      ? 'bg-emerald-600'
                      : 'bg-blue-600'
                }`}
                style={{
                  width: `${
                    latestJob.totalChunks > 0
                      ? Math.round((latestJob.completedChunks / latestJob.totalChunks) * 100)
                      : 0
                  }%`,
                }}
              />
            </div>
          </div>
        )}
      </section>
    </div>
  );
};
