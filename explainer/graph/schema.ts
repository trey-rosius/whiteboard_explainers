/**
 * Node-Based Studio Graph Schema (`explainer/graph/schema.ts`).
 *
 * Strict Zod schemas for representing an explainer video project as a swappable,
 * cacheable DAG of production nodes (`source`, `script`, `storyboard`, `voice`,
 * `visual`, `music`, `render`).
 */
import { z } from 'zod';
import { THEME_IDS } from '../engine/theme-list';
import { CAPTION_STYLES } from '../engine/caption-list';
import { LEVELS } from '../engine/levels';

export const NODE_STATUSES = ['idle', 'cached', 'running', 'awaiting-input', 'done', 'failed'] as const;
export type StudioNodeStatus = (typeof NODE_STATUSES)[number];
export const StudioNodeStatusSchema = z.enum(NODE_STATUSES);

export const NODE_KINDS = ['source', 'script', 'storyboard', 'voice', 'visual', 'music', 'render'] as const;
export type StudioNodeKind = (typeof NODE_KINDS)[number];

export const MARKETING_PRESETS = ['tech-explainer', 'pas-ad', 'product-launch', 'case-study', 'listicle'] as const;
export type MarketingPreset = (typeof MARKETING_PRESETS)[number];

export const LANGUAGES = ['en', 'fr'] as const;
export type StudioLanguage = (typeof LANGUAGES)[number];

const NodeIdSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,63}$/, 'Node id must start with a lowercase letter and contain only a-z, 0-9, _, -');

export const NodePositionSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
}).strict();

const BaseNodeFields = {
  id: NodeIdSchema,
  label: z.string().trim().min(1).max(80),
  provider: z.string().trim().min(1).max(60),
  model: z.string().trim().min(1).max(120),
  position: NodePositionSchema,
  status: StudioNodeStatusSchema.default('idle'),
  cacheKey: z.string().optional(),
  outputKey: z.string().optional(),
  error: z.string().optional(),
  updatedAt: z.string().optional(),
};

export const SourceNodeSchema = z.object({
  ...BaseNodeFields,
  kind: z.literal('source'),
  config: z.object({
    topic: z.string().min(1),
    brief: z.string().optional(),
    landingPageUrl: z.string().url().max(500).optional(),
    level: z.enum(LEVELS).optional(),
    style: z.enum(['proof']).optional(),
    sources: z.array(z.object({
      url: z.string().optional(),
      image: z.string().optional(),
      label: z.string(),
      quotes: z.array(z.string()).optional(),
    }).strict()).optional(),
    batchId: z.string().optional(),
  }).strict(),
}).strict();

export const ScriptNodeSchema = z.object({
  ...BaseNodeFields,
  kind: z.literal('script'),
  config: z.object({
    verbatimScript: z.string().optional(),
    minutes: z.number().min(0.5).max(10).default(2),
    preset: z.enum(MARKETING_PRESETS).optional(),
    language: z.enum(LANGUAGES).optional(),
    level: z.enum(LEVELS).optional(),
    pronounce: z.record(z.string()).optional(),
  }).strict(),
}).strict();

export const StoryboardNodeSchema = z.object({
  ...BaseNodeFields,
  kind: z.literal('storyboard'),
  config: z.object({
    format: z.enum(['16:9', '9:16']).default('16:9'),
    theme: z.enum([...THEME_IDS, 'auto']).default('auto'),
    captions: z.enum([...CAPTION_STYLES, 'auto']).default('auto'),
    preset: z.enum(MARKETING_PRESETS).optional(),
    language: z.enum(LANGUAGES).optional(),
    style: z.enum(['proof']).optional(),
  }).strict(),
}).strict();

export const VoiceNodeSchema = z.object({
  ...BaseNodeFields,
  kind: z.literal('voice'),
  config: z.object({
    mode: z.enum(['ai', 'self']).default('ai'),
    voiceId: z.string().optional(),
    voiceName: z.string().optional(),
    stability: z.number().min(0).max(1).optional(),
    similarity: z.number().min(0).max(1).optional(),
    style: z.number().min(0).max(1).optional(),
    speed: z.number().min(0.7).max(1.2).optional(),
  }).strict(),
}).strict();

