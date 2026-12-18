/**
 * Swappable Provider Adapter Registry (`explainer/graph/adapters.ts`).
 *
 * Maps `(kind, provider)` pairs to `NodeExecutor` implementations so any stage
 * in a StudioGraph can swap providers/models without rewriting the DAG engine.
 */
import { compile } from '../engine/compile';
import { parseNarration } from '../engine/narration';
import type { BrollCutaway, RenderPlan } from '../engine/plan';
import { sceneName, VideoSpec } from '../engine/schema';
import type { JobLike, MarketingPreset, StudioLanguage, StudioNode, StudioNodeKind } from './schema';
import { brandKitToPlanBrandKit, DEFAULT_BRAND_KIT, DEFAULT_BRAND_KIT_ID, type BrandKitStore } from './brand-kit';
import type { GraphArtifactStore, NodeArtifactRef, NodeOutputRecord } from './store';

export interface NodeExecutionDelegates {
  runScript?: (args: {
    node: Extract<StudioNode, { kind: 'script' }>;
    upstream: Record<string, NodeOutputRecord>;
    job?: JobLike;
  }) => Promise<Record<string, unknown>>;
  runStoryboard?: (args: {
    node: Extract<StudioNode, { kind: 'storyboard' }>;
    upstream: Record<string, NodeOutputRecord>;
    job?: JobLike;
  }) => Promise<Record<string, unknown>>;
  runElevenLabs?: (args: {
    node: Extract<StudioNode, { kind: 'voice' }>;
    upstream: Record<string, NodeOutputRecord>;
    job?: JobLike;
    store: GraphArtifactStore;
    cacheKey: string;
  }) => Promise<{ data: Record<string, unknown>; artifacts?: NodeArtifactRef[] }>;
  runRemotionRender?: (args: {
    node: Extract<StudioNode, { kind: 'render' }>;
    plan: RenderPlan;
    job?: JobLike;
    store: GraphArtifactStore;
    cacheKey: string;
  }) => Promise<{ data: Record<string, unknown>; artifacts?: NodeArtifactRef[] }>;
  generatePrompt?: (args: {
    toolTarget: 'nano-banana-3' | 'omni-veo' | 'lyria-3';
    topic: string;
    script: string;
    aspectRatio: '9:16' | '16:9';
    theme: string;
    userHint?: string;
  }) => Promise<string>;
}

export interface NodeExecutionContext {
  jobId: string;
  job?: JobLike;
  store: GraphArtifactStore;
  brandKitStore?: BrandKitStore;
  cacheKey: string;
  /** Durable callback ID when running inside a Lambda Durable Function waitForCallback. */
  callbackId?: string;
  delegates?: NodeExecutionDelegates;
}

export interface NodeExecutionResult {
  status?: 'done' | 'awaiting-input';
  data: Record<string, unknown>;
  artifacts?: NodeArtifactRef[];
}

export interface NodeExecutor<T extends StudioNode = StudioNode> {
  execute(
    node: T,
    upstreamOutputs: Record<string, NodeOutputRecord>,
    ctx: NodeExecutionContext,
  ): Promise<NodeExecutionResult>;
}

const adapterKey = (kind: StudioNodeKind, provider: string) => `${kind}:${provider.toLowerCase()}`;

export class AdapterRegistry {
  private readonly executors = new Map<string, NodeExecutor<any>>();

  register<K extends StudioNodeKind>(
    kind: K,
    provider: string,
    executor: NodeExecutor<Extract<StudioNode, { kind: K }>>,
  ): this {
    this.executors.set(adapterKey(kind, provider), executor);
    return this;
  }

  resolve(kind: StudioNodeKind, provider: string): NodeExecutor {
    const exact = this.executors.get(adapterKey(kind, provider));
    if (exact) return exact;
    throw new Error(`No node adapter registered for kind="${kind}" provider="${provider}".`);
  }

  has(kind: StudioNodeKind, provider: string): boolean {
    return this.executors.has(adapterKey(kind, provider));
  }
}

function findUpstreamByKind(
  upstream: Record<string, NodeOutputRecord>,
  kind: StudioNodeKind,
): NodeOutputRecord | undefined {
  return Object.values(upstream).find((u) => u.kind === kind);
}

/** Builds a minimal valid VideoSpec for deterministic offline / mock tests. */
function buildMockVideoSpec(
  jobId: string,
  topic: string,
  narration: string,
  format: '16:9' | '9:16',
  theme: string,
): VideoSpec {
  const safeId = jobId.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^[^a-z]+/, 'v-').slice(0, 32);
  const safeTheme = theme === 'auto' ? 'chalkboard' : theme;
  return VideoSpec.parse({
    id: safeId,
    title: topic.slice(0, 44),
    format,
    theme: safeTheme,
    voice: { provider: 'elevenlabs' },
    pronounce: {},
    assets: [],
    facts: [],
    sources: [],
    scenes: [
      {
        id: 'intro',
        kind: 'title',
        title: topic.slice(0, 44),
      },
      {
        id: 'main-board',
        kind: 'board',
        heading: topic.slice(0, 32),
        narration: `{start} ${narration}`,
        elements: [
          { id: 'core', type: 'node', icon: 'lucide:cpu', label: topic.slice(0, 18), at: format === '9:16' ? [3, 4] : [6, 3] },
        ],
        steps: [
          { at: 'start', do: 'show', targets: ['core'] },
        ],
      },
    ],
  });
}

export const MARKETING_PRESET_GUIDES: Record<MarketingPreset, { label: string; durationSec: string; structure: string }> = {
  'tech-explainer': {
    label: 'Tech Explainer',
    durationSec: '60-120s',
    structure: 'Clear architectural walkthrough with concrete mechanics and production takeaways.',
  },
  'pas-ad': {
    label: 'PAS Ad (Problem-Agitate-Solve)',
    durationSec: '30-45s',
    structure: '0-3s scroll-stopping Hook -> Problem -> Agitate the cost of inaction -> Product Solution -> Direct CTA.',
  },
  'product-launch': {
    label: 'Product Launch',
    durationSec: '45-60s',
    structure: 'Before vs. After transformation -> 3 Concrete Benefits -> Offer/Pricing highlight -> Direct CTA.',
  },
  'case-study': {
    label: 'Case Study',
    durationSec: '30-45s',
    structure: 'Big Metric Hook -> The Bottleneck -> How the product solved it -> Direct CTA.',
  },
  listicle: {
    label: 'Listicle (Top 3)',
    durationSec: '45s',
    structure: 'Scroll-stopping Hook -> Top 3 Mistakes or Tips (fast-paced, 1 beat each) -> Summary CTA.',
  },
};

