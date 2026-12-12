import { useEffect, useState } from 'react';
import { Activity, Cpu, Layers, Play, Share2, ShieldCheck } from 'lucide-react';
import { ClusterOverview } from './components/ClusterOverview';
import { JobsView } from './components/JobsView';
import { NodeControlsPanel } from './components/NodeControlsPanel';
import { PairView } from './components/PairView';
import { ProgramStudio } from './components/ProgramStudio';
import { TopBar, type ActiveTab } from './components/TopBar';
import { useClusterClient } from './hooks/useClusterClient';
import { useOnlineStatus } from './hooks/useOnlineStatus';
import { isNodeEligibleForWork } from './shared/scheduler';
import { getPlatformLabel } from './utils/deviceInfo';

export default function App() {
  const cluster = useClusterClient();
  const isOnline = useOnlineStatus();

  const [activeTab, setActiveTab] = useState<ActiveTab>('cluster');
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);

  const runningJobs = cluster.jobs.filter(
    (j) => j.status === 'running' || j.status === 'queued',
  );
  const eligibleNodes = cluster.nodes.filter(isNodeEligibleForWork);
  const pooledThreads = eligibleNodes.reduce((s, n) => s + n.activeThreads, 0);

  useEffect(() => {
    if (cluster.jobs.length > 0 && !selectedJobId) {
      setSelectedJobId(cluster.jobs[0].id);
    }
  }, [cluster.jobs, selectedJobId]);

  const handleQuickRunMandelbrot = () => {
    cluster.submitJob('mandelbrot-tiles', 'Mandelbrot Set Tile Renderer', {
      width: 960,
      height: 640,
      tileSize: 64,
      maxIter: 384,
    });
    setSelectedJobId(null);
    setActiveTab('jobs');
  };

  const handleInspectJob = (jobId: string) => {
    setSelectedJobId(jobId);
    setActiveTab('jobs');
  };

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col">
      <TopBar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        runningJobCount={runningJobs.length}
      />

      {!isOnline && (
        <div
          role="status"
          className="border-b border-amber-200 bg-amber-50 px-4 py-2 text-center text-xs font-medium text-amber-900"
        >
          Offline — Cached app shell active. Cluster execution will resume when network returns.
        </div>
      )}

      {cluster.lastError && (
        <div
          role="alert"
          className="border-b border-red-200 bg-red-50 px-4 py-2 text-center text-xs font-medium text-red-800"
        >
          {cluster.lastError}
        </div>
      )}

      {/* Incoming Secure Peer Pairing Verification Banner */}
      {cluster.incomingPairRequests.length > 0 && (
        <div className="border-b border-blue-200 bg-blue-50 px-4 py-3">
          <div className="mx-auto flex max-w-7xl flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-2.5 text-sm text-slate-900">
              <ShieldCheck className="mt-0.5 h-5 w-5 text-blue-600 shrink-0" aria-hidden="true" />
              <div>
                <span className="font-semibold">
                  {cluster.incomingPairRequests[0].fromName}
                </span>{' '}
                ({getPlatformLabel(cluster.incomingPairRequests[0].fromPlatform)}) wants to connect via WebRTC P2P to cluster{' '}
                <span className="font-mono font-semibold">
                  {cluster.incomingPairRequests[0].targetClusterId}
                </span>
                {cluster.incomingPairRequests[0].sasCode && (
                  <span className="block text-xs text-slate-600">
                    Confirm matching SAS verification code:{' '}
                    <span className="font-mono font-semibold text-slate-900">
                      {cluster.incomingPairRequests[0].sasCode}
                    </span>
                  </span>
                )}
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => cluster.respondPairRequest(cluster.incomingPairRequests[0], false)}
                className="min-h-[38px] rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Decline
              </button>
              <button
                type="button"
                onClick={() => cluster.respondPairRequest(cluster.incomingPairRequests[0], true)}
                className="min-h-[38px] rounded-lg bg-blue-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-blue-700 cursor-pointer"
              >
                Verify &amp; Connect
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="mx-auto flex w-full max-w-7xl flex-1 gap-8 px-4 pt-6 pb-24 sm:px-6 md:pb-12">
        {/* Desktop Left Sidebar: Local Device Worker Controls */}
        <aside className="hidden md:block w-[264px] shrink-0">
          <div className="sticky top-20 rounded-xl border border-slate-200 bg-white p-5">
            <NodeControlsPanel
              deviceName={cluster.deviceName}
              platform={cluster.platform}
              hardwareCores={cluster.hardwareCores}
              activeThreads={cluster.activeThreads}
              powerMode={cluster.powerMode}
              batteryLevel={cluster.batteryLevel}
              isCharging={cluster.isCharging}
              wakeLockActive={cluster.wakeLockActive}
              wakeLockSupported={cluster.wakeLockSupported}
              connectionState={cluster.connectionState}
              selfNode={cluster.selfNode}
              onRename={cluster.updateDeviceName}
              onChangeThreads={cluster.updateActiveThreads}
              onChangePowerMode={cluster.updatePowerMode}
              onToggleWakeLock={cluster.toggleWakeLock}
            />
          </div>
        </aside>

        {/* Main Workspace Content */}
        <main className="min-w-0 flex-1">
          {activeTab === 'cluster' && (
            <ClusterOverview
              clusterId={cluster.clusterId}
              selfNodeId={cluster.nodeId}
              nodes={cluster.nodes}
              jobs={cluster.jobs}
              localPeerCount={cluster.localPeerCount}
              onQuickRunMandelbrot={handleQuickRunMandelbrot}
              onGoToPrograms={() => setActiveTab('programs')}
              onInspectJob={handleInspectJob}
              onSpawnLocalPeer={cluster.spawnLocalPeer}
              onRemoveLocalPeers={cluster.removeLocalPeers}
            />
          )}

          {activeTab === 'programs' && (
            <ProgramStudio
              eligibleNodeCount={eligibleNodes.length}
              pooledThreads={pooledThreads}
              onSubmitJob={(kind, title, params, customCode) => {
                cluster.submitJob(kind, title, params, customCode);
                setSelectedJobId(null);
                setActiveTab('jobs');
              }}
            />
          )}

          {activeTab === 'jobs' && (
            <JobsView
              jobs={cluster.jobs}
              selectedJobId={selectedJobId}
              tilesByJob={cluster.tilesByJob}
              onSelectJob={setSelectedJobId}
              onCancelJob={cluster.cancelJob}
              onLoadTiles={cluster.loadTilesForJob}
              onGoToPrograms={() => setActiveTab('programs')}
            />
          )}

          {activeTab === 'pair' && (
            <PairView
              clusterId={cluster.clusterId}
              localPeerCount={cluster.localPeerCount}
              identityFingerprint={cluster.identityFingerprint}
              autoApproveNearby={cluster.autoApproveNearby}
              discoveredPeers={cluster.discoveredPeers}
              mdnsStatus={cluster.mdnsStatus}
              onToggleAutoApprove={cluster.setAutoApproveNearby}
              onRequestPairPeer={cluster.requestPairPeer}
              onPingP2PPeer={cluster.pingP2PPeer}
              onSwitchCluster={cluster.switchCluster}
              onSpawnLocalPeer={cluster.spawnLocalPeer}
              onRemoveLocalPeers={cluster.removeLocalPeers}
            />
          )}

          {activeTab === 'node' && (
            <div className="rounded-xl border border-slate-200 bg-white p-5">
              <NodeControlsPanel
                deviceName={cluster.deviceName}
                platform={cluster.platform}
                hardwareCores={cluster.hardwareCores}
                activeThreads={cluster.activeThreads}
                powerMode={cluster.powerMode}
                batteryLevel={cluster.batteryLevel}
                isCharging={cluster.isCharging}
                wakeLockActive={cluster.wakeLockActive}
                wakeLockSupported={cluster.wakeLockSupported}
                connectionState={cluster.connectionState}
                selfNode={cluster.selfNode}
                onRename={cluster.updateDeviceName}
                onChangeThreads={cluster.updateActiveThreads}
                onChangePowerMode={cluster.updatePowerMode}
                onToggleWakeLock={cluster.toggleWakeLock}
              />
            </div>
          )}
        </main>
      </div>

      {/* Mobile Bottom Thumb-Zone Navigation */}
      <nav
        aria-label="Mobile navigation"
        className="fixed bottom-0 left-0 right-0 z-40 grid h-14 grid-cols-5 border-t border-slate-200 bg-white/95 backdrop-blur-md pb-safe md:hidden"
      >
        {(
          [
            { id: 'cluster', label: 'Cluster', icon: Layers },
            { id: 'programs', label: 'Run', icon: Play },
            { id: 'jobs', label: 'Jobs', icon: Activity },
            { id: 'node', label: 'Device', icon: Cpu },
            { id: 'pair', label: 'Pair', icon: Share2 },
          ] as const
        ).map((item) => {
          const Icon = item.icon;
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveTab(item.id)}
              aria-current={active ? 'page' : undefined}
              className={`flex min-h-[44px] flex-col items-center justify-center gap-0.5 text-[10px] font-medium transition-colors cursor-pointer ${
                active ? 'text-blue-600' : 'text-slate-500 hover:text-slate-900'
              }`}
            >
              <Icon className="h-4 w-4" aria-hidden="true" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}
