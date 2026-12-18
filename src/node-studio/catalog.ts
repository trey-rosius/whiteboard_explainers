/**
 * Shared Port, Provider & Node Palette Catalog (`src/node-studio/catalog.ts`).
 * Single source of truth for typed color-coded handles, connection validation,
 * inline provider/model switchers, and draggable ComfyUI-style palette templates.
 */
import type { StudioNode, StudioNodeKind } from '../../explainer/graph/schema';

export type PortType = 'context' | 'script' | 'spec' | 'audio' | 'visual' | 'music';

export interface PortDef {
  id: PortType;
  label: string;
  color: string;
  glow: string;
}

export const PORT_COLORS: Record<PortType, { hex: string; text: string; bg: string; border: string }> = {
  context: { hex: '#38BDF8', text: 'text-sky-300', bg: 'bg-sky-500/15', border: 'border-sky-400/50' },
  script: { hex: '#A78BFA', text: 'text-violet-300', bg: 'bg-violet-500/15', border: 'border-violet-400/50' },
  spec: { hex: '#FBBF24', text: 'text-amber-300', bg: 'bg-amber-500/15', border: 'border-amber-400/50' },
  audio: { hex: '#F472B6', text: 'text-pink-300', bg: 'bg-pink-500/15', border: 'border-pink-400/50' },
  visual: { hex: '#22D3EE', text: 'text-cyan-300', bg: 'bg-cyan-500/15', border: 'border-cyan-400/50' },
  music: { hex: '#34D399', text: 'text-emerald-300', bg: 'bg-emerald-500/15', border: 'border-emerald-400/50' },
};

export interface NodePorts {
  inputs: PortType[];
  outputs: PortType[];
}

export const KIND_PORTS: Record<StudioNodeKind, NodePorts> = {
  source: { inputs: [], outputs: ['context'] },
  script: { inputs: ['context'], outputs: ['script'] },
  storyboard: { inputs: ['script'], outputs: ['spec'] },
  voice: { inputs: ['spec'], outputs: ['audio'] },
  visual: { inputs: ['spec'], outputs: ['visual'] },
  music: { inputs: ['spec'], outputs: ['music'] },
  render: { inputs: ['spec', 'audio', 'visual', 'music'], outputs: [] },
};

/** Resolve default handle id when an older graph edge omitted explicit sourceHandle/targetHandle. */
export function defaultSourceHandle(kind: StudioNodeKind): PortType {
  return KIND_PORTS[kind].outputs[0] ?? 'context';
}

export function defaultTargetHandle(sourceKind: StudioNodeKind, targetKind: StudioNodeKind): PortType {
  const out = defaultSourceHandle(sourceKind);
  if (KIND_PORTS[targetKind].inputs.includes(out)) return out;
  return KIND_PORTS[targetKind].inputs[0] ?? out;
}

/** True only when the source port type matches the target port type (and not a self-connection). */
export function isPortCompatible(
  sourceId: string | null | undefined,
  sourceHandle: string | null | undefined,
  targetId: string | null | undefined,
  targetHandle: string | null | undefined,
): boolean {
  if (!sourceId || !targetId || sourceId === targetId) return false;
  if (!sourceHandle || !targetHandle) return false;
  return sourceHandle === targetHandle;
}

export const KIND_STYLES: Record<
  StudioNodeKind,
  { glyph: string; tag: string; topBar: string; badge: string; accentHex: string }
> = {
  source: {
    glyph: '◎',
    tag: 'SOURCE',
    topBar: 'from-sky-400 via-blue-500 to-cyan-400',
    badge: 'text-sky-300 border-sky-500/40 bg-sky-500/10',
    accentHex: '#38BDF8',
  },
  script: {
    glyph: '✎',
    tag: 'SCRIPT',
    topBar: 'from-violet-400 via-purple-500 to-fuchsia-400',
    badge: 'text-violet-300 border-violet-500/40 bg-violet-500/10',
    accentHex: '#A78BFA',
  },
  storyboard: {
    glyph: '⊞',
    tag: 'STORYBOARD',
    topBar: 'from-amber-400 via-orange-500 to-yellow-400',
    badge: 'text-amber-300 border-amber-500/40 bg-amber-500/10',
    accentHex: '#FBBF24',
  },
  voice: {
    glyph: '◉',
    tag: 'VOICE',
    topBar: 'from-pink-400 via-rose-500 to-orange-400',
    badge: 'text-pink-300 border-pink-500/40 bg-pink-500/10',
    accentHex: '#F472B6',
  },
  visual: {
    glyph: '✦',
    tag: 'VISUAL',
    topBar: 'from-cyan-400 via-sky-500 to-indigo-400',
    badge: 'text-cyan-300 border-cyan-500/40 bg-cyan-500/10',
    accentHex: '#22D3EE',
  },
  music: {
    glyph: '♫',
    tag: 'MUSIC',
    topBar: 'from-emerald-400 via-teal-500 to-cyan-400',
    badge: 'text-emerald-300 border-emerald-500/40 bg-emerald-500/10',
    accentHex: '#34D399',
  },
  render: {
    glyph: '▶',
    tag: 'RENDER',
    topBar: 'from-[#FF7A18] via-[#FF3D81] to-purple-500',
    badge: 'text-orange-200 border-orange-500/40 bg-orange-500/15',
    accentHex: '#FF7A18',
  },
};

