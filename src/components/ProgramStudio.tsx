import React, { useState } from 'react';
import { Play, RotateCcw } from 'lucide-react';
import { DEFAULT_CUSTOM_JS_CODE, PROGRAM_PRESETS } from '../shared/kernels';
import type { ProgramKind } from '../shared/types';

interface ProgramStudioProps {
  eligibleNodeCount: number;
  pooledThreads: number;
  customCodeEligibleCount: number;
  gpuEligibleCount: number;
  localGpuAvailable: boolean;
  isSecureContext: boolean;
  onSubmitJob: (
    kind: ProgramKind,
    title: string,
    params: Record<string, number | string>,
    customCode?: string,
  ) => void;
}

export const ProgramStudio: React.FC<ProgramStudioProps> = ({
  eligibleNodeCount,
  pooledThreads,
  customCodeEligibleCount,
  gpuEligibleCount,
  localGpuAvailable,
  isSecureContext,
  onSubmitJob,
}) => {
  const [selectedKind, setSelectedKind] = useState<ProgramKind>('mandelbrot-tiles');
  const [paramsByKind, setParamsByKind] = useState<
    Record<ProgramKind, Record<string, string>>
  >(() => {
    const initial = {} as Record<ProgramKind, Record<string, string>>;
    for (const preset of PROGRAM_PRESETS) {
      const p: Record<string, string> = {};
      for (const field of preset.fields) {
        p[field.key] = String(field.defaultValue);
      }
      initial[preset.kind] = p;
    }
    return initial;
  });
  const [customCode, setCustomCode] = useState(DEFAULT_CUSTOM_JS_CODE);
  const [validationError, setValidationError] = useState<string | null>(null);

  const activePreset = PROGRAM_PRESETS.find((p) => p.kind === selectedKind) ?? PROGRAM_PRESETS[0];
  const currentParams = paramsByKind[selectedKind];

  const handleFieldChange = (key: string, value: string) => {
    setValidationError(null);
    setParamsByKind((prev) => ({
      ...prev,
      [selectedKind]: {
        ...prev[selectedKind],
        [key]: value,
      },
    }));
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setValidationError(null);

    const parsedParams: Record<string, number | string> = {};
    for (const field of activePreset.fields) {
      const raw = (currentParams[field.key] ?? '').trim();
      if (!raw) {
        setValidationError(`Please provide a value for ${field.label}.`);
        return;
      }
      if (field.type === 'number') {
        const num = Number(raw);
        if (!Number.isFinite(num)) {
          setValidationError(`${field.label} must be a valid number.`);
          return;
        }
        if (field.min !== undefined && num < field.min) {
          setValidationError(`${field.label} must be at least ${field.min.toLocaleString()}.`);
          return;
        }
        if (field.max !== undefined && num > field.max) {
          setValidationError(`${field.label} must be at most ${field.max.toLocaleString()}.`);
          return;
        }
        parsedParams[field.key] = num;
      } else {
        parsedParams[field.key] = raw;
      }
    }

    if (selectedKind === 'prime-sieve') {
      if (Number(parsedParams.rangeEnd) <= Number(parsedParams.rangeStart)) {
        setValidationError('Range End must be greater than Range Start.');
        return;
      }
    }

    if (selectedKind === 'custom-js') {
      if (!customCode.includes('mapChunk')) {
        setValidationError('Custom program must define function mapChunk(chunkIndex, totalChunks, params).');
        return;
      }
    }

    onSubmitJob(
      selectedKind,
      activePreset.title,
      parsedParams,
      selectedKind === 'custom-js' ? customCode : undefined,
    );
  };

  return (
    <div className="space-y-6">
      <div>
        <p className="text-xs font-medium text-slate-500">
          Program Runner
          <span aria-hidden="true"> · </span>
          <span className="tabular-nums">{eligibleNodeCount} ready devices</span>
          <span aria-hidden="true"> · </span>
          <span className="tabular-nums">{pooledThreads} pooled threads</span>
        </p>
        <h1 className="mt-1 font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
          Distribute a Compute Program
        </h1>
      </div>

      {/* Program Preset Selector */}
      <div
        role="tablist"
        aria-label="Compute program presets"
        className="grid grid-cols-2 gap-2 lg:grid-cols-3"
      >
        {PROGRAM_PRESETS.map((preset) => {
          const isSelected = preset.kind === selectedKind;
          return (
            <button
              key={preset.kind}
              type="button"
              role="tab"
              aria-selected={isSelected}
              onClick={() => {
                setSelectedKind(preset.kind);
                setValidationError(null);
              }}
              className={`flex flex-col items-start rounded-xl border p-2.5 sm:p-3.5 text-left transition-colors cursor-pointer ${
                isSelected
                  ? 'border-blue-600 bg-blue-50/70'
                  : 'border-slate-200 bg-white hover:bg-slate-50'
              }`}
            >
              <span className="text-[11px] sm:text-xs font-medium text-slate-500">{preset.subtitle}</span>
              <span className="mt-0.5 sm:mt-1 text-xs sm:text-sm font-semibold text-slate-900">{preset.title}</span>
            </button>
          );
        })}
      </div>

      {/* Configuration Form */}
      <form
        onSubmit={handleSubmit}
        className="rounded-xl border border-slate-200 bg-white p-5 sm:p-6 space-y-6"
      >
        <div className="border-b border-slate-200 pb-4">
          <h2 className="text-lg font-semibold text-slate-900">{activePreset.title}</h2>
          <p className="mt-1 text-sm text-slate-600">{activePreset.description}</p>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {activePreset.fields.map((field) => (
            <div key={field.key} className="space-y-1.5">
              <label
                htmlFor={`param-${selectedKind}-${field.key}`}
                className="block text-xs font-medium text-slate-700"
              >
                {field.label}
              </label>
              {field.options && field.options.length > 0 ? (
                <select
                  id={`param-${selectedKind}-${field.key}`}
                  value={currentParams[field.key] ?? ''}
                  onChange={(e) => handleFieldChange(field.key, e.target.value)}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-sm text-slate-900 tabular-nums focus:border-blue-600 focus:outline-none"
                >
                  {field.options.map((opt) => (
                    <option key={String(opt.value)} value={String(opt.value)}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id={`param-${selectedKind}-${field.key}`}
                  type={field.type}
                  min={field.min}
                  max={field.max}
                  step={field.type === 'number' ? 1 : undefined}
                  value={currentParams[field.key] ?? ''}
                  onChange={(e) => handleFieldChange(field.key, e.target.value)}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-sm text-slate-900 tabular-nums focus:border-blue-600 focus:outline-none"
                />
              )}
            </div>
          ))}
        </div>

        {selectedKind === 'custom-js' && (
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label htmlFor="custom-js-editor" className="text-xs font-medium text-slate-700">
                Worker Map Kernel (JavaScript)
              </label>
              <button
                type="button"
                onClick={() => setCustomCode(DEFAULT_CUSTOM_JS_CODE)}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 cursor-pointer"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Reset Example</span>
              </button>
            </div>
            <textarea
              id="custom-js-editor"
              rows={10}
              spellCheck={false}
              value={customCode}
              onChange={(e) => {
                setCustomCode(e.target.value);
                if (validationError) setValidationError(null);
              }}
              className="w-full rounded-xl border border-slate-200 bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-100 focus:border-blue-600 focus:outline-none"
            />
          </div>
        )}

        {validationError && (
          <p role="alert" className="text-sm font-medium text-red-600">
            {validationError}
          </p>
        )}

        {eligibleNodeCount === 0 && (
          <p className="text-sm text-amber-700">
            No devices are currently active. Your job will queue and begin immediately when a node resumes.
          </p>
        )}

        {selectedKind === 'custom-js' && customCodeEligibleCount === 0 && (
          <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
            No connected device currently allows remote custom code. This job will stay queued until at least one device enables &ldquo;Allow remote custom code on this device&rdquo; in Device Worker controls.
          </p>
        )}

        {selectedKind === 'webgpu-matmul' && (
          <div className="space-y-2">
            {!isSecureContext ? (
              <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
                WebGPU needs a secure context (HTTPS) — this device can&apos;t use its GPU over plain <span className="font-mono">http://</span>. Open PocketGrid via <span className="font-mono">localhost</span> or HTTPS to use this device&apos;s GPU.
              </p>
            ) : !localGpuAvailable ? (
              <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
                No WebGPU GPU adapter was detected on this device. Only connected cluster devices with WebGPU support will run chunks.
              </p>
            ) : null}

            {gpuEligibleCount === 0 && (
              <p role="status" className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800">
                0 connected devices report WebGPU compute capability. Submitting now will fail immediately rather than falling back to CPU.
              </p>
            )}
          </div>
        )}

        <div className="flex items-center justify-end border-t border-slate-200 pt-4">
          <button
            type="submit"
            className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-blue-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Play className="h-4 w-4" aria-hidden="true" />
            <span>Run on Cluster</span>
          </button>
        </div>
      </form>
    </div>
  );
};