export function buildMarketingScriptPrompt(args: {
  preset: MarketingPreset;
  language: StudioLanguage;
  topic: string;
  brief?: string;
  pageText?: string;
  minutes: number;
}): string {
  const guide = MARKETING_PRESET_GUIDES[args.preset];
  const langRule =
    args.language === 'fr'
      ? 'Write the ENTIRE spoken script in natural, idiomatic French (français courant, percutant pour la vidéo sociale). Never mix English filler.'
      : 'Write the ENTIRE spoken script in crisp, spoken English.';
  const targetWords = args.preset === 'tech-explainer' ? Math.round(args.minutes * 145) : 95;
  return [
    `You are a senior direct-response video scriptwriter.`,
    `Format preset: ${guide.label} (${guide.durationSec}).`,
    `Required structure: ${guide.structure}`,
    langRule,
    `Target length: ~${targetWords} spoken words. Short punchy sentences. Zero markdown, zero stage directions, zero URLs spoken aloud.`,
    `Topic / Product: ${args.topic}`,
    args.brief ? `Offer / Brief: ${args.brief}` : '',
    args.pageText ? `Extracted Landing Page Copy:\n${args.pageText.slice(0, 2400)}` : '',
    `Return ONLY the verbatim spoken narration text.`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

function isBlockedHostname(host: string): boolean {
  const h = host.toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return true;
  if (h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80')) return true;
  return false;
}

export async function fetchSafeLandingPage(rawUrl: string): Promise<{ title?: string; text: string } | null> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (isBlockedHostname(parsed.hostname)) return null;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7500);
    const res = await fetch(parsed.toString(), {
      signal: controller.signal,
      headers: { 'user-agent': 'DurableStudioBot/1.0 (+https://studio.educloud.academy)' },
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const html = (await res.text()).slice(0, 250_000);
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim().slice(0, 140) : undefined;
    const text = html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 3200);
    return text ? { title, text } : null;
  } catch {
    return null;
  }
}

// ─── Built-in Adapters ──────────────────────────────────────────────────────────

const sourceExecutor: NodeExecutor<Extract<StudioNode, { kind: 'source' }>> = {
  async execute(node, _upstream, ctx) {
    const topic = node.config.topic || ctx.job?.topic || 'Untitled';
    let brief = node.config.brief ?? ctx.job?.brief;
    const script = ctx.job?.script;
    const sources = [...(node.config.sources ?? ctx.job?.sources ?? [])];
    let landingPageText: string | undefined;

    if (node.config.landingPageUrl) {
      const extracted = await fetchSafeLandingPage(node.config.landingPageUrl);
      if (extracted) {
        landingPageText = extracted.text;
        if (!brief) brief = extracted.text.slice(0, 400);
        if (!sources.some((s) => s.url === node.config.landingPageUrl)) {
          sources.push({
            url: node.config.landingPageUrl,
            label: extracted.title || new URL(node.config.landingPageUrl).hostname,
          });
        }
      }
    }

    return {
      data: {
        topic,
        brief,
        landingPageUrl: node.config.landingPageUrl,
        landingPageText,
        script,
        level: node.config.level ?? ctx.job?.level ?? 'beginner',
        style: node.config.style ?? ctx.job?.style,
        sources,
        batchId: node.config.batchId ?? ctx.job?.batchId,
      },
    };
  },
};

const scriptExecutor: NodeExecutor<Extract<StudioNode, { kind: 'script' }>> = {
  async execute(node, upstream, ctx) {
    const preset: MarketingPreset = node.config.preset ?? 'tech-explainer';
    const language: StudioLanguage = node.config.language ?? 'en';
    if (node.provider === 'bedrock' && ctx.delegates?.runScript) {
      const data = await ctx.delegates.runScript({ node, upstream, job: ctx.job });
      return { data: { preset, language, ...data } };
    }
    const src = findUpstreamByKind(upstream, 'source');
    const verbatim =
      node.config.verbatimScript ??
      (typeof src?.data?.script === 'string' ? src.data.script : undefined) ??
      ctx.job?.script;
    const topic = String(src?.data?.topic ?? ctx.job?.topic ?? 'Architecture walkthrough');
    const brief = typeof src?.data?.brief === 'string' ? src.data.brief : '';
    const fallbackText =
      language === 'fr'
        ? `${topic}. ${brief || 'Découvrez comment cette solution élimine vos blocages et accélère vos résultats dès aujourd’hui.'}`
        : `${topic}. ${brief || 'Here is how the core components fit together in production.'}`;
    const scriptText = verbatim?.trim() || fallbackText;
    const words = scriptText.split(/\s+/).filter(Boolean).length;
    return {
      data: {
        script: scriptText,
        verbatim: Boolean(verbatim),
        preset,
        language,
        words,
        estSeconds: Math.round(words / 2.6),
        minutes: node.config.minutes,
        pronounce: node.config.pronounce ?? {},
      },
    };
  },
};

const PHASE1_PLAN_CANDIDATES = ['plan.r4.json', 'plan.r3.json', 'plan.r2.json', 'plan.r1.json', 'plan.r0.json', 'plan.json'];

async function readLatestPhase1Plan(
  store: NodeExecutionContext['store'],
  jobId: string,
): Promise<{ plan: RenderPlan; relPath: string } | null> {
  for (const relPath of PHASE1_PLAN_CANDIDATES) {
    const candidate = await store.readJobJson<RenderPlan>(jobId, relPath);
    if (candidate && Array.isArray(candidate.scenes) && candidate.scenes.length > 0) {
      return { plan: candidate, relPath };
    }
  }
  return null;
}

async function refreshS3Url(store: NodeExecutionContext['store'], url: string): Promise<string> {
  const m = url.match(/explainer\/[^?]+/);
  if (m && /^https?:\/\//.test(url) && url.includes('X-Amz-Signature')) {
    return store.getSignedArtifactUrl(decodeURIComponent(m[0]));
  }
  return url;
}

const storyboardMockExecutor: NodeExecutor<Extract<StudioNode, { kind: 'storyboard' }>> = {
  async execute(node, upstream, ctx) {
    const src = findUpstreamByKind(upstream, 'source');
    const scr = findUpstreamByKind(upstream, 'script');
    const topic = String(src?.data?.topic ?? ctx.job?.topic ?? 'Studio Video');
    const narration = String(scr?.data?.script ?? ctx.job?.script ?? topic);
    const spec = buildMockVideoSpec(ctx.jobId, topic, narration, node.config.format, node.config.theme);
    return {
      data: {
        spec,
        isMockSpec: true,
        sceneCount: spec.scenes.length,
        format: node.config.format,
        theme: spec.theme,
        captions: node.config.captions,
      },
    };
  },
};

const storyboardBedrockExecutor: NodeExecutor<Extract<StudioNode, { kind: 'storyboard' }>> = {
  async execute(node, upstream, ctx) {
    if (ctx.delegates?.runStoryboard) {
      const data = await ctx.delegates.runStoryboard({ node, upstream, job: ctx.job });
      return { data };
    }
    // Reuse an already-generated Phase 1 RenderPlan (plan.r1.json / plan.r0.json) if present on this job.
    const phase1 = await readLatestPhase1Plan(ctx.store, ctx.jobId);
    if (phase1) {
      return {
        data: {
          fromPhase1Plan: true,
          planFile: phase1.relPath,
          sceneCount: phase1.plan.scenes.length,
          format: phase1.plan.format,
          theme: phase1.plan.theme,
          captions: phase1.plan.captions,
          scenes: phase1.plan.scenes.map((s) => ({ id: s.id, kind: s.kind })),
        },
      };
    }
    // Reuse an already-generated spec from S3 if present on this job.
    const saved = await ctx.store.readJobJson<{ specKey?: string }>(ctx.jobId, 'script-final.json');
    if (saved?.specKey) {
      const rel = saved.specKey.replace(new RegExp(`^explainer/${ctx.jobId}/`), '');
      const spec = await ctx.store.readJobJson<VideoSpec>(ctx.jobId, rel);
      if (spec) {
        return {
          data: {
            spec,
            specKey: saved.specKey,
            sceneCount: spec.scenes.length,
            format: node.config.format,
            theme: spec.theme,
            captions: node.config.captions,
          },
        };
      }
    }
    return storyboardMockExecutor.execute(node, upstream, ctx);
  },
};

const voiceMockExecutor: NodeExecutor<Extract<StudioNode, { kind: 'voice' }>> = {
  async execute(node, upstream, ctx) {
    const sb = findUpstreamByKind(upstream, 'storyboard');
    const spec = sb?.data?.spec as VideoSpec | undefined;
    const scenes = (spec?.scenes ?? []).filter((s) => typeof s.narration === 'string' && s.narration.trim());
    const timings: Record<string, { durationSec: number; words: Array<{ word: string; start: number; end: number }> }> = {};

    for (const sc of scenes) {
      const parsed = parseNarration(sc.narration!, spec?.pronounce);
      const words = parsed.tokens.map((tok, i) => ({
        word: tok.display,
        start: Number((i * 0.35).toFixed(2)),
        end: Number(((i + 1) * 0.35).toFixed(2)),
      }));
      timings[sc.id] = { durationSec: Number((Math.max(1, words.length) * 0.35).toFixed(2)), words };
    }

    const wavKey = await ctx.store.writeBinaryArtifact(
      ctx.jobId,
      node.id,
      ctx.cacheKey,
      'mock-voice.wav',
      Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'binary'),
      'audio/wav',
    );

    return {
      data: {
        provider: 'mock',
        mode: node.config.mode,
        voiceId: node.config.voiceId ?? 'mock-voice',
        timings,
        sceneCount: scenes.length,
      },
      artifacts: [
        { name: 'mock-voice.wav', key: wavKey, contentType: 'audio/wav', bytes: 16 },
      ],
    };
  },
};

