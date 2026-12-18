/**
 * Content-Addressed Artifact Store (`explainer/graph/store.ts`).
 *
 * Persists studio graphs (`explainer/<jobId>/graph.json`) and content-addressed
 * node outputs (`explainer/<jobId>/nodes/<nodeId>/<cacheKey>/output.json` + media files)
 * with both an S3 implementation and an in-memory implementation for unit tests.
 */
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { StudioGraphSchema, type StudioGraph, type StudioNodeKind } from './schema';

export interface NodeArtifactRef {
  name: string;
  key: string;
  contentType: string;
  bytes?: number;
  url?: string;
}

export interface NodeOutputRecord {
  cacheKey: string;
  nodeId: string;
  kind: StudioNodeKind;
  provider: string;
  model: string;
  data: Record<string, unknown>;
  artifacts: NodeArtifactRef[];
  durationMs: number;
  createdAt: string;
}

export const nodeArtifactPrefix = (jobId: string, nodeId: string, cacheKey: string) =>
  `explainer/${jobId}/nodes/${nodeId}/${cacheKey}`;

export const nodeOutputKey = (jobId: string, nodeId: string, cacheKey: string) =>
  `${nodeArtifactPrefix(jobId, nodeId, cacheKey)}/output.json`;

export const graphKeyFor = (jobId: string) => `explainer/${jobId}/graph.json`;

export interface GraphArtifactStore {
  hasCachedOutput(jobId: string, nodeId: string, cacheKey: string): Promise<boolean>;
  readCachedOutput(jobId: string, nodeId: string, cacheKey: string): Promise<NodeOutputRecord | null>;
  readOutputByKey(outputKey: string): Promise<NodeOutputRecord | null>;
  writeNodeOutput(jobId: string, nodeId: string, cacheKey: string, record: NodeOutputRecord): Promise<string>;
  writeBinaryArtifact(
    jobId: string,
    nodeId: string,
    cacheKey: string,
    filename: string,
    body: Buffer | Uint8Array,
    contentType: string,
  ): Promise<string>;
  readGraph(jobId: string): Promise<StudioGraph | null>;
  writeGraph(jobId: string, graph: StudioGraph): Promise<string>;
  getSignedArtifactUrl(key: string, expiresInSeconds?: number): Promise<string>;
  getSignedUploadUrl(key: string, contentType: string, expiresInSeconds?: number): Promise<string>;
  writeJobJson(jobId: string, relPath: string, data: unknown): Promise<string>;
  readJobJson<T = unknown>(jobId: string, relPath: string): Promise<T | null>;
}

const isNotFound = (err: any) =>
  err?.name === 'NoSuchKey' || err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404;

export class S3GraphArtifactStore implements GraphArtifactStore {
  constructor(private readonly s3: S3Client, private readonly bucket: string) {}

  async hasCachedOutput(jobId: string, nodeId: string, cacheKey: string): Promise<boolean> {
    try {
      await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: nodeOutputKey(jobId, nodeId, cacheKey) }));
      return true;
    } catch (e: any) {
      if (isNotFound(e)) return false;
      throw e;
    }
  }

  async readCachedOutput(jobId: string, nodeId: string, cacheKey: string): Promise<NodeOutputRecord | null> {
    return this.readOutputByKey(nodeOutputKey(jobId, nodeId, cacheKey));
  }

  async readOutputByKey(outputKey: string): Promise<NodeOutputRecord | null> {
    try {
      const res = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: outputKey }));
      const text = await res.Body!.transformToString();
      return JSON.parse(text) as NodeOutputRecord;
    } catch (e: any) {
      if (isNotFound(e)) return null;
      throw e;
    }
  }

  async writeNodeOutput(jobId: string, nodeId: string, cacheKey: string, record: NodeOutputRecord): Promise<string> {
    const key = nodeOutputKey(jobId, nodeId, cacheKey);
    await this.s3.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      Body: JSON.stringify(record, null, 2),
      ContentType: 'application/json',
    }));
    return key;
  }

  async writeBinaryArtifact(
    jobId: string,
    nodeId: string,
    cacheKey: string,
    filename: string,
    body: Buffer | Uint8Array,
    contentType: string,
  ): Promise<string> {
    const safeName = filename.replace(/^\/+/, '').replace(/\.\./g, '');
    const key = `${nodeArtifactPrefix(jobId, nodeId, cacheKey)}/${safeName}`;
    await this.s3.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
    }));
    return key;
  }

  async readGraph(jobId: string): Promise<StudioGraph | null> {
    try {
      const res = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: graphKeyFor(jobId) }));
      const raw = JSON.parse(await res.Body!.transformToString());
      return StudioGraphSchema.parse(raw);
    } catch (e: any) {
      if (isNotFound(e)) return null;
      throw e;
    }
  }

  async writeGraph(jobId: string, graph: StudioGraph): Promise<string> {
    const key = graphKeyFor(jobId);
    await this.s3.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      Body: JSON.stringify(graph, null, 2),
      ContentType: 'application/json',
    }));
    return key;
  }

  async getSignedArtifactUrl(key: string, expiresInSeconds = 6 * 3600): Promise<string> {
    return getSignedUrl(this.s3, new GetObjectCommand({ Bucket: this.bucket, Key: key }), { expiresIn: expiresInSeconds });
  }

  async getSignedUploadUrl(key: string, contentType: string, expiresInSeconds = 15 * 60): Promise<string> {
    return getSignedUrl(
      this.s3,
      new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: contentType }),
      { expiresIn: expiresInSeconds },
    );
  }

  async writeJobJson(jobId: string, relPath: string, data: unknown): Promise<string> {
    const key = `explainer/${jobId}/${relPath.replace(/^\/+/, '')}`;
    await this.s3.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      Body: JSON.stringify(data, null, 2),
      ContentType: 'application/json',
    }));
    return key;
  }

  async readJobJson<T = unknown>(jobId: string, relPath: string): Promise<T | null> {
    const key = `explainer/${jobId}/${relPath.replace(/^\/+/, '')}`;
    try {
      const res = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      return JSON.parse(await res.Body!.transformToString()) as T;
    } catch (e: any) {
      if (isNotFound(e)) return null;
      throw e;
    }
  }
}

