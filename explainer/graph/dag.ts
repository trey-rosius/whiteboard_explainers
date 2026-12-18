/**
 * Studio Graph DAG Engine & Cache Utilities (`explainer/graph/dag.ts`).
 *
 * Pure, deterministic helpers for topological layer scheduling, cycle detection,
 * content-addressed node cache keys, and "Run From Here" downstream subgraphs.
 */
import { createHash } from 'node:crypto';
import type { StudioEdge, StudioGraph, StudioNode } from './schema';

/**
 * Deterministic JSON serialization: recursively sorts object keys, omits `undefined`
 * object properties, and preserves array order.
 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => (item === undefined ? 'null' : stableStringify(item))).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

/**
 * Computes execution layers (groups of independent nodes that can execute in parallel).
 * Throws if node ids are duplicated, an edge references a missing node, or the graph contains a cycle.
 */
export function topologicalLayers(graph: Pick<StudioGraph, 'nodes' | 'edges'>): StudioNode[][] {
  const byId = new Map<string, StudioNode>();
  const order = new Map<string, number>();

  for (let i = 0; i < graph.nodes.length; i++) {
    const node = graph.nodes[i];
    if (byId.has(node.id)) throw new Error(`Duplicate node id "${node.id}" in graph.`);
    byId.set(node.id, node);
    order.set(node.id, i);
  }

  const inDegree = new Map<string, number>();
  const adj = new Map<string, Set<string>>();
  for (const node of graph.nodes) {
    inDegree.set(node.id, 0);
    adj.set(node.id, new Set());
  }

  for (const edge of graph.edges) {
    if (!byId.has(edge.from)) throw new Error(`Edge "${edge.id}" references unknown source node "${edge.from}".`);
    if (!byId.has(edge.to)) throw new Error(`Edge "${edge.id}" references unknown target node "${edge.to}".`);
    if (edge.from === edge.to) throw new Error(`Cycle detected: node "${edge.from}" has a self-loop.`);
    const neighbors = adj.get(edge.from)!;
    if (!neighbors.has(edge.to)) {
      neighbors.add(edge.to);
      inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
    }
  }

  const byGraphOrder = (a: string, b: string) => (order.get(a) ?? 0) - (order.get(b) ?? 0);
  let ready = [...inDegree.entries()]
    .filter(([, deg]) => deg === 0)
    .map(([id]) => id)
    .sort(byGraphOrder);

  const layers: StudioNode[][] = [];
  let visited = 0;

  while (ready.length > 0) {
    layers.push(ready.map((id) => byId.get(id)!));
    visited += ready.length;

    const next: string[] = [];
    for (const id of ready) {
      for (const to of adj.get(id) ?? []) {
        const deg = (inDegree.get(to) ?? 0) - 1;
        inDegree.set(to, deg);
        if (deg === 0) next.push(to);
      }
    }
    ready = next.sort(byGraphOrder);
  }

  if (visited !== graph.nodes.length) {
    const stuck = [...inDegree.entries()]
      .filter(([, deg]) => deg > 0)
      .map(([id]) => id)
      .sort();
    throw new Error(`Cycle detected in studio graph involving: ${stuck.join(', ')}`);
  }

  return layers;
}

/**
 * Deterministic SHA-256 cache key over `(kind, provider, model, stableStringify(config), upstreamHashes)`.
 * Changing any parameter, model, provider, or upstream output hash invalidates the cache key.
 */
export function computeNodeCacheKey(
  node: Pick<StudioNode, 'kind' | 'provider' | 'model' | 'config'>,
  upstreamHashes: Record<string, string> | readonly string[] = {},
): string {
  const normalizedUpstream = Array.isArray(upstreamHashes)
    ? [...upstreamHashes].sort()
    : upstreamHashes;

  const payload = stableStringify({
    kind: node.kind,
    provider: node.provider,
    model: node.model,
    config: node.config,
    upstreamHashes: normalizedUpstream,
  });

  return createHash('sha256').update(payload).digest('hex');
}

export interface NodeSubgraph {
  startNodeId: string;
  nodeIds: string[];
  nodes: StudioNode[];
  edges: StudioEdge[];
  layers: StudioNode[][];
}

/**
 * Returns `startNodeId` plus all transitive downstream dependents and their execution layers
 * for "Run From Here" partial re-execution.
 */
export function getSubgraphFromNode(graph: Pick<StudioGraph, 'nodes' | 'edges'>, startNodeId: string): NodeSubgraph {
  // Ensure the full graph is acyclic and valid before slicing.
  topologicalLayers(graph);

  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  if (!byId.has(startNodeId)) throw new Error(`Unknown start node "${startNodeId}" in graph.`);

  const adj = new Map<string, string[]>();
  for (const edge of graph.edges) {
    const list = adj.get(edge.from) ?? [];
    list.push(edge.to);
    adj.set(edge.from, list);
  }

  const visited = new Set<string>([startNodeId]);
  const queue = [startNodeId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const next of adj.get(cur) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }

  const nodes = graph.nodes.filter((n) => visited.has(n.id));
  const edges = graph.edges.filter((e) => visited.has(e.from) && visited.has(e.to));
  const layers = topologicalLayers({ nodes, edges });
  const nodeIds = layers.flat().map((n) => n.id);

  return { startNodeId, nodeIds, nodes, edges, layers };
}
