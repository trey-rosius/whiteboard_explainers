/**
 * Floating Left Node Palette & Cmd+K Quick-Add Modal (`src/node-studio/NodePalette.tsx`).
 * Supports dragging new nodes onto the canvas or clicking to spawn immediately.
 */
import React, { useMemo, useState } from 'react';
import { KIND_STYLES, PALETTE_ITEMS, type PaletteItem } from './catalog';

export const PALETTE_DRAG_MIME = 'application/x-studio-node-template';

const CATEGORIES: PaletteItem['category'][] = ['Inputs', 'Intelligence', 'Media Generators', 'Output'];

export interface NodePaletteProps {
  open: boolean;
  onToggle: () => void;
  onAddNode: (item: PaletteItem) => void;
}

export const NodePalette: React.FC<NodePaletteProps> = ({ open, onToggle, onAddNode }) => {
  const [query, setQuery] = useState('');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return PALETTE_ITEMS;
    return PALETTE_ITEMS.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        item.subtitle.toLowerCase().includes(q) ||
        item.kind.toLowerCase().includes(q),
    );
  }, [query]);

  if (!open) {
    return (
      <button
        type="button"
        onClick={onToggle}
        title="Open Node Palette"
        className="absolute top-4 left-4 z-20 px-3 py-2 rounded-xl border border-zinc-800 bg-zinc-950/90 hover:border-zinc-600 backdrop-blur-xl text-xs font-medium text-zinc-200 shadow-xl flex items-center gap-2 transition"
      >
        <span className="text-[#FF7A18]">+</span> Nodes
      </button>
    );
  }

  return (
    <aside className="absolute top-4 left-4 bottom-20 z-20 w-[264px] rounded-2xl border border-zinc-800/90 bg-zinc-950/90 backdrop-blur-xl shadow-2xl flex flex-col overflow-hidden">
      <div className="px-3.5 py-3 border-b border-zinc-800/80 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="w-2 h-2 rounded-full bg-gradient-to-r from-[#FF7A18] to-[#FF3D81]" />
          <span className="text-xs font-semibold tracking-wide text-white">Node Palette</span>
        </div>
        <button
          type="button"
          onClick={onToggle}
          className="px-2 py-0.5 rounded-lg border border-zinc-800 hover:border-zinc-600 text-[11px] text-zinc-400 hover:text-white transition"
        >
          ✕
        </button>
      </div>

      <div className="px-3 py-2 border-b border-zinc-800/60">
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search nodes… (⌘K)"
          className="w-full rounded-xl bg-black/80 border border-zinc-800 focus:border-zinc-600 focus:outline-none px-2.5 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-600"
        />
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-4">
        {CATEGORIES.map((cat) => {
          const items = filtered.filter((i) => i.category === cat);
          if (!items.length) return null;
          return (
            <div key={cat} className="space-y-1.5">
              <div className="text-[10px] font-mono uppercase tracking-widest text-zinc-500 px-1">{cat}</div>
              {items.map((item) => {
                const st = KIND_STYLES[item.kind];
                return (
                  <div
                    key={item.key}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData(PALETTE_DRAG_MIME, item.key);
                      e.dataTransfer.effectAllowed = 'copy';
                    }}
                    onClick={() => onAddNode(item)}
                    className="group cursor-grab active:cursor-grabbing rounded-xl border border-zinc-800/80 hover:border-zinc-600 bg-black/60 hover:bg-zinc-900/80 p-2.5 transition"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-zinc-100 group-hover:text-white">{item.title}</span>
                      <span className={`px-1.5 py-0.5 rounded text-[9px] font-mono border ${st.badge}`}>
                        {st.glyph}
                      </span>
                    </div>
                    <div className="mt-0.5 text-[10px] text-zinc-500 leading-snug">{item.subtitle}</div>
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>

      <div className="px-3 py-2 border-t border-zinc-800/80 bg-black/60 text-[10px] font-mono text-zinc-500 flex items-center justify-between">
        <span>Drag or click to add</span>
        <span>⌘S Save · ⌘↵ Run</span>
      </div>
    </aside>
  );
};

export interface QuickAddModalProps {
  open: boolean;
  onClose: () => void;
  onSelect: (item: PaletteItem) => void;
}

export const QuickAddModal: React.FC<QuickAddModalProps> = ({ open, onClose, onSelect }) => {
  const [query, setQuery] = useState('');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return PALETTE_ITEMS;
    return PALETTE_ITEMS.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        item.subtitle.toLowerCase().includes(q) ||
        item.category.toLowerCase().includes(q) ||
        item.kind.toLowerCase().includes(q),
    );
  }, [query]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-start justify-center pt-24 px-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-2xl border border-zinc-700 bg-zinc-950/95 backdrop-blur-xl shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="p-3 border-b border-zinc-800 flex items-center gap-2">
          <span className="text-xs font-mono text-[#FF7A18]">⌘K</span>
          <input
            autoFocus
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onClose();
              if (e.key === 'Enter' && filtered[0]) {
                onSelect(filtered[0]);
                setQuery('');
                onClose();
              }
            }}
            placeholder="Add a node (Nano Banana 3, Omni/Veo, Lyria 3, ElevenLabs, Render…)"
            className="flex-1 bg-transparent text-sm text-white placeholder:text-zinc-500 focus:outline-none"
          />
          <button type="button" onClick={onClose} className="text-xs text-zinc-500 hover:text-white">ESC</button>
        </div>
        <div className="max-h-80 overflow-y-auto p-2 space-y-1">
          {filtered.map((item) => {
            const st = KIND_STYLES[item.kind];
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => {
                  onSelect(item);
                  setQuery('');
                  onClose();
                }}
                className="w-full text-left px-3 py-2.5 rounded-xl hover:bg-zinc-900 flex items-center justify-between gap-3 transition"
              >
                <div>
                  <div className="text-xs font-semibold text-white">{item.title}</div>
                  <div className="text-[11px] text-zinc-400">{item.subtitle}</div>
                </div>
                <span className={`px-2 py-0.5 rounded-lg text-[10px] font-mono border shrink-0 ${st.badge}`}>
                  {item.category}
                </span>
              </button>
            );
          })}
          {filtered.length === 0 && (
            <div className="p-6 text-center text-xs font-mono text-zinc-500">No matching node templates.</div>
          )}
        </div>
      </div>
    </div>
  );
};
