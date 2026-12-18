/**
 * ComfyUI / Flora-grade Rich Media Studio Node Card (`src/node-studio/StudioNodeCard.tsx`).
 * Features frosted glassmorphism, category top accent glow, #FF7A18 -> #FF3D81 active highlight,
 * inline provider/model quick-switcher, typed color-coded multi-ports, and kind-specific inline previews.
 */
import React, { useMemo, useRef, useState } from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import type { StudioNode, StudioNodeStatus } from '../../explainer/graph/schema';
import { KIND_PORTS, KIND_STYLES, PORT_COLORS, PROVIDER_PRESETS } from './catalog';

export interface NodePreviewMedia {
  audioUrl?: string;
  videoUrl?: string;
  imageUrls?: string[];
  scenes?: Array<{ id: string; kind: string; title?: string }>;
  durationMs?: number;
  generatedPrompt?: string;
}

export interface StudioNodeCardData extends Record<string, unknown> {
  node: StudioNode;
  preview?: NodePreviewMedia;
  onRunNode: (nodeId: string) => void;
  onRunFromNode: (nodeId: string) => void;
  onDuplicateNode: (nodeId: string) => void;
  onDeleteNode: (nodeId: string) => void;
  onQuickSwapProvider: (nodeId: string, provider: string, model: string) => void;
  onUploadAsset: (nodeId: string, file: File) => Promise<void>;
  onOpenRecorder: () => void;
}

const STATUS_BADGE: Record<StudioNodeStatus, { pill: string; label: string; dot: string; ring: string }> = {
  idle: {
    pill: 'bg-zinc-900/90 border-zinc-700/80 text-zinc-400',
    label: 'Idle',
    dot: 'bg-zinc-500',
    ring: 'border-zinc-800/90 hover:border-zinc-600/90',
  },
  cached: {
    pill: 'bg-teal-500/15 border-teal-400/50 text-teal-300',
    label: 'Cached',
    dot: 'bg-teal-400',
    ring: 'border-teal-500/50 hover:border-teal-400',
  },
  running: {
    pill: 'bg-gradient-to-r from-[#FF7A18]/25 to-[#FF3D81]/25 border-[#FF7A18]/70 text-orange-200',
    label: 'Running',
    dot: 'bg-[#FF7A18] animate-ping',
    ring: 'border-[#FF7A18] shadow-[0_0_28px_rgba(255,122,24,0.32),0_0_12px_rgba(255,61,129,0.22)]',
  },
  'awaiting-input': {
    pill: 'bg-amber-400/20 border-amber-400/60 text-amber-200',
    label: 'Record Voice',
    dot: 'bg-amber-400 animate-pulse',
    ring: 'border-amber-400/75 shadow-[0_0_22px_rgba(251,191,36,0.22)]',
  },
  done: {
    pill: 'bg-emerald-500/15 border-emerald-400/50 text-emerald-300',
    label: 'Done',
    dot: 'bg-emerald-400',
    ring: 'border-emerald-500/45 hover:border-emerald-400/80',
  },
  failed: {
    pill: 'bg-rose-500/20 border-rose-500/60 text-rose-300',
    label: 'Failed',
    dot: 'bg-rose-500',
    ring: 'border-rose-500/75 shadow-[0_0_22px_rgba(244,63,94,0.24)]',
  },
};

const WAVE_BARS = [38, 66, 92, 54, 80, 100, 62, 44, 88, 74, 52, 95, 68, 40, 82, 58, 76, 46];

