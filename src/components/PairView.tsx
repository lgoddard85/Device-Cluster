import React, { useEffect, useState } from 'react';
import {
  Check,
  Copy,
  Laptop,
  Link2,
  Plus,
  Radio,
  ShieldCheck,
  Smartphone,
  Trash2,
} from 'lucide-react';
import QRCode from 'qrcode';
import { MAX_LOCAL_SIMULATED_PEERS } from '../hooks/useClusterClient';
import { formatShortFingerprint } from '../shared/p2pCrypto.ts';
import type { DiscoveredPeer, MdnsStatusPayload } from '../shared/types.ts';
import { getPlatformLabel } from '../utils/deviceInfo';
import { PWAInstallButton } from './PWAInstallButton';

interface PairViewProps {
  clusterId: string;
  clusterToken: string;
  localPeerCount: number;
  identityFingerprint: string | null;
  identityFullFingerprint: string | null;
  identityPersisted: boolean;
  identityNotice: string | null;
  autoApproveNearby: boolean;
  discoveredPeers: DiscoveredPeer[];
  mdnsStatus: MdnsStatusPayload | null;
  onToggleAutoApprove: (val: boolean) => void;
  onRequestPairPeer: (nodeId: string) => void;
  onPingP2PPeer: (nodeId: string) => void;
  onSwitchCluster: (nextId: string) => boolean;
  onSpawnLocalPeer: () => void;
  onRemoveLocalPeers: () => void;
}