const voiceElevenLabsExecutor: NodeExecutor<Extract<StudioNode, { kind: 'voice' }>> = {
  async execute(node, upstream, ctx) {
    if (ctx.delegates?.runElevenLabs) {
      const res = await ctx.delegates.runElevenLabs({
        node,
        upstream,
        job: ctx.job,
        store: ctx.store,
        cacheKey: ctx.cacheKey,
      });
      return { data: res.data, artifacts: res.artifacts };
    }
    // Preserve real ElevenLabs per-scene audio from Phase 1 plan.r*.json instead of overwriting with a 16-byte mock wav!
    const phase1 = await readLatestPhase1Plan(ctx.store, ctx.jobId);
    const firstAudioScene = phase1?.plan.scenes.find((s) => s.audio?.src);
    if (phase1 && firstAudioScene?.audio?.src) {
      const audioUrl = await refreshS3Url(ctx.store, firstAudioScene.audio.src);
      const m = firstAudioScene.audio.src.match(/explainer\/[^?]+/);
      const key = m ? decodeURIComponent(m[0]) : firstAudioScene.audio.src;
      return {
        data: {
          fromPhase1Plan: true,
          provider: 'elevenlabs',
          mode: node.config.mode,
          voiceId: node.config.voiceId ?? 'young-jamal',
          voiceName: node.config.voiceName ?? 'Young Jamal',
          sceneCount: phase1.plan.scenes.filter((s) => s.audio?.src).length,
          audioUrl,
        },
        artifacts: [{ name: 'voice-preview.mp3', key, contentType: 'audio/mpeg', url: audioUrl }],
      };
    }
    return voiceMockExecutor.execute(node, upstream, ctx);
  },
};