const InlineAudioPreview: React.FC<{
  audioUrl?: string;
  accent: string;
  subtitle: string;
  awaitingInput?: boolean;
  onOpenRecorder?: () => void;
}> = ({ audioUrl, accent, subtitle, awaitingInput, onOpenRecorder }) => {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);

  if (awaitingInput) {
    return (
      <div className="rounded-xl border border-amber-400/40 bg-amber-400/10 p-2.5 flex items-center justify-between gap-2">
        <span className="text-[11px] text-amber-200">Waiting for mic recording</span>
        <button
          type="button"
          className="nodrag px-2.5 py-1 rounded-lg bg-amber-400 hover:bg-amber-300 text-black text-[11px] font-semibold transition shrink-0"
          onClick={(e) => {
            e.stopPropagation();
            onOpenRecorder?.();
          }}
        >
          ● Record Voice
        </button>
      </div>
    );
  }

  const toggle = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!audioRef.current) return;
    if (playing) {
      audioRef.current.pause();
      setPlaying(false);
    } else {
      audioRef.current.play().then(() => setPlaying(true)).catch(() => {});
    }
  };

  return (
    <div className="rounded-xl border border-zinc-800/90 bg-black/60 p-2.5 space-y-1.5">
      <div className="flex items-center gap-2.5">
        <button
          type="button"
          disabled={!audioUrl}
          onClick={toggle}
          title={audioUrl ? (playing ? 'Pause audio' : 'Play audio') : 'Run node to generate audio'}
          className="nodrag w-7 h-7 rounded-full border border-zinc-700 bg-zinc-900 hover:border-white disabled:opacity-40 flex items-center justify-center text-[11px] text-white shrink-0 transition"
        >
          {playing ? '❚❚' : '▶'}
        </button>
        <div className="flex-1 flex items-end gap-[3px] h-7 overflow-hidden">
          {WAVE_BARS.map((h, idx) => (
            <span
              key={idx}
              className={`flex-1 rounded-full transition-all ${playing ? 'animate-bars' : ''}`}
              style={{
                height: `${Math.max(20, h)}%`,
                backgroundColor: audioUrl ? accent : '#3F3F46',
                opacity: audioUrl ? 0.85 : 0.45,
                animationDelay: `${idx * 45}ms`,
              }}
            />
          ))}
        </div>
      </div>
      <div className="flex items-center justify-between text-[10px] font-mono text-zinc-400">
        <span className="truncate">{subtitle}</span>
        <span>{audioUrl ? 'WAV ready' : 'No audio yet'}</span>
      </div>
      {audioUrl && (
        <audio
          ref={audioRef}
          src={audioUrl}
          onEnded={() => setPlaying(false)}
          className="hidden"
        />
      )}
    </div>
  );
};

const UltraPromptAndDropZone: React.FC<{
  kind: 'visual' | 'music';
  prompt?: string;
  hasAsset: boolean;
  accept: string;
  dropLabel: string;
  onUpload: (file: File) => Promise<void>;
}> = ({ kind, prompt, hasAsset, accept, dropLabel, onUpload }) => {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [copied, setCopied] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!prompt) return;
    navigator.clipboard?.writeText(prompt).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    try {
      await onUpload(file);
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="nodrag nopan space-y-2" onClick={(e) => e.stopPropagation()}>
      <input
        ref={fileRef}
        type="file"
        accept={accept}
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          handleFile(f);
        }}
      />

      {prompt && (
        <div className="rounded-xl border border-zinc-800 bg-black/75 p-2 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[9px] font-mono uppercase tracking-wider text-zinc-500">
              {kind === 'music' ? 'Lyria 3 Prompt' : 'Ultra Visual Prompt'}
            </span>
            <button
              type="button"
              onClick={handleCopy}
              className="nodrag nopan px-2 py-0.5 rounded-md bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-[10px] font-mono text-sky-300 transition"
            >
              {copied ? '✓ Copied!' : 'Copy Prompt'}
            </button>
          </div>
          <p className="nodrag nopan nowheel text-[10px] text-zinc-300 line-clamp-2 leading-relaxed select-text">
            {prompt}
          </p>
        </div>
      )}

      {hasAsset ? (
        <div className="flex items-center justify-end gap-1.5">
          <button
            type="button"
            disabled={uploading}
            onClick={() => fileRef.current?.click()}
            className="nodrag nopan px-2.5 py-1 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-[10px] font-mono text-zinc-200 transition disabled:opacity-50"
          >
            {uploading ? 'Uploading…' : '↻ Replace Asset'}
          </button>
        </div>
      ) : (
        <div
          role="button"
          tabIndex={0}
          onClick={() => fileRef.current?.click()}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              fileRef.current?.click();
            }
          }}
          onDragOver={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setDragging(true);
          }}
          onDragLeave={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setDragging(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setDragging(false);
            handleFile(e.dataTransfer.files?.[0]);
          }}
          className={`nodrag nopan rounded-xl border border-dashed px-3 py-2.5 text-center cursor-pointer transition ${
            dragging
              ? 'border-[#FF7A18] bg-[#FF7A18]/15 text-orange-100'
              : 'border-zinc-700 hover:border-zinc-500 bg-black/50 text-zinc-400 hover:text-zinc-200'
          }`}
        >
          <div className="text-[11px] font-mono">
            {uploading ? '⏳ Uploading to S3…' : dropLabel}
          </div>
        </div>
      )}
    </div>
  );
};

