/**
 * Right-hand Node Inspector Drawer (`src/node-studio/NodeInspector.tsx`).
 * Lets creators swap providers/models, edit kind-specific config, trigger partial runs,
 * and preview cached/generated media & JSON artifacts inline.
 */
import React, { useEffect, useState } from 'react';
import { studioGraph } from 'aws-blocks';
import { CAPTION_STYLES } from '../../explainer/engine/caption-list';
import { THEME_IDS } from '../../explainer/engine/theme-list';
import type { StudioNode, StudioNodeKind } from '../../explainer/graph/schema';
import type { ResolvedBrandKit } from '../../explainer/graph/brand-kit';

export interface VoiceOption {
  id: string;
  name: string;
}

export interface NodeInspectorProps {
  jobId: string;
  node: StudioNode;
  voices: VoiceOption[];
  brandKits: ResolvedBrandKit[];
  dirty: boolean;
  busy: string;
  onChangeNode: (updated: StudioNode) => void;
  onSave: () => Promise<boolean>;
  onRunNode: (nodeId: string, force?: boolean) => Promise<void>;
  onRunFromNode: (nodeId: string) => Promise<void>;
  onGeneratePrompt: (nodeId: string) => Promise<void>;
  onGenerateHookVariants: (scriptNodeId: string) => Promise<void>;
  onUploadAsset: (nodeId: string, file: File) => Promise<void>;
  onOpenBrandKits: () => void;
  onOpenRecorder: () => void;
  onClose: () => void;
}

const PROVIDER_CATALOG: Record<StudioNodeKind, Array<{ provider: string; models: string[] }>> = {
  source: [
    { provider: 'bedrock-swarm', models: ['5-agent-swarm'] },
    { provider: 'creator', models: ['fixed-input'] },
    { provider: 'mock', models: ['mock-source'] },
  ],
  script: [
    { provider: 'bedrock', models: ['us.anthropic.claude-opus-4-6-v1', 'us.anthropic.claude-sonnet-4-6', 'us.amazon.ergo-1.0'] },
    { provider: 'creator', models: ['verbatim'] },
    { provider: 'mock', models: ['mock-script'] },
  ],
  storyboard: [
    { provider: 'bedrock', models: ['us.anthropic.claude-opus-4-6-v1', 'us.anthropic.claude-sonnet-4-6'] },
    { provider: 'mock', models: ['mock-storyboard'] },
  ],
  voice: [
    { provider: 'elevenlabs', models: ['eleven_v3', 'eleven_multilingual_v2'] },
    { provider: 'self', models: ['browser-mic'] },
    { provider: 'mock', models: ['mock-voice'] },
  ],
  visual: [
    { provider: 'remotion-vector', models: ['whiteboard-dsl'] },
    { provider: 'nano-banana-3', models: ['nano-banana-3'] },
    { provider: 'omni-veo', models: ['veo-3-4k', 'omni-broll'] },
    { provider: 'upload', models: ['custom-assets'] },
    { provider: 'none', models: ['none'] },
  ],
  music: [
    { provider: 'lyria-3', models: ['lyria-3'] },
    { provider: 'upload', models: ['custom-audio'] },
    { provider: 's3-library', models: ['s3-track', 'none'] },
    { provider: 'static', models: ['static-track'] },
    { provider: 'none', models: ['none'] },
  ],
  render: [
    { provider: 'remotion-lambda', models: ['remotion-4.0'] },
    { provider: 'mock', models: ['dry-run-plan'] },
  ],
};

const RANDOM_THEMES = THEME_IDS.filter((t) => t !== 'proof');
const RANDOM_CAPTIONS = CAPTION_STYLES.filter((c) => c !== 'off');
const pickRandom = <T,>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)];

interface ArtifactResponse {
  nodeId: string;
  status: string;
  output: {
    cacheKey?: string;
    durationMs?: number;
    provider?: string;
    model?: string;
    createdAt?: string;
    data?: Record<string, unknown>;
  } | null;
  artifacts: Array<{ name: string; key: string; contentType: string; bytes?: number; url?: string }>;
}

