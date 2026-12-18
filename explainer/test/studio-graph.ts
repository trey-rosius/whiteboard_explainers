/**
 * Unit tests for the Node-Based Studio Graph schema & DAG engine.
 * Covers defaultGraphForJob, strict Zod validation, topologicalLayers,
 * cycle detection, computeNodeCacheKey determinism, and getSubgraphFromNode.
 */
import assert from 'node:assert/strict';
import { defaultGraphForJob, StudioGraphSchema } from '../graph/schema';
import { computeNodeCacheKey, getSubgraphFromNode, stableStringify, topologicalLayers } from '../graph/dag';

const pass = (msg: string) => console.log(`✔ ${msg}`);

// 1. defaultGraphForJob — overnight lab fixed-script 9:16 job
const overnightGraph = defaultGraphForJob({
  jobId: 'ex-overnight-1',
  topic: 'CertMem: Certain-Answer Agent Memory',
  brief: 'Explain deterministic conflict resolution in LLM memory.',
  script: 'Most long-term memory layers for large language models guess when facts conflict.',
  minutes: 2,
  format: '9:16',
  theme: 'graph',
  captions: 'karaoke',
  voiceId: '6OzrBCQf8cjERkYgzSg8',
  voiceName: 'Young Jamal',
  batchId: 'overnight-2026-12-18-certmem',
  state: 'queued',
});

assert.equal(overnightGraph.nodes.length, 7);
assert.equal(overnightGraph.edges.length, 8);
assert.equal(overnightGraph.jobId, 'ex-overnight-1');
assert.equal(overnightGraph.nodes.find((n) => n.id === 'script')?.provider, 'creator');
assert.equal(overnightGraph.nodes.find((n) => n.id === 'voice')?.provider, 'elevenlabs');
assert.equal(overnightGraph.nodes.find((n) => n.id === 'render')?.config.format, '9:16');
pass('defaultGraphForJob builds valid 7-node DAG for ingestOvernightLab job');

// 2. defaultGraphForJob — self-narrated research job
const selfGraph = defaultGraphForJob({
  jobId: 'ex-self-2',
  topic: 'DynamoDB Single-Table Design',
  minutes: 2,
  format: '16:9',
  theme: 'chalkboard',
  narration: 'self',
  state: 'done',
});
assert.equal(selfGraph.nodes.find((n) => n.id === 'source')?.provider, 'bedrock-swarm');
assert.equal(selfGraph.nodes.find((n) => n.id === 'voice')?.provider, 'self-record');
assert.ok(selfGraph.nodes.every((n) => n.status === 'done'));
pass('defaultGraphForJob maps research + self-record jobs accurately');

// 3. Strict Zod validation rejects unknown keys & invalid viewport
const badUnknown = StudioGraphSchema.safeParse({ ...overnightGraph, extraField: 123 });
assert.equal(badUnknown.success, false);
const badZoom = StudioGraphSchema.safeParse({ ...overnightGraph, viewport: { x: 0, y: 0, zoom: 0 } });
assert.equal(badZoom.success, false);
pass('StudioGraphSchema enforces strict schema validation');

// 4. topologicalLayers — parallel layer grouping
const layers = topologicalLayers(overnightGraph);
assert.deepEqual(
  layers.map((layer) => layer.map((n) => n.id)),
  [
    ['source'],
    ['script'],
    ['storyboard'],
    ['voice', 'visual', 'music'],
    ['render'],
  ],
);
pass('topologicalLayers produces expected 5 parallel execution layers');

// 5. Cycle detection (back-edge, self-loop, unknown node, duplicate node)
assert.throws(
  () => topologicalLayers({
    nodes: overnightGraph.nodes,
    edges: [...overnightGraph.edges, { id: 'e-cycle', from: 'render', to: 'source' }],
  }),
  /Cycle detected/i,
);
assert.throws(
  () => topologicalLayers({
    nodes: overnightGraph.nodes,
    edges: [...overnightGraph.edges, { id: 'e-self', from: 'voice', to: 'voice' }],
  }),
  /self-loop|Cycle detected/i,
);
assert.throws(
  () => topologicalLayers({
    nodes: overnightGraph.nodes,
    edges: [...overnightGraph.edges, { id: 'e-bad', from: 'voice', to: 'ghost' }],
  }),
  /unknown target node/i,
);
assert.throws(
  () => topologicalLayers({
    nodes: [...overnightGraph.nodes, overnightGraph.nodes[0]],
    edges: overnightGraph.edges,
  }),
  /Duplicate node id/i,
);
pass('topologicalLayers rejects cycles, self-loops, unknown endpoints, and duplicate ids');

