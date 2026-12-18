/**
 * Automated tests for Phase 2 DAG Executor, Content-Addressed Artifact Store,
 * and Swappable Provider Adapter Registry (`explainer/test/studio-graph-executor.ts`).
 */
import assert from 'node:assert/strict';
import { createDefaultAdapterRegistry, type NodeExecutor } from '../graph/adapters';
import { executeGraph, type NodeStatusEvent } from '../graph/executor';
import { InMemoryBrandKitStore, DEFAULT_BRAND_KIT_ID } from '../graph/brand-kit';
import { defaultGraphForJob, StudioGraphSchema, type StudioGraph } from '../graph/schema';
import { InMemoryGraphArtifactStore } from '../graph/store';

const pass = (msg: string) => console.log(`✔ ${msg}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function buildMockGraph(jobId: string): StudioGraph {
  const base = defaultGraphForJob({
    jobId,
    topic: 'CertMem: Certain-Answer Agent Memory',
    brief: 'Deterministic conflict resolution in LLM memory layers.',
    script: 'Most memory layers guess when facts conflict. CertMem computes certain answers.',
    minutes: 1,
    format: '9:16',
    theme: 'graph',
    captions: 'karaoke',
    voiceId: '6OzrBCQf8cjERkYgzSg8',
    voiceName: 'Young Jamal',
  });
  return {
    ...base,
    nodes: base.nodes.map((n) => ({ ...n, provider: 'mock' })),
  };
}

// ─── Test 1: Parallel layer execution (voice, visual, music run concurrently) ───
{
  const store = new InMemoryGraphArtifactStore();
  const baseRegistry = createDefaultAdapterRegistry();
  const registry = createDefaultAdapterRegistry();
  const executedOrder: string[] = [];
  let active = 0;
  let maxConcurrent = 0;

  for (const kind of ['source', 'script', 'storyboard', 'voice', 'visual', 'music', 'render'] as const) {
    const inner = baseRegistry.resolve(kind, 'mock');
    const wrapped: NodeExecutor = {
      async execute(node, upstream, ctx) {
        executedOrder.push(node.id);
        active++;
        maxConcurrent = Math.max(maxConcurrent, active);
        if (kind === 'voice' || kind === 'visual' || kind === 'music') await sleep(25);
        try {
          return await inner.execute(node, upstream, ctx);
        } finally {
          active--;
        }
      },
    };
    registry.register(kind, 'mock', wrapped as any);
  }

  const events: NodeStatusEvent[] = [];
  const graph = buildMockGraph('ex-exec-1');
  const res1 = await executeGraph(graph, {
    mode: 'full',
    store,
    registry,
    onEvent: (ev) => { events.push(ev); },
  });

  assert.equal(res1.status, 'done');
  assert.equal(res1.executedNodeIds.length, 7);
  assert.equal(res1.cachedNodeIds.length, 0);
  assert.ok(maxConcurrent >= 3, `Expected voice/visual/music to run in parallel (maxConcurrent=${maxConcurrent})`);
  assert.ok(events.some((e) => e.nodeId === 'render' && e.status === 'done'));
  assert.ok(res1.outputs.render.artifacts.some((a) => a.name === 'plan.json'));
  assert.ok((await store.readGraph('ex-exec-1'))?.nodes.every((n) => n.status === 'done'));
  pass(`Full 7-node DAG ran voice/visual/music in parallel (maxConcurrent=${maxConcurrent}) and persisted artifacts`);

  // ─── Test 2: Re-running unchanged graph hits cache on all 7 nodes (0 executions) ───
  executedOrder.length = 0;
  const res2 = await executeGraph(res1.graph, {
    mode: 'full',
    store,
    registry,
  });

  assert.equal(res2.status, 'done');
  assert.equal(executedOrder.length, 0, 'Expected 0 adapter executions on full cache hit');
  assert.equal(res2.executedNodeIds.length, 0);
  assert.equal(res2.cachedNodeIds.length, 7);
  assert.ok(res2.graph.nodes.every((n) => n.status === 'cached'));
  pass('Re-running unchanged graph hit cache on all 7 nodes (0 adapter executions)');

  // ─── Test 3: Mutating music.config + runFromNode('music') re-runs ONLY music & render ───
  const prevKeys = Object.fromEntries(res2.graph.nodes.map((n) => [n.id, n.cacheKey]));
  const updatedGraph: StudioGraph = {
    ...res2.graph,
    nodes: res2.graph.nodes.map((n) =>
      n.id === 'music' && n.kind === 'music'
        ? { ...n, config: { ...n.config, enabled: true, level: 'loud' as const } }
        : n,
    ),
  };

  executedOrder.length = 0;
  const res3 = await executeGraph(updatedGraph, {
    mode: 'from-node',
    targetNodeId: 'music',
    store,
    registry,
  });

  assert.equal(res3.status, 'done');
  assert.deepEqual(res3.executedNodeIds, ['music', 'render']);
  assert.deepEqual(executedOrder, ['music', 'render']);
  assert.equal(res3.cachedNodeIds.length, 0);

  // Untouched upstream/sibling nodes retain their exact prior cache keys & cached status
  for (const untouched of ['source', 'script', 'storyboard', 'voice', 'visual']) {
    const node = res3.graph.nodes.find((n) => n.id === untouched)!;
    assert.equal(node.cacheKey, prevKeys[untouched], `${untouched} cacheKey should be unchanged`);
    assert.equal(node.status, 'cached', `${untouched} status should remain cached`);
  }
  assert.notEqual(res3.graph.nodes.find((n) => n.id === 'music')?.cacheKey, prevKeys.music);
  assert.notEqual(res3.graph.nodes.find((n) => n.id === 'render')?.cacheKey, prevKeys.render);
  pass('Changing music.config + runFromNode("music") re-executed ONLY music and render');
}

// ─── Test 4: voice.provider = 'self' pauses cleanly in awaiting-input ───
{
  const store = new InMemoryGraphArtifactStore();
  const base = buildMockGraph('ex-self-pause');
  const selfGraph: StudioGraph = {
    ...base,
    nodes: base.nodes.map((n) =>
      n.id === 'voice' && n.kind === 'voice'
        ? { ...n, provider: 'self', model: 'browser-mic', config: { ...n.config, mode: 'self' as const } }
        : n,
    ),
  };

  const res = await executeGraph(selfGraph, {
    mode: 'full',
    store,
    callbackId: 'cb-test-13day-token',
  });

  assert.equal(res.status, 'awaiting-input');
  assert.deepEqual(res.pausedNodeIds, ['voice']);
  assert.equal(res.graph.nodes.find((n) => n.id === 'voice')?.status, 'awaiting-input');
  // Sibling parallel nodes (visual, music) still succeeded; downstream render stays idle (not failed)
  assert.equal(res.graph.nodes.find((n) => n.id === 'visual')?.status, 'done');
  assert.equal(res.graph.nodes.find((n) => n.id === 'music')?.status, 'done');
  assert.equal(res.graph.nodes.find((n) => n.id === 'render')?.status, 'idle');

  const req = await store.readJobJson<{ callbackId: string; scenes: unknown[] }>('ex-self-pause', 'narration-request.json');
  assert.ok(req, 'narration-request.json should be written for self-recording');
  assert.equal(req.callbackId, 'cb-test-13day-token');
  assert.ok(req.scenes.length >= 1);
  pass('voice.provider = "self" pauses cleanly in awaiting-input and writes narration-request.json without failing render');
}

// ─── Test 5: mode="node" fails cleanly when upstream dependency is uncached ───
{
  const store = new InMemoryGraphArtifactStore();
  const graph = buildMockGraph('ex-missing-up');
  await assert.rejects(
    () => executeGraph(graph, { mode: 'node', targetNodeId: 'render', store }),
    /upstream dependency .* has no cached output yet/i,
  );
  pass('mode="node" fails cleanly with clear error when upstream output is missing');
}

// ─── Test 6: Phase 4 Ultra Bridge lifecycle (prompt -> awaiting-input -> attach -> render) ───
{
  const store = new InMemoryGraphArtifactStore();
  const base = buildMockGraph('ex-ultra-bridge');
  const ultraGraph: StudioGraph = {
    ...base,
    nodes: base.nodes.map((n) => {
      if (n.id === 'visual' && n.kind === 'visual') {
        return { ...n, provider: 'nano-banana-3', model: 'nano-banana-3', config: { ...n.config, mode: 'textures' as const } };
      }
      if (n.id === 'music' && n.kind === 'music') {
        return { ...n, provider: 'lyria-3', model: 'lyria-3', config: { ...n.config, enabled: true, level: 'medium' as const } };
      }
      return n;
    }),
  };

  // Step A: Run full graph -> nano-banana-3 & lyria-3 synthesize prompts and pause in awaiting-input
  const runA = await executeGraph(ultraGraph, { mode: 'full', store });
  assert.equal(runA.status, 'awaiting-input');
  assert.deepEqual([...runA.pausedNodeIds].sort(), ['music', 'visual']);
  assert.equal(runA.graph.nodes.find((n) => n.id === 'voice')?.status, 'done');
  assert.equal(runA.graph.nodes.find((n) => n.id === 'render')?.status, 'idle');

  const visualPrompt = String(runA.outputs.visual.data.generatedPrompt ?? '');
  const musicPrompt = String(runA.outputs.music.data.generatedPrompt ?? '');
  assert.match(visualPrompt, /9:16/i);
  assert.match(visualPrompt, /no embedded text/i);
  assert.match(musicPrompt, /instrumental only/i);
  assert.equal(runA.outputs.visual.data.awaitingUpload, true);
  assert.equal(runA.outputs.music.data.awaitingUpload, true);

  // Step B: Simulate user dropping generated Ultra assets onto visual (.png) and music (.wav)
  const visKey = 'explainer/ex-ultra-bridge/nodes/visual/uploads/plate.png';
  const musKey = 'explainer/ex-ultra-bridge/nodes/music/uploads/bed.wav';
  const attachedGraph: StudioGraph = {
    ...runA.graph,
    nodes: runA.graph.nodes.map((n) => {
      if (n.id === 'visual' && n.kind === 'visual') {
        return {
          ...n,
          config: { ...n.config, uploadedAssetKey: visKey, uploadedFilename: 'plate.png', uploadedContentType: 'image/png' },
        };
      }
      if (n.id === 'music' && n.kind === 'music') {
        return {
          ...n,
          config: { ...n.config, uploadedAssetKey: musKey, uploadedFilename: 'bed.wav', uploadedContentType: 'audio/wav' },
        };
      }
      return n;
    }),
  };

  // Step C: Re-run graph -> upstream source/script/storyboard/voice hit cache; visual, music & render execute with injected assets!
  const runB = await executeGraph(attachedGraph, { mode: 'full', store });
  assert.equal(runB.status, 'done');
  assert.deepEqual([...runB.cachedNodeIds].sort(), ['script', 'source', 'storyboard', 'voice']);
  assert.deepEqual([...runB.executedNodeIds].sort(), ['music', 'render', 'visual']);
  assert.equal(runB.graph.nodes.find((n) => n.id === 'visual')?.status, 'done');
  assert.equal(runB.graph.nodes.find((n) => n.id === 'music')?.status, 'done');
  assert.equal(runB.graph.nodes.find((n) => n.id === 'render')?.status, 'done');

  const injectedMusic = runB.outputs.render.data.injectedMusic as { key: string; volume: number } | null;
  const injectedBackdrop = runB.outputs.render.data.injectedBackdrop as { src: string; opacity: number; blur: number } | null;
  const injectedVisuals = runB.outputs.render.data.injectedVisuals as Array<{ key: string; type: string; blendMode: string }>;
  assert.equal(injectedMusic?.key, musKey);
  assert.equal(injectedBackdrop, null, 'default visual blendMode="cutaway" must NOT set global backdrop');
  assert.equal(injectedVisuals.length, 1);
  assert.equal(injectedVisuals[0].key, visKey);
  assert.equal(injectedVisuals[0].type, 'image');
  assert.equal(injectedVisuals[0].blendMode, 'cutaway');

  // Verify animated `board` scenes (elements + cue steps) were NEVER overwritten and `brollCutaways` are emitted
  const planArt = runB.outputs.render.artifacts.find((a) => a.name === 'plan.json');
  assert.ok(planArt);
  const compiledPlan = JSON.parse(String(store.objects.get(planArt.key)?.body ?? '{}'));
  const boardScene = compiledPlan.scenes.find((s: any) => s.kind === 'board');
  assert.ok(boardScene, 'board scene must remain intact');
  assert.ok(boardScene.elements.length > 0 && boardScene.actions.length > 0, 'board elements and cue steps must never be overwritten');
  assert.equal(compiledPlan.backdrop, undefined, 'global backdrop must NOT be set by default');
  assert.equal(compiledPlan.brollCutaways, undefined, 'default title-hero must NOT interrupt board scenes with cutaways');
  assert.ok(compiledPlan.titleMedia?.src, 'default title-hero should set plan.titleMedia for the Title Card only');
  assert.equal(compiledPlan.titleMedia.type, 'image');

  // Step D: Test omni-veo .mp4 B-roll with `scene-slots` -> full-opacity video cutaways, NO global backdrop
  const veoKey = 'explainer/ex-ultra-bridge/nodes/visual/uploads/broll.mp4';
  const veoGraph: StudioGraph = {
    ...runB.graph,
    nodes: runB.graph.nodes.map((n) =>
      n.id === 'visual' && n.kind === 'visual'
        ? {
            ...n,
            provider: 'omni-veo',
            model: 'veo-3-4k',
            config: {
              ...n.config,
              mode: 'b-roll',
              brollPlacement: 'scene-slots',
              sceneSlots: [1, 2],
              uploadedAssetKey: veoKey,
              uploadedFilename: 'broll.mp4',
              uploadedContentType: 'video/mp4',
            },
          }
        : n,
    ),
  };
  const runVeo = await executeGraph(veoGraph, { mode: 'from-node', targetNodeId: 'visual', store });
  assert.equal(runVeo.status, 'done');
  const veoPlanArt = runVeo.outputs.render.artifacts.find((a) => a.name === 'plan.json');
  assert.ok(veoPlanArt);
  const veoPlan = JSON.parse(String(store.objects.get(veoPlanArt.key)?.body ?? '{}'));
  assert.equal(veoPlan.backdrop, undefined, 'omni-veo B-roll must NOT set global backdrop');
  assert.equal(veoPlan.brollCutaways?.length, 2, 'scene-slots [1, 2] should emit 2 cutaway windows');
  assert.equal(veoPlan.brollCutaways[0].type, 'video');
  assert.equal(veoPlan.brollCutaways[0].startFrom, 0);
  assert.equal(veoPlan.brollCutaways[1].startFrom, 30);
  assert.equal(veoPlan.brollCutaways[0].fadeFrames, 9);

  // Step E: Opt-in `blendMode: 'backdrop'` populates global backdrop only when explicitly selected
  const optInBackdropGraph: StudioGraph = {
    ...runB.graph,
    nodes: runB.graph.nodes.map((n) =>
      n.id === 'visual' && n.kind === 'visual'
        ? { ...n, config: { ...n.config, blendMode: 'backdrop' } }
        : n,
    ),
  };
  const runBackdrop = await executeGraph(optInBackdropGraph, { mode: 'from-node', targetNodeId: 'visual', store });
  assert.equal(runBackdrop.status, 'done');
  const bdPlanArt = runBackdrop.outputs.render.artifacts.find((a) => a.name === 'plan.json');
  assert.ok(bdPlanArt);
  const bdPlan = JSON.parse(String(store.objects.get(bdPlanArt.key)?.body ?? '{}'));
  assert.ok(bdPlan.backdrop?.src, 'explicit opt-in blendMode="backdrop" should set plan.backdrop');
  assert.equal(bdPlan.brollCutaways, undefined, 'opt-in backdrop should not emit cutaway overlays');

  pass('Phase 4 Ultra Bridge + full-opacity B-roll cutaways (no global backdrop by default) verified');
}

// ─── Test 7: Phase 5 — Custom BrandKit flows into RenderPlan while default retains eCA ──
{
  const store = new InMemoryGraphArtifactStore();
  const brandKitStore = new InMemoryBrandKitStore();
  await brandKitStore.save({
    id: 'acme-cloud',
    name: 'Acme Cloud',
    logoS3Key: 'explainer/brand-kits/acme-cloud/logo.png',
    logoText: 'ACME',
    primaryColor: '#6366F1',
    accentColor: '#22D3EE',
    defaultTheme: 'chalkboard',
    defaultCaptions: 'pop',
    ctaHeadline: 'Cut Cloud Spend by 42%',
    ctaSubtext: 'Free 14-day audit',
    ctaUrl: 'acmecloud.io',
  });

  // 7a: Default job retains built-in educloud-academy (eCA)
  const defaultGraph = buildMockGraph('ex-brand-default');
  const defaultRes = await executeGraph(defaultGraph, { mode: 'full', store, brandKitStore });
  assert.equal(defaultRes.status, 'done');
  const defPlanArt = defaultRes.outputs.render.artifacts.find((a) => a.name === 'plan.json');
  const defPlan = JSON.parse(String(store.objects.get(defPlanArt!.key)?.body ?? '{}'));
  assert.equal(defPlan.brandKit?.id, DEFAULT_BRAND_KIT_ID);
  assert.equal(defPlan.brandKit?.url, 'educloud.academy');

  // 7b: Custom brandKitId flows logo, colors, and CTA end-card into RenderPlan
  const customGraph: StudioGraph = {
    ...buildMockGraph('ex-brand-custom'),
    nodes: buildMockGraph('ex-brand-custom').nodes.map((n) =>
      n.kind === 'render' ? { ...n, config: { ...n.config, brandKitId: 'acme-cloud' } } : n,
    ),
  };
  const customRes = await executeGraph(customGraph, { mode: 'full', store, brandKitStore });
  assert.equal(customRes.status, 'done');
  const custPlanArt = customRes.outputs.render.artifacts.find((a) => a.name === 'plan.json');
  const custPlan = JSON.parse(String(store.objects.get(custPlanArt!.key)?.body ?? '{}'));
  assert.equal(custPlan.brandKit?.id, 'acme-cloud');
  assert.equal(custPlan.brandKit?.primaryColor, '#6366F1');
  assert.equal(custPlan.brandKit?.accentColor, '#22D3EE');
  assert.equal(custPlan.brandKit?.ctaHeadline, 'Cut Cloud Spend by 42%');
  assert.equal(custPlan.brandKit?.url, 'acmecloud.io');
  assert.match(custPlan.brandKit?.logo ?? '', /explainer\/brand-kits\/acme-cloud\/logo\.png/);
  assert.ok(custPlan.endFrames >= 75);
  pass('Phase 5 BrandKit flows custom logo/colors/CTA into RenderPlan while default jobs retain eCA');
}

// ─── Test 8: Phase 5 — 3-Branch Hook Variants run 3 Renders while sharing cached Visual & Music ──
{
  const store = new InMemoryGraphArtifactStore();
  const base = buildMockGraph('ex-hooks-ab');
  // Pre-run base graph so storyboard, visual, and music are already cached in S3
  const baseRun = await executeGraph(base, { mode: 'full', store });
  assert.equal(baseRun.status, 'done');

  // Branch 3 Hook Variants (A, B, C) sharing the exact same storyboard, visual & music nodes
  const branched: StudioGraph = StudioGraphSchema.parse({
    ...baseRun.graph,
    nodes: [
      ...baseRun.graph.nodes,
      ...(['a', 'b', 'c'] as const).flatMap((k, i) => [
        {
          id: `script-hook-${k}`,
          kind: 'script' as const,
          label: `Hook ${k.toUpperCase()}`,
          provider: 'creator',
          model: 'verbatim',
          position: { x: 400, y: 400 + i * 220 },
          status: 'idle' as const,
          config: { verbatimScript: `Hook ${k.toUpperCase()} intro. Same product body and CTA.`, minutes: 0.75, preset: 'pas-ad' as const, language: 'fr' as const },
        },
        {
          id: `voice-hook-${k}`,
          kind: 'voice' as const,
          label: `Voice ${k.toUpperCase()}`,
          provider: 'mock',
          model: 'mock-voice',
          position: { x: 1100, y: 400 + i * 220 },
          status: 'idle' as const,
          config: { mode: 'ai' as const },
        },
        {
          id: `render-hook-${k}`,
          kind: 'render' as const,
          label: `Render ${k.toUpperCase()}`,
          provider: 'mock',
          model: 'dry-run',
          position: { x: 1500, y: 400 + i * 220 },
          status: 'idle' as const,
          config: { format: '9:16' as const, fps: 30, captions: 'subtle' as const, codec: 'h264' as const },
        },
      ]),
    ],
    edges: [
      ...baseRun.graph.edges,
      ...(['a', 'b', 'c'] as const).flatMap((k) => [
        { id: `e-src-s-${k}`, from: 'source', to: `script-hook-${k}` },
        { id: `e-s-v-${k}`, from: `script-hook-${k}`, to: `voice-hook-${k}` },
        { id: `e-v-r-${k}`, from: `voice-hook-${k}`, to: `render-hook-${k}` },
        { id: `e-sb-r-${k}`, from: 'storyboard', to: `render-hook-${k}` },
        { id: `e-vis-r-${k}`, from: 'visual', to: `render-hook-${k}` },
        { id: `e-mus-r-${k}`, from: 'music', to: `render-hook-${k}` },
      ]),
    ],
  });

  const abRun = await executeGraph(branched, { mode: 'full', store });
  assert.equal(abRun.status, 'done');
  // Shared visual, music, storyboard, source, original voice & render ALL hit cache!
  assert.ok(abRun.cachedNodeIds.includes('visual'), 'shared visual node must hit cache (0 duplicate runs)');
  assert.ok(abRun.cachedNodeIds.includes('music'), 'shared music node must hit cache (0 duplicate runs)');
  assert.ok(!abRun.executedNodeIds.includes('visual'), 'visual must not re-execute for hook variants');
  assert.ok(!abRun.executedNodeIds.includes('music'), 'music must not re-execute for hook variants');
  // All 3 branched renders executed cleanly
  assert.ok(abRun.executedNodeIds.includes('render-hook-a'));
  assert.ok(abRun.executedNodeIds.includes('render-hook-b'));
  assert.ok(abRun.executedNodeIds.includes('render-hook-c'));
  // Bilingual FR + PAS preset validated & flowed through script output
  assert.equal(abRun.outputs['script-hook-a'].data.preset, 'pas-ad');
  assert.equal(abRun.outputs['script-hook-a'].data.language, 'fr');
  pass('Phase 5 3-branch Hook Variants + FR/marketing presets executed 3 Renders with 0 duplicate visual/music runs');
}

console.log('studio-graph-executor: ok');