export interface ProviderPreset {
  provider: string;
  label: string;
  models: string[];
}

export const PROVIDER_PRESETS: Record<StudioNodeKind, ProviderPreset[]> = {
  source: [
    { provider: 'bedrock-swarm', label: '5-Agent Swarm', models: ['5-agent-swarm'] },
    { provider: 'creator', label: 'Creator Input', models: ['fixed-input'] },
    { provider: 'mock', label: 'Mock', models: ['mock-source'] },
  ],
  script: [
    { provider: 'bedrock', label: 'Bedrock', models: ['us.anthropic.claude-opus-4-6-v1', 'us.anthropic.claude-sonnet-4-6', 'us.amazon.ergo-1.0'] },
    { provider: 'creator', label: 'Verbatim', models: ['verbatim'] },
    { provider: 'mock', label: 'Mock', models: ['mock-script'] },
  ],
  storyboard: [
    { provider: 'bedrock', label: 'Bedrock', models: ['us.anthropic.claude-opus-4-6-v1', 'us.anthropic.claude-sonnet-4-6'] },
    { provider: 'mock', label: 'Mock', models: ['mock-storyboard'] },
  ],
  voice: [
    { provider: 'elevenlabs', label: 'ElevenLabs', models: ['eleven_v3', 'eleven_multilingual_v2'] },
    { provider: 'self', label: 'Self Record', models: ['browser-mic'] },
    { provider: 'mock', label: 'Mock', models: ['mock-voice'] },
  ],
  visual: [
    { provider: 'remotion-vector', label: 'Whiteboard DSL', models: ['whiteboard-dsl'] },
    { provider: 'nano-banana-3', label: 'Nano Banana 3', models: ['nano-banana-3'] },
    { provider: 'omni-veo', label: 'Omni / Veo 4K', models: ['veo-3-4k', 'omni-broll'] },
    { provider: 'upload', label: 'Custom Upload', models: ['custom-assets'] },
    { provider: 'none', label: 'None', models: ['none'] },
  ],
  music: [
    { provider: 'lyria-3', label: 'Lyria 3', models: ['lyria-3'] },
    { provider: 'upload', label: 'Direct Upload', models: ['custom-audio'] },
    { provider: 's3-library', label: 'S3 Library', models: ['s3-track', 'none'] },
    { provider: 'static', label: 'Static Track', models: ['static-track'] },
    { provider: 'none', label: 'None', models: ['none'] },
  ],
  render: [
    { provider: 'remotion-lambda', label: 'Remotion Lambda', models: ['remotion-4.0'] },
    { provider: 'mock', label: 'Dry-Run Plan', models: ['dry-run-plan'] },
  ],
};

export interface PaletteItem {
  key: string;
  category: 'Inputs' | 'Intelligence' | 'Media Generators' | 'Output';
  title: string;
  subtitle: string;
  kind: StudioNodeKind;
  create: (id: string, position: { x: number; y: number }) => StudioNode;
}