// 6. computeNodeCacheKey determinism & invalidation
assert.equal(stableStringify({ b: 2, a: { y: 1, x: 0 }, c: undefined }), '{"a":{"x":0,"y":1},"b":2}');

const voiceNodeA = {
  kind: 'voice' as const,
  provider: 'elevenlabs',
  model: 'eleven_v3',
  config: { mode: 'ai' as const, voiceId: '6OzrBCQf8cjERkYgzSg8', stability: 0.75 },
};
const voiceNodeB = {
  kind: 'voice' as const,
  provider: 'elevenlabs',
  model: 'eleven_v3',
  config: { stability: 0.75, voiceId: '6OzrBCQf8cjERkYgzSg8', mode: 'ai' as const },
};

const h1 = computeNodeCacheKey(voiceNodeA, { storyboard: 'aaa', script: 'bbb' });
const h2 = computeNodeCacheKey(voiceNodeB, { script: 'bbb', storyboard: 'aaa' });
assert.equal(h1, h2);
assert.equal(h1.length, 64);

// Array form of upstreamHashes is also order-independent
const hArr1 = computeNodeCacheKey(voiceNodeA, ['aaa', 'bbb']);
const hArr2 = computeNodeCacheKey(voiceNodeB, ['bbb', 'aaa']);
assert.equal(hArr1, hArr2);

// Swapping model, config, or upstream hash invalidates cache key
const hModelSwap = computeNodeCacheKey({ ...voiceNodeA, model: 'eleven_multilingual_v2' }, { storyboard: 'aaa', script: 'bbb' });
const hConfigSwap = computeNodeCacheKey({ ...voiceNodeA, config: { ...voiceNodeA.config, voiceId: 'other-voice' } }, { storyboard: 'aaa', script: 'bbb' });
const hUpstreamSwap = computeNodeCacheKey(voiceNodeA, { storyboard: 'zzz', script: 'bbb' });
assert.notEqual(h1, hModelSwap);
assert.notEqual(h1, hConfigSwap);
assert.notEqual(h1, hUpstreamSwap);
pass('computeNodeCacheKey is deterministic and invalidates on model/config/upstream changes');

// 7. getSubgraphFromNode ("Run From Here")
const fromVoice = getSubgraphFromNode(overnightGraph, 'voice');
assert.deepEqual(fromVoice.nodeIds, ['voice', 'render']);
assert.deepEqual(fromVoice.layers.map((l) => l.map((n) => n.id)), [['voice'], ['render']]);

const fromStoryboard = getSubgraphFromNode(overnightGraph, 'storyboard');
assert.deepEqual(
  fromStoryboard.layers.map((l) => l.map((n) => n.id)),
  [['storyboard'], ['voice', 'visual', 'music'], ['render']],
);

const fromRender = getSubgraphFromNode(overnightGraph, 'render');
assert.deepEqual(fromRender.nodeIds, ['render']);
assert.equal(fromRender.edges.length, 0);

assert.throws(() => getSubgraphFromNode(overnightGraph, 'nonexistent'), /Unknown start node/i);
pass('getSubgraphFromNode slices downstream subgraphs accurately');

// 8. Branched A/B graph with multiple nodes of the same kind (2 voices, 2 renders)
const branchedGraph = StudioGraphSchema.parse({
  ...overnightGraph,
  nodes: [
    ...overnightGraph.nodes,
    {
      ...overnightGraph.nodes.find((n) => n.id === 'voice')!,
      id: 'voice-b',
      label: 'Voice B (Self)',
      provider: 'self',
      model: 'browser-mic',
      position: { x: 960, y: -120 },
    },
    {
      ...overnightGraph.nodes.find((n) => n.id === 'render')!,
      id: 'render-b',
      label: 'Render B (16:9)',
      position: { x: 1280, y: -120 },
    },
  ],
  edges: [
    ...overnightGraph.edges,
    { id: 'e-sb-voice-b', from: 'storyboard', to: 'voice-b', sourceHandle: 'spec', targetHandle: 'spec' },
    { id: 'e-voice-b-render-b', from: 'voice-b', to: 'render-b', sourceHandle: 'audio', targetHandle: 'audio' },
  ],
});
const branchedLayers = topologicalLayers(branchedGraph);
assert.equal(branchedLayers[3].length, 4); // voice, visual, music, voice-b
assert.equal(branchedLayers[4].length, 2); // render, render-b
pass('StudioGraph supports multiple branched nodes of the same kind with typed handles');

console.log('studio-graph: ok');
