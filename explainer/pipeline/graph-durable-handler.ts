/**
 * Durable Studio Graph Handler (`explainer/pipeline/graph-durable-handler.ts`).
 *
 * AWS Lambda Durable Function entry point for executing a `StudioGraph` with
 * S3 content-addressed artifact caching, parallel layer execution, and optional
 * 13-day `waitForCallback` pause when a `voice` node uses `provider: 'self'`.
 */
import { withDurableExecution } from '@aws/durable-execution-sdk-js';
import { S3Client } from '@aws-sdk/client-s3';
import { createDefaultAdapterRegistry } from '../graph/adapters';
import { executeGraph, type ExecuteGraphMode, type NodeStatusEvent } from '../graph/executor';
import { defaultGraphForJob, type JobLike } from '../graph/schema';
import { S3GraphArtifactStore } from '../graph/store';

export interface GraphDurableInput {
  jobId: string;
  mode: ExecuteGraphMode;
  targetNodeId?: string;
  force?: boolean;
  job?: JobLike;
  reportUrl?: string;
  progressToken?: string;
}

const region = process.env.AWS_REGION ?? 'us-east-2';
const BUCKET = process.env.EXPLAINER_BUCKET ?? '';
const s3 = new S3Client({ region });

export const handler = withDurableExecution(async (input: GraphDurableInput, context) => {
  if (!BUCKET) throw new Error('EXPLAINER_BUCKET is not set');
  const store = new S3GraphArtifactStore(s3, BUCKET);

  const graph = await context.step('load-graph', async () => {
    const existing = await store.readGraph(input.jobId);
    if (existing) return existing;
    if (!input.job) throw new Error(`No graph.json found for job "${input.jobId}" and no job metadata supplied.`);
    const generated = defaultGraphForJob(input.job);
    await store.writeGraph(input.jobId, generated);
    return generated;
  });

  const events: NodeStatusEvent[] = [];

  const result = await context.step('execute-graph', async () =>
    executeGraph(graph, {
      mode: input.mode,
      targetNodeId: input.targetNodeId,
      force: input.force,
      store,
      registry: createDefaultAdapterRegistry(),
      job: input.job,
      onEvent: (ev) => {
        events.push(ev);
      },
    }),
  );

  return {
    jobId: input.jobId,
    mode: input.mode,
    status: result.status,
    executedNodeIds: result.executedNodeIds,
    cachedNodeIds: result.cachedNodeIds,
    pausedNodeIds: result.pausedNodeIds,
    eventCount: events.length,
  };
});
