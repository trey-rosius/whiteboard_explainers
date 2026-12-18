/**
 * DAG Executor (`explainer/graph/executor.ts`).
 *
 * Executes a `StudioGraph` in `full`, `node`, or `from-node` mode:
 * - Parallel execution of independent nodes within each topological layer (`Promise.all`)
 * - Content-addressed cache-hit fast path (`computeNodeCacheKey` + `GraphArtifactStore`)
 * - Clean `awaiting-input` pause (e.g. `voice.provider = 'self'`) without failing downstream nodes
 * - Live `node-status` progress events + S3 `graph.json` persistence
 */
import { createDefaultAdapterRegistry, type AdapterRegistry, type NodeExecutionDelegates } from './adapters';
import type { BrandKitStore } from './brand-kit';
import { computeNodeCacheKey, getSubgraphFromNode, topologicalLayers } from './dag';
import type { JobLike, StudioGraph, StudioNode, StudioNodeStatus } from './schema';
import { nodeOutputKey, type GraphArtifactStore, type NodeOutputRecord } from './store';

export interface NodeStatusEvent {
  type: 'node-status';
  jobId: string;
  nodeId: string;
  status: StudioNodeStatus;
  cacheKey?: string;
  outputKey?: string;
  error?: string;
  at: string;
}

export type ExecuteGraphMode = 'full' | 'node' | 'from-node';

export interface ExecuteGraphOptions {
  mode: ExecuteGraphMode;
  targetNodeId?: string;
  force?: boolean;
  store: GraphArtifactStore;
  brandKitStore?: BrandKitStore;
  registry?: AdapterRegistry;
  job?: JobLike;
  callbackId?: string;
  delegates?: NodeExecutionDelegates;
  onEvent?: (event: NodeStatusEvent) => Promise<void> | void;
}

export interface ExecuteGraphResult {
  graph: StudioGraph;
  status: 'done' | 'awaiting-input';
  executedNodeIds: string[];
  cachedNodeIds: string[];
  pausedNodeIds: string[];
  outputs: Record<string, NodeOutputRecord>;
}

/**
 * Resolve upstream outputs for `nodeId` from in-run `outputs` or cached `store`.
 * - `upstreamHashes` contains direct parents (Merkle-sufficient for deterministic cache keys).
 * - `upstreamOutputs` includes direct parents plus any cached transitive ancestors (so e.g.
 *   `render` can read `storyboard` without redundant edges on the visual canvas).
 */
async function resolveUpstream(
  graph: StudioGraph,
  nodeId: string,
  outputs: Record<string, NodeOutputRecord>,
  store: GraphArtifactStore,
): Promise<{ upstreamOutputs: Record<string, NodeOutputRecord>; upstreamHashes: Record<string, string> }> {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const directParents = graph.edges.filter((e) => e.to === nodeId).map((e) => e.from);
  const upstreamOutputs: Record<string, NodeOutputRecord> = {};
  const upstreamHashes: Record<string, string> = {};

  const loadRecord = async (pid: string): Promise<NodeOutputRecord | null> => {
    if (outputs[pid]) return outputs[pid];
    const parentNode = byId.get(pid);
    if (parentNode?.outputKey) return store.readOutputByKey(parentNode.outputKey);
    if (parentNode?.cacheKey) return store.readCachedOutput(graph.jobId, pid, parentNode.cacheKey);
    return null;
  };

  for (const pid of directParents) {
    let rec = await loadRecord(pid);
    if (!rec) {
      const parentNode = byId.get(pid);
      // Legacy jobs opened in Node Studio mark already-finished nodes as `done` without node-level cache files yet.
      // Synthesize a lightweight upstream context record from the node's config so single-node runs work immediately.
      if (parentNode?.status === 'done') {
        const fallbackKey = computeNodeCacheKey(parentNode, {});
        rec = {
          cacheKey: fallbackKey,
          nodeId: parentNode.id,
          kind: parentNode.kind,
          provider: parentNode.provider,
          model: parentNode.model,
          data: { ...(parentNode.config as Record<string, unknown>) },
          artifacts: [],
          durationMs: 0,
          createdAt: parentNode.updatedAt ?? new Date().toISOString(),
        };
      }
    }
    if (!rec) {
      throw new Error(
        `Cannot execute node "${nodeId}": upstream dependency "${pid}" has no cached output yet. Run "${pid}" or the full graph first.`,
      );
    }
    upstreamOutputs[pid] = rec;
    upstreamHashes[pid] = rec.cacheKey;
  }

  // Also attach cached transitive ancestors (best-effort) so downstream nodes like `render`
  // can read `storyboard` / `script` outputs cleanly.
  const seen = new Set<string>([nodeId, ...directParents]);
  const queue = [...directParents];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const edge of graph.edges) {
      if (edge.to === cur && !seen.has(edge.from)) {
        seen.add(edge.from);
        queue.push(edge.from);
        const rec = await loadRecord(edge.from);
        if (rec) upstreamOutputs[edge.from] = rec;
      }
    }
  }

  return { upstreamOutputs, upstreamHashes };
}