const voiceSelfExecutor: NodeExecutor<Extract<StudioNode, { kind: 'voice' }>> = {
  async execute(_node, upstream, ctx) {
    const sb = findUpstreamByKind(upstream, 'storyboard');
    const spec = sb?.data?.spec as VideoSpec | undefined;
    const narrated = (spec?.scenes ?? [])
      .filter((x) => typeof x.narration === 'string' && x.narration.trim())
      .map((x) => {
        const p = parseNarration(x.narration!, spec?.pronounce);
        return {
          id: x.id,
          name: sceneName(x),
          text: p.displayText,
          spoken: p.spokenText,
          words: p.tokens.length,
          estSeconds: Math.round(p.tokens.length / 2.6),
        };
      });

    const request = {
      callbackId: ctx.callbackId ?? `pending-callback:${ctx.jobId}:${Date.now().toString(36)}`,
      attempt: 0,
      scenes: narrated,
      problems: {},
      requestedAt: new Date().toISOString(),
    };
    const narrationRequestKey = await ctx.store.writeJobJson(ctx.jobId, 'narration-request.json', request);
    return {
      status: 'awaiting-input',
      data: {
        awaitingInput: true,
        narrationRequestKey,
        callbackId: request.callbackId,
        scenes: narrated,
      },
    };
  },
};

const MUSIC_VOLUME_BY_LEVEL: Record<'soft' | 'medium' | 'loud', number> = {
  soft: 0.1,
  medium: 0.18,
  loud: 0.28,
};

function synthesizeUltraPrompt(args: {
  toolTarget: 'nano-banana-3' | 'omni-veo' | 'lyria-3';
  topic: string;
  script: string;
  aspectRatio: '9:16' | '16:9';
  theme: string;
  userHint?: string;
}): string {
  const { toolTarget, topic, script, aspectRatio, theme, userHint } = args;
  const excerpt = script.replace(/\{[^}]*\}/g, '').replace(/\s+/g, ' ').trim().slice(0, 220);
  const hint = userHint?.trim() ? ` Additional direction: ${userHint.trim()}.` : '';
  const isSecurity = /\b(security|breach|hijack|attack|pqc|quantum|crypt|zero[- ]trust|malware|threat|token|secret)\b/i.test(
    `${topic} ${excerpt}`,
  );

  if (toolTarget === 'nano-banana-3') {
    const orient = aspectRatio === '9:16' ? 'vertical 9:16 portrait' : 'widescreen 16:9 landscape';
    return `Create a high-contrast ${orient} background plate and stylized technical texture for an explainer on "${topic}" (theme: ${theme}). Deep obsidian dark surface with subtle ${isSecurity ? 'coral-red and cyan' : 'warm amber and sky-cyan'} rim lighting, generous clean negative space in the center and lower third for Remotion typography and vector diagrams.${hint} Strictly no embedded text, no letters, no logos, and no watermarks.`;
  }

  if (toolTarget === 'omni-veo') {
    const orient = aspectRatio === '9:16' ? 'vertical 9:16' : 'widescreen 16:9';
    return `6-second SILENT cinematic ${orient} B-roll shot visually representing "${topic}". Subject: sleek macro view of ${isSecurity ? 'dark glowing fiber-optic security conduits, subtle lattice circuits, and encrypted data nodes' : 'luminous dark glass architectural circuits and subtle flowing light particles'} with clean negative space in the center for overlay diagrams. Mood: moody studio lighting, ultra-smooth slow push-in camera motion, seamless ambient visual motion.${hint} SILENT visual-only B-roll: strictly NO speech, NO voiceover, NO narration, NO dialogue, NO talking, and NO sound effects. No text overlays, no UI captions, no watermarks.`;
  }

  const mood = isSecurity
    ? 'tense cyber-synth underscore, 94-102 BPM, deep sub-bass pulse, muted arpeggiated analog synth, subtle metallic percussion'
    : 'sleek minimal ambient electronic bed, 86-94 BPM, warm felt synth pads, soft plucked Rhodes/arpeggio, gentle rhythmic pulse';
  return `30-second instrumental background soundtrack for a technical explainer on "${topic}". Style: ${mood}. Emotional arc: curious opening that builds steady forward momentum without overpowering speech.${hint} Instrumental only, no vocals, no abrupt drops, clean mix bed for voiceover.`;
}

async function resolvePrompt(
  ctx: NodeExecutionContext,
  args: Parameters<typeof synthesizeUltraPrompt>[0],
): Promise<string> {
  if (ctx.delegates?.generatePrompt) {
    try {
      const llmPrompt = (await ctx.delegates.generatePrompt(args)).trim();
      if (llmPrompt) return llmPrompt;
    } catch {
      // Fall back to deterministic template if LLM is unavailable offline.
    }
  }
  return synthesizeUltraPrompt(args);
}

/** Default to full-opacity cutaway beats for all visual assets; backdrop is strictly opt-in. */
const defaultVisualBlendMode = (_provider: string, configured?: 'backdrop' | 'cutaway'): 'backdrop' | 'cutaway' =>
  configured ?? 'cutaway';

type BrollPlacement = 'title-hero' | 'opening-hook' | 'cutaway-beats' | 'scene-slots';

