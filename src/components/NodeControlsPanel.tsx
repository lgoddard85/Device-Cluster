import React, { useEffect, useState } from 'react';
import { Battery, BatteryCharging, Cpu, Lock, Unlock } from 'lucide-react';
import type { ClusterNode, DevicePlatform, NodePowerMode } from '../shared/types';
import { getPlatformLabel } from '../utils/deviceInfo';

interface NodeControlsPanelProps {
  deviceName: string;
  platform: DevicePlatform;
  hardwareCores: number;
  activeThreads: number;
  powerMode: NodePowerMode;
  batteryLevel: number | null;
  isCharging: boolean | null;
  wakeLockActive: boolean;
  wakeLockSupported: boolean;
  connectionState: 'connecting' | 'connected' | 'reconnecting';
  selfNode: ClusterNode | null;
  onRename: (name: string) => void;
  onChangeThreads: (threads: number) => void;
  onChangePowerMode: (mode: NodePowerMode) => void;
  onToggleWakeLock: () => void;
}

export const NodeControlsPanel: React.FC<NodeControlsPanelProps> = ({
  deviceName,
  platform,
  hardwareCores,
  activeThreads,
  powerMode,
  batteryLevel,
  isCharging,
  wakeLockActive,
  wakeLockSupported,
  connectionState,
  selfNode,
  onRename,
  onChangeThreads,
  onChangePowerMode,
  onToggleWakeLock,
}) => {
  const [draftName, setDraftName] = useState(deviceName);
  const [nameError, setNameError] = useState<string | null>(null);

  useEffect(() => {
    setDraftName(deviceName);
  }, [deviceName]);

  const handleRenameSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = draftName.trim();
    if (!trimmed) {
      setNameError('Enter a device name');
      return;
    }
    setNameError(null);
    onRename(trimmed);
  };

  return (
    <section aria-labelledby="this-device-heading" className="space-y-5">
      <div>
        <h2 id="this-device-heading" className="text-sm font-semibold text-slate-900">
          This Device Worker
        </h2>
        <p className="mt-1 text-xs text-slate-500">
          {getPlatformLabel(platform)}
          <span aria-hidden="true"> · </span>
          <span className="tabular-nums">{hardwareCores} logical cores</span>
          <span aria-hidden="true"> · </span>
          <span
            className={
              connectionState === 'connected'
                ? 'text-emerald-700 font-medium'
                : 'text-amber-700 font-medium'
            }
          >
            {connectionState === 'connected'
              ? 'Connected'
              : connectionState === 'connecting'
                ? 'Connecting'
                : 'Reconnecting'}
          </span>
        </p>
      </div>

      {/* Rename Device */}
      <form onSubmit={handleRenameSubmit} className="space-y-1.5">
        <label htmlFor="device-name-input" className="block text-xs font-medium text-slate-700">
          Device Label
        </label>
        <div className="flex items-center gap-2">
          <input
            id="device-name-input"
            type="text"
            value={draftName}
            maxLength={40}
            onChange={(e) => {
              setDraftName(e.target.value);
              if (nameError) setNameError(null);
            }}
            className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
          />
          <button
            type="submit"
            className="min-h-[38px] rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-100 whitespace-nowrap shrink-0 cursor-pointer"
          >
            Save
          </button>
        </div>
        {nameError && <p className="text-xs text-red-600">{nameError}</p>}
      </form>

      {/* Power Mode Segmented Control */}
      <div className="space-y-1.5">
        <span className="block text-xs font-medium text-slate-700">Worker Power Mode</span>
        <div
          role="group"
          aria-label="Worker power mode"
          className="grid grid-cols-3 gap-1 rounded-lg bg-slate-100 p-1"
        >
          {(
            [
              { id: 'active', label: 'Active' },
              { id: 'charging-only', label: 'Charging' },
              { id: 'paused', label: 'Paused' },
            ] as const
          ).map((opt) => {
            const selected = powerMode === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={selected}
                onClick={() => onChangePowerMode(opt.id)}
                className={`min-h-[36px] rounded-md px-2 py-1.5 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                  selected
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
        {powerMode === 'charging-only' && isCharging !== true && (
          <p className="text-xs text-amber-700">
            Waiting for charger connection before accepting tasks.
          </p>
        )}
      </div>

      {/* CPU Thread Allocation */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <label htmlFor="thread-slider" className="text-xs font-medium text-slate-700">
            Worker Threads
          </label>
          <span className="font-mono text-xs font-medium text-slate-900 tabular-nums">
            {activeThreads} / {hardwareCores}
          </span>
        </div>
        <input
          id="thread-slider"
          type="range"
          min={1}
          max={hardwareCores}
          step={1}
          value={activeThreads}
          onChange={(e) => onChangeThreads(Number(e.target.value))}
          className="w-full accent-blue-600 cursor-pointer"
        />
        <p className="text-xs text-slate-500">
          Each thread runs an isolated Web Worker without blocking your screen.
        </p>
      </div>

      {/* Battery & Screen Wake Lock */}
      <div className="space-y-2 border-t border-slate-200 pt-4">
        {batteryLevel !== null && (
          <div className="flex items-center justify-between text-xs text-slate-600">
            <span className="inline-flex items-center gap-1.5">
              {isCharging ? (
                <BatteryCharging className="h-4 w-4 text-emerald-600" aria-hidden="true" />
              ) : (
                <Battery className="h-4 w-4 text-slate-500" aria-hidden="true" />
              )}
              <span>Battery</span>
            </span>
            <span className="font-mono font-medium text-slate-900 tabular-nums">
              {Math.round(batteryLevel * 100)}%
              <span aria-hidden="true"> · </span>
              {isCharging ? 'Charging' : 'On Battery'}
            </span>
          </div>
        )}

        <div className="flex items-center justify-between text-xs text-slate-600">
          <span className="inline-flex items-center gap-1.5">
            <Cpu className="h-4 w-4 text-slate-500" aria-hidden="true" />
            <span>Completed Chunks</span>
          </span>
          <span className="font-mono font-medium text-slate-900 tabular-nums">
            {selfNode?.completedChunks ?? 0}
          </span>
        </div>

        {wakeLockSupported && (
          <button
            type="button"
            onClick={() => void onToggleWakeLock()}
            aria-pressed={wakeLockActive}
            className={`mt-2 flex w-full min-h-[42px] items-center justify-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium transition-colors cursor-pointer ${
              wakeLockActive
                ? 'border-blue-600 bg-blue-50 text-blue-700'
                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
            }`}
          >
            {wakeLockActive ? (
              <Lock className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <Unlock className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>{wakeLockActive ? 'Screen Kept Awake' : 'Keep Screen Awake'}</span>
          </button>
        )}
      </div>
    </section>
  );
};
