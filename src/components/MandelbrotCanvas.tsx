import React, { useEffect, useMemo, useRef, useState } from 'react';
import { base64ToUint8 } from '../shared/kernels.ts';
import type { MandelbrotTileEvent } from '../shared/types.ts';

interface MandelbrotCanvasProps {
  jobId: string;
  width: number;
  height: number;
  tileSize: number;
  tiles: MandelbrotTileEvent[];
}

const NODE_PALETTE = [
  '#2563EB', // Cobalt
  '#16A34A', // Emerald
  '#D97706', // Amber
  '#DC2626', // Crimson
  '#0891B2', // Cyan
  '#7C3AED', // Violet
];

export const MandelbrotCanvas: React.FC<MandelbrotCanvasProps> = ({
  jobId,
  width,
  height,
  tileSize,
  tiles,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [showOwnership, setShowOwnership] = useState(true);
  const drawnKeysRef = useRef<Set<string>>(new Set());
  const lastJobRef = useRef<string | null>(null);
  const lastOwnershipRef = useRef(showOwnership);

  const nodeColorMap = useMemo(() => {
    const map = new Map<string, { color: string; name: string; count: number }>();
    let idx = 0;
    for (const tile of tiles) {
      const existing = map.get(tile.nodeId);
      if (existing) {
        existing.count++;
      } else {
        map.set(tile.nodeId, {
          color: NODE_PALETTE[idx % NODE_PALETTE.length],
          name: tile.nodeName,
          count: 1,
        });
        idx++;
      }
    }
    return map;
  }, [tiles]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const needsReset =
      lastJobRef.current !== jobId || lastOwnershipRef.current !== showOwnership;

    if (needsReset) {
      lastJobRef.current = jobId;
      lastOwnershipRef.current = showOwnership;
      drawnKeysRef.current.clear();
      ctx.fillStyle = '#0F172A';
      ctx.fillRect(0, 0, width, height);
    }

    for (const tile of tiles) {
      const key = `${tile.tileCol}:${tile.tileRow}`;
      if (drawnKeysRef.current.has(key)) continue;

      try {
        const expectedLen = tile.pxWidth * tile.pxHeight * 4;
        const pixels = tile.rgbaBase64
          ? base64ToUint8(tile.rgbaBase64)
          : tile.rgba
            ? new Uint8ClampedArray(tile.rgba)
            : null;
        if (!pixels || pixels.length !== expectedLen) {
          continue;
        }

        const imgData = ctx.createImageData(tile.pxWidth, tile.pxHeight);
        imgData.data.set(pixels);
        const x = tile.tileCol * tileSize;
        const y = tile.tileRow * tileSize;
        ctx.putImageData(imgData, x, y);

        if (showOwnership) {
          const entry = nodeColorMap.get(tile.nodeId);
          if (entry) {
            ctx.strokeStyle = entry.color;
            ctx.lineWidth = 1.5;
            ctx.strokeRect(x + 0.75, y + 0.75, tile.pxWidth - 1.5, tile.pxHeight - 1.5);
          }
        }

        drawnKeysRef.current.add(key);
      } catch {
        // Ignore malformed tile without marking it drawn
      }
    }
  }, [height, jobId, nodeColorMap, showOwnership, tileSize, tiles, width]);

  const legendEntries = Array.from(nodeColorMap.entries());

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-xs text-slate-600 tabular-nums" data-testid="mandelbrot-tile-count">
          {tiles.length} tiles rendered ({width} × {height} px)
        </div>
        <button
          type="button"
          onClick={() => setShowOwnership((v) => !v)}
          aria-pressed={showOwnership}
          className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
        >
          {showOwnership ? 'Hide Node Grid' : 'Show Node Grid'}
        </button>
      </div>

      <div className="overflow-hidden rounded-xl border border-slate-200 bg-slate-900">
        <canvas
          ref={canvasRef}
          width={width}
          height={height}
          data-testid="mandelbrot-canvas"
          className="block w-full h-auto"
        />
      </div>

      {legendEntries.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-slate-600">
          {legendEntries.map(([id, info]) => (
            <div key={id} className="inline-flex items-center gap-2">
              <span
                aria-hidden="true"
                className="inline-block h-2.5 w-2.5 rounded-xs"
                style={{ backgroundColor: info.color }}
              />
              <span className="font-medium text-slate-800">{info.name}</span>
              <span className="font-mono tabular-nums text-slate-500">
                {info.count} tiles
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