function buildBrollCutaways(
  plan: RenderPlan,
  cutawayAssets: Array<{
    id: string;
    src: string;
    type: 'image' | 'video';
    brollPlacement: BrollPlacement;
    sceneSlots?: number[];
  }>,
): BrollCutaway[] {
  if (cutawayAssets.length === 0 || plan.scenes.length === 0) return [];
  const fps = plan.fps || 30;
  const contentEnd = Math.max(0, plan.totalFrames - (plan.endFrames ?? 0));
  if (contentEnd < fps) return [];

  // Compute global start frame for each scene
  const sceneStarts: number[] = [];
  let cursor = 0;
  for (const sc of plan.scenes) {
    sceneStarts.push(cursor);
    cursor += sc.durationInFrames;
  }

  const cutaways: BrollCutaway[] = [];
  const clampWindow = (start: number, dur: number): { startFrame: number; durationInFrames: number } | null => {
    const s = Math.max(0, Math.round(start));
    const maxDur = contentEnd - s;
    if (maxDur < Math.round(fps * 1.2)) return null;
    return { startFrame: s, durationInFrames: Math.min(Math.round(dur), maxDur) };
  };

  // Group assets by placement so multiple assets in cutaway-beats alternate cleanly across beats
  const beatAssets = cutawayAssets.filter((a) => a.brollPlacement === 'cutaway-beats');
  const otherAssets = cutawayAssets.filter((a) => a.brollPlacement === 'opening-hook' || a.brollPlacement === 'scene-slots');

  if (beatAssets.length > 0) {
    // Prefer video assets first for opening hook, then alternate with any secondary image/video asset
    const ordered = [...beatAssets].sort((a, b) => (a.type === b.type ? 0 : a.type === 'video' ? -1 : 1));
    const beats: Array<{ sceneIdx: number; durSec: number; startFrom: number }> = [
      { sceneIdx: 0, durSec: 3.7, startFrom: 0 },
    ];
    if (plan.scenes.length >= 3) {
      beats.push({ sceneIdx: Math.floor(plan.scenes.length / 2), durSec: 3.5, startFrom: 30 });
    }
    if (plan.scenes.length >= 6) {
      const lateIdx = Math.min(plan.scenes.length - 1, Math.floor(plan.scenes.length * 0.75));
      if (lateIdx !== beats[beats.length - 1].sceneIdx) {
        beats.push({ sceneIdx: lateIdx, durSec: 3.2, startFrom: 60 });
      }
    }
    beats.forEach((b, idx) => {
      const asset = ordered[idx % ordered.length];
      const sc = plan.scenes[b.sceneIdx];
      const win = clampWindow(sceneStarts[b.sceneIdx], Math.min(Math.round(b.durSec * fps), sc.durationInFrames));
      if (!win) return;
      cutaways.push({
        id: `${asset.id}-beat-${idx + 1}`,
        src: asset.src,
        type: asset.type,
        startFrame: win.startFrame,
        durationInFrames: win.durationInFrames,
        ...(asset.type === 'video' ? { startFrom: b.startFrom } : {}),
        fadeFrames: 9,
      });
    });
  }

  for (const asset of otherAssets) {
    if (asset.brollPlacement === 'opening-hook') {
      const firstDur = Math.min(Math.round(4.0 * fps), plan.scenes[0].durationInFrames);
      const win = clampWindow(0, firstDur);
      if (win) {
        cutaways.push({
          id: `${asset.id}-hook`,
          src: asset.src,
          type: asset.type,
          startFrame: win.startFrame,
          durationInFrames: win.durationInFrames,
          ...(asset.type === 'video' ? { startFrom: 0 } : {}),
          fadeFrames: 9,
        });
      }
    } else if (asset.brollPlacement === 'scene-slots') {
      const slots = (asset.sceneSlots && asset.sceneSlots.length > 0 ? asset.sceneSlots : [1])
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= plan.scenes.length);
      slots.forEach((slotNum, idx) => {
        const scIdx = slotNum - 1;
        const sc = plan.scenes[scIdx];
        const win = clampWindow(sceneStarts[scIdx], Math.min(Math.round(3.5 * fps), sc.durationInFrames));
        if (!win) return;
        cutaways.push({
          id: `${asset.id}-slot-${slotNum}`,
          src: asset.src,
          type: asset.type,
          startFrame: win.startFrame,
          durationInFrames: win.durationInFrames,
          ...(asset.type === 'video' ? { startFrom: (idx % 3) * 30 } : {}),
          fadeFrames: 9,
        });
      });
    }
  }

  // Sort chronologically and drop any overlapping windows
  cutaways.sort((a, b) => a.startFrame - b.startFrame);
  const nonOverlapping: BrollCutaway[] = [];
  for (const c of cutaways) {
    const prev = nonOverlapping[nonOverlapping.length - 1];
    if (!prev || c.startFrame >= prev.startFrame + prev.durationInFrames) {
      nonOverlapping.push(c);
    }
  }
  return nonOverlapping;
}

const visualPassThroughExecutor: NodeExecutor<Extract<StudioNode, { kind: 'visual' }>> = {
  async execute(node, _upstream, ctx) {
    const blendMode = defaultVisualBlendMode(node.provider, node.config.blendMode);
    const brollPlacement: BrollPlacement = node.config.brollPlacement ?? 'title-hero';
    if (node.config.uploadedAssetKey) {
      const url = await ctx.store.getSignedArtifactUrl(node.config.uploadedAssetKey);
      const name = node.config.uploadedFilename ?? node.config.uploadedAssetKey.split('/').pop() ?? 'visual-asset';
      const contentType = node.config.uploadedContentType ?? (name.endsWith('.mp4') ? 'video/mp4' : 'image/png');
      return {
        status: 'done',
        data: {
          provider: node.provider,
          mode: node.config.mode,
          blendMode,
          brollPlacement,
          sceneSlots: node.config.sceneSlots,
          theme: node.config.theme,
          resolution: node.config.resolution,
          uploadedAssetKey: node.config.uploadedAssetKey,
          previewUrl: url,
          generatedPrompt: node.config.generatedPrompt ?? node.config.promptOverride ?? null,
          assets: [{ key: node.config.uploadedAssetKey, name, contentType, url, blendMode, brollPlacement }],
        },
        artifacts: [{ name, key: node.config.uploadedAssetKey, contentType, url }],
      };
    }
    return {
      data: {
        provider: node.provider,
        mode: node.config.mode,
        blendMode,
        theme: node.config.theme,
        resolution: node.config.resolution,
        assets: [],
      },
    };
  },
};

