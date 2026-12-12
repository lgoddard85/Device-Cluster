import React from 'react';
import { Play } from 'lucide-react';
import { PWAInstallButton } from './PWAInstallButton';
import { usePWAInstall } from '../hooks/usePWAInstall';

export type ActiveTab = 'cluster' | 'programs' | 'benchmark' | 'jobs' | 'pair' | 'node';

interface TopBarProps {
  activeTab: ActiveTab;
  onSelectTab: (tab: ActiveTab) => void;
  runningJobCount: number;
}

export const TopBar: React.FC<TopBarProps> = ({
  activeTab,
  onSelectTab,
  runningJobCount,
}) => {
  const { isInstalled } = usePWAInstall();

  const navItems: Array<{ id: ActiveTab; label: string }> = [
    { id: 'cluster', label: 'Cluster' },
    { id: 'programs', label: 'Programs' },
    { id: 'benchmark', label: 'Benchmark' },
    { id: 'jobs', label: runningJobCount > 0 ? `Jobs (${runningJobCount})` : 'Jobs' },
    { id: 'pair', label: 'Pair Devices' },
  ];

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur-sm">
      <div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-8 px-4 sm:px-6">
        {/* Zone 1: Single-element brand wordmark */}
        <button
          type="button"
          onClick={() => onSelectTab('cluster')}
          className="font-display text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
        >
          PocketGrid
        </button>

        {/* Zone 2: 4 concise single-line nav links (hidden on small mobile; mobile uses bottom tab bar) */}
        <nav aria-label="Primary navigation" className="hidden md:flex items-center gap-6">
          {navItems.map((item) => {
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                aria-current={isActive ? 'page' : undefined}
                className={`relative py-4 text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${
                  isActive
                    ? 'text-blue-600'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {item.label}
                {isActive && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-0 bottom-0 h-0.5 bg-blue-600"
                  />
                )}
              </button>
            );
          })}
        </nav>

        {/* Zone 3: 1 primary action */}
        <div className="flex items-center shrink-0">
          {isInstalled ? (
            <button
              type="button"
              onClick={() => onSelectTab('programs')}
              className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Play className="h-4 w-4" aria-hidden="true" />
              <span>Run Program</span>
            </button>
          ) : (
            <PWAInstallButton onOpenPairGuide={() => onSelectTab('pair')} />
          )}
        </div>
      </div>
    </header>
  );
};
