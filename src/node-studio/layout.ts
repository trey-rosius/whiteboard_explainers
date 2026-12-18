/**
 * Dagre left-to-right auto-layout for the Node Studio canvas (`src/node-studio/layout.ts`).
 */
import dagre from '@dagrejs/dagre';
import type { StudioGraph } from '../../explainer/graph/schema';

export const NODE_CARD_WIDTH = 340;
export const NODE_CARD_HEIGHT = 340;

/** Returns true if any two nodes in the graph are too close and would visually overlap. */
export function hasNodeOverlap(graph: StudioGraph): boolean {
  for (let i = 0; i < graph.nodes.length; i++) {
    for (let j = i + 1; j < graph.nodes.length; j++) {
      const a = graph.nodes[i].position;
      const b = graph.nodes[j].position;
      if (Math.abs(a.x - b.x) < NODE_CARD_WIDTH + 24 && Math.abs(a.y - b.y) < NODE_CARD_HEIGHT - 40) {
        return true;
      }
    }
  }
  return false;
}

/** Computes a clean left-to-right (`rankdir: 'LR'`) dagre layout for any StudioGraph. */
export function autoLayoutGraph(graph: StudioGraph): StudioGraph {
  const g = new dagre.graphlib.Graph();
  g.setDefaultEdgeLabel(() => ({}));
  g.setGraph({
    rankdir: 'LR',
    nodesep: 84,
    ranksep: 160,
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
