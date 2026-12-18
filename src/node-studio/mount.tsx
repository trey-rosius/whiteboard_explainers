/**
 * React Flow Island Mount Adapter (`src/node-studio/mount.tsx`).
 * Mounts/unmounts the React 19 Node Studio cleanly inside the existing `lit-html` app.
 */
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import '@xyflow/react/dist/style.css';
import { NodeStudioCanvas, type NodeStudioCanvasProps } from './NodeStudioCanvas';

export interface MountedNodeStudio {
  unmount: () => void;
}

export function mountNodeStudio(
  container: HTMLElement,
  props: NodeStudioCanvasProps,
): MountedNodeStudio {
  const root: Root = createRoot(container);
  root.render(<NodeStudioCanvas {...props} />);
  return {
    unmount: () => {
      root.unmount();
    },
  };
}