/** Fast in-memory store for offline unit tests and dry runs. */
export class InMemoryGraphArtifactStore implements GraphArtifactStore {
  readonly objects = new Map<string, { body: Buffer | string; contentType: string }>();

  async hasCachedOutput(jobId: string, nodeId: string, cacheKey: string): Promise<boolean> {
    return this.objects.has(nodeOutputKey(jobId, nodeId, cacheKey));
  }

  async readCachedOutput(jobId: string, nodeId: string, cacheKey: string): Promise<NodeOutputRecord | null> {
    return this.readOutputByKey(nodeOutputKey(jobId, nodeId, cacheKey));
  }

  async readOutputByKey(outputKey: string): Promise<NodeOutputRecord | null> {
    const entry = this.objects.get(outputKey);
    if (!entry) return null;
    const text = typeof entry.body === 'string' ? entry.body : entry.body.toString('utf8');
    return JSON.parse(text) as NodeOutputRecord;
  }

  async writeNodeOutput(jobId: string, nodeId: string, cacheKey: string, record: NodeOutputRecord): Promise<string> {
    const key = nodeOutputKey(jobId, nodeId, cacheKey);
    this.objects.set(key, { body: JSON.stringify(record, null, 2), contentType: 'application/json' });
    return key;
  }

  async writeBinaryArtifact(
    jobId: string,
    nodeId: string,
    cacheKey: string,
    filename: string,
    body: Buffer | Uint8Array,
    contentType: string,
  ): Promise<string> {
    const safeName = filename.replace(/^\/+/, '').replace(/\.\./g, '');
    const key = `${nodeArtifactPrefix(jobId, nodeId, cacheKey)}/${safeName}`;
    this.objects.set(key, { body: Buffer.from(body), contentType });
    return key;
  }

  async readGraph(jobId: string): Promise<StudioGraph | null> {
    const entry = this.objects.get(graphKeyFor(jobId));
    if (!entry) return null;
    const text = typeof entry.body === 'string' ? entry.body : entry.body.toString('utf8');
    return StudioGraphSchema.parse(JSON.parse(text));
  }

  async writeGraph(jobId: string, graph: StudioGraph): Promise<string> {
    const key = graphKeyFor(jobId);
    this.objects.set(key, { body: JSON.stringify(graph, null, 2), contentType: 'application/json' });
    return key;
  }

  async getSignedArtifactUrl(key: string): Promise<string> {
    return `memory://${key}`;
  }

  async getSignedUploadUrl(key: string): Promise<string> {
    return `memory-upload://${key}`;
  }

  async writeJobJson(jobId: string, relPath: string, data: unknown): Promise<string> {
    const key = `explainer/${jobId}/${relPath.replace(/^\/+/, '')}`;
    this.objects.set(key, { body: JSON.stringify(data, null, 2), contentType: 'application/json' });
    return key;
  }

  async readJobJson<T = unknown>(jobId: string, relPath: string): Promise<T | null> {
    const key = `explainer/${jobId}/${relPath.replace(/^\/+/, '')}`;
    const entry = this.objects.get(key);
    if (!entry) return null;
    const text = typeof entry.body === 'string' ? entry.body : entry.body.toString('utf8');
    return JSON.parse(text) as T;
  }
}
