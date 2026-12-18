/**
 * Automated tests for Phase 2 DAG Executor, Content-Addressed Artifact Store,
 * and Swappable Provider Adapter Registry (`explainer/test/studio-graph-executor.ts`).
 */
import assert from 'node:assert/strict';
import { createDefaultAdapterRegistry, type NodeExecutor } from '../graph/adapters';
import { executeGraph, type NodeStatusEvent } from '../graph/executor';
import { defaultGraphForJob, type StudioGraph } from '../graph/schema';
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

// ─── Test 6: Phase 4 stub adapters (nano-banana-3, omni-veo, lyria-3) execute cleanly ───
{
  const store = new InMemoryGraphArtifactStore();
  const base = buildMockGraph('ex-stubs');
  const stubGraph: StudioGraph = {
    ...base,
    nodes: base.nodes.map((n) => {
      if (n.id === 'visual') return { ...n, provider: 'nano-banana-3', model: 'nano-banana-3' };
      if (n.id === 'music') return { ...n, provider: 'lyria-3', model: 'lyria-3' };
      return n;
    }),
  };
  const res = await executeGraph(stubGraph, { mode: 'full', store });
  assert.equal(res.status, 'done');
  assert.equal(res.outputs.visual.data.stub, true);
  assert.equal(res.outputs.music.data.stub, true);
  pass('Phase 4 placeholder stubs (nano-banana-3, lyria-3) execute cleanly in the DAG');
}

console.log('studio-graph-executor: ok');