/** Ultra Bridge adapter for Nano Banana 3: synthesizes copy-ready prompt & pauses until asset is dropped. */
const visualNanoBanana3Executor: NodeExecutor<Extract<StudioNode, { kind: 'visual' }>> = {
  async execute(node, upstream, ctx) {
    if (node.config.uploadedAssetKey) {
      return visualPassThroughExecutor.execute(node, upstream, ctx);
    }
    const src = findUpstreamByKind(upstream, 'source');
    const scr = findUpstreamByKind(upstream, 'script');
    const sb = findUpstreamByKind(upstream, 'storyboard');
    const aspectRatio = (sb?.data?.format === '16:9' ? '16:9' : ctx.job?.format ?? '9:16') as '9:16' | '16:9';
    const generatedPrompt = await resolvePrompt(ctx, {
      toolTarget: 'nano-banana-3',
      topic: String(src?.data?.topic ?? ctx.job?.topic ?? 'Technical Explainer'),
      script: String(scr?.data?.script ?? ctx.job?.script ?? ''),
      aspectRatio,
      theme: String(node.config.theme === 'auto' ? sb?.data?.theme ?? 'chalkboard' : node.config.theme),
      userHint: node.config.promptOverride,
    });
    return {
      status: 'awaiting-input',
      data: {
        provider: 'nano-banana-3',
        model: node.model,
        toolTarget: 'nano-banana-3',
        aspectRatio,
        generatedPrompt,
        awaitingUpload: true,
        acceptedMimeTypes: ['image/png', 'image/jpeg', 'image/webp'],
      },
    };
  },
};

/** Ultra Bridge adapter for Omni / Veo 4K B-Roll: synthesizes copy-ready prompt & pauses until clip is dropped. */
const visualOmniVeoExecutor: NodeExecutor<Extract<StudioNode, { kind: 'visual' }>> = {
  async execute(node, upstream, ctx) {
    if (node.config.uploadedAssetKey) {
      return visualPassThroughExecutor.execute(node, upstream, ctx);
    }
    const src = findUpstreamByKind(upstream, 'source');
    const scr = findUpstreamByKind(upstream, 'script');
    const sb = findUpstreamByKind(upstream, 'storyboard');
    const aspectRatio = (sb?.data?.format === '16:9' ? '16:9' : ctx.job?.format ?? '9:16') as '9:16' | '16:9';
    const generatedPrompt = await resolvePrompt(ctx, {
      toolTarget: 'omni-veo',
      topic: String(src?.data?.topic ?? ctx.job?.topic ?? 'Technical Explainer'),
      script: String(scr?.data?.script ?? ctx.job?.script ?? ''),
      aspectRatio,
      theme: String(node.config.theme === 'auto' ? sb?.data?.theme ?? 'chalkboard' : node.config.theme),
      userHint: node.config.promptOverride,
    });
    return {
      status: 'awaiting-input',
      data: {
        provider: 'omni-veo',
        model: node.model,
        toolTarget: 'omni-veo',
        aspectRatio,
        generatedPrompt,
        awaitingUpload: true,
        acceptedMimeTypes: ['video/mp4', 'video/webm'],
      },
    };
  },
};

const musicPassThroughExecutor: NodeExecutor<Extract<StudioNode, { kind: 'music' }>> = {
  async execute(node, _upstream, ctx) {
    const assetKey = node.config.uploadedAssetKey ?? node.config.musicKey;
    if (assetKey) {
      const url = await ctx.store.getSignedArtifactUrl(assetKey);
      const name = node.config.uploadedFilename ?? assetKey.split('/').pop() ?? 'background-music.wav';
      const contentType = node.config.uploadedContentType ?? (name.endsWith('.mp3') ? 'audio/mpeg' : 'audio/wav');
      return {
        status: 'done',
        data: {
          provider: node.provider,
          enabled: true,
          level: node.config.level,
          musicKey: assetKey,
          uploadedAssetKey: assetKey,
          previewUrl: url,
          volume: MUSIC_VOLUME_BY_LEVEL[node.config.level] ?? 0.12,
          generatedPrompt: node.config.generatedPrompt ?? node.config.prompt ?? null,
        },
        artifacts: [{ name, key: assetKey, contentType, url }],
      };
    }
    return {
      data: {
        provider: node.provider,
        enabled: node.config.enabled,
        level: node.config.level,
        musicKey: null,
        volume: MUSIC_VOLUME_BY_LEVEL[node.config.level] ?? 0.12,
      },
    };
  },
};

/** Ultra Bridge adapter for Lyria 3 Music: synthesizes 30s instrumental prompt & pauses until track is dropped. */
const musicLyria3Executor: NodeExecutor<Extract<StudioNode, { kind: 'music' }>> = {
  async execute(node, upstream, ctx) {
    if (node.config.uploadedAssetKey || node.config.musicKey) {
      return musicPassThroughExecutor.execute(node, upstream, ctx);
    }
    const src = findUpstreamByKind(upstream, 'source');
    const scr = findUpstreamByKind(upstream, 'script');
    const sb = findUpstreamByKind(upstream, 'storyboard');
    const aspectRatio = (sb?.data?.format === '16:9' ? '16:9' : ctx.job?.format ?? '9:16') as '9:16' | '16:9';
    const generatedPrompt = await resolvePrompt(ctx, {
      toolTarget: 'lyria-3',
      topic: String(src?.data?.topic ?? ctx.job?.topic ?? 'Technical Explainer'),
      script: String(scr?.data?.script ?? ctx.job?.script ?? ''),
      aspectRatio,
      theme: String(sb?.data?.theme ?? 'chalkboard'),
      userHint: node.config.prompt,
    });
    return {
      status: 'awaiting-input',
      data: {
        provider: 'lyria-3',
        model: node.model,
        toolTarget: 'lyria-3',
        aspectRatio,
        enabled: true,
        level: node.config.level,
        generatedPrompt,
        awaitingUpload: true,
        acceptedMimeTypes: ['audio/wav', 'audio/mpeg', 'audio/mp4'],
      },
    };
  },
};