export const VisualNodeSchema = z.object({
  ...BaseNodeFields,
  kind: z.literal('visual'),
  config: z.object({
    mode: z.enum(['whiteboard-dsl', 'textures', 'b-roll', 'hybrid']).default('whiteboard-dsl'),
    blendMode: z.enum(['backdrop', 'cutaway']).optional(),
    brollPlacement: z.enum(['title-hero', 'opening-hook', 'cutaway-beats', 'scene-slots']).optional(),
    sceneSlots: z.array(z.number().int().min(1).max(50)).optional(),
    theme: z.enum([...THEME_IDS, 'auto']).default('auto'),
    resolution: z.enum(['1080p', '4k']).default('1080p'),
    promptOverride: z.string().optional(),
    generatedPrompt: z.string().optional(),
    uploadedAssetKey: z.string().optional(),
    uploadedFilename: z.string().optional(),
    uploadedContentType: z.string().optional(),
  }).strict(),
}).strict();

export const MusicNodeSchema = z.object({
  ...BaseNodeFields,
  kind: z.literal('music'),
  config: z.object({
    enabled: z.boolean().default(false),
    level: z.enum(['soft', 'medium', 'loud']).default('soft'),
    musicKey: z.string().optional(),
    prompt: z.string().optional(),
    generatedPrompt: z.string().optional(),
    uploadedAssetKey: z.string().optional(),
    uploadedFilename: z.string().optional(),
    uploadedContentType: z.string().optional(),
  }).strict(),
}).strict();

export const RenderNodeSchema = z.object({
  ...BaseNodeFields,
  kind: z.literal('render'),
  config: z.object({
    format: z.enum(['16:9', '9:16']).default('16:9'),
    fps: z.number().int().min(24).max(60).default(30),
    captions: z.enum([...CAPTION_STYLES, 'auto']).default('auto'),
    codec: z.enum(['h264', 'h265']).default('h264'),
    brandKitId: z.string().max(64).optional(),
  }).strict(),
}).strict();

export const StudioNodeSchema = z.discriminatedUnion('kind', [
  SourceNodeSchema,
  ScriptNodeSchema,
  StoryboardNodeSchema,
  VoiceNodeSchema,
  VisualNodeSchema,
  MusicNodeSchema,
  RenderNodeSchema,
]);
export type StudioNode = z.infer<typeof StudioNodeSchema>;

export const StudioEdgeSchema = z.object({
  id: z.string().trim().min(1).max(80),
  from: NodeIdSchema,
  to: NodeIdSchema,
  sourceHandle: z.string().max(40).optional(),
  targetHandle: z.string().max(40).optional(),
  label: z.string().max(40).optional(),
}).strict();
export type StudioEdge = z.infer<typeof StudioEdgeSchema>;

export const StudioViewportSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  zoom: z.number().finite().positive().max(4),
}).strict();
export type StudioViewport = z.infer<typeof StudioViewportSchema>;

