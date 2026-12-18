/**
 * Floating Bottom Execution Bar & Live Telemetry Drawer (`src/node-studio/ExecutionBar.tsx`).
 * Displays Cache Savings Meter, streaming node-status events, and Zoom/Fit/Snap-to-Grid controls.
 */
import React, { useState } from 'react';
import type { StudioNode, StudioNodeStatus } from '../../explainer/graph/schema';

export interface TelemetryEntry {
  at: string;
  nodeId: string;
  status: StudioNodeStatus;
  cacheKey?: string;
  durationMs?: number;
  error?: string;
}

export interface ExecutionBarProps {
  nodes: StudioNode[];
  telemetry: TelemetryEntry[];
  snapToGrid: boolean;
  onToggleSnap: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFitView: () => void;
  onOpenQuickAdd: () => void;
}

export const ExecutionBar: React.FC<ExecutionBarProps> = ({
  nodes,
  telemetry,
  snapToGrid,
  onToggleSnap,
  onZoomIn,
  onZoomOut,
  onFitView,
  onOpenQuickAdd,
}) => {
  const [logOpen, setLogOpen] = useState(false);

  const cachedCount = nodes.filter((n) => n.status === 'cached' || n.status === 'done').length;
  const runningCount = nodes.filter((n) => n.status === 'running').length;
  const toRunCount = Math.max(0, nodes.length - cachedCount);

  return (
    <div className="pointer-events-none fixed bottom-4 left-1/2 -translate-x-1/2 z-30 flex flex-col items-center gap-2 w-[min(92vw,760px)]">
      {/* Collapsible Live Execution Telemetry Drawer */}
      {logOpen && (
        <div className="pointer-events-auto w-full rounded-2xl border border-zinc-800 bg-zinc-950/95 backdrop-blur-xl shadow-2xl overflow-hidden">
          <div className="px-4 py-2 border-b border-zinc-800 flex items-center justify-between text-[11px] font-mono">
            <span className="text-zinc-300">LIVE EXECUTION TELEMETRY ({telemetry.length})</span>
            <button
              type="button"
              onClick={() => setLogOpen(false)}
              className="text-zinc-500 hover:text-white"
            >
              Hide ▾
            </button>
          </div>
          <div className="max-h-48 overflow-y-auto p-3 space-y-1.5 font-mono text-[11px]">
            {telemetry.length === 0 ? (
              <div className="text-zinc-500">No node execution events yet. Run a node or the full graph to stream telemetry.</div>
            ) : (
              [...telemetry].reverse().map((ev, i) => {
                const color =
                  ev.status === 'failed'
                    ? 'text-rose-400'
                    : ev.status === 'cached'
                    ? 'text-teal-300'
                    : ev.status === 'done'
                    ? 'text-emerald-300'
                    : ev.status === 'running'
                    ? 'text-orange-300'
                    : 'text-amber-300';
                return (
                  <div key={`${ev.at}-${ev.nodeId}-${i}`} className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-zinc-600 tabular-nums shrink-0">
                        [{new Date(ev.at).toLocaleTimeString([], { hour12: false })}]
                      </span>
                      <span className="text-zinc-200 font-semibold shrink-0">{ev.nodeId}</span>
                      <span className={color}>{ev.status}</span>
                      {ev.error && <span className="text-rose-400 truncate">{ev.error}</span>}
                    </div>
                    <div className="flex items-center gap-2 text-zinc-500 shrink-0">
                      {ev.durationMs !== undefined && <span>{ev.durationMs}ms</span>}
                      {ev.cacheKey && <span>{ev.cacheKey.slice(0, 8)}</span>}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* Floating Glassmorphic Bottom Status Bar */}
      <div className="pointer-events-auto flex flex-wrap items-center justify-between gap-3 px-3.5 py-2 rounded-2xl border border-zinc-800/90 bg-zinc-950/90 backdrop-blur-xl shadow-2xl w-full">
        {/* Cache Savings Meter */}
        <div className="flex items-center gap-2 text-xs font-mono">
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-teal-500/15 border border-teal-500/35 text-teal-300">
            <span className="w-1.5 h-1.5 rounded-full bg-teal-400" />
            {cachedCount} cached
          </span>
          <span className="text-zinc-600">·</span>
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-zinc-900 border border-zinc-800 text-zinc-300">
            {runningCount > 0 ? (
              <>
                <span className="w-1.5 h-1.5 rounded-full bg-[#FF7A18] animate-ping" />
                {runningCount} running
              </>
            ) : (
              `${toRunCount} to run`
            )}
          </span>
        </div>

        {/* Center: Telemetry + Quick Add */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setLogOpen((v) => !v)}
            className={`px-2.5 py-1 rounded-xl border text-[11px] font-mono transition ${
              logOpen
                ? 'border-[#FF7A18]/60 bg-[#FF7A18]/15 text-orange-200'
                : 'border-zinc-800 bg-black/70 hover:border-zinc-600 text-zinc-300'
            }`}
          >
            ⌘ Telemetry {telemetry.length > 0 ? `(${telemetry.length})` : ''}
          </button>
          <button
            type="button"
            onClick={onOpenQuickAdd}
            className="px-2.5 py-1 rounded-xl border border-zinc-800 bg-black/70 hover:border-zinc-600 text-[11px] font-mono text-zinc-300 transition"
          >
            + Add (⌘K)
          </button>
        </div>

        {/* Right: Zoom / Fit / Snap-to-Grid */}
        <div className="flex items-center gap-1 text-[11px] font-mono">
          <button
            type="button"
            onClick={onZoomOut}
            title="Zoom out"
            className="w-7 h-7 rounded-lg border border-zinc-800 bg-black/70 hover:border-zinc-600 text-zinc-300 hover:text-white transition"
          >
            −
          </button>
          <button
            type="button"
            onClick={onZoomIn}
            title="Zoom in"
            className="w-7 h-7 rounded-lg border border-zinc-800 bg-black/70 hover:border-zinc-600 text-zinc-300 hover:text-white transition"
          >
            +
          </button>
          <button
            type="button"
            onClick={onFitView}
            title="Fit graph to screen"
            className="px-2 h-7 rounded-lg border border-zinc-800 bg-black/70 hover:border-zinc-600 text-zinc-300 hover:text-white transition"
          >
            Fit
          </button>
          <button
            type="button"
            onClick={onToggleSnap}
            title="Toggle snap-to-grid"
            className={`px-2 h-7 rounded-lg border transition ${
              snapToGrid
                ? 'border-sky-500/50 bg-sky-500/15 text-sky-300'
                : 'border-zinc-800 bg-black/70 text-zinc-400 hover:text-white'
            }`}
          >
            Grid {snapToGrid ? 'On' : 'Off'}
          </button>
        </div>
      </div>
    </div>
  );
};