export const PALETTE_ITEMS: PaletteItem[] = [
  {
    key: 'source-swarm',
    category: 'Inputs',
    title: 'Source / Research Swarm',
    subtitle: '5-Agent Bedrock research + topic brief',
    kind: 'source',
    create: (id, position) => ({
      id,
      kind: 'source',
      label: 'Research Swarm',
      provider: 'bedrock-swarm',
      model: '5-agent-swarm',
      position,
      status: 'idle',
      config: { topic: 'New Video Topic', brief: 'Key architectural takeaway and visual focus.' },
    }),
  },
  {
    key: 'script-verbatim',
    category: 'Inputs',
    title: 'Verbatim Script',
    subtitle: 'Creator spoken-word narration locked word-for-word',
    kind: 'script',
    create: (id, position) => ({
      id,
      kind: 'script',
      label: 'Verbatim Script',
      provider: 'creator',
      model: 'verbatim',
      position,
      status: 'idle',
      config: { verbatimScript: 'Write or paste your spoken narration here…', minutes: 1.5 },
    }),
  },
  {
    key: 'script-ai',
    category: 'Intelligence',
    title: 'AI Script Writer',
    subtitle: 'Claude Opus 4.6 / AWS Ergo narration writer',
    kind: 'script',
    create: (id, position) => ({
      id,
      kind: 'script',
      label: 'AI Script Writer',
      provider: 'bedrock',
      model: 'us.anthropic.claude-opus-4-6-v1',
      position,
      status: 'idle',
      config: { minutes: 2 },
    }),
  },
  {
    key: 'storyboard-dsl',
    category: 'Intelligence',
    title: 'Storyboard DSL',
    subtitle: 'Validated scenes, cues, icons & board layouts',
    kind: 'storyboard',
    create: (id, position) => ({
      id,
      kind: 'storyboard',
      label: 'Storyboard DSL',
      provider: 'bedrock',
      model: 'us.anthropic.claude-opus-4-6-v1',
      position,
      status: 'idle',
      config: { format: '9:16', theme: 'auto', captions: 'auto' },
    }),
  },
  {
    key: 'visual-nano-banana',
    category: 'Media Generators',
    title: 'Nano Banana 3 Textures',
    subtitle: 'AI image & stylized texture generator',
    kind: 'visual',
    create: (id, position) => ({
      id,
      kind: 'visual',
      label: 'Nano Banana 3 Textures',
      provider: 'nano-banana-3',
      model: 'nano-banana-3',
      position,
      status: 'idle',
      config: { mode: 'textures', blendMode: 'backdrop', theme: 'auto', resolution: '4k', promptOverride: 'Obsidian technical chalkboard texture with subtle glowing accents' },
    }),
  },
  {
    key: 'visual-omni-veo',
    category: 'Media Generators',
    title: 'Omni / Veo 4K B-Roll',
    subtitle: 'Cinematic 4K generative video B-roll',
    kind: 'visual',
    create: (id, position) => ({
      id,
      kind: 'visual',
      label: 'Omni / Veo 4K B-Roll',
      provider: 'omni-veo',
      model: 'veo-3-4k',
      position,
      status: 'idle',
      config: { mode: 'b-roll', blendMode: 'cutaway', theme: 'auto', resolution: '4k', promptOverride: 'Smooth macro camera glide over dark server racks with cyan data pulses' },
    }),
  },
  {
    key: 'voice-elevenlabs',
    category: 'Media Generators',
    title: 'ElevenLabs Voice',
    subtitle: 'Young Jamal / cloned voice + word timestamps',
    kind: 'voice',
    create: (id, position) => ({
      id,
      kind: 'voice',
      label: 'Voice (Young Jamal)',
      provider: 'elevenlabs',
      model: 'eleven_v3',
      position,
      status: 'idle',
      config: { mode: 'ai', voiceId: '6OzrBCQf8cjERkYgzSg8', voiceName: 'Young Jamal' },
    }),
  },
  {
    key: 'voice-self',
    category: 'Media Generators',
    title: 'Self Voice Recorder',
    subtitle: 'Pause for live mic recording + auto mistake cuts',
    kind: 'voice',
    create: (id, position) => ({
      id,
      kind: 'voice',
      label: 'Self Voice Recorder',
      provider: 'self',
      model: 'browser-mic',
      position,
      status: 'idle',
      config: { mode: 'self' },
    }),
  },
  {
    key: 'music-lyria',
    category: 'Media Generators',
    title: 'Lyria 3 Music',
    subtitle: 'Generative ambient soundtrack + auto-ducking',
    kind: 'music',
    create: (id, position) => ({
      id,
      kind: 'music',
      label: 'Lyria 3 Music',
      provider: 'lyria-3',
      model: 'lyria-3',
      position,
      status: 'idle',
      config: { enabled: true, level: 'soft', prompt: 'Minimal dark ambient synth pulse for technical explainer' },
    }),
  },
  {
    key: 'render-vertical',
    category: 'Output',
    title: 'Remotion Render (9:16)',
    subtitle: 'Vertical Short / Reels / TikTok MP4',
    kind: 'render',
    create: (id, position) => ({
      id,
      kind: 'render',
      label: 'Remotion Render 9:16',
      provider: 'remotion-lambda',
      model: 'remotion-4.0',
      position,
      status: 'idle',
      config: { format: '9:16', fps: 30, captions: 'pop', codec: 'h264' },
    }),
  },
  {
    key: 'render-landscape',
    category: 'Output',
    title: 'Remotion Render (16:9)',
    subtitle: 'YouTube landscape 1080p MP4',
    kind: 'render',
    create: (id, position) => ({
      id,
      kind: 'render',
      label: 'Remotion Render 16:9',
      provider: 'remotion-lambda',
      model: 'remotion-4.0',
      position,
      status: 'idle',
      config: { format: '16:9', fps: 30, captions: 'highlight', codec: 'h264' },
    }),
  },
];

export function nextNodeId(existingIds: Set<string>, base: string): string {
  const clean = base.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^[^a-z]+/, 'n-');
  if (!existingIds.has(clean)) return clean;
  let n = 2;
  while (existingIds.has(`${clean}-${n}`)) n++;
  return `${clean}-${n}`;
}