export const StudioGraphSchema = z.object({
  id: z.string().trim().min(1).max(120),
  jobId: z.string().trim().min(1).max(120),
  version: z.number().int().positive(),
  nodes: z.array(StudioNodeSchema).min(1),
  edges: z.array(StudioEdgeSchema),
  viewport: StudioViewportSchema,
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).strict();
export type StudioGraph = z.infer<typeof StudioGraphSchema>;

/** Minimal ExplainerJob shape needed to synthesize a default 7-node DAG. */
export interface JobLike {
  jobId: string;
  topic: string;
  brief?: string;
  script?: string;
  minutes: number;
  format: '16:9' | '9:16';
  theme: (typeof THEME_IDS)[number] | 'auto';
  captions?: (typeof CAPTION_STYLES)[number] | 'auto';
  level?: (typeof LEVELS)[number];
  voiceId?: string;
  voiceName?: string;
  narration?: 'self';
  style?: 'proof';
  sources?: Array<{ url?: string; image?: string; label: string; quotes?: string[] }>;
  batchId?: string;
  state?: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  story?: { musicKey?: string; musicLevel?: 'soft' | 'medium' | 'loud' };
  createdAt?: string;
}

/**
 * Converts any existing ExplainerJob (including `ingestOvernightLab` jobs) into a
 * valid 7-node default StudioGraph DAG:
 *
 *   source ─▶ script ─▶ storyboard ─┬─▶ voice  ─┬─▶ render
 *                                   ├─▶ visual ─┤
 *                                   └─▶ music  ─┘
 */
export function defaultGraphForJob(job: JobLike): StudioGraph {
  const now = new Date().toISOString();
  const isDone = job.state === 'done';
  const isSelf = job.narration === 'self';
  const hasFixedScript = Boolean(job.script?.trim());
  const captions = job.captions ?? 'auto';
  const initialStatus: StudioNodeStatus = isDone ? 'done' : 'idle';

  const graph: StudioGraph = {
    id: `graph-${job.jobId}`,
    jobId: job.jobId,
    version: 1,
    viewport: { x: 0, y: 0, zoom: 1 },
    createdAt: job.createdAt ?? now,
    updatedAt: now,
    nodes: [
      {
        id: 'source',
        kind: 'source',
        label: hasFixedScript ? 'Overnight Brief & Sources' : '5-Agent Research Swarm',
        provider: hasFixedScript ? 'creator' : 'bedrock-swarm',
        model: hasFixedScript ? 'fixed-input' : '5-agent-swarm',
        position: { x: 60, y: 380 },
        status: initialStatus,
        config: {
          topic: job.topic,
          ...(job.brief ? { brief: job.brief } : {}),
          ...(job.level ? { level: job.level } : {}),
          ...(job.style ? { style: job.style } : {}),
          ...(job.sources?.length ? { sources: job.sources } : {}),
          ...(job.batchId ? { batchId: job.batchId } : {}),
        },
      },
      {
        id: 'script',
        kind: 'script',
        label: hasFixedScript ? 'Verbatim Script' : 'Script Writer',
        provider: hasFixedScript ? 'creator' : 'bedrock',
        model: hasFixedScript ? 'verbatim' : 'us.anthropic.claude-opus-4-6-v1',
        position: { x: 520, y: 380 },
        status: initialStatus,
        config: {
          ...(hasFixedScript ? { verbatimScript: job.script } : {}),
          minutes: job.minutes,
          ...(job.level ? { level: job.level } : {}),
        },
      },
      {
        id: 'storyboard',
        kind: 'storyboard',
        label: 'Storyboard & Layout DSL',
        provider: 'bedrock',
        model: 'us.anthropic.claude-opus-4-6-v1',
        position: { x: 980, y: 380 },
        status: initialStatus,
        config: {
          format: job.format,
          theme: job.theme,
          captions,
          ...(job.style ? { style: job.style } : {}),
        },
      },
      {
        id: 'voice',
        kind: 'voice',
        label: isSelf ? 'Self Recording' : `Voice (${job.voiceName ?? 'ElevenLabs'})`,
        provider: isSelf ? 'self-record' : 'elevenlabs',
        model: isSelf ? 'browser-mic' : 'eleven_v3',
        position: { x: 1460, y: 20 },
        status: initialStatus,
        config: {
          mode: isSelf ? 'self' : 'ai',
          ...(job.voiceId ? { voiceId: job.voiceId } : {}),
          ...(job.voiceName ? { voiceName: job.voiceName } : {}),
        },
      },
      {
        id: 'visual',
        kind: 'visual',
        label: 'Scene Visuals & Textures',
        provider: 'remotion-vector',
        model: 'whiteboard-dsl',
        position: { x: 1460, y: 380 },
        status: initialStatus,
        config: {
          mode: 'whiteboard-dsl',
          theme: job.theme,
          resolution: '1080p',
        },
      },
      {
        id: 'music',
        kind: 'music',
        label: 'Background Music',
        provider: 's3-library',
        model: job.story?.musicKey ? 's3-track' : 'none',
        position: { x: 1460, y: 740 },
        status: initialStatus,
        config: {
          enabled: Boolean(job.story?.musicKey),
          level: job.story?.musicLevel ?? 'soft',
          ...(job.story?.musicKey ? { musicKey: job.story.musicKey } : {}),
        },
      },
      {
        id: 'render',
        kind: 'render',
        label: 'Remotion Lambda Render',
        provider: 'remotion-lambda',
        model: 'remotion-4.0',
        position: { x: 1940, y: 380 },
        status: initialStatus,
        config: {
          format: job.format,
          fps: 30,
          captions,
          codec: 'h264',
        },
      },
    ],
    edges: [
      { id: 'e-source-script', from: 'source', to: 'script' },
      { id: 'e-script-storyboard', from: 'script', to: 'storyboard' },
      { id: 'e-storyboard-voice', from: 'storyboard', to: 'voice' },
      { id: 'e-storyboard-visual', from: 'storyboard', to: 'visual' },
      { id: 'e-storyboard-music', from: 'storyboard', to: 'music' },
      { id: 'e-voice-render', from: 'voice', to: 'render' },
      { id: 'e-visual-render', from: 'visual', to: 'render' },
      { id: 'e-music-render', from: 'music', to: 'render' },
    ],
  };

  return StudioGraphSchema.parse(graph);
}
