/**
 * React Flow Island Mount Adapter (`src/node-studio/mount.tsx`).
 * Mounts/unmounts the React 19 Node Studio cleanly inside the existing `lit-html` app.
 */
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import '@xyflow/react/dist/style.css';
import { NodeStudioCanvas, type NodeStudioCanvasProps } from './NodeStudioCanvas';
import { BrandKitModal, type BrandKitModalProps } from './BrandKitModal';
import { MarketingCampaignModal, type MarketingCampaignModalProps } from './MarketingCampaignModal';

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

export function mountBrandKitManager(
  container: HTMLElement,
  props: Omit<BrandKitModalProps, 'open'>,
): MountedNodeStudio {
  const root: Root = createRoot(container);
  root.render(<BrandKitModal open={true} {...props} />);
  return {
    unmount: () => {
      root.unmount();
    },
  };
}

export function mountMarketingCampaign(
  container: HTMLElement,
  props: Omit<MarketingCampaignModalProps, 'open'>,
): MountedNodeStudio {
  const root: Root = createRoot(container);
  root.render(<MarketingCampaignModal open={true} {...props} />);
  return {
    unmount: () => {
      root.unmount();
    },
  };
}