export const NodeInspector: React.FC<NodeInspectorProps> = ({
  jobId,
  node,
  voices,
  brandKits,
  dirty,
  busy,
  onChangeNode,
  onSave,
  onRunNode,
  onRunFromNode,
  onGeneratePrompt,
  onGenerateHookVariants,
  onUploadAsset,
  onOpenBrandKits,
  onOpenRecorder,
  onClose,
}) => {
  const [tab, setTab] = useState<'config' | 'artifacts'>('config');
  const [jsonMode, setJsonMode] = useState(false);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [rawJson, setRawJson] = useState(() => JSON.stringify(node.config, null, 2));
  const [jsonError, setJsonError] = useState('');
  const [artifactState, setArtifactState] = useState<{ loading: boolean; error: string; data: ArtifactResponse | null }>({
    loading: false,
    error: '',
    data: null,
  });

  useEffect(() => {
    setRawJson(JSON.stringify(node.config, null, 2));
    setJsonError('');
  }, [node.id, node.config]);

  const loadArtifacts = async () => {
    if (jobId === 'demo' && (location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      setArtifactState({
        loading: false,
        error: '',
        data: node.cacheKey
          ? {
              nodeId: node.id,
              status: node.status,
              output: {
                cacheKey: node.cacheKey,
                durationMs: 320,
                provider: node.provider,
                model: node.model,
                createdAt: new Date().toISOString(),
                data: { demo: true, kind: node.kind, config: node.config },
              },
              artifacts: [],
            }
          : { nodeId: node.id, status: node.status, output: null, artifacts: [] },
      });
      return;
    }
    setArtifactState({ loading: true, error: '', data: null });
    try {
      const res = (await (studioGraph as any).getNodeArtifact({ jobId, nodeId: node.id })) as ArtifactResponse;
      setArtifactState({ loading: false, error: '', data: res });
    } catch (e: any) {
      setArtifactState({ loading: false, error: e?.message ?? String(e), data: null });
    }
  };

  useEffect(() => {
    if (tab === 'artifacts') loadArtifacts();
  }, [tab, node.id, node.outputKey, node.status]);

  const catalog = PROVIDER_CATALOG[node.kind];
  const activeEntry = catalog.find((c) => c.provider === node.provider) ?? { provider: node.provider, models: [node.model] };

  const patchConfig = (patch: Record<string, unknown>) => {
    onChangeNode({
      ...node,
      config: { ...(node.config as Record<string, unknown>), ...patch },
    } as StudioNode);
  };

  const handleProviderChange = (provider: string) => {
    const entry = catalog.find((c) => c.provider === provider);
    const model = entry?.models[0] ?? node.model;
    const extraConfig =
      node.kind === 'voice'
        ? { mode: provider === 'self' || provider === 'self-record' ? 'self' : 'ai' }
        : {};
    onChangeNode({
      ...node,
      provider,
      model,
      config: { ...(node.config as Record<string, unknown>), ...extraConfig },
    } as StudioNode);
  };

  const applyRawJson = (next: string) => {
    setRawJson(next);
    try {
      const parsed = JSON.parse(next);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setJsonError('Config must be a JSON object.');
        return;
      }
      setJsonError('');
      onChangeNode({ ...node, config: parsed } as StudioNode);
    } catch (e: any) {
      setJsonError(e?.message ?? 'Invalid JSON');
    }
  };

  const runWithAutoSave = async (fn: (id: string) => Promise<void>) => {
    if (dirty) {
      const ok = await onSave();
      if (!ok) return;
    }
    await fn(node.id);
  };

  const inputCls =
    'w-full rounded-xl bg-black border border-zinc-800 focus:border-zinc-500 focus:outline-none px-3 py-2 text-xs text-zinc-100';
  const labelCls = 'block text-[11px] font-mono uppercase tracking-wider text-zinc-400 mb-1';

  return (
    <aside className="w-full sm:w-[400px] h-full border-l border-zinc-800 bg-zinc-950/95 backdrop-blur-xl flex flex-col shrink-0 z-30">
      {/* Header */}
      <div className="px-4 py-3.5 border-b border-zinc-800 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[10px] font-mono uppercase tracking-widest text-zinc-500">
            {node.kind} · {node.id}
          </div>
          <div className="text-sm font-semibold text-white truncate">{node.label}</div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="px-2.5 py-1 rounded-lg border border-zinc-800 hover:border-zinc-600 text-xs text-zinc-400 hover:text-white transition"
        >
          ✕
        </button>
      </div>

      {/* Tabs */}
      <div className="px-4 pt-3 flex gap-2 border-b border-zinc-800">
        <button
          type="button"
          onClick={() => setTab('config')}
          className={`pb-2.5 px-1 text-xs font-medium border-b-2 transition ${
            tab === 'config' ? 'border-white text-white' : 'border-transparent text-zinc-500 hover:text-zinc-300'
          }`}
        >
          Configuration
        </button>
        <button
          type="button"
          onClick={() => setTab('artifacts')}
          className={`pb-2.5 px-1 text-xs font-medium border-b-2 transition ${
            tab === 'artifacts' ? 'border-white text-white' : 'border-transparent text-zinc-500 hover:text-zinc-300'
          }`}
        >
          Artifact Preview
        </button>
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-4 space-y-4">
        {tab === 'config' ? (
          <>
            {/* Label */}
            <div>
              <label className={labelCls}>Node Label</label>
              <input
                type="text"
                className={inputCls}
                value={node.label}
                onChange={(e) => onChangeNode({ ...node, label: e.target.value })}
              />
            </div>

            {/* Provider & Model */}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>Provider</label>
                <select
                  className={inputCls}
                  value={node.provider}
                  onChange={(e) => handleProviderChange(e.target.value)}
                >
                  {!catalog.some((c) => c.provider === node.provider) && (
                    <option value={node.provider}>{node.provider}</option>
                  )}
                  {catalog.map((c) => (
                    <option key={c.provider} value={c.provider}>
                      {c.provider}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelCls}>Model</label>
                <select
                  className={inputCls}
                  value={node.model}
                  onChange={(e) => onChangeNode({ ...node, model: e.target.value })}
                >
                  {!activeEntry.models.includes(node.model) && (
                    <option value={node.model}>{node.model}</option>
                  )}
                  {activeEntry.models.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Awaiting-input voice recorder CTA */}
            {node.kind === 'voice' && node.status === 'awaiting-input' && (
              <div className="rounded-xl border border-amber-400/50 bg-amber-400/10 p-3 space-y-2">
                <div className="text-xs font-medium text-amber-200">
                  This node is waiting for your recorded narration.
                </div>
                <button
                  type="button"
                  onClick={onOpenRecorder}
                  className="w-full py-2 rounded-lg bg-amber-400 hover:bg-amber-300 text-black text-xs font-semibold transition"
                >
                  Open Voice Recorder
                </button>
              </div>
            )}

            {/* Mode toggle: Visual form vs Raw JSON */}
            <div className="flex items-center justify-between pt-1">
              <span className="text-[11px] font-mono uppercase tracking-wider text-zinc-500">Node Settings</span>
              <button
                type="button"
                onClick={() => setJsonMode((v) => !v)}
                className="text-[11px] font-mono text-sky-400 hover:text-sky-300"
              >
                {jsonMode ? 'Form Editor' : 'Advanced JSON'}
              </button>
            </div>

            {jsonMode ? (
              <div>
                <textarea
                  rows={10}
                  className={`${inputCls} font-mono text-[11px] leading-relaxed`}
                  value={rawJson}
                  onChange={(e) => applyRawJson(e.target.value)}
                />
                {jsonError && <p className="mt-1 text-[11px] font-mono text-rose-400">{jsonError}</p>}
              </div>
            ) : (
              <div className="space-y-3">
                {node.kind === 'source' && (
                  <>
                    <div>
                      <label className={labelCls}>Topic</label>
                      <input
                        type="text"
                        className={inputCls}
                        value={node.config.topic}
                        onChange={(e) => patchConfig({ topic: e.target.value })}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>Brief / Editorial Angle</label>
                      <textarea
                        rows={4}
                        className={inputCls}
                        value={node.config.brief ?? ''}
                        onChange={(e) => patchConfig({ brief: e.target.value || undefined })}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>Landing Page URL (Optional Offer Extraction)</label>
                      <input
                        type="url"
                        className={inputCls}
                        placeholder="https://yourproduct.com/offer"
                        value={node.config.landingPageUrl ?? ''}
                        onChange={(e) => patchConfig({ landingPageUrl: e.target.value.trim() || undefined })}
                      />
                    </div>
                  </>
                )}

                {node.kind === 'script' && (
                  <>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className={labelCls}>Marketing Preset</label>
                        <select
                          className={inputCls}
                          value={node.config.preset ?? 'tech-explainer'}
                          onChange={(e) => patchConfig({ preset: e.target.value })}
                        >
                          <option value="tech-explainer">Tech Explainer (Default)</option>
                          <option value="pas-ad">PAS Ad (30–45s)</option>
                          <option value="product-launch">Product Launch (45–60s)</option>
                          <option value="case-study">Case Study (30–45s)</option>
                          <option value="listicle">Listicle / Top 3 (45s)</option>
                        </select>
                      </div>
                      <div>
                        <label className={labelCls}>Language</label>
                        <select
                          className={inputCls}
                          value={node.config.language ?? 'en'}
                          onChange={(e) => patchConfig({ language: e.target.value })}
                        >
                          <option value="en">English (EN)</option>
                          <option value="fr">Français (FR)</option>
                        </select>
                      </div>
                    </div>
                    <div>
                      <label className={labelCls}>Spoken Narration Script</label>
                      <textarea
                        rows={8}
                        className={inputCls}
                        placeholder="Paste or edit verbatim spoken narration..."
                        value={node.config.verbatimScript ?? ''}
                        onChange={(e) => patchConfig({ verbatimScript: e.target.value || undefined })}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>Target Minutes</label>
                      <input
                        type="number"
                        step="0.25"
                        min="0.5"
                        max="10"
                        className={inputCls}
                        value={node.config.minutes}
                        onChange={(e) => patchConfig({ minutes: Number(e.target.value) || 2 })}
                      />
                    </div>
                    <button
                      type="button"
                      disabled={!!busy}
                      onClick={() => runWithAutoSave(onGenerateHookVariants)}
                      className="w-full rounded-xl border border-violet-400/40 bg-violet-500/15 hover:bg-violet-500/25 px-3 py-2 text-xs font-semibold text-violet-100 transition disabled:opacity-40"
                    >
                      {busy === 'hooks' ? '⚡ Branching 3 Hook Variants…' : '⚡ Generate 3 Hook Variants (A/B Test)'}
                    </button>
                  </>
                )}

                {node.kind === 'storyboard' && (
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className={labelCls}>Marketing Preset</label>
                      <select
                        className={inputCls}
                        value={node.config.preset ?? 'tech-explainer'}
                        onChange={(e) => patchConfig({ preset: e.target.value })}
                      >
                        <option value="tech-explainer">Tech Explainer</option>
                        <option value="pas-ad">PAS Ad</option>
                        <option value="product-launch">Product Launch</option>
                        <option value="case-study">Case Study</option>
                        <option value="listicle">Listicle</option>
                      </select>
                    </div>
                    <div>
                      <label className={labelCls}>Language</label>
                      <select
                        className={inputCls}
                        value={node.config.language ?? 'en'}
                        onChange={(e) => patchConfig({ language: e.target.value })}
                      >
                        <option value="en">English (EN)</option>
                        <option value="fr">Français (FR)</option>
                      </select>
                    </div>
                    <div>
                      <label className={labelCls}>Format</label>
                      <select
                        className={inputCls}
                        value={node.config.format}
                        onChange={(e) => patchConfig({ format: e.target.value })}
                      >
                        <option value="9:16">9:16 (Vertical)</option>
                        <option value="16:9">16:9 (Landscape)</option>
                      </select>
                    </div>
                    <div>
                      <label className={labelCls}>Theme</label>
                      <select
                        className={inputCls}
                        value={node.config.theme}
                        onChange={(e) =>
                          patchConfig({ theme: e.target.value === 'random' ? pickRandom(RANDOM_THEMES) : e.target.value })
                        }
                      >
                        <option value="auto">auto</option>
                        <option value="random">random (roll now)</option>
                        {THEME_IDS.map((t) => (
                          <option key={t} value={t}>{t}</option>
                        ))}
                      </select>
                    </div>
                    <div className="col-span-2">
                      <label className={labelCls}>Captions</label>
                      <select
                        className={inputCls}
                        value={node.config.captions}
                        onChange={(e) =>
                          patchConfig({
                            captions: e.target.value === 'random' ? pickRandom(RANDOM_CAPTIONS) : e.target.value,
                          })
                        }
                      >
                        <option value="auto">auto</option>
                        <option value="random">random (roll now)</option>
                        {CAPTION_STYLES.map((c) => (
                          <option key={c} value={c}>{c}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}

                {node.kind === 'voice' && (
                  <>
                    <div>
                      <label className={labelCls}>Voice</label>
                      <select
                        className={inputCls}
                        value={node.config.voiceId ?? ''}
                        onChange={(e) => {
                          const v = voices.find((x) => x.id === e.target.value);
                          patchConfig({ voiceId: e.target.value || undefined, voiceName: v?.name });
                        }}
                      >
                        <option value="">Studio default (Young Jamal)</option>
                        {voices.map((v) => (
                          <option key={v.id} value={v.id}>{v.name}</option>
                        ))}
                      </select>
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className={labelCls}>Stability</label>
                        <input
                          type="number"
                          step="0.05"
                          min="0"
                          max="1"
                          className={inputCls}
                          value={node.config.stability ?? 0.75}
                          onChange={(e) => patchConfig({ stability: Number(e.target.value) })}
                        />
                      </div>
                      <div>
                        <label className={labelCls}>Speed</label>
                        <input
                          type="number"
                          step="0.05"
                          min="0.7"
                          max="1.2"
                          className={inputCls}
                          value={node.config.speed ?? 1}
                          onChange={(e) => patchConfig({ speed: Number(e.target.value) })}
                        />
                      </div>
                    </div>
                  </>
                )}

                {node.kind === 'visual' && (
                  <>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className={labelCls}>Visual Mode</label>
                        <select
                          className={inputCls}
                          value={node.config.mode}
                          onChange={(e) => {
                            const mode = e.target.value;
                            if (mode === 'textures') {
                              onChangeNode({ ...node, provider: 'nano-banana-3', model: 'nano-banana-3', config: { ...node.config, mode: 'textures', blendMode: node.config.blendMode ?? 'cutaway' } });
                            } else if (mode === 'b-roll') {
                              onChangeNode({ ...node, provider: 'omni-veo', model: 'veo-3-4k', config: { ...node.config, mode: 'b-roll', blendMode: node.config.blendMode ?? 'cutaway' } });
                            } else {
                              patchConfig({ mode });
                            }
                          }}
                        >
                          <option value="whiteboard-dsl">Whiteboard DSL</option>
                          <option value="textures">Textures (Nano Banana 3)</option>
                          <option value="b-roll">4K B-Roll (Omni/Veo)</option>
                          <option value="hybrid">Hybrid</option>
                        </select>
                      </div>
                      <div>
                        <label className={labelCls}>Resolution</label>
                        <select
                          className={inputCls}
                          value={node.config.resolution}
                          onChange={(e) => patchConfig({ resolution: e.target.value })}
                        >
                          <option value="1080p">1080p</option>
                          <option value="4k">4K</option>
                        </select>
                      </div>
                    </div>
                    <div>
                      <label className={labelCls}>Blend Mode (Board Safety)</label>
                      <select
                        className={inputCls}
                        value={node.config.blendMode ?? 'cutaway'}
                        onChange={(e) => patchConfig({ blendMode: e.target.value })}
                      >
                        <option value="cutaway">Cutaway (Default) — full-opacity B-roll beats, clean theme boards</option>
                        <option value="backdrop">Backdrop (Opt-in) — dimmed plate behind boards & titles</option>
                      </select>
                    </div>
                    {(node.config.blendMode ?? 'cutaway') === 'cutaway' && (
                      <div className="grid grid-cols-1 gap-2.5">
                        <div>
                          <label className={labelCls}>B-Roll Placement</label>
                          <select
                            className={inputCls}
                            value={node.config.brollPlacement ?? 'title-hero'}
                            onChange={(e) => patchConfig({ brollPlacement: e.target.value })}
                          >
                            <option value="title-hero">Title Card Hero (Default) — behind Title only, boards 100% pure</option>
                            <option value="opening-hook">Opening Hook — full-screen B-roll for first 4s</option>
                            <option value="cutaway-beats">Cutaway Beats — 2–3 full-screen beats across scenes</option>
                            <option value="scene-slots">Scene Slots — pick exact scene numbers</option>
                          </select>
                        </div>
                        {node.config.brollPlacement === 'scene-slots' && (
                          <div>
                            <label className={labelCls}>Scene Numbers (e.g. 1, 4)</label>
                            <input
                              type="text"
                              className={inputCls}
                              placeholder="1, 4"
                              value={(node.config.sceneSlots ?? [1]).join(', ')}
                              onChange={(e) => {
                                const parsed = e.target.value
                                  .split(/[,\s]+/)
                                  .map((s) => parseInt(s, 10))
                                  .filter((n) => Number.isInteger(n) && n >= 1 && n <= 50);
                                patchConfig({ sceneSlots: parsed.length ? parsed : [1] });
                              }}
                            />
                          </div>
                        )}
                      </div>
                    )}
                    <div>
                      <label className={labelCls}>Theme</label>
                      <select
                        className={inputCls}
                        value={node.config.theme}
                        onChange={(e) =>
                          patchConfig({ theme: e.target.value === 'random' ? pickRandom(RANDOM_THEMES) : e.target.value })
                        }
                      >
                        <option value="auto">auto</option>
                        <option value="random">random (roll now)</option>
                        {THEME_IDS.map((t) => (
                          <option key={t} value={t}>{t}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className={labelCls}>Ultra Prompt (Nano Banana 3 / Veo)</label>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              const p = node.config.generatedPrompt ?? node.config.promptOverride ?? '';
                              if (!p) return;
                              navigator.clipboard?.writeText(p).catch(() => {});
                              setCopiedPrompt(true);
                              setTimeout(() => setCopiedPrompt(false), 1800);
                            }}
                            className="text-[10px] font-mono text-sky-400 hover:text-sky-300"
                          >
                            {copiedPrompt ? '✓ Copied!' : 'Copy Prompt'}
                          </button>
                          <button
                            type="button"
                            disabled={!!busy}
                            onClick={() => runWithAutoSave(onGeneratePrompt)}
                            className="text-[10px] font-mono text-orange-300 hover:text-orange-200 disabled:opacity-40"
                          >
                            {busy === 'prompt' ? 'Generating…' : '↻ Regenerate'}
                          </button>
                        </div>
                      </div>
                      <textarea
                        rows={4}
                        className={inputCls}
                        placeholder="Prompt generated for Nano Banana 3 / Omni-Veo..."
                        value={node.config.generatedPrompt ?? node.config.promptOverride ?? ''}
                        onChange={(e) => patchConfig({ generatedPrompt: e.target.value || undefined, promptOverride: e.target.value || undefined })}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>Upload Asset (.png / .jpg / .webp / .mp4)</label>
                      <label className="block rounded-xl border border-dashed border-zinc-700 hover:border-zinc-500 bg-black/60 px-3 py-3 text-center text-xs font-mono text-zinc-400 hover:text-zinc-200 cursor-pointer transition">
                        <input
                          type="file"
                          accept="image/png,image/jpeg,image/webp,video/mp4,video/webm,.png,.jpg,.jpeg,.webp,.mp4,.webm"
                          className="hidden"
                          onChange={async (e) => {
                            const f = e.target.files?.[0];
                            e.target.value = '';
                            if (!f) return;
                            setUploading(true);
                            try { await onUploadAsset(node.id, f); } finally { setUploading(false); }
                          }}
                        />
                        {uploading ? '⏳ Uploading to S3…' : node.config.uploadedFilename ? `Attached: ${node.config.uploadedFilename} (click to replace)` : 'Click or drop visual file to attach'}
                      </label>
                    </div>
                  </>
                )}

                {node.kind === 'music' && (
                  <>
                    <label className="flex items-center gap-2 text-xs text-zinc-200">
                      <input
                        type="checkbox"
                        checked={node.config.enabled}
                        onChange={(e) => patchConfig({ enabled: e.target.checked })}
                      />
                      Enable background music
                    </label>
                    <div>
                      <label className={labelCls}>Volume Level</label>
                      <select
                        className={inputCls}
                        value={node.config.level}
                        onChange={(e) => patchConfig({ level: e.target.value })}
                      >
                        <option value="soft">Soft</option>
                        <option value="medium">Medium</option>
                        <option value="loud">Loud</option>
                      </select>
                    </div>
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className={labelCls}>Lyria 3 Soundtrack Prompt</label>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              const p = node.config.generatedPrompt ?? node.config.prompt ?? '';
                              if (!p) return;
                              navigator.clipboard?.writeText(p).catch(() => {});
                              setCopiedPrompt(true);
                              setTimeout(() => setCopiedPrompt(false), 1800);
                            }}
                            className="text-[10px] font-mono text-sky-400 hover:text-sky-300"
                          >
                            {copiedPrompt ? '✓ Copied!' : 'Copy Prompt'}
                          </button>
                          <button
                            type="button"
                            disabled={!!busy}
                            onClick={() => runWithAutoSave(onGeneratePrompt)}
                            className="text-[10px] font-mono text-orange-300 hover:text-orange-200 disabled:opacity-40"
                          >
                            {busy === 'prompt' ? 'Generating…' : '↻ Regenerate'}
                          </button>
                        </div>
                      </div>
                      <textarea
                        rows={4}
                        className={inputCls}
                        placeholder="e.g. 30-second subtle ambient lo-fi synth pulse for tech explainer"
                        value={node.config.generatedPrompt ?? node.config.prompt ?? ''}
                        onChange={(e) => patchConfig({ generatedPrompt: e.target.value || undefined, prompt: e.target.value || undefined })}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>Upload Track (.wav / .mp3 / .m4a / .mp4)</label>
                      <label className="block rounded-xl border border-dashed border-zinc-700 hover:border-zinc-500 bg-black/60 px-3 py-3 text-center text-xs font-mono text-zinc-400 hover:text-zinc-200 cursor-pointer transition">
                        <input
                          type="file"
                          accept="audio/wav,audio/mpeg,audio/mp4,video/mp4,.wav,.mp3,.m4a,.mp4"
                          className="hidden"
                          onChange={async (e) => {
                            const f = e.target.files?.[0];
                            e.target.value = '';
                            if (!f) return;
                            setUploading(true);
                            try { await onUploadAsset(node.id, f); } finally { setUploading(false); }
                          }}
                        />
                        {uploading ? '⏳ Uploading to S3…' : node.config.uploadedFilename ? `Attached: ${node.config.uploadedFilename} (click to replace)` : 'Click or drop audio track to attach'}
                      </label>
                    </div>
                  </>
                )}

                {node.kind === 'render' && (
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className={labelCls}>Format</label>
                      <select
                        className={inputCls}
                        value={node.config.format}
                        onChange={(e) => patchConfig({ format: e.target.value })}
                      >
                        <option value="9:16">9:16 (Vertical)</option>
                        <option value="16:9">16:9 (Landscape)</option>
                      </select>
                    </div>
                    <div>
                      <label className={labelCls}>FPS</label>
                      <input
                        type="number"
                        min="24"
                        max="60"
                        className={inputCls}
                        value={node.config.fps}
                        onChange={(e) => patchConfig({ fps: Number(e.target.value) || 30 })}
                      />
                    </div>
                    <div className="col-span-2">
                      <div className="flex items-center justify-between mb-1">
                        <label className={labelCls}>Brand Kit (Logo, Palette & CTA Outro)</label>
                        <button
                          type="button"
                          onClick={onOpenBrandKits}
                          className="text-[10px] font-mono text-orange-300 hover:text-orange-200"
                        >
                          Manage Kits →
                        </button>
                      </div>
                      <select
                        className={inputCls}
                        value={node.config.brandKitId ?? 'educloud-academy'}
                        onChange={(e) => patchConfig({ brandKitId: e.target.value })}
                      >
                        {brandKits.length === 0 && (
                          <option value="educloud-academy">EduCloud Academy (eCA)</option>
                        )}
                        {brandKits.map((k) => (
                          <option key={k.id} value={k.id}>
                            {k.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="col-span-2">
                      <label className={labelCls}>Captions</label>
                      <select
                        className={inputCls}
                        value={node.config.captions}
                        onChange={(e) =>
                          patchConfig({
                            captions: e.target.value === 'random' ? pickRandom(RANDOM_CAPTIONS) : e.target.value,
                          })
                        }
                      >
                        <option value="auto">auto</option>
                        <option value="random">random (roll now)</option>
                        {CAPTION_STYLES.map((c) => (
                          <option key={c} value={c}>{c}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}
              </div>
            )}
          </>
        ) : (
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-mono uppercase tracking-wider text-zinc-500">Latest Output</span>
              <button
                type="button"
                onClick={loadArtifacts}
                className="text-[11px] font-mono text-sky-400 hover:text-sky-300"
              >
                Refresh
              </button>
            </div>

            {artifactState.loading && <div className="text-xs font-mono text-zinc-500">Loading artifacts…</div>}
            {artifactState.error && <div className="text-xs font-mono text-rose-400">{artifactState.error}</div>}

            {!artifactState.loading && !artifactState.error && !artifactState.data?.output && (
              <div className="rounded-xl border border-zinc-800 bg-black/60 p-4 text-xs text-zinc-400">
                No cached output yet for <span className="font-mono text-zinc-200">{node.id}</span>. Click{' '}
                <strong className="text-white">Run This Node</strong> or <strong className="text-white">Run Graph</strong> to generate it.
              </div>
            )}

            {artifactState.data?.output && (
              <>
                <div className="rounded-xl border border-zinc-800 bg-black/70 p-3 space-y-1 text-[11px] font-mono">
                  <div className="flex justify-between">
                    <span className="text-zinc-500">cacheKey</span>
                    <span className="text-teal-300">{artifactState.data.output.cacheKey?.slice(0, 16)}…</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-zinc-500">duration</span>
                    <span className="text-zinc-200">{artifactState.data.output.durationMs ?? 0} ms</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-zinc-500">provider/model</span>
                    <span className="text-zinc-200">
                      {artifactState.data.output.provider}/{artifactState.data.output.model}
                    </span>
                  </div>
                </div>

                {/* Inline media previews */}
                {artifactState.data.artifacts.map((art) => (
                  <div key={art.key} className="rounded-xl border border-zinc-800 bg-black p-3 space-y-2">
                    <div className="flex items-center justify-between text-[11px] font-mono">
                      <span className="text-zinc-200 truncate">{art.name}</span>
                      <span className="text-zinc-500">{art.contentType}</span>
                    </div>
                    {art.url && art.contentType.startsWith('audio/') && (
                      <audio controls src={art.url} className="w-full h-9" />
                    )}
                    {art.url && art.contentType.startsWith('image/') && (
                      <img src={art.url} alt={art.name} className="w-full rounded-lg border border-zinc-800" />
                    )}
                    {art.url && art.contentType.startsWith('video/') && (
                      <video controls src={art.url} className="w-full rounded-lg border border-zinc-800 max-h-60" />
                    )}
                    {art.url && !art.contentType.startsWith('audio/') && !art.contentType.startsWith('image/') && !art.contentType.startsWith('video/') && (
                      <a
                        href={art.url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-block text-[11px] font-mono text-sky-400 hover:underline"
                      >
                        Open {art.name} ↗
                      </a>
                    )}
                  </div>
                ))}

                {/* Formatted JSON data preview */}
                <div>
                  <div className={labelCls}>Output Payload</div>
                  <pre className="rounded-xl border border-zinc-800 bg-black p-3 text-[11px] font-mono text-zinc-300 overflow-x-auto max-h-72">
                    {JSON.stringify(artifactState.data.output.data, null, 2)}
                  </pre>
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* Footer execution actions */}
      <div className="p-4 border-t border-zinc-800 bg-black/80 space-y-2">
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            disabled={!!busy || !!jsonError}
            onClick={() => runWithAutoSave(onRunNode)}
            className="py-2 px-3 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs font-medium text-white disabled:opacity-50 transition"
          >
            {busy === 'run-node' ? 'Running…' : '▶ Run This Node'}
          </button>
          <button
            type="button"
            disabled={!!busy || !!jsonError}
            onClick={() => runWithAutoSave(onRunFromNode)}
            className="py-2 px-3 rounded-xl bg-sky-500 hover:bg-sky-400 text-black text-xs font-semibold disabled:opacity-50 transition"
          >
            {busy === 'run-from' ? 'Queueing…' : '⏭ Run From Here'}
          </button>
        </div>
        <button
          type="button"
          disabled={!!busy || !dirty || !!jsonError}
          onClick={onSave}
          className="w-full py-2 rounded-xl bg-white hover:bg-zinc-200 text-black text-xs font-semibold disabled:opacity-40 transition"
        >
          {busy === 'save' ? 'Saving…' : dirty ? 'Save Graph Changes' : 'Saved'}
        </button>
      </div>
    </aside>
  );
};
