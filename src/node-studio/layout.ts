/**
 * Dagre left-to-right auto-layout for the Node Studio canvas (`src/node-studio/layout.ts`).
 */
import dagre from '@dagrejs/dagre';
import type { StudioGraph } from '../../explainer/graph/schema';

export const NODE_CARD_WIDTH = 328;
export const NODE_CARD_HEIGHT = 236;

/** Computes a clean left-to-right (`rankdir: 'LR'`) dagre layout for any StudioGraph. */
export function autoLayoutGraph(graph: StudioGraph): StudioGraph {
  const g = new dagre.graphlib.Graph();
  g.setDefaultEdgeLabel(() => ({}));
  g.setGraph({
    rankdir: 'LR',
    nodesep: 56,
    ranksep: 132,
    marginx: 64,
    marginy: 64,
  });

  for (const node of graph.nodes) {
    g.setNode(node.id, { width: NODE_CARD_WIDTH, height: NODE_CARD_HEIGHT });
  }
  for (const edge of graph.edges) {
    g.setEdge(edge.from, edge.to);
  }

  dagre.layout(g);

  return {
    ...graph,
    nodes: graph.nodes.map((node) => {
      const pos = g.node(node.id);
      if (!pos) return node;
      return {
        ...node,
        position: {
          x: Math.round(pos.x - NODE_CARD_WIDTH / 2),
          y: Math.round(pos.y - NODE_CARD_HEIGHT / 2),
        },
      };
    }),
  };
}
