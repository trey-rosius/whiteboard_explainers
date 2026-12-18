/**
 * Swappable Provider Adapter Registry (`explainer/graph/adapters.ts`).
 *
 * Maps `(kind, provider)` pairs to `NodeExecutor` implementations so any stage
 * in a StudioGraph can swap providers/models without rewriting the DAG engine.
 */
import { compile } from '../engine/compile';
import { parseNarration } from '../engine/narration';
import type { RenderPlan } from '../engine/plan';
import { sceneName, VideoSpec } from '../engine/schema';
import type { JobLike, StudioNode, StudioNodeKind } from './schema';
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
}

export interface NodeExecutionContext {
  jobId: string;
  job?: JobLike;
  store: GraphArtifactStore;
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

// ─── Built-in Adapters ──────────────────────────────────────────────────────────

const sourceExecutor: NodeExecutor<Extract<StudioNode, { kind: 'source' }>> = {
  async execute(node, _upstream, ctx) {
    const topic = node.config.topic || ctx.job?.topic || 'Untitled';
    const brief = node.config.brief ?? ctx.job?.brief;
    const script = ctx.job?.script;
    const sources = node.config.sources ?? ctx.job?.sources ?? [];
    return {
      data: {
        topic,
        brief,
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
    if (node.provider === 'bedrock' && ctx.delegates?.runScript) {
      const data = await ctx.delegates.runScript({ node, upstream, job: ctx.job });
      return { data };
    }
    const src = findUpstreamByKind(upstream, 'source');
    const verbatim =
      node.config.verbatimScript ??
      (typeof src?.data?.script === 'string' ? src.data.script : undefined) ??
      ctx.job?.script;
    const topic = String(src?.data?.topic ?? ctx.job?.topic ?? 'Architecture walkthrough');
    const scriptText = verbatim?.trim() || `${topic}. Here is how the core components fit together in production.`;
    const words = scriptText.split(/\s+/).filter(Boolean).length;
    return {
      data: {
        script: scriptText,
        verbatim: Boolean(verbatim),
        words,
        estSeconds: Math.round(words / 2.6),
        minutes: node.config.minutes,
        pronounce: node.config.pronounce ?? {},
      },
    };
  },
};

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

const visualPassThroughExecutor: NodeExecutor<Extract<StudioNode, { kind: 'visual' }>> = {
  async execute(node) {
    return {
      data: {
        provider: node.provider,
        mode: node.config.mode,
        theme: node.config.theme,
        resolution: node.config.resolution,
        assets: [],
      },
    };
  },
};

/** Phase 4 placeholder stub for Nano Banana 3 texture/asset generation. */
const visualNanoBanana3Stub: NodeExecutor<Extract<StudioNode, { kind: 'visual' }>> = {
  async execute(node) {
    return {
      data: {
        provider: 'nano-banana-3',
        model: node.model,
        stub: true,
        mode: node.config.mode,
        resolution: node.config.resolution,
        promptOverride: node.config.promptOverride ?? null,
        assets: [],
        note: 'Nano Banana 3 live adapter scheduled for Phase 4.',
      },
    };
  },
};

/** Phase 4 placeholder stub for Omni / Veo 4K B-roll generation. */
const visualOmniVeoStub: NodeExecutor<Extract<StudioNode, { kind: 'visual' }>> = {
  async execute(node) {
    return {
      data: {
        provider: 'omni-veo',
        model: node.model,
        stub: true,
        mode: node.config.mode,
        resolution: node.config.resolution,
        promptOverride: node.config.promptOverride ?? null,
        clips: [],
        note: 'Omni/Veo 4K B-roll live adapter scheduled for Phase 4.',
      },
    };
  },
};

const musicPassThroughExecutor: NodeExecutor<Extract<StudioNode, { kind: 'music' }>> = {
  async execute(node) {
    return {
      data: {
        provider: node.provider,
        enabled: node.config.enabled,
        level: node.config.level,
        musicKey: node.config.musicKey ?? null,
      },
    };
  },
};

/** Phase 4 placeholder stub for Lyria 3 background music synthesis. */
const musicLyria3Stub: NodeExecutor<Extract<StudioNode, { kind: 'music' }>> = {
  async execute(node) {
    return {
      data: {
        provider: 'lyria-3',
        model: node.model,
        stub: true,
        enabled: node.config.enabled,
        level: node.config.level,
        prompt: node.config.prompt ?? null,
        note: 'Lyria 3 live music adapter scheduled for Phase 4.',
      },
    };
  },
};

const renderExecutor: NodeExecutor<Extract<StudioNode, { kind: 'render' }>> = {
  async execute(node, upstream, ctx) {
    const sb = findUpstreamByKind(upstream, 'storyboard');
    const voice = findUpstreamByKind(upstream, 'voice');
    const visual = findUpstreamByKind(upstream, 'visual');
    const music = findUpstreamByKind(upstream, 'music');

    const rawSpec = sb?.data?.spec;
    let plan: RenderPlan | null = null;
    let compileIssues: Array<{ code: string; message: string }> = [];

    if (rawSpec) {
      const parsedSpec = VideoSpec.parse({
        ...(rawSpec as Record<string, unknown>),
        format: node.config.format,
        ...(node.config.captions !== 'auto' ? { captions: node.config.captions } : {}),
      });
      const compiled = compile(parsedSpec);
      plan = compiled.plan;
      compileIssues = compiled.issues.map((i) => ({ code: i.code, message: i.message }));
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
        totalFrames: plan?.totalFrames ?? 0,
        sceneCount: plan?.scenes.length ?? 0,
        compileIssues,
        inputs: {
          voiceCacheKey: voice?.cacheKey ?? null,
          visualCacheKey: visual?.cacheKey ?? null,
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
    .register('visual', 'nano-banana-3', visualNanoBanana3Stub)
    .register('visual', 'omni-veo', visualOmniVeoStub)
    // music
    .register('music', 'mock', musicPassThroughExecutor)
    .register('music', 'none', musicPassThroughExecutor)
    .register('music', 'static', musicPassThroughExecutor)
    .register('music', 's3-library', musicPassThroughExecutor)
    .register('music', 'lyria-3', musicLyria3Stub)
    // render
    .register('render', 'mock', renderExecutor)
    .register('render', 'remotion-lambda', renderExecutor);
}