export const PairView: React.FC<PairViewProps> = ({
  clusterId,
  clusterToken,
  localPeerCount,
  identityFingerprint,
  identityFullFingerprint,
  identityPersisted,
  identityNotice,
  autoApproveNearby,
  discoveredPeers,
  mdnsStatus,
  onToggleAutoApprove,
  onRequestPairPeer,
  onPingP2PPeer,
  onSwitchCluster,
  onSpawnLocalPeer,
  onRemoveLocalPeers,
}) => {
  const [draftCluster, setDraftCluster] = useState(clusterId);
  const [clusterError, setClusterError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);

  useEffect(() => {
    setDraftCluster(clusterId);
  }, [clusterId]);

  const tokenHash = clusterToken ? `#token=${encodeURIComponent(clusterToken)}` : '';
  const shareUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}/?cluster=${encodeURIComponent(clusterId)}${tokenHash}`
      : `/?cluster=${encodeURIComponent(clusterId)}${tokenHash}`;

  useEffect(() => {
    let active = true;
    QRCode.toDataURL(shareUrl, {
      margin: 1,
      width: 156,
      color: { dark: '#0F172A', light: '#FFFFFF' },
    })
      .then((url) => {
        if (active) setQrDataUrl(url);
      })
      .catch(() => {
        if (active) setQrDataUrl(null);
      });
    return () => {
      active = false;
    };
  }, [shareUrl]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleSwitchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = draftCluster.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
    if (!cleaned) {
      setClusterError('Enter a cluster code using letters, numbers, or hyphens.');
      return;
    }
    setClusterError(null);
    onSwitchCluster(cleaned);
    setDraftCluster(cleaned);
  };

  return (
    <div className="space-y-8">
      <div>
        <p className="text-xs font-medium text-slate-500">
          Signed Discovery &amp; Pairing
        </p>
        <h1 className="mt-1 font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
          Discover &amp; Connect Nearby Devices
        </h1>
      </div>

      {/* Secure Discovery & WebRTC Pairing Panel */}
      <section
        aria-labelledby="nearby-discovery-heading"
        className="rounded-xl border border-slate-200 bg-white p-5 sm:p-6 space-y-5"
      >
        <div className="flex flex-col gap-4 border-b border-slate-200 pb-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 id="nearby-discovery-heading" className="text-base font-semibold text-slate-900">
              Nearby Network Discovery
            </h2>
            <p className="mt-1 text-xs text-slate-500">
              Coordinator mDNS <span className="font-mono text-slate-700">{mdnsStatus?.serviceType ?? '_pocketgrid._tcp.local'}</span>
              <span aria-hidden="true"> · </span>
              <span>
                {mdnsStatus?.mode === 'multicast-active'
                  ? `Multicast active (${mdnsStatus.localIp}:${mdnsStatus.port})`
                  : `WS subnet relay (${mdnsStatus?.localIp ?? 'local'}:${mdnsStatus?.port ?? 3000})`}
              </span>
              {identityFingerprint && (
                <>
                  <span aria-hidden="true"> · </span>
                  <span title={identityFullFingerprint ?? undefined}>
                    Key <span className="font-mono text-slate-700">{identityFingerprint}</span>
                    {identityPersisted ? ' (persisted)' : ' (session)'}
                  </span>
                </>
              )}
            </p>
            {identityNotice && (
              <p className="mt-1 text-xs text-amber-700">{identityNotice}</p>
            )}
          </div>

          <label className="inline-flex items-center gap-2.5 text-xs font-medium text-slate-700 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={autoApproveNearby}
              onChange={(e) => onToggleAutoApprove(e.target.checked)}
              className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-600 cursor-pointer"
            />
            <span>Auto-join requesters&apos; clusters (runs their jobs)</span>
          </label>
        </div>

        {discoveredPeers.length === 0 ? (
          <div className="rounded-lg bg-slate-50 p-5 text-sm text-slate-600 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3">
              <Radio className="mt-0.5 h-5 w-5 text-blue-600 shrink-0" aria-hidden="true" />
              <div>
                <div className="font-medium text-slate-900">Listening for nearby Android phones and Chromebooks</div>
                <p className="mt-0.5 text-xs text-slate-600">
                  Open PocketGrid on another device on your Wi-Fi network, or add a local peer to test ECDSA key verification and WebRTC DataChannel pairing.
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={localPeerCount >= MAX_LOCAL_SIMULATED_PEERS}
              onClick={onSpawnLocalPeer}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-800 hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Add Local Peer</span>
            </button>
          </div>
        ) : (
          <div className="divide-y divide-slate-100" data-testid="discovered-peers-list">
            {discoveredPeers.map((peer) => {
              const isConnected = peer.p2pStatus === 'connected';
              const isRelay = peer.p2pStatus === 'relay';
              const isConnecting = peer.p2pStatus === 'connecting' || peer.p2pStatus === 'pairing';
              return (
                <div
                  key={peer.nodeId}
                  className="flex flex-col gap-3 py-3.5 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      {peer.platform === 'android' || peer.platform === 'ios' ? (
                        <Smartphone className="h-4 w-4 text-slate-500 shrink-0" aria-hidden="true" />
                      ) : (
                        <Laptop className="h-4 w-4 text-slate-500 shrink-0" aria-hidden="true" />
                      )}
                      <span className="text-sm font-semibold text-slate-900 truncate">
                        {peer.name}
                      </span>
                      <ShieldCheck
                        className="h-4 w-4 text-emerald-600 shrink-0"
                        aria-label="Verified ECDSA beacon"
                      />
                      {peer.isLocalPeer && (
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600">
                          Simulated
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-slate-500 tabular-nums">
                      {getPlatformLabel(peer.platform)}
                      <span aria-hidden="true"> · </span>
                      <span>{peer.cores} cores</span>
                      <span aria-hidden="true"> · </span>
                      <span>Cluster {peer.clusterId}</span>
                      <span aria-hidden="true"> · </span>
                      <span title={peer.fingerprint}>
                        Key <span className="font-mono text-slate-700">{formatShortFingerprint(peer.fingerprint)}</span>
                      </span>
                      {peer.sasCode && (
                        <>
                          <span aria-hidden="true"> · </span>
                          <span>
                            SAS <span className="font-mono font-semibold text-slate-900">{peer.sasCode}</span>
                          </span>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-3 shrink-0">
                    {isConnected || isRelay ? (
                      <>
                        <span className="font-mono text-xs font-medium text-emerald-700 tabular-nums">
                          {isConnected ? 'DTLS P2P' : 'WS Relay'}
                          {peer.p2pRttMs ? ` · ${peer.p2pRttMs} ms` : ''}
                        </span>
                        <button
                          type="button"
                          onClick={() => onPingP2PPeer(peer.nodeId)}
                          className="min-h-[36px] rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap cursor-pointer"
                        >
                          {isConnected ? 'Ping P2P' : 'Ping Peer'}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={isConnecting}
                        onClick={() => onRequestPairPeer(peer.nodeId)}
                        className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-60 whitespace-nowrap cursor-pointer"
                      >
                        <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>
                          {peer.p2pStatus === 'pairing'
                            ? 'Awaiting Approval…'
                            : peer.p2pStatus === 'connecting'
                              ? 'Negotiating DTLS…'
                              : 'Connect Peer'}
                        </span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <p className="text-xs text-slate-500 border-t border-slate-100 pt-3">
          Beacons are signed with ECDSA P-256 (covering the ECDH public key) and verified via Short Authentication Strings (SAS) before establishing WebRTC DataChannels. Browser clients discover peers through the coordinator over WebSockets; the Node coordinator broadcasts optional LAN mDNS service records when UDP multicast is available.
        </p>
      </section>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Share Link, QR Code & Cluster Room Switcher */}
        <section className="rounded-xl border border-slate-200 bg-white p-5 sm:p-6 space-y-5">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Cluster Join Link &amp; QR Code</h2>
            <p className="mt-1 text-sm text-slate-600">
              Scan or open this link on any Android phone or Chromebook to join cluster{' '}
              <span className="font-mono font-semibold text-slate-900">{clusterId}</span> with your session access token.
            </p>
          </div>

          <div className="flex flex-col sm:flex-row items-start gap-4">
            {qrDataUrl && (
              <div className="rounded-lg border border-slate-200 bg-white p-2 shrink-0 self-center sm:self-start">
                <img
                  src={qrDataUrl}
                  alt={`QR code to join PocketGrid cluster ${clusterId}`}
                  width={132}
                  height={132}
                  className="block h-[132px] w-[132px]"
                />
              </div>
            )}
            <div className="min-w-0 flex-1 w-full space-y-2.5">
              <input
                type="text"
                readOnly
                aria-label="Shareable cluster link"
                value={shareUrl}
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 font-mono text-xs text-slate-800 focus:outline-none"
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => void handleCopy()}
                  className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-blue-700 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {copied ? (
                    <>
                      <Check className="h-4 w-4" aria-hidden="true" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-4 w-4" aria-hidden="true" />
                      <span>Copy Link</span>
                    </>
                  )}
                </button>
                <p className="text-[11px] text-slate-500">
                  Token stays in <span className="font-mono">#token=…</span> fragment.
                </p>
              </div>
            </div>
          </div>

          <form onSubmit={handleSwitchSubmit} className="space-y-2 border-t border-slate-200 pt-4">
            <label htmlFor="cluster-code-input" className="block text-xs font-medium text-slate-700">
              Switch or Create Cluster Room Code
            </label>
            <div className="flex items-center gap-2">
              <input
                id="cluster-code-input"
                type="text"
                value={draftCluster}
                maxLength={24}
                onChange={(e) => {
                  setDraftCluster(e.target.value.toUpperCase());
                  if (clusterError) setClusterError(null);
                }}
                placeholder="HOME-GRID"
                className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-sm text-slate-900 uppercase focus:border-blue-600 focus:outline-none"
              />
              <button
                type="submit"
                className="min-h-[40px] rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                Join Room
              </button>
            </div>
            {clusterError && <p className="text-xs text-red-600">{clusterError}</p>}
          </form>
        </section>

        {/* Device Install & Local Peer Benchmarking */}
        <section className="rounded-xl border border-slate-200 bg-white p-5 sm:p-6 space-y-5">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Install as a Standalone App</h2>
            <p className="mt-1 text-sm text-slate-600">
              Installing PocketGrid as a Progressive Web App keeps each device dedicated and ready on your home screen or ChromeOS shelf.
            </p>
          </div>

          <div className="space-y-4 text-sm text-slate-600">
            <div className="flex items-start gap-3">
              <Smartphone className="mt-0.5 h-5 w-5 text-blue-600 shrink-0" aria-hidden="true" />
              <div>
                <div className="font-medium text-slate-900">Android Phones (Chrome over HTTPS)</div>
                <p className="mt-0.5 text-xs text-slate-600">
                  Scan the QR code over HTTPS (via mkcert or Tailscale Serve), tap Install App, then enable Keep Screen Awake or Charging Only mode.
                </p>
              </div>
            </div>

            <div className="flex items-start gap-3">
              <Laptop className="mt-0.5 h-5 w-5 text-blue-600 shrink-0" aria-hidden="true" />
              <div>
                <div className="font-medium text-slate-900">Chromebook (ChromeOS)</div>
                <p className="mt-0.5 text-xs text-slate-600">
                  Click the install icon in the Chrome address bar or the button below to pin PocketGrid as a standalone desktop window.
                </p>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3 border-t border-slate-200 pt-4">
            <PWAInstallButton />
            <button
              type="button"
              disabled={localPeerCount >= MAX_LOCAL_SIMULATED_PEERS}
              onClick={onSpawnLocalPeer}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                {localPeerCount >= MAX_LOCAL_SIMULATED_PEERS
                  ? `Max ${MAX_LOCAL_SIMULATED_PEERS} Simulated`
                  : 'Add Local Test Peer'}
              </span>
            </button>
            {localPeerCount > 0 && (
              <button
                type="button"
                onClick={onRemoveLocalPeers}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-red-600 hover:bg-red-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Clear Peers ({localPeerCount})</span>
              </button>
            )}
          </div>
        </section>
      </div>
    </div>
  );
};