export const StudioNodeCard: React.FC<NodeProps> = React.memo(({ data, selected }) => {
  const {
    node,
    preview,
    onRunNode,
    onRunFromNode,
    onDuplicateNode,
    onDeleteNode,
    onQuickSwapProvider,
    onUploadAsset,
    onOpenRecorder,
  } = data as unknown as StudioNodeCardData;

  const [switcherOpen, setSwitcherOpen] = useState(false);
  const kindStyle = KIND_STYLES[node.kind];
  const st = STATUS_BADGE[node.status] ?? STATUS_BADGE.idle;
  const ports = KIND_PORTS[node.kind];
  const presets = PROVIDER_PRESETS[node.kind];

  const scriptMetrics = useMemo(() => {
    if (node.kind !== 'script') return null;
    const text = node.config.verbatimScript?.trim() ?? '';
    const words = text ? text.split(/\s+/).length : Math.round(node.config.minutes * 155);
    const estSec = Math.round(words / 2.6);
    return { text, words, estSec };
  }, [node]);

  const portTopPercent = (idx: number, total: number) =>
    total <= 1 ? '50%' : `${Math.round(((idx + 1) / (total + 1)) * 100)}%`;

  return (
    <div
      title={node.status === 'failed' && node.error ? `Error: ${node.error}` : undefined}
      className={[
        'group relative w-[328px] rounded-2xl border bg-zinc-950/85 backdrop-blur-xl text-left transition-all duration-150 overflow-visible',
        st.ring,
        selected
          ? 'ring-2 ring-[#FF7A18] ring-offset-2 ring-offset-[#050608] shadow-[0_0_32px_rgba(255,122,24,0.22)]'
          : '',
      ].join(' ')}
    >
      {/* Crisp category accent glow bar along the top border */}
      <div className={`h-[3px] w-full rounded-t-2xl bg-gradient-to-r ${kindStyle.topBar}`} />

      {/* Left typed input ports */}
      {ports.inputs.map((portType, idx) => {
        const pc = PORT_COLORS[portType];
        const top = portTopPercent(idx, ports.inputs.length);
        return (
          <React.Fragment key={`in-${portType}`}>
            <Handle
              id={portType}
              type="target"
              position={Position.Left}
              style={{
                top,
                backgroundColor: pc.hex,
                borderColor: '#09090B',
                boxShadow: `0 0 8px ${pc.hex}99`,
              }}
              className="!w-3.5 !h-3.5 !border-2 hover:!scale-125 transition-transform"
            />
            <span
              style={{ top }}
              className={`pointer-events-none absolute -left-1 -translate-x-full -translate-y-1/2 pr-2 text-[9px] font-mono uppercase tracking-wider ${pc.text} opacity-75 group-hover:opacity-100`}
            >
              {portType}
            </span>
          </React.Fragment>
        );
      })}

      {/* Right typed output ports */}
      {ports.outputs.map((portType, idx) => {
        const pc = PORT_COLORS[portType];
        const top = portTopPercent(idx, ports.outputs.length);
        return (
          <React.Fragment key={`out-${portType}`}>
            <Handle
              id={portType}
              type="source"
              position={Position.Right}
              style={{
                top,
                backgroundColor: pc.hex,
                borderColor: '#09090B',
                boxShadow: `0 0 8px ${pc.hex}99`,
              }}
              className="!w-3.5 !h-3.5 !border-2 hover:!scale-125 transition-transform"
            />
            <span
              style={{ top }}
              className={`pointer-events-none absolute -right-1 translate-x-full -translate-y-1/2 pl-2 text-[9px] font-mono uppercase tracking-wider ${pc.text} opacity-75 group-hover:opacity-100`}
            >
              {portType}
            </span>
          </React.Fragment>
        );
      })}

      <div className="p-3.5 space-y-2.5">
        {/* Header row: kind badge + live status + duplicate/delete */}
        <div className="flex items-center justify-between gap-2">
          <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-lg border text-[10px] font-mono font-semibold tracking-wider ${kindStyle.badge}`}>
            <span>{kindStyle.glyph}</span>
            <span>{kindStyle.tag}</span>
          </span>

          <div className="flex items-center gap-1.5">
            <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-[10px] font-mono ${st.pill}`}>
              <span className="relative flex w-1.5 h-1.5">
                <span className={`w-1.5 h-1.5 rounded-full ${st.dot}`} />
              </span>
              <span>{st.label}</span>
            </span>
            <button
              type="button"
              title="Duplicate node (A/B test)"
              className="nodrag opacity-0 group-hover:opacity-100 w-6 h-6 rounded-lg border border-zinc-800 hover:border-zinc-500 bg-zinc-900 text-zinc-300 hover:text-white text-[11px] flex items-center justify-center transition"
              onClick={(e) => {
                e.stopPropagation();
                onDuplicateNode(node.id);
              }}
            >
              ⧉
            </button>
            <button
              type="button"
              title="Delete node"
              className="nodrag opacity-0 group-hover:opacity-100 w-6 h-6 rounded-lg border border-zinc-800 hover:border-rose-500/70 bg-zinc-900 text-zinc-400 hover:text-rose-300 text-[11px] flex items-center justify-center transition"
              onClick={(e) => {
                e.stopPropagation();
                onDeleteNode(node.id);
              }}
            >
              ✕
            </button>
          </div>
        </div>

        {/* Node Title */}
        <div className="text-[14px] font-semibold text-white leading-snug">{node.label}</div>

        {/* Untruncated Inline Provider / Model Quick-Switcher */}
        <div className="relative">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setSwitcherOpen((v) => !v);
            }}
            className="nodrag w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl bg-black/75 border border-zinc-800 hover:border-zinc-600 text-[11px] font-mono transition"
          >
            <span className="flex flex-wrap items-center gap-1.5 text-left">
              <span className="text-zinc-100 font-semibold">{node.provider}</span>
              <span className="text-zinc-600">·</span>
              <span className="text-zinc-400 break-all">{node.model}</span>
            </span>
            <span className="text-zinc-500 text-[10px] shrink-0">{switcherOpen ? '▲' : '▾'}</span>
          </button>

          {switcherOpen && (
            <div
              className="nodrag nowheel absolute left-0 right-0 top-full mt-1.5 z-40 rounded-xl border border-zinc-700 bg-zinc-950/98 backdrop-blur-xl shadow-2xl p-1.5 space-y-1 max-h-56 overflow-y-auto"
              onClick={(e) => e.stopPropagation()}
            >
              {presets.map((preset) =>
                preset.models.map((m) => {
                  const isCurrent = preset.provider === node.provider && m === node.model;
                  return (
                    <button
                      key={`${preset.provider}:${m}`}
                      type="button"
                      onClick={() => {
                        onQuickSwapProvider(node.id, preset.provider, m);
                        setSwitcherOpen(false);
                      }}
                      className={`w-full text-left px-2.5 py-1.5 rounded-lg text-[11px] font-mono flex items-center justify-between gap-2 transition ${
                        isCurrent
                          ? 'bg-gradient-to-r from-[#FF7A18]/25 to-[#FF3D81]/25 text-white border border-[#FF7A18]/50'
                          : 'hover:bg-zinc-900 text-zinc-300'
                      }`}
                    >
                      <span className="font-semibold text-zinc-100">{preset.label}</span>
                      <span className="text-zinc-400 text-[10px]">{m}</span>
                    </button>
                  );
                }),
              )}
            </div>
          )}
        </div>

        {/* ─── Kind-Specific Rich Inline Previews ─────────────────────────────── */}
        {node.kind === 'source' && (
          <div className="rounded-xl border border-zinc-800/80 bg-black/50 p-2.5 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-zinc-100 line-clamp-1">{node.config.topic}</span>
              <span className="px-1.5 py-0.5 rounded bg-sky-500/15 border border-sky-500/30 text-[10px] font-mono text-sky-300 shrink-0">
                {node.config.sources?.length ?? 0} sources
              </span>
            </div>
            {node.config.brief && (
              <p className="text-[11px] text-zinc-400 line-clamp-2 leading-relaxed">{node.config.brief}</p>
            )}
          </div>
        )}

        {node.kind === 'script' && scriptMetrics && (
          <div className="rounded-xl border border-zinc-800/80 bg-black/50 p-2.5 space-y-1.5">
            <div className="flex items-center gap-1.5 text-[10px] font-mono">
              <span className="px-1.5 py-0.5 rounded bg-violet-500/15 border border-violet-500/30 text-violet-300">
                {scriptMetrics.words} words
              </span>
              <span className="px-1.5 py-0.5 rounded bg-zinc-900 border border-zinc-800 text-zinc-300">
                ~{scriptMetrics.estSec}s
              </span>
            </div>
            <div className="nodrag nowheel max-h-14 overflow-y-auto text-[11px] text-zinc-300 leading-relaxed pr-1">
              {scriptMetrics.text || 'Generated dynamically from upstream Source brief.'}
            </div>
          </div>
        )}

        {node.kind === 'storyboard' && (
          <div className="rounded-xl border border-zinc-800/80 bg-black/50 p-2.5 space-y-2">
            <div className="flex items-center justify-between text-[10px] font-mono">
              <span className="px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-300">
                {preview?.scenes?.length ?? 7} scenes
              </span>
              <span className="text-zinc-400">
                {node.config.format} · {node.config.theme}
              </span>
            </div>
            <div className="flex items-center gap-1 overflow-x-auto pb-0.5">
              {(preview?.scenes ?? [
                { id: 's1', kind: 'title' },
                { id: 's2', kind: 'board' },
                { id: 's3', kind: 'board' },
                { id: 's4', kind: 'numbers' },
                { id: 's5', kind: 'source' },
              ]).map((sc, i) => (
                <span
                  key={`${sc.id}-${i}`}
                  className="px-2 py-0.5 rounded-md bg-zinc-900 border border-zinc-800 text-[10px] font-mono text-zinc-300 shrink-0"
                >
                  {sc.kind}
                </span>
              ))}
            </div>
          </div>
        )}

        {node.kind === 'voice' && (
          <InlineAudioPreview
            audioUrl={preview?.audioUrl}
            accent="#F472B6"
            subtitle={node.config.voiceName ?? (node.config.mode === 'self' ? 'Browser Mic' : 'ElevenLabs Default')}
            awaitingInput={node.status === 'awaiting-input'}
            onOpenRecorder={onOpenRecorder}
          />
        )}

        {node.kind === 'music' && (
          <div className="space-y-2">
            <InlineAudioPreview
              audioUrl={preview?.audioUrl}
              accent="#34D399"
              subtitle={
                node.config.uploadedFilename
                  ? node.config.uploadedFilename
                  : node.config.enabled
                  ? `${node.config.level} · ${node.config.prompt?.slice(0, 22) ?? 'ambient'}`
                  : 'Disabled'
              }
            />
            {(node.provider === 'lyria-3' || node.provider === 'upload') && (
              <UltraPromptAndDropZone
                kind="music"
                prompt={preview?.generatedPrompt ?? node.config.generatedPrompt ?? node.config.prompt}
                hasAsset={Boolean(preview?.audioUrl || node.config.uploadedAssetKey)}
                accept="audio/wav,audio/mpeg,audio/mp4,video/mp4,.wav,.mp3,.m4a,.mp4"
                dropLabel="Drop .wav / .mp3 / .mp4 or click to upload"
                onUpload={(file) => onUploadAsset(node.id, file)}
              />
            )}
          </div>
        )}

        {node.kind === 'visual' && (
          <div className="space-y-2">
            <div className="rounded-xl border border-zinc-800/80 bg-black/50 p-2 space-y-1.5">
              {preview?.videoUrl ? (
                <video
                  controls
                  muted
                  loop
                  src={preview.videoUrl}
                  className="nodrag nopan w-full max-h-36 rounded-lg border border-zinc-800 bg-black object-cover"
                />
              ) : preview?.imageUrls && preview.imageUrls.length > 0 ? (
                <div className={preview.imageUrls.length === 1 ? '' : 'grid grid-cols-3 gap-1.5'}>
                  {preview.imageUrls.slice(0, 3).map((url, idx) => (
                    <img
                      key={idx}
                      src={url}
                      alt=""
                      className="w-full max-h-36 aspect-video object-cover rounded-lg border border-zinc-800"
                    />
                  ))}
                </div>
              ) : (
                <div className="grid grid-cols-3 gap-1.5">
                  {[0, 1, 2].map((i) => (
                    <div
                      key={i}
                      className="aspect-video rounded-lg border border-zinc-800/90 bg-gradient-to-br from-cyan-500/15 via-zinc-900 to-indigo-500/15 flex items-center justify-center text-[9px] font-mono text-cyan-300/80"
                    >
                      {node.provider === 'nano-banana-3'
                        ? `TEX ${i + 1}`
                        : node.provider === 'omni-veo'
                        ? `4K ${i + 1}`
                        : `DSL ${i + 1}`}
                    </div>
                  ))}
                </div>
              )}
              <div className="flex items-center justify-between text-[10px] font-mono text-zinc-400">
                <span className="truncate">{node.config.uploadedFilename ?? node.config.mode}</span>
                <span className="shrink-0">{node.config.resolution} · {node.config.theme}</span>
              </div>
            </div>
            {(node.provider === 'nano-banana-3' || node.provider === 'omni-veo' || node.provider === 'upload') && (
              <UltraPromptAndDropZone
                kind="visual"
                prompt={preview?.generatedPrompt ?? node.config.generatedPrompt ?? node.config.promptOverride}
                hasAsset={Boolean(preview?.videoUrl || preview?.imageUrls?.length || node.config.uploadedAssetKey)}
                accept="image/png,image/jpeg,image/webp,video/mp4,video/webm,.png,.jpg,.jpeg,.webp,.mp4,.webm"
                dropLabel="Drop .png / .mp4 or click to upload"
                onUpload={(file) => onUploadAsset(node.id, file)}
              />
            )}
          </div>
        )}

        {node.kind === 'render' && (
          <div className="rounded-xl border border-zinc-800/80 bg-black/70 p-2 space-y-2">
            {preview?.videoUrl ? (
              <video
                controls
                src={preview.videoUrl}
                className={`nodrag w-full rounded-lg border border-zinc-800 bg-black ${
                  node.config.format === '9:16' ? 'max-h-48 object-contain' : 'aspect-video'
                }`}
              />
            ) : (
              <div
                className={`w-full rounded-lg border border-zinc-800/80 bg-gradient-to-br from-[#FF7A18]/15 via-zinc-950 to-[#FF3D81]/15 flex flex-col items-center justify-center gap-1 ${
                  node.config.format === '9:16' ? 'h-24' : 'h-20'
                }`}
              >
                <span className="text-base text-orange-300">▶</span>
                <span className="text-[10px] font-mono text-zinc-400">
                  {node.status === 'done' ? 'Render plan compiled' : 'Ready to render MP4'}
                </span>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono">
              <span className="px-1.5 py-0.5 rounded bg-orange-500/15 border border-orange-500/35 text-orange-200">
                {node.config.format}
              </span>
              <span className="px-1.5 py-0.5 rounded bg-zinc-900 border border-zinc-800 text-zinc-300">
                {node.config.captions}
              </span>
              <span className="px-1.5 py-0.5 rounded bg-zinc-900 border border-zinc-800 text-zinc-400">
                {node.config.fps}fps · {node.config.codec}
              </span>
            </div>
          </div>
        )}

        {/* Error preview or cache hash */}
        {node.status === 'failed' && node.error ? (
          <div className="text-[11px] font-mono text-rose-400 line-clamp-2">{node.error}</div>
        ) : node.cacheKey ? (
          <div className="flex items-center justify-between text-[10px] font-mono text-zinc-500">
            <span>hash:{node.cacheKey.slice(0, 12)}</span>
            {preview?.durationMs !== undefined && <span>{preview.durationMs}ms</span>}
          </div>
        ) : null}

        {/* Quick Execution Actions */}
        <div className="pt-2 border-t border-zinc-800/80 flex items-center gap-1.5">
          <button
            type="button"
            className="nodrag flex-1 px-2.5 py-1.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 hover:border-zinc-600 text-[11px] font-medium text-zinc-200 transition"
            onClick={(e) => {
              e.stopPropagation();
              onRunNode(node.id);
            }}
          >
            ▶ Run Node
          </button>
          <button
            type="button"
            className="nodrag flex-1 px-2.5 py-1.5 rounded-xl bg-gradient-to-r from-[#FF7A18]/20 to-[#FF3D81]/20 hover:from-[#FF7A18]/35 hover:to-[#FF3D81]/35 border border-[#FF7A18]/45 text-[11px] font-semibold text-orange-100 transition"
            onClick={(e) => {
              e.stopPropagation();
              onRunFromNode(node.id);
            }}
          >
            ⏭ Run From Here
          </button>
        </div>
      </div>
    </div>
  );
});