export async function executeGraph(
  inputGraph: StudioGraph,
  options: ExecuteGraphOptions,
): Promise<ExecuteGraphResult> {
  const registry = options.registry ?? createDefaultAdapterRegistry();
  const { store, mode, targetNodeId, force = false } = options;

  // Work on a deep clone so caller's graph object is never mutated unexpectedly.
  const graph: StudioGraph = JSON.parse(JSON.stringify(inputGraph));
  const nodeById = new Map<string, StudioNode>(graph.nodes.map((n) => [n.id, n]));

  // Validate full graph topology up front (throws on cycle / bad edge).
  const fullLayers = topologicalLayers(graph);

  let layersToRun: StudioNode[][];
  if (mode === 'full') {
    layersToRun = fullLayers.map((layer) => layer.map((n) => nodeById.get(n.id)!));
  } else if (mode === 'node') {
    if (!targetNodeId) throw new Error('mode="node" requires targetNodeId.');
    const target = nodeById.get(targetNodeId);
    if (!target) throw new Error(`Unknown target node "${targetNodeId}" in graph.`);
    layersToRun = [[target]];
  } else if (mode === 'from-node') {
    if (!targetNodeId) throw new Error('mode="from-node" requires targetNodeId.');
    const sub = getSubgraphFromNode(graph, targetNodeId);
    layersToRun = sub.layers.map((layer) => layer.map((n) => nodeById.get(n.id)!));
  } else {
    throw new Error(`Unsupported execution mode "${String(mode)}".`);
  }

  const emit = async (node: StudioNode, error?: string) => {
    if (!options.onEvent) return;
    await options.onEvent({
      type: 'node-status',
      jobId: graph.jobId,
      nodeId: node.id,
      status: node.status,
      cacheKey: node.cacheKey,
      outputKey: node.outputKey,
      ...(error ? { error } : {}),
      at: new Date().toISOString(),
    });
  };

  const persist = async () => {
    graph.updatedAt = new Date().toISOString();
    await store.writeGraph(graph.jobId, graph);
  };

  const outputs: Record<string, NodeOutputRecord> = {};
  const executedNodeIds: string[] = [];
  const cachedNodeIds: string[] = [];
  const pausedNodeIds: string[] = [];
  const blockedSet = new Set<string>();

  for (const layer of layersToRun) {
    // Filter out nodes that transitively depend on an awaiting-input node.
    const runnable: StudioNode[] = [];
    for (const node of layer) {
      const parentIds = graph.edges.filter((e) => e.to === node.id).map((e) => e.from);
      if (parentIds.some((pid) => blockedSet.has(pid))) {
        blockedSet.add(node.id);
        continue;
      }
      runnable.push(node);
    }
    if (runnable.length === 0) continue;

    await Promise.all(
      runnable.map(async (node) => {
        const { upstreamOutputs, upstreamHashes } = await resolveUpstream(graph, node.id, outputs, store);
        const cacheKey = computeNodeCacheKey(node, upstreamHashes);
        const expectedOutputKey = nodeOutputKey(graph.jobId, node.id, cacheKey);

        // Cache-hit fast path
        if (!force && (await store.hasCachedOutput(graph.jobId, node.id, cacheKey))) {
          const cached = await store.readCachedOutput(graph.jobId, node.id, cacheKey);
          if (cached) {
            outputs[node.id] = cached;
            cachedNodeIds.push(node.id);
            node.status = 'cached';
            node.cacheKey = cacheKey;
            node.outputKey = expectedOutputKey;
            node.error = undefined;
            node.updatedAt = new Date().toISOString();
            await emit(node);
            return;
          }
        }

        // Execute adapter
        node.status = 'running';
        node.cacheKey = cacheKey;
        node.error = undefined;
        node.updatedAt = new Date().toISOString();
        await emit(node);

        const startedAt = Date.now();
        try {
          const adapter = registry.resolve(node.kind, node.provider);
          const res = await adapter.execute(node, upstreamOutputs, {
            jobId: graph.jobId,
            job: options.job,
            store,
            brandKitStore: options.brandKitStore,
            cacheKey,
            callbackId: options.callbackId,
            delegates: options.delegates,
          });
          const durationMs = Date.now() - startedAt;
          const record: NodeOutputRecord = {
            cacheKey,
            nodeId: node.id,
            kind: node.kind,
            provider: node.provider,
            model: node.model,
            data: res.data,
            artifacts: res.artifacts ?? [],
            durationMs,
            createdAt: new Date().toISOString(),
          };

          if (res.status === 'awaiting-input') {
            if (typeof res.data.generatedPrompt === 'string' && (node.kind === 'visual' || node.kind === 'music')) {
              node.config = { ...node.config, generatedPrompt: res.data.generatedPrompt };
            }
            const outputKey = await store.writeNodeOutput(graph.jobId, node.id, cacheKey, record);
            outputs[node.id] = record;
            pausedNodeIds.push(node.id);
            blockedSet.add(node.id);
            node.status = 'awaiting-input';
            node.cacheKey = cacheKey;
            node.outputKey = outputKey;
            node.updatedAt = new Date().toISOString();
            await emit(node);
            return;
          }

          const outputKey = await store.writeNodeOutput(graph.jobId, node.id, cacheKey, record);
          outputs[node.id] = record;
          executedNodeIds.push(node.id);
          node.status = 'done';
          node.cacheKey = cacheKey;
          node.outputKey = outputKey;
          node.error = undefined;
          node.updatedAt = new Date().toISOString();
          await emit(node);
        } catch (err: any) {
          const msg = String(err?.message ?? err);
          node.status = 'failed';
          node.error = msg;
          node.updatedAt = new Date().toISOString();
          await emit(node, msg);
          await persist();
          throw err;
        }
      }),
    );

    await persist();
  }

  return {
    graph,
    status: pausedNodeIds.length > 0 ? 'awaiting-input' : 'done',
    executedNodeIds,
    cachedNodeIds,
    pausedNodeIds,
    outputs,
  };
}
