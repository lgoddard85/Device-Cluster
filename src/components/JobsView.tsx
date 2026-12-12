import React, { useEffect, useState } from 'react';
import { Square } from 'lucide-react';
import type { ComputeJob, MandelbrotTileEvent } from '../shared/types.ts';
import { getPlatformLabel } from '../utils/deviceInfo';
import { MandelbrotCanvas } from './MandelbrotCanvas';

interface JobsViewProps {
  jobs: ComputeJob[];
  selectedJobId: string | null;
  tilesByJob: Record<string, MandelbrotTileEvent[]>;
  onSelectJob: (jobId: string) => void;
  onCancelJob: (jobId: string) => void;
  onLoadTiles: (jobId: string) => void;
  onGoToPrograms: () => void;
}

export const JobsView: React.FC<JobsViewProps> = ({
  jobs,
  selectedJobId,
  tilesByJob,
  onSelectJob,
  onCancelJob,
  onLoadTiles,
  onGoToPrograms,
}) => {
  const [filter, setFilter] = useState<'all' | 'running' | 'completed' | 'stopped'>('all');
  const [nowTick, setNowTick] = useState(() => Date.now());

  const filteredJobs = jobs.filter((j) => {
    if (filter === 'running') return j.status === 'running' || j.status === 'queued';
    if (filter === 'completed') return j.status === 'completed';
    if (filter === 'stopped') return j.status === 'failed' || j.status === 'cancelled';
    return true;
  });

  const activeJob =
    filteredJobs.find((j) => j.id === selectedJobId) ??
    filteredJobs[0] ??
    null;

  useEffect(() => {
    if (activeJob && activeJob.programKind === 'mandelbrot-tiles') {
      onLoadTiles(activeJob.id);
    }
  }, [activeJob, onLoadTiles]);

  useEffect(() => {
    if (!activeJob || (activeJob.status !== 'running' && activeJob.status !== 'queued')) {
      return;
    }
    const timer = window.setInterval(() => setNowTick(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [activeJob]);

  const statusText = (job: ComputeJob) => {
    switch (job.status) {
      case 'completed':
        return 'Completed';
      case 'running':
        return 'Running';
      case 'queued':
        return 'Queued';
      case 'cancelled':
        return 'Cancelled';
      case 'failed':
        return 'Failed';
    }
  };

  const elapsedSeconds =
    activeJob?.startedAt !== undefined
      ? (
          ((activeJob.completedAt ?? nowTick) - activeJob.startedAt) /
          1000
        ).toFixed(2)
      : null;

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-xs font-medium text-slate-500">
            Execution Queue &amp; Results
          </p>
          <h1 className="mt-1 font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
            Cluster Jobs
          </h1>
        </div>

        {/* Segmented Filter Control */}
        <div
          role="group"
          aria-label="Filter jobs by status"
          className="inline-flex items-center gap-1 rounded-lg bg-slate-100 p-1 self-start"
        >
          {(
            [
              { id: 'all', label: 'All' },
              { id: 'running', label: 'Running' },
              { id: 'completed', label: 'Completed' },
              { id: 'stopped', label: 'Failed / Stopped' },
            ] as const
          ).map((tab) => {
            const active = filter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                aria-pressed={active}
                onClick={() => setFilter(tab.id)}
                className={`min-h-[36px] rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  active ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {jobs.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white p-10 text-center">
          <h2 className="text-base font-semibold text-slate-900">No jobs submitted yet</h2>
          <p className="mt-1 text-sm text-slate-600">
            Dispatch a compute program to watch work units stream across your connected devices.
          </p>
          <button
            type="button"
            onClick={onGoToPrograms}
            className="mt-4 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 cursor-pointer"
          >
            Choose a Program
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Job List */}
          <div className="lg:col-span-4 rounded-xl border border-slate-200 bg-white divide-y divide-slate-100 self-start">
            {filteredJobs.length === 0 ? (
              <div className="p-6 text-sm text-slate-500">No jobs match this filter.</div>
            ) : (
              filteredJobs.map((job) => {
                const selected = activeJob?.id === job.id;
                const pct =
                  job.totalChunks > 0
                    ? Math.round((job.completedChunks / job.totalChunks) * 100)
                    : 0;
                return (
                  <button
                    key={job.id}
                    type="button"
                    onClick={() => onSelectJob(job.id)}
                    className={`w-full px-4 py-3.5 text-left transition-colors cursor-pointer ${
                      selected ? 'bg-blue-50/70' : 'hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-slate-900 truncate">
                        {job.title}
                      </span>
                      <span
                        className={`text-xs font-medium shrink-0 ${
                          job.status === 'completed'
                            ? 'text-emerald-700'
                            : job.status === 'running'
                              ? 'text-blue-600'
                              : job.status === 'failed'
                                ? 'text-red-600'
                                : 'text-slate-500'
                        }`}
                      >
                        {statusText(job)}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center justify-between text-xs text-slate-500 tabular-nums">
                      <span>
                        {job.completedChunks} / {job.totalChunks} chunks
                        {(job.retryCount ?? 0) > 0 ? ` · ${job.retryCount} retries` : ''}
                      </span>
                      <span className="font-mono">{pct}%</span>
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {/* Job Inspector */}
          {activeJob && (
            <div className="lg:col-span-8 space-y-6 rounded-xl border border-slate-200 bg-white p-5 sm:p-6">
              <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-200 pb-4">
                <div>
                  <div className="text-xs text-slate-500">
                    {statusText(activeJob)}
                    <span aria-hidden="true"> · </span>
                    <span className="font-mono">{activeJob.id}</span>
                  </div>
                  <h2 className="mt-1 text-lg font-semibold text-slate-900">
                    {activeJob.title}
                  </h2>
                </div>
                {(activeJob.status === 'running' || activeJob.status === 'queued') && (
                  <button
                    type="button"
                    onClick={() => onCancelJob(activeJob.id)}
                    className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-red-200 bg-red-50 px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-100 cursor-pointer"
                  >
                    <Square className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Cancel Job</span>
                  </button>
                )}
              </div>

              {/* Progress Bar */}
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 tabular-nums">
                  <span>
                    {activeJob.completedChunks} of {activeJob.totalChunks} work units completed
                    {(activeJob.retryCount ?? 0) > 0 && (
                      <span className="ml-2 font-mono text-amber-700">
                        ({activeJob.retryCount} {activeJob.retryCount === 1 ? 'retry' : 'retries'})
                      </span>
                    )}
                  </span>
                  {elapsedSeconds !== null && (
                    <span className="font-mono text-slate-700">
                      Elapsed: {elapsedSeconds}s
                    </span>
                  )}
                </div>
                <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-100">
                  <div
                    className={`h-full transition-all duration-150 ${
                      activeJob.status === 'failed'
                        ? 'bg-red-600'
                        : activeJob.status === 'completed'
                          ? 'bg-emerald-600'
                          : 'bg-blue-600'
                    }`}
                    style={{
                      width: `${
                        activeJob.totalChunks > 0
                          ? Math.round((activeJob.completedChunks / activeJob.totalChunks) * 100)
                          : 0
                      }%`,
                    }}
                  />
                </div>
              </div>

              {activeJob.waitingReason && (
                <div
                  role="status"
                  className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900"
                >
                  {activeJob.waitingReason}
                </div>
              )}

              {activeJob.errorMessage && (
                <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
                  {activeJob.errorMessage}
                </div>
              )}

              {/* Mandelbrot Live Tile Canvas */}
              {activeJob.programKind === 'mandelbrot-tiles' && activeJob.mandelbrotMeta && (
                <MandelbrotCanvas
                  jobId={activeJob.id}
                  width={activeJob.mandelbrotMeta.width}
                  height={activeJob.mandelbrotMeta.height}
                  tileSize={activeJob.mandelbrotMeta.tileSize}
                  tiles={tilesByJob[activeJob.id] ?? []}
                />
              )}

              {/* Aggregated Result Summary */}
              {activeJob.resultSummary && (
                <div className="space-y-4 border-t border-slate-200 pt-4">
                  <div>
                    <div className="text-xs font-medium text-slate-500">Aggregated Output</div>
                    <div
                      className="mt-1 font-mono text-xl font-semibold text-slate-900 tabular-nums"
                      data-testid="job-result-headline"
                    >
                      {activeJob.resultSummary.headline}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    {activeJob.resultSummary.details.map((d) => (
                      <div key={d.label} className="rounded-lg bg-slate-50 p-3">
                        <div className="text-xs text-slate-500">{d.label}</div>
                        <div className="mt-1 font-mono text-sm font-medium text-slate-900 tabular-nums break-all">
                          {d.value}
                        </div>
                      </div>
                    ))}
                  </div>

                  {activeJob.resultSummary.primeSample &&
                    activeJob.resultSummary.primeSample.length > 0 && (
                      <div className="text-xs text-slate-600">
                        <span className="font-medium text-slate-700">Highest Primes: </span>
                        <span className="font-mono tabular-nums">
                          {activeJob.resultSummary.primeSample.map((n) => n.toLocaleString()).join(', ')}
                        </span>
                      </div>
                    )}

                  {activeJob.resultSummary.hashMatch && (
                    <div className="rounded-lg bg-slate-950 p-3 font-mono text-xs text-slate-100 break-all">
                      Nonce {activeJob.resultSummary.hashMatch.nonce} →{' '}
                      {activeJob.resultSummary.hashMatch.hash}
                    </div>
                  )}

                  {activeJob.resultSummary.matmulSummary?.deviceGflops &&
                    activeJob.resultSummary.matmulSummary.deviceGflops.length > 0 && (
                      <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                        <div className="text-xs font-medium text-slate-700">
                          Per-Device WebGPU Throughput ({activeJob.resultSummary.matmulSummary.wallSeconds.toFixed(2)}s wall)
                        </div>
                        <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
                          {activeJob.resultSummary.matmulSummary.deviceGflops.map((dg) => (
                            <div
                              key={dg.nodeId}
                              className="flex items-center justify-between rounded-md bg-white px-3 py-2 text-xs border border-slate-200"
                            >
                              <span className="font-medium text-slate-900 truncate">{dg.nodeName}</span>
                              <span className="font-mono text-slate-700 tabular-nums shrink-0 ml-2">
                                {dg.gflops.toFixed(2)} GFLOPS · {dg.rows} rows
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                </div>
              )}

              {/* Per-Device Contribution Breakdown */}
              {Object.keys(activeJob.nodeContributions).length > 0 && (
                <div className="border-t border-slate-200 pt-4">
                  <h3 className="text-sm font-semibold text-slate-900">
                    Work Distribution by Device
                  </h3>
                  <div className="mt-3 overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-slate-200 text-slate-500">
                          <th className="py-2 pr-4 font-medium">Device</th>
                          <th className="py-2 px-3 font-medium">Platform</th>
                          <th className="py-2 px-3 text-right font-medium">Chunks</th>
                          <th className="py-2 px-3 text-right font-medium">Share</th>
                          <th className="py-2 pl-3 text-right font-medium">CPU Time</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {Object.values(activeJob.nodeContributions).map((c) => {
                          const share =
                            activeJob.completedChunks > 0
                              ? Math.round((c.chunks / activeJob.completedChunks) * 100)
                              : 0;
                          return (
                            <tr key={c.nodeId}>
                              <td className="py-2.5 pr-4 font-medium text-slate-900">
                                {c.nodeName}
                              </td>
                              <td className="py-2.5 px-3 text-slate-500">
                                {getPlatformLabel(c.platform)}
                              </td>
                              <td className="py-2.5 px-3 text-right font-mono text-slate-900 tabular-nums">
                                {c.chunks}
                              </td>
                              <td className="py-2.5 px-3 text-right font-mono text-slate-700 tabular-nums">
                                {share}%
                              </td>
                              <td className="py-2.5 pl-3 text-right font-mono text-slate-600 tabular-nums">
                                {(c.totalMs / 1000).toFixed(2)}s
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