const renderExecutor: NodeExecutor<Extract<StudioNode, { kind: 'render' }>> = {
  async execute(node, upstream, ctx) {
    const sb = findUpstreamByKind(upstream, 'storyboard');
    const voice = findUpstreamByKind(upstream, 'voice');
    const visualNodes = Object.values(upstream).filter((u) => u.kind === 'visual');
    const music = findUpstreamByKind(upstream, 'music');

    // Collect any uploaded music track from upstream music node
    const musicKey =
      (typeof music?.data?.uploadedAssetKey === 'string' && music.data.uploadedAssetKey) ||
      (typeof music?.data?.musicKey === 'string' && music.data.musicKey) ||
      music?.artifacts?.find((a) => a.contentType.startsWith('audio/') || a.contentType === 'video/mp4')?.key;
    const musicUrl = musicKey ? await ctx.store.getSignedArtifactUrl(musicKey) : undefined;
    const musicVolume =
      typeof music?.data?.volume === 'number'
        ? music.data.volume
        : MUSIC_VOLUME_BY_LEVEL[(music?.data?.level as 'soft' | 'medium' | 'loud') ?? 'soft'] ?? 0.12;

    // Collect any uploaded visual assets (.png / .jpg / .mp4) from upstream visual node(s).
    // By default (blendMode === 'cutaway'), assets render as 100% opaque B-roll cutaways on timed beats
    // while keeping native Remotion theme backgrounds 100% clean across all board scenes & the eCA outro.
    // Global `backdrop` is strictly opt-in (only when user explicitly chooses blendMode === 'backdrop').
    const injectedVisuals: Array<{
      id: string;
      key: string;
      type: 'image' | 'video';
      width: number;
      height: number;
      src: string;
      blendMode: 'backdrop' | 'cutaway';
      brollPlacement: BrollPlacement;
      sceneSlots?: number[];
    }> = [];
    let backdropPlate: { src: string; type: 'image' | 'video'; opacity: number; blur: number } | undefined;

    for (const v of visualNodes) {
      const blendMode = defaultVisualBlendMode(v.provider, v.data?.blendMode as 'backdrop' | 'cutaway' | undefined);
      const brollPlacement = (v.data?.brollPlacement as BrollPlacement | undefined) ?? 'title-hero';
      const sceneSlots = Array.isArray(v.data?.sceneSlots)
        ? (v.data.sceneSlots as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n >= 1)
        : undefined;
      const arts = v.artifacts ?? [];
      for (let i = 0; i < arts.length; i++) {
        const a = arts[i];
        if (!a.contentType.startsWith('image/') && !a.contentType.startsWith('video/')) continue;
        const srcUrl = a.url ?? (await ctx.store.getSignedArtifactUrl(a.key));
        const isVert = node.config.format === '9:16';
        const isVideo = a.contentType.startsWith('video/');
        const assetEntry = {
          id: `${v.nodeId}-${i + 1}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 32),
          key: a.key,
          type: (isVideo ? 'video' : 'image') as 'image' | 'video',
          width: isVert ? 1080 : 1920,
          height: isVert ? 1920 : 1080,
          src: srcUrl,
          blendMode,
          brollPlacement,
          sceneSlots,
        };
        injectedVisuals.push(assetEntry);
        if (blendMode === 'backdrop' && !backdropPlate) {
          backdropPlate = { src: srcUrl, type: isVideo ? 'video' : 'image', opacity: isVideo ? 0.34 : 0.28, blur: isVideo ? 2 : 6 };
        }
      }
    }
    const cutawayAssets = injectedVisuals.filter((iv) => iv.blendMode === 'cutaway');
    const titleHeroAssets = cutawayAssets
      .filter((iv) => iv.brollPlacement === 'title-hero')
      .sort((a, b) => (a.type === b.type ? 0 : a.type === 'video' ? -1 : 1));
    const titleMedia = titleHeroAssets[0]
      ? { src: titleHeroAssets[0].src, type: titleHeroAssets[0].type }
      : undefined;
    const overlayCutawayAssets = cutawayAssets.filter((iv) => iv.brollPlacement !== 'title-hero');

    const rawSpec = sb?.data?.spec;
    let plan: RenderPlan | null = null;
    let compileIssues: Array<{ code: string; message: string }> = [];

    // If this job already has a timed, voiced `plan.r*.json` in S3 (Phase 1 finished video),
    // preserve its exact Young Jamal audio + word timings + animated boards, and layer on
    // the Node Studio's uploaded B-roll cutaways / opt-in backdrop / music / caption overrides!
    const phase1 = !rawSpec || sb?.data?.fromPhase1Plan || sb?.data?.isMockSpec
      ? await readLatestPhase1Plan(ctx.store, ctx.jobId)
      : null;
    const existingPlan = phase1?.plan ?? null;
    if (existingPlan && Array.isArray(existingPlan.scenes) && existingPlan.scenes.length > 0) {
      // Refresh presigned URLs for every S3-backed scene audio so Remotion Lambda never hits expired signatures
      const scenes = await Promise.all(
        existingPlan.scenes.map(async (sc) => {
          if (!sc.audio?.src) return sc;
          return { ...sc, audio: { ...sc.audio, src: await refreshS3Url(ctx.store, sc.audio.src) } };
        }),
      );
      const brollCutaways = buildBrollCutaways(existingPlan, overlayCutawayAssets);
      plan = {
        ...existingPlan,
        scenes,
        ...(node.config.captions !== 'auto' ? { captions: node.config.captions } : {}),
        ...(musicUrl ? { music: { src: musicUrl, volume: musicVolume } } : existingPlan.music ? { music: existingPlan.music } : {}),
        ...(backdropPlate ? { backdrop: backdropPlate } : {}),
        ...(titleMedia ? { titleMedia } : {}),
        ...(brollCutaways.length > 0 ? { brollCutaways } : {}),
      };
    } else if (rawSpec) {
      const existingAssets = Array.isArray((rawSpec as any).assets) ? (rawSpec as any).assets : [];
      const mergedAssets = [
        ...existingAssets,
        ...injectedVisuals
          .filter((iv) => !existingAssets.some((ea: any) => ea.id === iv.id))
          .map(({ blendMode: _bm, brollPlacement: _bp, sceneSlots: _ss, ...asset }) => asset),
      ];
      // Cutaway clips only attach to `numbers` scenes missing a backdrop asset — never to `board` scenes!
      const rawScenes = Array.isArray((rawSpec as any).scenes) ? (rawSpec as any).scenes : [];
      const scenes = cutawayAssets.length
        ? rawScenes.map((sc: any) =>
            sc.kind === 'numbers' && !sc.asset ? { ...sc, asset: cutawayAssets[0].id } : sc,
          )
        : rawScenes;
      const parsedSpec = VideoSpec.parse({
        ...(rawSpec as Record<string, unknown>),
        format: node.config.format,
        ...(node.config.captions !== 'auto' ? { captions: node.config.captions } : {}),
        ...(musicUrl ? { music: { src: musicUrl, volume: musicVolume } } : {}),
        ...(backdropPlate ? { backdrop: backdropPlate } : {}),
        assets: mergedAssets,
        scenes,
      });
      const compiled = compile(parsedSpec);
      const brollCutaways = buildBrollCutaways(compiled.plan, overlayCutawayAssets);
      plan = {
        ...compiled.plan,
        ...(titleMedia ? { titleMedia } : {}),
        ...(brollCutaways.length > 0 ? { brollCutaways } : {}),
      };
      compileIssues = compiled.issues.map((i) => ({ code: i.code, message: i.message }));
    }

    // Apply Brand Kit (defaults to built-in `educloud-academy` / eCA so existing jobs remain 100% unchanged)
    const requestedBrandKitId = node.config.brandKitId || DEFAULT_BRAND_KIT_ID;
    let appliedBrandKitId = requestedBrandKitId;
    if (plan) {
      if (ctx.brandKitStore) {
        const resolved = (await ctx.brandKitStore.get(requestedBrandKitId)) ?? { ...DEFAULT_BRAND_KIT, builtIn: true };
        appliedBrandKitId = resolved.id;
        const nextBrandKit = brandKitToPlanBrandKit(resolved, resolved.logoUrl);
        const endFrames = plan.endFrames ?? 75;
        const addedEnd = plan.endFrames ? 0 : endFrames;
        plan = {
          ...plan,
          brandKit: nextBrandKit,
          endFrames,
          totalFrames: plan.totalFrames + addedEnd,
        };
      } else if (!plan.brandKit && requestedBrandKitId === DEFAULT_BRAND_KIT_ID) {
        plan = { ...plan, brandKit: brandKitToPlanBrandKit(DEFAULT_BRAND_KIT) };
      }
    }

    if (node.provider === 'remotion-lambda' && plan && ctx.delegates?.runRemotionRender) {
      const res = await ctx.delegates.runRemotionRender({
        node,
        plan,
        job: ctx.job,
        store: ctx.store,
        cacheKey: ctx.cacheKey,
      });
      return { data: res.data, artifacts: res.artifacts };
    }

    const artifacts: NodeArtifactRef[] = [];
    if (plan) {
      const planBuf = Buffer.from(JSON.stringify(plan, null, 2), 'utf8');
      const planKey = await ctx.store.writeBinaryArtifact(
        ctx.jobId,
        node.id,
        ctx.cacheKey,
        'plan.json',
        planBuf,
        'application/json',
      );
      artifacts.push({ name: 'plan.json', key: planKey, contentType: 'application/json', bytes: planBuf.byteLength });
    }

    return {
      data: {
        dryRun: node.provider === 'mock' || !ctx.delegates?.runRemotionRender,
        format: node.config.format,
        fps: node.config.fps,
        captions: node.config.captions,
        codec: node.config.codec,
        brandKitId: appliedBrandKitId,
        totalFrames: plan?.totalFrames ?? 0,
        sceneCount: plan?.scenes.length ?? 0,
        compileIssues,
        injectedMusic: musicUrl ? { key: musicKey, src: musicUrl, volume: musicVolume } : null,
        injectedBackdrop: backdropPlate ?? null,
        injectedVisuals: injectedVisuals.map((v) => ({ id: v.id, key: v.key, type: v.type, blendMode: v.blendMode })),
        inputs: {
          voiceCacheKey: voice?.cacheKey ?? null,
          visualCacheKeys: visualNodes.map((v) => v.cacheKey),
          musicCacheKey: music?.cacheKey ?? null,
        },
      },
      artifacts,
    };
  },
};

export function createDefaultAdapterRegistry(): AdapterRegistry {
  return new AdapterRegistry()
    // source
    .register('source', 'creator', sourceExecutor)
    .register('source', 'bedrock-swarm', sourceExecutor)
    .register('source', 'mock', sourceExecutor)
    // script
    .register('script', 'creator', scriptExecutor)
    .register('script', 'bedrock', scriptExecutor)
    .register('script', 'mock', scriptExecutor)
    // storyboard
    .register('storyboard', 'bedrock', storyboardBedrockExecutor)
    .register('storyboard', 'mock', storyboardMockExecutor)
    // voice
    .register('voice', 'elevenlabs', voiceElevenLabsExecutor)
    .register('voice', 'self', voiceSelfExecutor)
    .register('voice', 'self-record', voiceSelfExecutor)
    .register('voice', 'mock', voiceMockExecutor)
    // visual
    .register('visual', 'mock', visualPassThroughExecutor)
    .register('visual', 'none', visualPassThroughExecutor)
    .register('visual', 'upload', visualPassThroughExecutor)
    .register('visual', 'remotion-vector', visualPassThroughExecutor)
    .register('visual', 'nano-banana-3', visualNanoBanana3Executor)
    .register('visual', 'omni-veo', visualOmniVeoExecutor)
    // music
    .register('music', 'mock', musicPassThroughExecutor)
    .register('music', 'none', musicPassThroughExecutor)
    .register('music', 'static', musicPassThroughExecutor)
    .register('music', 'upload', musicPassThroughExecutor)
    .register('music', 's3-library', musicPassThroughExecutor)
    .register('music', 'lyria-3', musicLyria3Executor)
    // render
    .register('render', 'mock', renderExecutor)
    .register('render', 'remotion-lambda', renderExecutor);
}
