/**
 * ComfyUI / Flora-grade Interactive Node Studio Canvas (`src/node-studio/NodeStudioCanvas.tsx`).
 * Uses @xyflow/react v13 with typed color-coded multi-ports, glowing animated bezier edges,
 * floating left palette + Cmd+K quick-add, inline provider switchers, keyboard shortcuts,
 * and floating bottom execution/telemetry bar.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Connection,
  type Edge,
  type EdgeChangeset,
  type EdgeTypes,
  type Node,
  type NodeChangeset,
  type NodeTypes,
} from '@xyflow/react';
import { explainer, studioGraph } from 'aws-blocks';
import { defaultGraphForJob, type StudioGraph, type StudioNode, type StudioNodeStatus } from '../../explainer/graph/schema';
import {
  defaultSourceHandle,
  defaultTargetHandle,
  isPortCompatible,
  nextNodeId,
  PALETTE_ITEMS,
  type PaletteItem,
  type PortType,
} from './catalog';
import { ExecutionBar, type TelemetryEntry } from './ExecutionBar';
import { GlowingEdge, type GlowingEdgeData } from './GlowingEdge';
import { autoLayoutGraph, hasNodeOverlap } from './layout';
import { NodeInspector, type VoiceOption } from './NodeInspector';
import { BrandKitModal } from './BrandKitModal';
import type { ResolvedBrandKit } from '../../explainer/graph/brand-kit';
import { NodePalette, PALETTE_DRAG_MIME, QuickAddModal } from './NodePalette';
import { StudioNodeCard, type NodePreviewMedia, type StudioNodeCardData } from './StudioNodeCard';

export interface NodeStudioCanvasProps {
  jobId: string;
  onClose: () => void;
  onOpenRecorder?: (jobId: string) => void;
}

const nodeTypes: NodeTypes = {
  studioNode: StudioNodeCard,
};

const edgeTypes: EdgeTypes = {
  glowing: GlowingEdge,
};

const isLocalDemo = (jobId: string) =>
  jobId === 'demo' && (location.hostname === 'localhost' || location.hostname === '127.0.0.1');

function buildDemoGraph(): StudioGraph {
  return autoLayoutGraph(
    defaultGraphForJob({
      jobId: 'demo',
      topic: 'CertMem: Certain-Answer Agent Memory & Conflict Inspector',
      brief: 'Show how deterministic conflict resolution replaces guesswork in LLM long-term memory.',
      script: 'Most long-term memory layers for large language models guess when facts conflict. CertMem tracks dependency tombstones and returns certain answers.',
      minutes: 2,
      format: '9:16',
      theme: 'chalkboard',
      captions: 'pop',
      voiceId: '6OzrBCQf8cjERkYgzSg8',
      voiceName: 'Young Jamal',
      state: 'queued',
    }),
  );
}

const DEMO_VOICES: VoiceOption[] = [
  { id: '6OzrBCQf8cjERkYgzSg8', name: 'Young Jamal' },
  { id: 'sLrx8Qa7QJA2axkeEE3K', name: 'Rosius (your cloned voice)' },
];

const CanvasInner: React.FC<NodeStudioCanvasProps> = ({ jobId, onClose, onOpenRecorder }) => {
  const demo = isLocalDemo(jobId);
  const { zoomIn, zoomOut, fitView, screenToFlowPosition } = useReactFlow();

  const [graph, setGraph] = useState<StudioGraph | null>(null);
  const [rfNodes, setRfNodes] = useState<Node<StudioNodeCardData>[]>([]);
  const [previews, setPreviews] = useState<Record<string, NodePreviewMedia>>({});
  const [voices, setVoices] = useState<VoiceOption[]>([]);
  const [brandKits, setBrandKits] = useState<ResolvedBrandKit[]>([]);
  const [brandKitsOpen, setBrandKitsOpen] = useState(false);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeIds, setSelectedEdgeIds] = useState<Set<string>>(new Set());
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [snapToGrid, setSnapToGrid] = useState(true);
  const [telemetry, setTelemetry] = useState<TelemetryEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState('');
  const [wsLive, setWsLive] = useState(false);

  const graphRef = useRef<StudioGraph | null>(null);
  graphRef.current = graph;

  const flash = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? '' : cur)), 3200);
  }, []);

  const pushTelemetry = useCallback((entry: TelemetryEntry) => {
    setTelemetry((prev) => [...prev.slice(-79), entry]);
  }, []);

  const refreshNodePreview = useCallback(
    async (nodeId: string) => {
      if (demo) return;
      try {
        const res: any = await (studioGraph as any).getNodeArtifact({ jobId, nodeId });
        const arts: Array<{ contentType: string; url?: string }> = res?.artifacts ?? [];
        const targetKind = graphRef.current?.nodes.find((n) => n.id === nodeId)?.kind;
        const audioUrl = arts.find((a) => a.contentType?.startsWith('audio/') || (targetKind === 'music' && a.contentType === 'video/mp4'))?.url;
        const videoUrl = targetKind === 'music' ? undefined : arts.find((a) => a.contentType?.startsWith('video/'))?.url;
        const imageUrls = arts.filter((a) => a.contentType?.startsWith('image/') && a.url).map((a) => a.url!);
        const scenes = Array.isArray(res?.output?.data?.spec?.scenes)
          ? res.output.data.spec.scenes.map((s: any) => ({ id: s.id, kind: s.kind, title: s.title ?? s.heading }))
          : undefined;
        const generatedPrompt = typeof res?.output?.data?.generatedPrompt === 'string' ? res.output.data.generatedPrompt : undefined;
        setPreviews((prev) => ({
          ...prev,
          [nodeId]: { audioUrl, videoUrl, imageUrls, scenes, durationMs: res?.output?.durationMs, generatedPrompt },
        }));
      } catch {}
    },
    [jobId, demo],
  );

  const loadGraph = useCallback(async () => {
    setLoading(true);
    setError('');
    if (demo) {
      setGraph(buildDemoGraph());
      setVoices(DEMO_VOICES);
      setDirty(false);
      setLoading(false);
      setWsLive(true);
      return;
    }
    try {
      const [res, voiceList] = await Promise.all([
        (studioGraph as any).getGraph({ jobId }),
        (explainer as any).voices().catch(() => []),
      ]);
      const loaded = res.graph as StudioGraph;
      const spaced = hasNodeOverlap(loaded) ? autoLayoutGraph(loaded) : loaded;
      setGraph(spaced);
      setVoices(Array.isArray(voiceList) ? voiceList : []);
      setDirty(spaced !== loaded);
      setTimeout(() => fitView({ padding: 0.16, duration: 240 }), 60);
      // Best-effort prefetch media previews for completed nodes
      for (const n of loaded.nodes) {
        if (n.status === 'done' || n.status === 'cached') refreshNodePreview(n.id);
      }
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setLoading(false);
    }
  }, [jobId, demo, refreshNodePreview]);

  useEffect(() => {
    loadGraph();
  }, [loadGraph]);

  // Subscribe to live `nodeStatus` events on the existing `explainer-progress` WebSocket
  useEffect(() => {
    if (demo) return;
    let unsub: (() => void) | null = null;
    let cancelled = false;
    (async () => {
      try {
        const channel: any = await (studioGraph as any).watchGraph({ jobId });
        if (cancelled || !channel?.subscribe) return;
        unsub = channel.subscribe((ev: any) => {
          if (ev?.type !== 'node-status' || ev?.jobId !== jobId) return;
          pushTelemetry({
            at: ev.at ?? new Date().toISOString(),
            nodeId: ev.nodeId,
            status: ev.status,
            cacheKey: ev.cacheKey,
            error: ev.error,
          });
          setGraph((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              nodes: prev.nodes.map((n) =>
                n.id === ev.nodeId
                  ? {
                      ...n,
                      status: ev.status as StudioNodeStatus,
                      ...(ev.cacheKey ? { cacheKey: ev.cacheKey } : {}),
                      ...(ev.outputKey ? { outputKey: ev.outputKey } : {}),
                      error: ev.error,
                      updatedAt: ev.at,
                    }
                  : n,
              ),
            };
          });
          if (ev.status === 'done' || ev.status === 'cached' || ev.status === 'awaiting-input') refreshNodePreview(ev.nodeId);
        });
        setWsLive(true);
      } catch {
        setWsLive(false);
      }
    })();
    return () => {
      cancelled = true;
      try { unsub?.(); } catch {}
    };
  }, [jobId, demo, pushTelemetry, refreshNodePreview]);

  const simulateDemoRun = useCallback(
    async (nodeIds: string[], force = false) => {
      for (const id of nodeIds) {
        const current = graphRef.current?.nodes.find((n) => n.id === id);
        const willCache = !force && current && (current.status === 'done' || current.status === 'cached');
        const nextRunning: StudioNodeStatus = willCache ? 'cached' : 'running';
        pushTelemetry({ at: new Date().toISOString(), nodeId: id, status: nextRunning, cacheKey: current?.cacheKey });
        setGraph((prev) =>
          prev
            ? { ...prev, nodes: prev.nodes.map((n) => (n.id === id ? { ...n, status: nextRunning } : n)) }
            : prev,
        );
        await new Promise((r) => setTimeout(r, willCache ? 120 : 340));
        const hash = current?.cacheKey ?? `demo_${id}_${Date.now().toString(36)}`;
        setGraph((prev) =>
          prev
            ? {
                ...prev,
                nodes: prev.nodes.map((n) => {
                  if (n.id !== id) return n;
                  const finalStatus: StudioNodeStatus = willCache
                    ? 'cached'
                    : n.kind === 'voice' && (n.provider === 'self' || n.provider === 'self-record')
                    ? 'awaiting-input'
                    : 'done';
                  pushTelemetry({
                    at: new Date().toISOString(),
                    nodeId: id,
                    status: finalStatus,
                    cacheKey: hash,
                    durationMs: willCache ? 12 : 340,
                  });
                  return { ...n, status: finalStatus, cacheKey: hash };
                }),
              }
            : prev,
        );
      }
    },
    [pushTelemetry],
  );

  const handleSave = useCallback(async (): Promise<boolean> => {
    const current = graphRef.current;
    if (!current) return false;
    if (demo) {
      setDirty(false);
      flash('Saved in local demo mode');
      return true;
    }
    setBusy('save');
    setError('');
    try {
      const res = (await (studioGraph as any).saveGraph({ jobId, graph: current })) as { ok: boolean; graph: StudioGraph };
      setGraph(res.graph);
      setDirty(false);
      flash('Graph saved to S3');
      return true;
    } catch (e: any) {
      setError(e?.message ?? String(e));
      return false;
    } finally {
      setBusy('');
    }
  }, [jobId, demo, flash]);

  const handleRunGraph = useCallback(
    async (force = false) => {
      if (dirty) {
        const ok = await handleSave();
        if (!ok) return;
      }
      if (demo && graphRef.current) {
        setBusy(force ? 'force-run' : 'run-graph');
        flash(force ? 'Demo: force re-running all nodes…' : 'Demo: executing DAG…');
        await simulateDemoRun(graphRef.current.nodes.map((n) => n.id), force);
        setBusy('');
        flash('Demo run complete');
        return;
      }
      setBusy(force ? 'force-run' : 'run-graph');
      setError('');
      try {
        await (studioGraph as any).runGraph({ jobId, force });
        flash(force ? 'Force re-run queued for all nodes' : 'Graph execution queued');
      } catch (e: any) {
        setError(e?.message ?? String(e));
      } finally {
        setBusy('');
      }
    },
    [dirty, handleSave, demo, simulateDemoRun, jobId, flash],
  );

  const handleRunNode = useCallback(
    async (nodeId: string, force = false) => {
      if (dirty) {
        const ok = await handleSave();
        if (!ok) return;
      }
      if (demo) {
        setBusy('run-node');
        await simulateDemoRun([nodeId], true);
        setBusy('');
        flash(`Demo: finished "${nodeId}"`);
        return;
      }
      setBusy('run-node');
      setError('');
      try {
        await (studioGraph as any).runNode({ jobId, nodeId, force });
        flash(force ? `Regenerating "${nodeId}"…` : `Queued node "${nodeId}"`);
      } catch (e: any) {
        setError(e?.message ?? String(e));
      } finally {
        setBusy('');
      }
    },
    [dirty, handleSave, demo, simulateDemoRun, jobId, flash],
  );

  const handleGeneratePrompt = useCallback(
    async (nodeId: string) => {
      if (dirty) {
        const ok = await handleSave();
        if (!ok) return;
      }
      const targetNode = graphRef.current?.nodes.find((n) => n.id === nodeId);
      if (!targetNode) return;
      if (demo) {
        const src = graphRef.current?.nodes.find((n) => n.kind === 'source');
        const topic = src && src.kind === 'source' ? src.config.topic : 'Technical Explainer';
        const prompt =
          targetNode.kind === 'music'
            ? `30-second instrumental background soundtrack for "${topic}". Sleek minimal ambient electronic bed, 88-96 BPM, warm felt synth pads, soft plucked arpeggio. Instrumental only, no vocals, clean mix bed for voiceover.`
            : `Create a high-contrast vertical 9:16 obsidian background plate for "${topic}". Subtle warm amber and sky-cyan rim lighting, generous negative space for Remotion typography. Strictly no embedded text, no logos, no watermarks.`;
        setGraph((prev) =>
          prev
            ? {
                ...prev,
                nodes: prev.nodes.map((n) =>
                  n.id === nodeId && (n.kind === 'visual' || n.kind === 'music')
                    ? ({ ...n, status: 'awaiting-input', config: { ...n.config, generatedPrompt: prompt } } as StudioNode)
                    : n,
                ),
              }
            : prev,
        );
        flash(`Generated Ultra prompt for "${nodeId}"`);
        return;
      }
      setBusy('prompt');
      setError('');
      try {
        const res = await (studioGraph as any).generateNodePrompt({ jobId, nodeId });
        if (res?.graph) setGraph(res.graph);
        if (res?.generatedPrompt) {
          setPreviews((prev) => ({
            ...prev,
            [nodeId]: { ...prev[nodeId], generatedPrompt: res.generatedPrompt },
          }));
        }
        setDirty(false);
        flash(`Generated prompt for "${nodeId}" — click Copy Prompt!`);
      } catch (e: any) {
        setError(e?.message ?? String(e));
      } finally {
        setBusy('');
      }
    },
    [dirty, handleSave, demo, jobId, flash],
  );

  const handleUploadNodeAsset = useCallback(
    async (nodeId: string, file: File) => {
      const targetNode = graphRef.current?.nodes.find((n) => n.id === nodeId);
      if (!targetNode) return;
      const mime = file.type || (file.name.endsWith('.mp4') ? 'video/mp4' : file.name.endsWith('.wav') ? 'audio/wav' : file.name.endsWith('.mp3') ? 'audio/mpeg' : 'image/png');
      const promptUsed =
        targetNode.kind === 'visual'
          ? targetNode.config.generatedPrompt ?? targetNode.config.promptOverride
          : targetNode.kind === 'music'
          ? targetNode.config.generatedPrompt ?? targetNode.config.prompt
          : undefined;

      if (demo) {
        const blobUrl = URL.createObjectURL(file);
        setPreviews((prev) => ({
          ...prev,
          [nodeId]: {
            ...prev[nodeId],
            ...(mime.startsWith('audio/') || targetNode.kind === 'music' ? { audioUrl: blobUrl } : {}),
            ...(targetNode.kind !== 'music' && mime.startsWith('video/') ? { videoUrl: blobUrl } : {}),
            ...(mime.startsWith('image/') ? { imageUrls: [blobUrl] } : {}),
          },
        }));
        setGraph((prev) =>
          prev
            ? {
                ...prev,
                nodes: prev.nodes.map((n) =>
                  n.id === nodeId && (n.kind === 'visual' || n.kind === 'music')
                    ? ({
                        ...n,
                        status: 'done',
                        cacheKey: `upload_${Date.now().toString(36)}`,
                        config: {
                          ...n.config,
                          uploadedAssetKey: `demo/${file.name}`,
                          uploadedFilename: file.name,
                          uploadedContentType: mime,
                          ...(n.kind === 'music' ? { enabled: true } : {}),
                        },
                      } as StudioNode)
                    : n,
                ),
              }
            : prev,
        );
        pushTelemetry({ at: new Date().toISOString(), nodeId, status: 'done', cacheKey: `upload_${file.name}`, durationMs: 0 });
        flash(`Attached ${file.name} to "${nodeId}"`);
        return;
      }

      if (!demo && dirty) {
        const ok = await handleSave();
        if (!ok) return;
      }

      setError('');
      try {
        const { uploadUrl, s3Key, contentType, filename } = await (studioGraph as any).createNodeUploadUrl({
          jobId,
          nodeId,
          filename: file.name,
          contentType: mime,
        });
        const putRes = await fetch(uploadUrl, {
          method: 'PUT',
          headers: { 'Content-Type': contentType },
          body: file,
        });
        if (!putRes.ok) throw new Error(`S3 upload failed (HTTP ${putRes.status})`);
        const attached = await (studioGraph as any).attachNodeAsset({
          jobId,
          nodeId,
          s3Key,
          filename,
          contentType,
          promptUsed,
        });
        if (attached?.graph) setGraph(attached.graph);
        if (attached?.previewUrl) {
          setPreviews((prev) => ({
            ...prev,
            [nodeId]: {
              ...prev[nodeId],
              ...(contentType.startsWith('audio/') || targetNode.kind === 'music' ? { audioUrl: attached.previewUrl } : {}),
              ...(targetNode.kind !== 'music' && contentType.startsWith('video/') ? { videoUrl: attached.previewUrl } : {}),
              ...(contentType.startsWith('image/') ? { imageUrls: [attached.previewUrl] } : {}),
            },
          }));
        }
        setDirty(false);
        flash(`Uploaded ${filename} → "${nodeId}" ready`);
      } catch (e: any) {
        setError(e?.message ?? String(e));
      }
    },
    [demo, dirty, handleSave, jobId, flash, pushTelemetry],
  );

  const handleRunFromNode = useCallback(
    async (nodeId: string) => {
      if (dirty) {
        const ok = await handleSave();
        if (!ok) return;
      }
      if (demo && graphRef.current) {
        setBusy('run-from');
        const g = graphRef.current;
        const visited = new Set<string>([nodeId]);
        const q = [nodeId];
        while (q.length) {
          const cur = q.shift()!;
          for (const e of g.edges) if (e.from === cur && !visited.has(e.to)) { visited.add(e.to); q.push(e.to); }
        }
        const ids = g.nodes.map((n) => n.id).filter((id) => visited.has(id));
        await simulateDemoRun(ids, true);
        setBusy('');
        flash(`Demo: ran "${nodeId}" + ${Math.max(0, ids.length - 1)} downstream node(s)`);
        return;
      }
      setBusy('run-from');
      setError('');
      try {
        const res = await (studioGraph as any).runFromNode({ jobId, nodeId });
        const count = res?.affectedNodeIds?.length ?? 1;
        flash(`Queued "${nodeId}" + ${Math.max(0, count - 1)} downstream node(s)`);
      } catch (e: any) {
        setError(e?.message ?? String(e));
      } finally {
        setBusy('');
      }
    },
    [dirty, handleSave, demo, simulateDemoRun, jobId, flash],
  );

  const handleAutoLayout = useCallback(() => {
    setGraph((prev) => (prev ? autoLayoutGraph(prev) : prev));
    setDirty(true);
    setTimeout(() => fitView({ padding: 0.2, duration: 280 }), 40);
    flash('Applied Dagre LR auto-layout');
  }, [flash, fitView]);

  const handleChangeNode = useCallback((updated: StudioNode) => {
    setGraph((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        nodes: prev.nodes.map((n) => (n.id === updated.id ? updated : n)),
      };
    });
    setDirty(true);
  }, []);

  const handleQuickSwapProvider = useCallback(
    (nodeId: string, provider: string, model: string) => {
      setGraph((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          nodes: prev.nodes.map((n) => {
            if (n.id !== nodeId) return n;
            const extra =
              n.kind === 'voice'
                ? { mode: provider === 'self' || provider === 'self-record' ? 'self' : 'ai' }
                : {};
            return {
              ...n,
              provider,
              model,
              status: 'idle' as const,
              config: { ...(n.config as Record<string, unknown>), ...extra },
            } as StudioNode;
          }),
        };
      });
      setDirty(true);
      flash(`Swapped "${nodeId}" → ${provider} / ${model}`);
    },
    [flash],
  );

  const handleAddNodeAt = useCallback(
    (item: PaletteItem, position?: { x: number; y: number }) => {
      setGraph((prev) => {
        if (!prev) return prev;
        const existing = new Set(prev.nodes.map((n) => n.id));
        const id = nextNodeId(existing, item.kind);
        const pos = position ?? {
          x: 260 + (prev.nodes.length % 4) * 60,
          y: 120 + (prev.nodes.length % 5) * 70,
        };
        const created = item.create(id, { x: Math.round(pos.x), y: Math.round(pos.y) });
        setSelectedNodeId(id);
        return { ...prev, nodes: [...prev.nodes, created] };
      });
      setDirty(true);
      flash(`Added ${item.title}`);
    },
    [flash],
  );

  const handleDuplicateNode = useCallback(
    (nodeId: string) => {
      setGraph((prev) => {
        if (!prev) return prev;
        const orig = prev.nodes.find((n) => n.id === nodeId);
        if (!orig) return prev;
        const existing = new Set(prev.nodes.map((n) => n.id));
        const id = nextNodeId(existing, orig.kind);
        const clone: StudioNode = {
          ...(JSON.parse(JSON.stringify(orig)) as StudioNode),
          id,
          label: `${orig.label} (Copy)`.slice(0, 80),
          status: 'idle',
          cacheKey: undefined,
          outputKey: undefined,
          position: { x: orig.position.x + 36, y: orig.position.y + 64 },
        };
        // Duplicate incoming edges so the A/B branch receives the same upstream inputs
        const incoming = prev.edges
          .filter((e) => e.to === nodeId)
          .map((e) => ({
            ...e,
            id: `e-${e.from}-${id}-${Date.now().toString(36).slice(-4)}`,
            to: id,
          }));
        setSelectedNodeId(id);
        return {
          ...prev,
          nodes: [...prev.nodes, clone],
          edges: [...prev.edges, ...incoming],
        };
      });
      setDirty(true);
      flash(`Duplicated "${nodeId}" for A/B branching`);
    },
    [flash],
  );

  const handleDeleteNode = useCallback(
    (nodeId: string) => {
      setGraph((prev) => {
        if (!prev) return prev;
        if (prev.nodes.length <= 1) {
          flash('Cannot delete the last remaining node');
          return prev;
        }
        return {
          ...prev,
          nodes: prev.nodes.filter((n) => n.id !== nodeId),
          edges: prev.edges.filter((e) => e.from !== nodeId && e.to !== nodeId),
        };
      });
      setSelectedNodeId((cur) => (cur === nodeId ? null : cur));
      setDirty(true);
      flash(`Deleted node "${nodeId}"`);
    },
    [flash],
  );

  useEffect(() => {
    if (demo) return;
    (studioGraph as any)
      .listBrandKits?.()
      .then((res: any) => {
        if (Array.isArray(res?.kits)) setBrandKits(res.kits);
      })
      .catch(() => {});
  }, [demo]);

  const handleGenerateHookVariants = useCallback(
    async (scriptNodeId: string) => {
      if (demo) {
        flash('Demo mode: 3 Hook Variants require a live job.');
        return;
      }
      setBusy('hooks');
      setError('');
      try {
        const res = await (studioGraph as any).generateHookVariants({ jobId, scriptNodeId });
        if (res?.graph) {
          const laidOut = autoLayoutGraph(res.graph as StudioGraph);
          setGraph(laidOut);
          await studioGraph.saveGraph({ jobId, graph: laidOut }).catch(() => {});
          setDirty(false);
          setTimeout(() => fitView({ padding: 0.16, duration: 300 }), 80);
          flash('⚡ Generated 3 Hook Variants sharing cached Visual & Music nodes!');
        }
      } catch (e: any) {
        setError(e?.message ?? 'Failed to generate hook variants');
      } finally {
        setBusy('');
      }
    },
    [demo, jobId, fitView, flash],
  );

  const handleOpenRecorder = useCallback(() => {
    if (onOpenRecorder) onOpenRecorder(jobId);
    else onClose();
  }, [onOpenRecorder, jobId, onClose]);

  // Sync `graph.nodes` -> `rfNodes` in-place (preserving React Flow's internal `measured` / `dragging` state)
  useEffect(() => {
    if (!graph) {
      setRfNodes([]);
      return;
    }
    setRfNodes((prev) => {
      const prevById = new Map(prev.map((n) => [n.id, n]));
      return graph.nodes.map((node) => {
        const existing = prevById.get(node.id);
        return {
          ...(existing ?? {}),
          id: node.id,
          type: 'studioNode',
          position: existing?.dragging ? existing.position : node.position,
          selected: node.id === selectedNodeId,
          data: {
            node,
            preview: previews[node.id],
            onRunNode: handleRunNode,
            onRunFromNode: handleRunFromNode,
            onDuplicateNode: handleDuplicateNode,
            onDeleteNode: handleDeleteNode,
            onQuickSwapProvider: handleQuickSwapProvider,
            onUploadAsset: handleUploadNodeAsset,
            onOpenRecorder: handleOpenRecorder,
          },
        };
      });
    });
  }, [
    graph,
    previews,
    selectedNodeId,
    handleRunNode,
    handleRunFromNode,
    handleDuplicateNode,
    handleDeleteNode,
    handleQuickSwapProvider,
    handleUploadNodeAsset,
    handleOpenRecorder,
  ]);

  const rfEdges: Edge<GlowingEdgeData>[] = useMemo(() => {
    if (!graph) return [];
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    return graph.edges.map((edge) => {
      const upstream = byId.get(edge.from);
      const downstream = byId.get(edge.to);
      const sourceHandle = (edge.sourceHandle ?? (upstream ? defaultSourceHandle(upstream.kind) : 'context')) as PortType;
      const targetHandle = (edge.targetHandle ??
        (upstream && downstream ? defaultTargetHandle(upstream.kind, downstream.kind) : sourceHandle)) as PortType;
      return {
        id: edge.id,
        type: 'glowing',
        source: edge.from,
        target: edge.to,
        sourceHandle,
        targetHandle,
        selected: selectedEdgeIds.has(edge.id),
        data: {
          portType: sourceHandle,
          running: upstream?.status === 'running',
          active: upstream?.status === 'done',
          cached: upstream?.status === 'cached',
        },
      };
    });
  }, [graph, selectedEdgeIds]);

  const onNodesChange = useCallback((changes: NodeChangeset<Node<StudioNodeCardData>>) => {
    setRfNodes((nds) => changes.applyTo(nds));
  }, []);

  const onEdgesChange = useCallback((changes: EdgeChangeset<Edge<GlowingEdgeData>>) => {
    const removals = changes.getByType('remove');
    if (removals.length > 0) {
      const removedIds = new Set(removals.map((r) => r.id));
      setGraph((prev) => (prev ? { ...prev, edges: prev.edges.filter((e) => !removedIds.has(e.id)) } : prev));
      setDirty(true);
    }
    const selections = changes.getByType('select');
    if (selections.length > 0) {
      setSelectedEdgeIds((prev) => {
        const next = new Set(prev);
        for (const s of selections) {
          if (s.selected) next.add(s.id);
          else next.delete(s.id);
        }
        return next;
      });
    }
  }, []);

  const onNodeDragStop = useCallback((_event: unknown, dragged: Node<StudioNodeCardData>) => {
    const nextPos = { x: Math.round(dragged.position.x), y: Math.round(dragged.position.y) };
    setGraph((prev) =>
      prev
        ? { ...prev, nodes: prev.nodes.map((n) => (n.id === dragged.id ? { ...n, position: nextPos } : n)) }
        : prev,
    );
    setDirty(true);
  }, []);

  const isValidConnection = useCallback(
    (conn: Connection | Edge) => isPortCompatible(conn.source, conn.sourceHandle, conn.target, conn.targetHandle),
    [],
  );

  const onConnect = useCallback(
    (conn: Connection) => {
      if (!conn.source || !conn.target) return;
      if (!isPortCompatible(conn.source, conn.sourceHandle, conn.target, conn.targetHandle)) {
        flash('Incompatible port types — connect matching port colors');
        return;
      }
      setGraph((prev) => {
        if (!prev) return prev;
        const dup = prev.edges.some(
          (e) =>
            e.from === conn.source &&
            e.to === conn.target &&
            e.sourceHandle === conn.sourceHandle &&
            e.targetHandle === conn.targetHandle,
        );
        if (dup) return prev;
        const id = `e-${conn.source}-${conn.target}-${Date.now().toString(36).slice(-4)}`;
        return {
          ...prev,
          edges: [
            ...prev.edges,
            {
              id,
              from: conn.source!,
              to: conn.target!,
              ...(conn.sourceHandle ? { sourceHandle: conn.sourceHandle } : {}),
              ...(conn.targetHandle ? { targetHandle: conn.targetHandle } : {}),
            },
          ],
        };
      });
      setDirty(true);
    },
    [flash],
  );

  // Keyboard shortcuts: Cmd+K (Quick Add), Cmd+S (Save), Cmd+Enter (Run), Delete/Backspace (Remove selected)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput = !!target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName);

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setQuickAddOpen((v) => !v);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        handleSave();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        handleRunGraph(false);
        return;
      }
      if (!inInput && (e.key === 'Delete' || e.key === 'Backspace')) {
        if (selectedEdgeIds.size > 0) {
          e.preventDefault();
          const drop = new Set(selectedEdgeIds);
          setGraph((prev) => (prev ? { ...prev, edges: prev.edges.filter((edge) => !drop.has(edge.id)) } : prev));
          setSelectedEdgeIds(new Set());
          setDirty(true);
        } else if (selectedNodeId) {
          e.preventDefault();
          handleDeleteNode(selectedNodeId);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleSave, handleRunGraph, handleDeleteNode, selectedNodeId, selectedEdgeIds]);

  const onDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  }, []);

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      const key = e.dataTransfer.getData(PALETTE_DRAG_MIME);
      if (!key) return;
      const item = PALETTE_ITEMS.find((p) => p.key === key);
      if (!item) return;
      const pos = screenToFlowPosition({ x: e.clientX, y: e.clientY });
      handleAddNodeAt(item, pos);
    },
    [screenToFlowPosition, handleAddNodeAt],
  );

  const selectedNode = useMemo(
    () => graph?.nodes.find((n) => n.id === selectedNodeId) ?? null,
    [graph, selectedNodeId],
  );

  const title = useMemo(() => {
    const src = graph?.nodes.find((n) => n.kind === 'source');
    return src && src.kind === 'source' ? src.config.topic : jobId;
  }, [graph, jobId]);

  const btnCls =
    'px-3 py-1.5 rounded-xl border border-zinc-800 bg-zinc-950/90 hover:border-zinc-600 text-xs font-medium text-zinc-200 transition disabled:opacity-40';

  return (
    <div className="fixed inset-0 z-50 bg-[#050608] text-white flex flex-col">
      {/* Top Toolbar */}
      <header className="h-14 px-4 border-b border-zinc-800/90 bg-black/90 backdrop-blur-xl flex items-center justify-between gap-3 shrink-0 z-30 overflow-hidden">
        <div className="flex items-center gap-3 min-w-0 flex-1">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 rounded-xl border border-zinc-800 hover:border-zinc-600 text-xs text-zinc-300 hover:text-white transition shrink-0"
          >
            ← Back to Studio
          </button>
          <div className="min-w-0 flex-1 flex items-center gap-2 overflow-hidden">
            <span className="text-sm font-semibold text-white truncate">{title}</span>
            <span className="hidden lg:inline font-mono text-[11px] px-2 py-0.5 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-400 shrink-0">
              {jobId}
            </span>
            <span className={`hidden sm:inline-flex items-center gap-1.5 text-[10px] font-mono shrink-0 ${wsLive ? 'text-emerald-400' : 'text-zinc-500'}`}>
              <span className={`w-1.5 h-1.5 rounded-full ${wsLive ? 'bg-emerald-400 animate-pulse' : 'bg-zinc-600'}`} />
              {wsLive ? 'Live' : 'Offline'}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button type="button" className={btnCls} onClick={() => setBrandKitsOpen(true)} disabled={!!busy}>
            🎨 Brand Kits
          </button>
          <button type="button" className={btnCls} onClick={handleAutoLayout} disabled={!graph || !!busy}>
            ⊞ Auto-Layout
          </button>
          <button type="button" className={btnCls} onClick={handleSave} disabled={!graph || !dirty || !!busy}>
            {busy === 'save' ? 'Saving…' : dirty ? 'Save Graph*' : 'Saved'}
          </button>
          <button type="button" className={btnCls} onClick={() => handleRunGraph(true)} disabled={!graph || !!busy}>
            {busy === 'force-run' ? 'Queueing…' : '↻ Force Re-Run'}
          </button>
          <button
            type="button"
            onClick={() => handleRunGraph(false)}
            disabled={!graph || !!busy}
            className="px-4 py-1.5 rounded-xl bg-gradient-to-r from-[#FF7A18] to-[#FF3D81] hover:opacity-95 text-white text-xs font-semibold shadow-lg shadow-orange-500/20 transition disabled:opacity-40"
          >
            {busy === 'run-graph' ? 'Queueing…' : '▶ Run Graph'}
          </button>
        </div>
      </header>

      {/* Error / Toast banners */}
      {error && (
        <div className="px-4 py-2 bg-rose-500/15 border-b border-rose-500/40 text-xs font-mono text-rose-300 flex items-center justify-between z-30">
          <span>{error}</span>
          <button type="button" className="text-rose-200 hover:text-white" onClick={() => setError('')}>✕</button>
        </div>
      )}
      {toast && !error && (
        <div className="px-4 py-1.5 bg-gradient-to-r from-[#FF7A18]/15 to-[#FF3D81]/15 border-b border-[#FF7A18]/30 text-xs font-mono text-orange-100 z-30">
          {toast}
        </div>
      )}

      {/* Main Canvas + Floating Palette + Inspector */}
      <div className="flex-1 flex min-h-0 relative">
        <div
          className="flex-1 h-full relative"
          onDragOver={onDragOver}
          onDrop={onDrop}
          onContextMenu={(e) => {
            if ((e.target as HTMLElement)?.closest('.react-flow__node')) return;
            e.preventDefault();
            setQuickAddOpen(true);
          }}
        >
          <NodePalette
            open={paletteOpen}
            onToggle={() => setPaletteOpen((v) => !v)}
            onAddNode={(item) => handleAddNodeAt(item)}
          />

          {loading ? (
            <div className="h-full flex items-center justify-center text-sm font-mono text-zinc-500">
              Loading Studio Graph…
            </div>
          ) : (
            <ReactFlow
              nodes={rfNodes}
              edges={rfEdges}
              nodeTypes={nodeTypes}
              edgeTypes={edgeTypes}
              onNodesChange={onNodesChange}
              onEdgesChange={onEdgesChange}
              onNodeDragStop={onNodeDragStop}
              onConnect={onConnect}
              isValidConnection={isValidConnection}
              onNodeClick={(_, n) => {
                setSelectedNodeId(n.id);
                setSelectedEdgeIds(new Set());
              }}
              onPaneClick={() => {
                setSelectedNodeId(null);
                setSelectedEdgeIds(new Set());
              }}
              snapToGrid={snapToGrid}
              snapGrid={[20, 20]}
              fitView
              fitViewOptions={{ padding: 0.2 }}
              className="dark"
              proOptions={{ hideAttribution: true }}
            >
              <Background gap={28} size={1.2} color="#27272A" />
              <MiniMap
                className="!bg-zinc-950/90 !border !border-zinc-800 !rounded-2xl !bottom-20 !right-4"
                maskColor="rgba(0,0,0,0.68)"
                nodeColor="#52525B"
              />
            </ReactFlow>
          )}

          {graph && (
            <ExecutionBar
              nodes={graph.nodes}
              telemetry={telemetry}
              snapToGrid={snapToGrid}
              onToggleSnap={() => setSnapToGrid((v) => !v)}
              onZoomIn={() => zoomIn({ duration: 180 })}
              onZoomOut={() => zoomOut({ duration: 180 })}
              onFitView={() => fitView({ padding: 0.2, duration: 240 })}
              onOpenQuickAdd={() => setQuickAddOpen(true)}
            />
          )}
        </div>

        {selectedNode && (
          <NodeInspector
            jobId={jobId}
            node={selectedNode}
            voices={voices}
            brandKits={brandKits}
            dirty={dirty}
            busy={busy}
            onChangeNode={handleChangeNode}
            onSave={handleSave}
            onRunNode={handleRunNode}
            onRunFromNode={handleRunFromNode}
            onGeneratePrompt={handleGeneratePrompt}
            onGenerateHookVariants={handleGenerateHookVariants}
            onUploadAsset={handleUploadNodeAsset}
            onOpenBrandKits={() => setBrandKitsOpen(true)}
            onOpenRecorder={handleOpenRecorder}
            onClose={() => setSelectedNodeId(null)}
          />
        )}
      </div>

      <BrandKitModal
        open={brandKitsOpen}
        onClose={() => setBrandKitsOpen(false)}
        onUpdated={(kits) => setBrandKits(kits)}
      />

      <QuickAddModal
        open={quickAddOpen}
        onClose={() => setQuickAddOpen(false)}
        onSelect={(item) => handleAddNodeAt(item)}
      />
    </div>
  );
};

export const NodeStudioCanvas: React.FC<NodeStudioCanvasProps> = (props) => (
  <ReactFlowProvider>
    <CanvasInner {...props} />
  </ReactFlowProvider>
);
