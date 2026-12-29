/**
 * Backend — aws-blocks/index.ts
 *
 * API for the explainer video studio: job queue and pipeline control (`explainer`) and the posting calendar (`calendar`).
 */
import {
  Scope,
  ApiNamespace,
  Realtime,
  Secret,
  AsyncJob,
  DistributedTable,
  CronJob,
  Metrics,
  AuthCognito,
} from '@aws-blocks/blocks';
import { z } from 'zod';
import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, DeleteObjectsCommand, CopyObjectCommand } from '@aws-sdk/client-s3';
import { LambdaClient, InvokeCommand, ListDurableExecutionsByFunctionCommand, SendDurableExecutionCallbackSuccessCommand, StopDurableExecutionCommand } from '@aws-sdk/client-lambda';
import { SSMClient, GetParametersCommand } from '@aws-sdk/client-ssm';
import { createHash, timingSafeEqual } from 'node:crypto';
import { ApiError } from '@aws-blocks/core';
import { THEME_IDS, isThemeName, type ThemeChoice } from '../explainer/engine/theme-list';
import { CAPTION_STYLES, isCaptionStyle, type CaptionChoice } from '../explainer/engine/caption-list';
import { LEVELS, isLevel, type Level } from '../explainer/engine/levels';
import { applyScriptEdits, editableScenes, type SceneEdit } from '../explainer/engine/script-edit';
import { validate } from '../explainer/engine/validate';
import { parseNarration } from '../explainer/engine/narration';
import { GRADES } from '../explainer/engine/schema';
import { getRenderProgress, renderMediaOnLambda, type AwsRegion } from '@remotion/lambda-client';
import { defaultGraphForJob, LANGUAGES, MARKETING_PRESETS, StudioGraphSchema, type MarketingPreset, type StudioGraph, type StudioLanguage } from '../explainer/graph/schema';
import { computeNodeCacheKey, getSubgraphFromNode, topologicalLayers } from '../explainer/graph/dag';
import { nodeArtifactPrefix, S3GraphArtifactStore } from '../explainer/graph/store';
import { executeGraph, type ExecuteGraphMode } from '../explainer/graph/executor';
import { buildMarketingScriptPrompt, fetchSafeLandingPage } from '../explainer/graph/adapters';
import { BrandKitSchema, brandLogoPrefix, DEFAULT_BRAND_KIT_ID, S3BrandKitStore } from '../explainer/graph/brand-kit';

const cleanTheme = (v: unknown): ThemeChoice => (isThemeName(v) ? v : 'auto');
const cleanCaptions = (v: unknown): CaptionChoice => (isCaptionStyle(v) ? v : 'auto');
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { writePostCaptions } from '../explainer/pipeline/publish-captions';
import { askStoryQuestions, MAX_QUESTIONS } from '../explainer/pipeline/story-questions';
import { extractTellBrief, readTranscript, TELL_LANGUAGES, type TellBrief } from '../explainer/pipeline/story-tell';
import { cleanProofSources } from '../explainer/pipeline/proof';
import { STORY_KINDS, isStoryKind, type StoryKind } from '../explainer/pipeline/story-kinds';
import { GetTranscriptionJobCommand, StartTranscriptionJobCommand, TranscribeClient, type MediaFormat } from '@aws-sdk/client-transcribe';

const scope = new Scope('video');
const s3Client = new S3Client({
  region: process.env.AWS_REGION || 'us-east-2',
});

// Observability & Telemetry
export const metrics = new Metrics(scope, 'metrics', {
  namespace: 'AwsBlocks/VideoPlatform',
  defaultDimensions: { service: 'video-orchestrator' },
});

// ─── Explainer videos: cloud pipeline (SQS queue → durable Lambda → Remotion Lambda) ─────
// Rendering never happens in this API. `start` / `startBatch` enqueue jobs (SQS via AsyncJob); the dispatcher
// admits at most N concurrent pipelines (slot table, conditional writes), re-queueing the rest with a delay.
// The pipeline reports every stage to `report` → Realtime channel (`watch`); done/failed frees the slot.
// Resource names derive from BLOCKS_STACK_NAME (see index.cdk.ts), so no extra configuration is needed.
//
// Hardening (see also explainer/pipeline): normalised + validated input, idempotent submits (requestId) and a
// double-submit window, batch line parsing/dedupe, daily limit that ignores jobs which cost nothing, cancel/retry,
// and self-healing: lost "done/failed" reports are reconciled from status.json, stalled or lost jobs are failed
// with a reason, and their slots are freed.

const DEFAULTS = { maxConcurrent: 5, dailyLimit: 20, freeLimit: 5 }; // overridable in SSM: /video-explainer/max-concurrent, daily-limit, free-video-limit
const SLOT_LEASE_MS = 45 * 60 * 1000; // a slot held longer than this is considered abandoned
const REQUEUE_DELAY_S = 30;
const STALL_MS = 40 * 60 * 1000; // running job with no pipeline event for this long → failed
const QUEUE_MAX_MS = 6 * 3600 * 1000; // queued this long → its SQS message was lost → failed
const DEDUPE_WINDOW_MS = 2 * 60 * 1000; // same topic+settings again within this window → reuse the job
const MAX_BATCH = 10;

// ─── Story mode: the owner's photos and clips, uploaded to their own prefix, turned into a short impact story ─────
const MAX_STORY_ASSETS = 30;
/** `voice`: the owner telling the story aloud (3 minutes of 16 kHz mono WAV is under 6 MB; a phone voice note is smaller). */
const STORY_LIMITS = { image: 15 * 1024 * 1024, video: 300 * 1024 * 1024, music: 25 * 1024 * 1024, voice: 25 * 1024 * 1024 } as const;
const STORY_TYPES: Record<keyof typeof STORY_LIMITS, Record<string, string>> = {
  image: { 'image/jpeg': 'jpg' },
  video: { 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm' },
  music: { 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/wav': 'wav', 'audio/x-wav': 'wav' },
  // Every extension here is a format Amazon Transcribe reads as is (WhatsApp voice notes are .ogg/opus; browsers record webm or m4a).
  voice: { 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/ogg': 'ogg', 'audio/webm': 'webm', 'audio/flac': 'flac' },
};
const VOICE_FORMATS = new Set(['wav', 'mp3', 'm4a', 'ogg', 'webm', 'flac']);
const AssetId = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
export const StorySchema = z.object({
  assets: z.array(z.object({ id: AssetId, key: z.string(), type: z.enum(['image', 'video']), name: z.string().max(80).optional() })).min(1).max(MAX_STORY_ASSETS),
  notes: z.string().max(2000).optional(),
  facts: z.array(z.string().max(120)).max(30),
  /**
   * The owner's raw material, one field per beat of the storytelling brief, each optional; the writer uses every given
   * piece and invents none of the missing ones. `moment`, `why` and `change` are the earlier form's fields, still accepted.
   */
  material: z.object({
    character: z.string().max(600).optional(),
    obstacle: z.string().max(600).optional(),
    stakes: z.string().max(600).optional(),
    turning: z.string().max(600).optional(),
    now: z.string().max(600).optional(),
    quote: z.string().max(400).optional(),
    /** The owner's answers to the writer's questions (storyQuestions), kept as given. */
    answers: z.array(z.object({ q: z.string().max(200), a: z.string().max(600) })).max(MAX_QUESTIONS).optional(),
    moment: z.string().max(600).optional(),
    why: z.string().max(600).optional(),
    change: z.string().max(600).optional(),
  }).strict().optional(),
  /** Who the video is for and what they should want afterwards (shapes the cut; the caption carries the invitation). */
  purpose: z.object({ audience: z.string().max(300).optional(), goal: z.string().max(300).optional() }).strict().optional(),
  grade: z.enum(GRADES).optional(),
  /** How the story feels, and who reads it: the founder ("I") or someone else ("we", the founder by role). */
  tone: z.enum(['heartfelt', 'playful']).optional(),
  narrator: z.enum(['founder', 'other']).optional(),
  musicKey: z.string().optional(),
  musicLevel: z.enum(['soft', 'medium', 'loud']).optional(),
  /** What kind of story this is (impact, sports, a day in the life, other); absent on older jobs means impact. */
  kind: z.enum(STORY_KINDS).optional(),
  /** When the owner confirmed they have permission to use the pictures of the people in them. */
  consentAt: z.string(),
});
type Story = z.infer<typeof StorySchema>;
/** Each person's uploads live under their own prefix, so no job can be pointed at someone else's files. */
/** Proof-style screenshots a person uploaded: their own folder, so a video can only show its maker's uploads. */
const proofUploadPrefix = (owner: string) => `explainer/proof-uploads/${createHash('sha256').update(owner).digest('hex').slice(0, 16)}/`;
const PROOF_IMAGE_TYPES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg' };
const assetPrefix = (owner: string) => `explainer/assets/${createHash('sha256').update(owner).digest('hex').slice(0, 16)}/`;

export const ExplainerJobSchema = z.object({
  jobId: z.string(),
  topic: z.string(),
  minutes: z.number(),
  format: z.enum(['16:9', '9:16']),
  theme: z.enum([...THEME_IDS, 'auto']),
  /** Caption design; absent or 'auto' lets the harness pick one that reads well on the background. */
  captions: z.enum([...CAPTION_STYLES, 'auto']).optional(),
  /** Who the video is for; absent means beginner. */
  level: z.enum(LEVELS).optional(),
  voiceName: z.string().optional(),
  voiceId: z.string().optional(),
  brief: z.string().optional(),
  /** The creator's finished narration, used word for word: the writer only splits it into scenes and draws the boards. */
  script: z.string().optional(),
  /** "proof": the creator on camera between screenshots of the real sources, the quoted sentences highlighted. */
  style: z.enum(['proof']).optional(),
  /** Proof style: the pages to show, the tag on each card, and the exact sentences to highlight. */
  sources: z.array(z.object({ url: z.string().optional(), image: z.string().optional(), label: z.string(), quotes: z.array(z.string()).optional() })).optional(),
  batchId: z.string().optional(),
  state: z.enum(['queued', 'running', 'done', 'failed', 'cancelled']).optional(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  requestId: z.string().optional(),
  executionArn: z.string().optional(),
  error: z.string().optional(),
  errorKind: z.string().optional(),
  retryable: z.boolean().optional(),
  retryOf: z.string().optional(),
  retriedAs: z.string().optional(),
  /** Bumped when a retry is deleted, so the next retry gets a fresh job instead of the deleted one's id. */
  retryRound: z.number().optional(),
  /** "self": the user records the narration. */
  narration: z.enum(['self']).optional(),
  resumeFrom: z.string().optional(),
  /** Rebuild from the script with the earlier takes copied in, so chosen scenes can be recorded again. */
  rerecord: z.boolean().optional(),
  /** Hidden from the library (soft delete; nothing is removed from S3). */
  archived: z.boolean().optional(),
  /** Tombstone for non-owner permanent deletes so deleting a video does not reset the free video cap. */
  deleted: z.boolean().optional(),
  /** Signed-in email of who made it; absent on videos made before the studio had several people (the studio owner's). */
  owner: z.string().optional(),
  /** Story mode: the pictures, notes and numbers this video is made from. */
  story: StorySchema.optional(),
  createdDay: z.string(),
  createdAt: z.string(),
});
type ExplainerJob = z.infer<typeof ExplainerJobSchema>;

export const explainerJobsTable = new DistributedTable(scope, 'explainer-jobs', {
  schema: ExplainerJobSchema,
  key: { partitionKey: 'jobId' },
  indexes: { byDay: { partitionKey: 'createdDay', sortKey: 'createdAt' } },
});

/** One item per occupied pipeline slot (slotId "s0".."s{N-1}"); claimed with ifNotExists. */
export const explainerSlotsTable = new DistributedTable(scope, 'explainer-slots', {
  schema: z.object({ slotId: z.string(), jobId: z.string(), claimedAt: z.string() }),
  key: { partitionKey: 'slotId' },
});

export const PipelineEventSchema = z.object({
  at: z.string(),
  stage: z.string(),
  detail: z.string(),
  pct: z.number().optional(),
  errorKind: z.string().optional(),
  retryable: z.boolean().optional(),
});

export const NodeStatusEventSchema = z.object({
  type: z.literal('node-status'),
  jobId: z.string(),
  nodeId: z.string(),
  status: z.enum(['idle', 'cached', 'running', 'awaiting-input', 'done', 'failed']),
  cacheKey: z.string().optional(),
  outputKey: z.string().optional(),
  error: z.string().optional(),
  at: z.string(),
});

export const explainerProgress = new Realtime(scope, 'explainer-progress', {
  namespaces: {
    job: Realtime.namespace(z.object({ jobId: z.string(), event: PipelineEventSchema })),
    nodeStatus: Realtime.namespace(NodeStatusEventSchema),
  },
});

/** Shared with the pipeline Lambda (it reads the same Secrets Manager secret) to authenticate `report` calls. */
export const progressToken = new Secret(scope, 'progress-token', { name: 'video-explainer/progress-token', generate: true });

// ─── Sign-in: passkey, with an emailed code as the backup. No passwords; open self-sign-up ─────
// lets anyone create an account with an email code (gated by free-video-limit in SSM).
const auth = new AuthCognito(scope, 'auth', {
  signInWith: 'email',
  authFlowType: 'USER_AUTH',
  preferredChallenge: 'EMAIL_OTP',
  selfSignUp: true,
  mfa: 'off',
  enablePasskeys: true,
  webAuthnRelyingParty: { id: 'studio.educloud.academy', origins: ['https://studio.educloud.academy'], userVerification: 'required' },
  removalPolicy: 'retain',
});
export const authApi = auth.createApi();

/**
 * A signed-in session, or the service token (same secret as the pipeline's `report` calls) for the repo's CLI
 * and test scripts. Reading that secret already takes AWS access to this account.
 */
async function requireAccess(context: any): Promise<string> {
  await loadConfig();
  const presented = context?.request?.headers?.get?.('x-service-token');
  if (presented) {
    const expected = await progressToken.get();
    const a = Buffer.from(String(presented));
    const b = Buffer.from(String(expected ?? ''));
    if (expected && a.length === b.length && timingSafeEqual(a, b)) return PRIMARY;
  }
  const user = await auth.requireAuth(context);
  let email = String(user.attributes?.email ?? user.username ?? '').trim().toLowerCase();
  // The token may carry only the user id; then ask Cognito (accounts here are created with the email as username).
  if (!email.includes('@')) email = String((await auth.fetchUserAttributes(context)).email ?? '').trim().toLowerCase();
  if (!email.includes('@')) throw userError('Your account has no email address.', 403);
  return email;
}

// ─── Several people, each with a private library and calendar ─────
// Every video and post belongs to the email that made it. Records from before (no `owner`) belong to the studio owner,
// whose email the deploy writes to SSM (/video-explainer/owner-email; loaded by loadConfig). Anything that isn't yours
// reads as "does not exist", never as "not allowed". Until it's loaded PRIMARY is '', which matches nobody.
let PRIMARY = '';
const ownerOf = (x: { owner?: string }) => (x.owner ?? PRIMARY).toLowerCase();
const whoCache = new WeakMap<object, Promise<string>>();
/** The signed-in person's email (the studio owner for the repo's service-token scripts). Once per request. */
function whoAmI(context: any): Promise<string> {
  const key = (context ?? {}) as object;
  let p = whoCache.get(key);
  if (!p) { p = requireAccess(context); whoCache.set(key, p); p.catch(() => whoCache.delete(key)); }
  return p;
}
async function myJob(jobId: unknown, me: string) {
  const job = await explainerJobsTable.get({ jobId: String(jobId ?? '') });
  return job && !job.deleted && ownerOf(job) === me ? job : undefined;
}
async function myPost(postId: unknown, me: string) {
  const post = await scheduledPostsTable.get({ postId: String(postId ?? '') });
  return post && ownerOf(post) === me ? post : undefined;
}

/** Locks every method, so a new one can't be left public by accident. `open` lists the deliberate exceptions. */
function locked<T extends Record<string, (...args: any[]) => Promise<any>>>(context: any, methods: T, open: Array<keyof T> = []): T {
  const out: Record<string, unknown> = {};
  for (const [name, fn] of Object.entries(methods)) {
    out[name] = open.includes(name) ? fn : async (...args: unknown[]) => { await whoAmI(context); return fn(...args); };
  }
  return out as T;
}

const lambdaClient = new LambdaClient({ region: process.env.AWS_REGION || 'us-east-2' });
const ssmClient = new SSMClient({ region: process.env.AWS_REGION || 'us-east-2' });

function explainerResources() {
  const stack = process.env.BLOCKS_STACK_NAME;
  if (!stack) throw new Error('The explainer pipeline runs only in the deployed (cloud) environment.');
  return { bucket: `${stack}-explainer`, fn: `${stack}-explainer:prod`, fnName: `${stack}-explainer` };
}

const sign = (bucket: string, key: string, seconds = 6 * 3600) =>
  getSignedUrl(s3Client, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: seconds });

async function readExplainerStatus(jobId: string, withEvents = false) {
  const { bucket } = explainerResources();
  try {
    const r = await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: `explainer/${jobId}/status.json` }));
    const status = JSON.parse(await r.Body!.transformToString()) as Record<string, any>;
    if (status.stage === 'done' && status.videoKey) status.videoUrl = await sign(bucket, status.videoKey);
    if (status.posterKey) status.posterUrl = await sign(bucket, status.posterKey);
    if (status.metadataKey) status.metadataUrl = await sign(bucket, status.metadataKey);
    if (!withEvents) delete status.events;
    return status;
  } catch (e: any) {
    if (e?.name === 'NoSuchKey') return { stage: 'queued', detail: 'Waiting in the queue', events: [] as any[] };
    throw e;
  }
}

/** The job table is the source of truth for terminal states the pipeline could not report (cancel, sweep). */
function overlayState(job: ExplainerJob, status: Record<string, any>) {
  if (job.state === 'cancelled') Object.assign(status, { stage: 'cancelled', detail: job.error ?? 'Cancelled' });
  else if (job.state === 'failed' && status.stage !== 'failed') Object.assign(status, { stage: 'failed', detail: job.error ?? 'Failed', error: job.error });
  if (job.state === 'failed' || job.state === 'cancelled') {
    status.errorKind = status.errorKind ?? job.errorKind;
    status.retryable = status.retryable ?? job.retryable ?? job.errorKind !== 'rejected';
  }
  return status;
}

type Voice = { id: string; name: string; description?: string };
let configCache: { at: number; voices: Voice[]; aiVoice: boolean; maxConcurrent: number; dailyLimit: number; freeLimit: number; paid: Set<string> } | null = null;
async function loadConfig() {
  if (configCache && Date.now() - configCache.at < 60_000) return configCache;
  const names = ['voices', 'elevenlabs-voice-id', 'ai-voice', 'max-concurrent', 'daily-limit', 'owner-email', 'free-video-limit', 'paid-emails'].map((n) => `/video-explainer/${n}`);
  const res = await ssmClient.send(new GetParametersCommand({ Names: names }));
  const v = new Map((res.Parameters ?? []).map((p) => [p.Name!.replace('/video-explainer/', ''), p.Value!]));
  PRIMARY = (v.get('owner-email') ?? '').trim().toLowerCase();
  let voices: Voice[] = [];
  try { voices = v.has('voices') ? JSON.parse(v.get('voices')!) : []; } catch { voices = []; }
  const def = v.get('elevenlabs-voice-id');
  if (def && !voices.some((x) => x.id === def)) voices.unshift({ id: def, name: 'Default narrator' });
  // /video-explainer/ai-voice = "off" turns the AI narrator (ElevenLabs) off: every video is narrated by its creator.
  const aiVoice = (v.get('ai-voice') ?? 'on').trim().toLowerCase() !== 'off';
  if (!aiVoice) voices = [];
  const num = (k: string, d: number) => (Number.isFinite(Number(v.get(k))) && Number(v.get(k)) > 0 ? Number(v.get(k)) : d);
  configCache = { at: Date.now(), voices, aiVoice, maxConcurrent: num('max-concurrent', DEFAULTS.maxConcurrent), dailyLimit: num('daily-limit', DEFAULTS.dailyLimit),
    freeLimit: num('free-video-limit', DEFAULTS.freeLimit),
    paid: new Set((v.get('paid-emails') ?? '').split(/[\s,]+/).map((e) => e.trim().toLowerCase()).filter(Boolean)) };
  return configCache;
}

const isConflict = (e: any) => e?.name === 'ConditionalCheckFailed' || e?.name === 'ConditionalCheckFailedException' || /ConditionalCheckFailed/.test(String(e?.name ?? e?.message));
const TERMINAL = new Set(['done', 'failed', 'cancelled']);

/** Claim a free pipeline slot for jobId; returns the slot id or null when all are busy. */
async function claimSlot(jobId: string, max: number): Promise<string | null> {
  for (let i = 0; i < max; i++) {
    const slotId = `s${i}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await explainerSlotsTable.put({ slotId, jobId, claimedAt: new Date().toISOString() }, { ifNotExists: true });
        return slotId;
      } catch (e: any) {
        if (!isConflict(e)) throw e;
        const held = await explainerSlotsTable.get({ slotId });
        if (!held) continue; // freed between our write and read — try again
        if (held.jobId === jobId) return slotId; // redelivery: we already own it
        if (Date.now() - new Date(held.claimedAt).getTime() > SLOT_LEASE_MS) {
          try { await explainerSlotsTable.delete({ slotId }, { ifFieldEquals: { jobId: held.jobId } }); continue; } catch (e2) { if (!isConflict(e2)) throw e2; }
        }
        break; // busy
      }
    }
  }
  return null;
}

async function releaseSlot(jobId: string) {
  for (const slot of await Array.fromAsync(explainerSlotsTable.scan())) {
    if (slot.jobId !== jobId) continue;
    try { await explainerSlotsTable.delete({ slotId: slot.slotId }, { ifFieldEquals: { jobId } }); } catch (e) { if (!isConflict(e)) throw e; }
  }
}

async function setState(jobId: string, state: ExplainerJob['state'], extra: Partial<ExplainerJob> = {}) {
  const job = await explainerJobsTable.get({ jobId });
  if (!job) return;
  // never resurrect a cancelled job, never downgrade a finished one
  if (job.state === 'cancelled' && state !== 'cancelled') return;
  if (job.state === 'done' && state !== 'done') return;
  await explainerJobsTable.put({ ...job, ...extra, state });
}

async function findExecutionArn(job: ExplainerJob): Promise<string | undefined> {
  if (job.executionArn) return job.executionArn;
  try {
    const r = await lambdaClient.send(new ListDurableExecutionsByFunctionCommand({ FunctionName: explainerResources().fnName, DurableExecutionName: job.jobId }) /* Qualifier cannot be combined with a name filter */);
    return r.DurableExecutions?.[0]?.DurableExecutionArn;
  } catch { return undefined; }
}

async function executionStatus(job: ExplainerJob): Promise<string | undefined> {
  try {
    const r = await lambdaClient.send(new ListDurableExecutionsByFunctionCommand({ FunctionName: explainerResources().fnName, DurableExecutionName: job.jobId }) /* Qualifier cannot be combined with a name filter */);
    return r.DurableExecutions?.[0]?.Status;
  } catch { return undefined; }
}

async function stopExecution(job: ExplainerJob, reason: string) {
  const arn = await findExecutionArn(job);
  if (!arn) return;
  try {
    await lambdaClient.send(new StopDurableExecutionCommand({ DurableExecutionArn: arn, Error: { ErrorType: 'Cancelled', ErrorMessage: reason } }));
  } catch { /* already finished */ }
}

/**
 * Self-healing pass (throttled to once a minute per container):
 * - running job whose status.json is terminal → the pipeline's report was lost: adopt it and free the slot
 * - running job with no event for STALL_MS, or whose execution ended without a report → failed + slot freed
 * - queued job older than QUEUE_MAX_MS → its queue message was lost (DLQ) → failed
 * - slot held by a job that is no longer running → freed
 */
let lastSweep = 0;
async function sweep(force = false) {
  if (!force && Date.now() - lastSweep < 60_000) return;
  lastSweep = Date.now();
  const jobs = await Array.fromAsync(explainerJobsTable.scan());
  const now = Date.now();
  for (const j of jobs) {
    try {
      if (j.state === 'running') {
        const st: any = await readExplainerStatus(j.jobId);
        if (st.stage === 'done' || st.stage === 'failed') {
          await setState(j.jobId, st.stage, { finishedAt: st.updatedAt, ...(st.stage === 'failed' ? { error: st.error ?? st.detail, errorKind: st.errorKind, retryable: st.retryable } : {}) });
          await releaseSlot(j.jobId);
          continue;
        }
        const last = new Date(st.updatedAt ?? j.startedAt ?? j.createdAt).getTime();
        if (now - last > 10 * 60 * 1000) {
          const ex = await executionStatus(j);
          const ended = ex && ex !== 'RUNNING';
          const waitingForUser = /^awaiting-/.test(String(st.stage)); // a paused job makes no progress on purpose
          if (ended || (!waitingForUser && now - last > STALL_MS)) {
            if (!ended) await stopExecution(j, 'Stalled: no progress for 40 minutes');
            await setState(j.jobId, 'failed', {
              finishedAt: new Date().toISOString(), errorKind: 'internal', retryable: true,
              error: ended ? `The pipeline ended unexpectedly (${ex}) without reporting a result.` : 'No progress for 40 minutes — the job was stopped.',
            });
            await releaseSlot(j.jobId);
          }
        }
      } else if (j.state === 'queued' && now - new Date(j.createdAt).getTime() > QUEUE_MAX_MS) {
        await setState(j.jobId, 'failed', { finishedAt: new Date().toISOString(), errorKind: 'internal', retryable: true, error: 'The job was never admitted from the queue.' });
      }
    } catch { /* best effort, next sweep retries */ }
  }
  const byId = new Map(jobs.map((j) => [j.jobId, j]));
  for (const slot of await Array.fromAsync(explainerSlotsTable.scan())) {
    const j = byId.get(slot.jobId);
    const fresh = j ? await explainerJobsTable.get({ jobId: j.jobId }) : undefined;
    if (!fresh || TERMINAL.has(fresh.state ?? '') || (fresh.state === 'queued' && now - new Date(slot.claimedAt).getTime() > 5 * 60 * 1000)) {
      try { await explainerSlotsTable.delete({ slotId: slot.slotId }, { ifFieldEquals: { jobId: slot.jobId } }); } catch { /* raced */ }
    }
  }
}

// Presigned PUTs from the browser: without this the SDK signs a checksum of the empty body and the upload fails.
const bedrockClient = new BedrockRuntimeClient({ region: process.env.AWS_REGION || 'us-east-2', maxAttempts: 4 });
const transcribeClient = new TranscribeClient({ region: process.env.AWS_REGION || 'us-east-2' });
/** A voice note key is only ever one of the signed-in person's own, in their voice folder, in a format Transcribe reads. */
function voiceKeyOf(key: unknown, me: string): string {
  const k = String(key ?? '');
  const prefix = `${assetPrefix(me)}voice/`;
  if (!k.startsWith(prefix) || k.includes('..') || k.length > 200 || !/^[\w./-]+$/.test(k) || !VOICE_FORMATS.has(k.slice(k.lastIndexOf('.') + 1))) throw userError('That voice note does not belong to you.', 403);
  return k;
}
/** One Transcribe job per voice note: a retried start finds the job it already started. */
const tellJobName = (key: string) => `story-tell-${createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
const uploadClient = new S3Client({ region: process.env.AWS_REGION || 'us-east-2', requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' });

async function readNarrationRequest(jobId: string): Promise<any | null> {
  try {
    const r = await s3Client.send(new GetObjectCommand({ Bucket: explainerResources().bucket, Key: `explainer/${jobId}/narration-request.json` }));
    return JSON.parse(await r.Body!.transformToString());
  } catch (e: any) { if (e?.name === 'NoSuchKey') return null; throw e; }
}

/** Newest take per scene. Keys are explainer/<job>/narration/<scene>/<time>.wav; duration follows from the fixed WAV format. */
async function latestTakes(jobId: string) {
  const prefix = `explainer/${jobId}/narration/`;
  const out = new Map<string, { key: string; seconds: number; at: string }>();
  let token: string | undefined;
  do {
    const r = await s3Client.send(new ListObjectsV2Command({ Bucket: explainerResources().bucket, Prefix: prefix, ContinuationToken: token }));
    for (const o of r.Contents ?? []) {
      if (!o.Key?.endsWith('.wav')) continue;
      const scene = o.Key.slice(prefix.length).split('/')[0];
      const at = o.LastModified?.toISOString() ?? '';
      const cur = out.get(scene);
      if (!cur || at > cur.at || (at === cur.at && o.Key > cur.key)) out.set(scene, { key: o.Key, seconds: Math.round((Math.max(0, (o.Size ?? 44) - 44) / 88200) * 10) / 10, at });
    }
    token = r.NextContinuationToken;
  } while (token);
  return out;
}

async function readBucketJson<T = any>(key: string): Promise<T> {
  const r = await s3Client.send(new GetObjectCommand({ Bucket: explainerResources().bucket, Key: key }));
  return JSON.parse(await r.Body!.transformToString()) as T;
}
const writeBucketJson = (key: string, body: unknown) =>
  s3Client.send(new PutObjectCommand({ Bucket: explainerResources().bucket, Key: key, Body: JSON.stringify(body), ContentType: 'application/json' }));

/** The script can be edited only while the pipeline waits for the recordings. */
async function editableScript(jobId: string, me: string) {
  const job = await myJob(jobId, me);
  if (!job) throw userError('This video does not exist.', 404);
  if (job.narration !== 'self' || TERMINAL.has(job.state ?? '')) throw userError('This script can no longer be edited.');
  const status = await readBucketJson<{ stage?: string }>(`explainer/${job.jobId}/status.json`).catch(() => ({} as { stage?: string }));
  const request = await readNarrationRequest(job.jobId);
  if (status.stage !== 'awaiting-narration' || !request) throw userError('The script can be edited only while it waits for your recordings.', 409);
  const { specKey } = await readBucketJson<{ specKey: string }>(`explainer/${job.jobId}/script-final.json`);
  if (!specKey?.startsWith(`explainer/${job.jobId}/`)) throw userError('This script can no longer be edited.');
  return { job, request, specKey, spec: await readBucketJson(specKey) };
}

/** A take older than the last edit of its scene's words no longer matches the script. */
const staleTake = (request: any, sceneId: string, take?: { at: string }) =>
  !!take && !!request?.editedAt?.[sceneId] && take.at < request.editedAt[sceneId];
const STALE_TAKE = 'You changed the words after recording this scene. Record it again.';

/** Looks of the latest finished videos, so Auto mode doesn't repeat itself. Best effort. */
async function recentThemes(owner: string): Promise<string[]> {
  try {
    const jobs = (await Array.fromAsync(explainerJobsTable.scan())).filter((j) => j.state === 'done' && ownerOf(j) === owner).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 4);
    const statuses = await Promise.all(jobs.map((j) => readExplainerStatus(j.jobId).catch(() => ({} as Record<string, any>))));
    return [...new Set(statuses.map((st: any) => st.theme).filter(isThemeName))];
  } catch { return []; }
}

/** SQS consumer: admits a queued job when a slot is free, otherwise re-queues it. */
export const explainerDispatch = new AsyncJob(scope, 'explainer-dispatch', {
  batchSize: 1,
  maxBatchingWindowSeconds: 0,
  maxRetries: 5,
  handler: async (payload: { jobId: string }) => {
    const job = await explainerJobsTable.get({ jobId: payload.jobId });
    if (!job || (job.state && job.state !== 'queued')) return; // started, finished or cancelled (idempotent redelivery)
    const { maxConcurrent } = await loadConfig();
    let slot = await claimSlot(job.jobId, maxConcurrent);
    if (!slot) {
      await sweep(true); // free slots whose completion report was lost, then try once more
      slot = await claimSlot(job.jobId, maxConcurrent);
    }
    if (!slot) {
      await explainerDispatch.submit({ jobId: job.jobId }, { delaySeconds: REQUEUE_DELAY_S });
      return;
    }
    try {
      const latest = await explainerJobsTable.get({ jobId: job.jobId });
      if (latest?.state === 'cancelled') { await releaseSlot(job.jobId); return; }
      await setState(job.jobId, 'running', { startedAt: new Date().toISOString() });
      const res = await lambdaClient.send(new InvokeCommand({
        FunctionName: explainerResources().fn,
        InvocationType: 'Event',
        DurableExecutionName: job.jobId, // idempotent: a duplicate start is rejected by Lambda
        Payload: new TextEncoder().encode(JSON.stringify({
          topic: job.topic, brief: job.brief, minutes: job.minutes, format: job.format, theme: job.theme, captions: job.captions, level: job.level, voiceId: job.voiceId, episodeId: job.jobId, narration: job.narration, resumeFrom: job.resumeFrom, rerecord: job.rerecord, recentThemes: await recentThemes(ownerOf(job)),
          story: job.story, script: job.script, style: job.style, sources: job.sources,
        })),
      }));
      if (res.DurableExecutionArn) await setState(job.jobId, 'running', { executionArn: res.DurableExecutionArn });
      await explainerProgress.publish('job', job.jobId, { jobId: job.jobId, event: { at: new Date().toISOString(), stage: 'queued', detail: `Admitted to pipeline slot ${slot}` } });
    } catch (e: any) {
      if (/already exists|ResourceConflict|DurableExecutionAlreadyStarted/i.test(String(e?.name ?? e?.message))) return;
      await setState(job.jobId, 'queued');
      await releaseSlot(job.jobId);
      throw e; // AsyncJob retries, then dead-letters (the sweep later marks it failed with a reason)
    }
  },
});

// ─── Input handling ─────────────────────────────────────────────────────────────

/** Errors the user should read (Blocks masks plain Errors as "Internal error" in production). */
const userError = (message: string, status = 400) => new ApiError(message, status);

type StartInput = {
  topic: string; minutes?: number; format?: '16:9' | '9:16'; theme?: ThemeChoice; captions?: CaptionChoice; level?: Level; brief?: string; voiceId?: string;
  /** The creator's finished narration, kept word for word (see ExplainerJobSchema.script). */
  script?: string;
  /** "proof" style with the pages and sentences it shows (see ExplainerJobSchema.style). */
  style?: 'proof';
  sources?: Array<{ url?: string; image?: string; label: string; quotes?: string[] }>;
  /** "self" = the user records the narration; the pipeline pauses for it after the script is ready. */
  narration?: 'self';
  /** Client-generated id per submit click: repeating it returns the same job instead of creating another. */
  requestId?: string;
  /** Story mode (validated by startStory). */
  story?: Story;
};

/** Cleans pasted topics: bullets/numbering, wrapping quotes, zero-width and control characters, repeated spaces. */
export function normalizeTopic(raw: unknown): string {
  let t = String(raw ?? '').normalize('NFKC').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028\u2029\u2060\ufeff]/g, ' ');
  t = t.replace(/^\s*(?:[-*•▪►✓✔]|\[[ xX]?\]|\d{1,3}[.)\]:])(?:\s+|$)/, '').trim();
  t = t.replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, '').replace(/\s+/g, ' ').trim();
  return t;
}

function checkTopic(t: string) {
  const max = /https?:\/\//i.test(t) ? 500 : 200;
  if (t.length < 3) throw userError('Please enter a topic (at least 3 characters).');
  if (t.length > max) throw userError(`Topic is too long (${t.length} characters, max ${max}). Put extra detail in the notes instead.`);
  if (!/\p{L}/u.test(t)) throw userError('The topic needs some words, not just numbers or symbols.');
}

/** A pasted script keeps its paragraphs; control characters go, and it is capped well above a 3-minute narration. */
const cleanScript = (b: unknown) => {
  const s = String(b ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  if (s.length > 8000) throw userError(`The script is too long (${s.length} characters, max 8000).`);
  return s || undefined;
};

const cleanBrief = (b: unknown) => {
  const s = String(b ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  return s ? s.slice(0, 2000) : undefined;
};

type Material = NonNullable<Story['material']>;
/** Trims every material field; drops the object when nothing is left. Answers keep only pairs with both parts. */
function cleanMaterial(m: unknown): Material | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const src = m as Record<string, unknown>;
  const out: Material = {};
  for (const k of ['character', 'obstacle', 'stakes', 'turning', 'now', 'quote', 'moment', 'why', 'change'] as const) {
    const v = cleanBrief(src[k]);
    if (v) out[k] = v.slice(0, k === 'quote' ? 400 : 600);
  }
  const answers = (Array.isArray(src.answers) ? src.answers : []).slice(0, MAX_QUESTIONS)
    .map((x: any) => ({ q: cleanBrief(x?.q)?.slice(0, 200), a: cleanBrief(x?.a)?.slice(0, 600) }))
    .filter((x): x is { q: string; a: string } => !!x.q && !!x.a);
  if (answers.length) out.answers = answers;
  return Object.keys(out).length ? out : undefined;
}
const cleanKind = (k: unknown): StoryKind | undefined => (isStoryKind(k) ? k : undefined);
function cleanPurpose(p: unknown): Story['purpose'] {
  if (!p || typeof p !== 'object') return undefined;
  const src = p as Record<string, unknown>;
  const out = { audience: cleanBrief(src.audience)?.slice(0, 300), goal: cleanBrief(src.goal)?.slice(0, 300) };
  return out.audience || out.goal ? { ...(out.audience ? { audience: out.audience } : {}), ...(out.goal ? { goal: out.goal } : {}) } : undefined;
}

/** Story checks and voice notes are cheap but synchronous: at most this many per person per hour in one container (a soft limit; the daily video quota is the hard one). */
const QUESTION_RATE = { perHour: 30 };
const questionHits = new Map<string, number[]>();
function checkQuestionRate(owner: string) {
  const now = Date.now();
  const hits = (questionHits.get(owner) ?? []).filter((t) => now - t < 3600_000);
  if (hits.length >= QUESTION_RATE.perHour) throw userError('Too many story checks and voice notes in the last hour. Fill in what you know and try again later.', 429);
  hits.push(now);
  questionHits.set(owner, hits);
}

const requestJobId = (requestId: string) => `ex-r${createHash('sha256').update(requestId).digest('hex').slice(0, 14)}`;
const sameSettings = (a: ExplainerJob, b: { topic: string; format: string; minutes: number; level?: Level }) =>
  a.topic.toLowerCase() === b.topic.toLowerCase() && a.format === b.format && Math.abs(a.minutes - b.minutes) < 0.01 && (a.level ?? 'beginner') === (b.level ?? 'beginner');

/** Jobs that never spent money don't count against the daily limit. */
const countsTowardLimit = (j: ExplainerJob) =>
  !(j.state === 'cancelled' && !j.startedAt) && !(j.state === 'failed' && ['rejected', 'config', 'quota'].includes(j.errorKind ?? ''));

/**
 * What each person may make. The owner: unlimited. Paid people (/video-explainer/paid-emails): the daily limit.
 * Everyone else: a few free videos in total (/video-explainer/free-video-limit). A retry or rebuild of a video
 * remakes the same video, so it doesn't use up a free one.
 */
type Plan = 'unlimited' | 'daily' | 'free';
async function usage(owner: string): Promise<{ today: ExplainerJob[]; used: number; limit: number; remaining: number; plan: Plan }> {
  const { dailyLimit, freeLimit, paid } = await loadConfig();
  const createdDay = new Date().toISOString().slice(0, 10);
  const today = (await Array.fromAsync(explainerJobsTable.query({ index: 'byDay', where: { createdDay: { equals: createdDay } } }))).filter((j) => ownerOf(j) === owner);
  if (owner === PRIMARY) return { today, used: today.filter(countsTowardLimit).length, limit: Infinity, remaining: Infinity, plan: 'unlimited' };
  if (paid.has(owner)) {
    const used = today.filter(countsTowardLimit).length;
    return { today, used, limit: dailyLimit, remaining: Math.max(0, dailyLimit - used), plan: 'daily' };
  }
  const mine = (await Array.fromAsync(explainerJobsTable.scan())).filter((j) => ownerOf(j) === owner);
  const used = mine.filter((j) => countsTowardLimit(j) && !j.retryOf && !j.resumeFrom).length;
  return { today, used, limit: freeLimit, remaining: Math.max(0, freeLimit - used), plan: 'free' };
}
/** For the studio: Infinity doesn't survive JSON, so unlimited is sent as null. */
const quotaView = (u: Awaited<ReturnType<typeof usage>>) => ({ used: u.used, limit: Number.isFinite(u.limit) ? u.limit : null, remaining: Number.isFinite(u.remaining) ? u.remaining : null, plan: u.plan });
const limitMessage = (u: { plan: Plan; limit: number; remaining: number }, asked: number) => u.plan === 'free'
  ? (u.remaining === 0 ? `You've used your ${u.limit} free videos. Ask the studio owner for more.` : `You have ${u.remaining} of your ${u.limit} free videos left — remove ${asked - u.remaining} topic(s).`)
  : (u.remaining === 0 ? `Daily limit reached (${u.limit} videos today). It resets at midnight UTC.` : `Only ${u.remaining} of today's ${u.limit} videos left — remove ${asked - u.remaining} topic(s).`);

async function createJobs(owner: string, inputs: Array<StartInput & { retryOf?: string; batchId?: string; resumeFrom?: string; rerecord?: boolean }>, batchId?: string) {
  if (!owner) throw userError('Sign in again to make videos.', 401);
  const { voices, aiVoice } = await loadConfig();
  explainerResources();
  const now = new Date();
  const createdDay = now.toISOString().slice(0, 10);
  const quota = await usage(owner);
  const { today, remaining } = quota;
  // Proof style: a screenshot must be one this person uploaded.
  for (const src of inputs.flatMap((i) => (i.style === 'proof' ? cleanProofSources(i.sources) : []))) {
    if (src.image && !src.image.startsWith(proofUploadPrefix(owner))) throw userError('One of the screenshots is not yours. Upload it again.');
  }
  // Only your own recordings and scripts can be reused.
  for (const id of new Set(inputs.map((i) => i.resumeFrom).filter(Boolean))) {
    if (!(await myJob(id, owner))) throw userError('The video to rebuild from does not exist.');
  }

  // normalise + validate everything before writing anything (a batch is all-or-nothing)
  const prepared = inputs.map((input, k) => {
    const topic = normalizeTopic(input?.topic);
    checkTopic(topic);
    const format: '16:9' | '9:16' = input.format === '9:16' ? '9:16' : '16:9';
    const minutesRaw = Number(input.minutes ?? (format === '9:16' ? 0.92 : 2));
    const minutes = Math.min(10, Math.max(0.5, Number.isFinite(minutesRaw) ? minutesRaw : 2));
    const narration = input.narration === 'self' || !aiVoice ? 'self' as const : undefined;
    const voice = narration ? undefined : input.voiceId ? voices.find((v) => v.id === input.voiceId) : voices[0];
    if (!narration && input.voiceId && !voice) throw userError('That narrator voice is no longer available — pick another one.');
    const requestId = input.requestId ? String(input.requestId).slice(0, 120) : undefined;
    const at = new Date(now.getTime() + k); // stable FIFO order within a batch
    const job: ExplainerJob = {
      // Another person's request ids can't land on (and return) your job.
      jobId: requestId ? requestJobId(owner === PRIMARY ? requestId : `${owner}|${requestId}`) : `ex-${at.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      topic, minutes, format,
      theme: cleanTheme(input.theme),
      captions: cleanCaptions(input.captions),
      level: isLevel(input.level) && input.level !== 'beginner' ? input.level : undefined,
      voiceName: narration ? 'Your voice' : voice?.name, voiceId: voice?.id, narration, resumeFrom: input.resumeFrom, ...(input.rerecord ? { rerecord: true } : {}),
      brief: cleanBrief(input.brief),
      script: cleanScript(input.script),
      ...(input.style === 'proof' ? { style: 'proof' as const } : {}),
      ...(input.sources?.length ? { sources: cleanProofSources(input.sources) } : {}),
      story: input.story,
      batchId: input.batchId ?? batchId, retryOf: input.retryOf, requestId, owner,
      state: 'queued', createdDay, createdAt: at.toISOString(),
    };
    return job;
  });

  // idempotency: a repeated requestId returns the job it created; a repeated topic+settings within 2 minutes too
  const result: Array<ExplainerJob & { reused?: boolean }> = [];
  const fresh: ExplainerJob[] = [];
  for (const job of prepared) {
    const existing = job.requestId ? await explainerJobsTable.get({ jobId: job.jobId }) : undefined;
    if (existing && ownerOf(existing) !== owner) throw userError('Could not start this video. Try again.', 409);
    if (existing) { result.push({ ...existing, reused: true }); continue; }
    // Two stories can share a title (same school, new pictures), so only their requestId makes them the same job.
    const dup = !job.retryOf && !job.story && today.find((t) => sameSettings(t, job) && !t.story && !['failed', 'cancelled'].includes(t.state ?? '') && now.getTime() - new Date(t.createdAt).getTime() < DEDUPE_WINDOW_MS);
    if (dup) { result.push({ ...dup, reused: true }); continue; }
    fresh.push(job); result.push(job);
  }
  // Retries and rebuilds remake an existing video: they don't use up a free one.
  const counted = quota.plan === 'free' ? fresh.filter((j) => !j.retryOf && !j.resumeFrom).length : fresh.length;
  if (counted > remaining) throw userError(limitMessage(quota, counted));
  const written: ExplainerJob[] = [];
  for (const j of fresh) {
    try { await explainerJobsTable.put(j, { ifNotExists: true }); written.push(j); } catch (e) { if (!isConflict(e)) throw e; }
  }
  if (written.length) await explainerDispatch.submitBatch(written.map((j) => ({ jobId: j.jobId })));
  metrics.emit('ExplainerQueued', written.length, { unit: 'Count' });
  return result;
}

/** "topic | notes" lines → items; blank lines and duplicates removed (duplicates reported). */
function parseBatch(topics: unknown[], briefs: unknown[] = []) {
  const items: Array<{ topic: string; brief?: string }> = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  topics.forEach((raw, i) => {
    let line = String(raw ?? '');
    let brief = cleanBrief(briefs[i]);
    const bar = line.indexOf('|');
    if (!brief && bar > 0) { brief = cleanBrief(line.slice(bar + 1)); line = line.slice(0, bar); }
    const topic = normalizeTopic(line);
    if (topic.length < 3) return; // blank, a lone bullet, or a stray character
    const key = topic.toLowerCase();
    if (seen.has(key)) { skipped.push(topic); return; }
    seen.add(key);
    items.push({ topic, brief });
  });
  return { items, skipped };
}

const RANDOM_THEMES = THEME_IDS.filter((t) => t !== 'proof');
const RANDOM_CAPTIONS = CAPTION_STYLES.filter((c) => c !== 'off');
const pickRandom = <T,>(items: readonly T[]): T => items[Math.floor(Math.random() * items.length)];

const IngestOvernightLabSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(120),
  topic: z.string().trim().min(1),
  brief: z.string(),
  script: z.string().trim().min(1),
  minutes: z.number().min(0.5).max(5).default(2),
  format: z.enum(['16:9', '9:16']).default('9:16'),
  theme: z.enum([...THEME_IDS, 'auto', 'random']).default('random'),
  captions: z.enum([...CAPTION_STYLES, 'auto', 'random']).default('random'),
  voiceId: z.string().trim().min(1).optional(),
  style: z.enum(['proof']).optional(),
  sources: z.array(z.object({
    url: z.string().optional(),
    label: z.string(),
    quotes: z.array(z.string()).optional(),
  })).optional(),
});
type IngestOvernightLabInput = z.input<typeof IngestOvernightLabSchema>;

export const explainer = new ApiNamespace(scope, 'explainer', (context) => locked(context, {
  /** Queue one whiteboard explainer video. Returns immediately; follow it with `watch(jobId)` / `get(jobId)`. */
  async start(input: StartInput) {
    const [job] = await createJobs(await whoAmI(context), [input]);
    return { jobId: job.jobId, reused: !!job.reused };
  },

  /**
   * Idempotently ingest an overnight-lab video package for end-to-end ElevenLabs rendering (9:16 + randomized theme/captions by default).
   * Protected by `locked()` (Cognito session or `x-service-token` header).
   */
  async ingestOvernightLab(input: IngestOvernightLabInput) {
    const parsed = IngestOvernightLabSchema.safeParse(input);
    if (!parsed.success) {
      const msg = parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ');
      throw userError(`Invalid overnight lab payload: ${msg}`, 400);
    }
    const data = parsed.data;
    const owner = await whoAmI(context);
    const studioUrl = 'https://studio.educloud.academy';

    for await (const job of explainerJobsTable.scan()) {
      if (
        ownerOf(job) === owner &&
        job.batchId === data.idempotencyKey &&
        job.state !== 'cancelled' &&
        job.state !== 'failed'
      ) {
        return {
          jobId: job.jobId,
          status: 'existing' as const,
          studioUrl,
          format: job.format,
          theme: job.theme,
          captions: job.captions ?? 'auto',
        };
      }
    }

    const theme = data.theme === 'auto' || data.theme === 'random'
      ? (data.style === 'proof' ? 'proof' : pickRandom(RANDOM_THEMES))
      : data.theme;
    const captions = data.captions === 'auto' || data.captions === 'random'
      ? pickRandom(RANDOM_CAPTIONS)
      : data.captions;

    const [job] = await createJobs(owner, [{
      topic: data.topic,
      brief: data.brief,
      script: data.script,
      minutes: data.minutes,
      format: data.format,
      theme,
      captions,
      voiceId: data.voiceId,
      style: data.style,
      sources: data.sources,
      batchId: data.idempotencyKey,
    }], data.idempotencyKey);

    return {
      jobId: job.jobId,
      status: (job.reused ? 'existing' : 'queued') as 'existing' | 'queued',
      studioUrl,
      format: job.format,
      theme: job.theme,
      captions: job.captions ?? captions,
    };
  },

  /**
   * Queue several videos at once (shared settings). Each line may be "topic | notes".
   * Blank lines and duplicates are dropped; they run at most N at a time.
   */
  async startBatch(input: { topics: string[]; briefs?: string[] } & Omit<StartInput, 'topic'>) {
    const { items, skipped } = parseBatch(Array.isArray(input?.topics) ? input.topics : [], Array.isArray(input?.briefs) ? input.briefs : []);
    if (!items.length) throw userError('Add at least one topic (one per line).');
    if (items.length > MAX_BATCH) throw userError(`A batch can hold up to ${MAX_BATCH} topics — you have ${items.length}. Split it into two batches.`);
    const batchId = `b-${input.requestId ? createHash('sha256').update(String(input.requestId)).digest('hex').slice(0, 10) : Date.now().toString(36)}`;
    const { briefs: _b, topics: _t, requestId, ...shared } = input;
    const jobs = await createJobs(await whoAmI(context), items.map(({ topic, brief }, i) => ({
      ...shared, topic, brief: brief ?? shared.brief, requestId: requestId ? `${requestId}#${i}` : undefined,
    })), batchId);
    return { batchId, jobIds: jobs.map((j) => j.jobId), reused: jobs.filter((j) => j.reused).length, skippedDuplicates: skipped };
  },

  /** Short-lived upload link for one proof-style screenshot (PNG or JPEG, cropped in the browser), in the person's own folder. */
  async proofUploadUrl(input: { type: string; size: number }) {
    const me = await whoAmI(context);
    const ext = PROOF_IMAGE_TYPES[String(input?.type ?? '').split(';')[0].toLowerCase()];
    if (!ext) throw userError('Screenshots must be PNG or JPEG.');
    const size = Number(input?.size);
    if (!(size > 0)) throw userError('This file is empty.');
    if (size > 15 * 1024 * 1024) throw userError('Screenshots can be at most 15 MB.');
    const key = `${proofUploadPrefix(me)}${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const contentType = ext === 'png' ? 'image/png' : 'image/jpeg';
    const url = await getSignedUrl(uploadClient, new PutObjectCommand({ Bucket: explainerResources().bucket, Key: key, ContentType: contentType }), { expiresIn: 30 * 60 });
    return { url, key, contentType };
  },

  /**
   * Short-lived upload link for one story file: a photo (already re-encoded to JPEG in the browser), a clip, or the music
   * track. Files land under the signed-in person's own prefix; only keys from that prefix are accepted by startStory.
   */
  async storyUploadUrl(input: { kind: 'image' | 'video' | 'music' | 'voice'; type: string; size: number; name?: string }) {
    const me = await whoAmI(context);
    const kind = input?.kind;
    if (!(kind in STORY_LIMITS)) throw userError('Unknown upload kind.');
    const ext = STORY_TYPES[kind][String(input.type ?? '').split(';')[0].toLowerCase()];
    if (!ext) throw userError(kind === 'image' ? 'Photos are uploaded as JPEG. If your browser cannot read this photo, convert it first.' : kind === 'video' ? 'Clips must be MP4, MOV or WebM.' : kind === 'voice' ? 'Voice notes must be WAV, MP3, M4A, OGG, WebM or FLAC.' : 'Music must be MP3, M4A or WAV.');
    const size = Number(input.size);
    if (!(size > 0)) throw userError('This file is empty.');
    if (size > STORY_LIMITS[kind]) throw userError(`${kind === 'image' ? 'Photos' : kind === 'video' ? 'Clips' : kind === 'voice' ? 'Voice notes' : 'Music'} can be at most ${Math.round(STORY_LIMITS[kind] / 1024 / 1024)} MB.`);
    const { bucket } = explainerResources();
    // Voice notes sit in their own folder: only keys from there can be sent to speech-to-text.
    const key = `${assetPrefix(me)}${kind === 'voice' ? 'voice/' : ''}${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const contentType = Object.entries(STORY_TYPES[kind]).find(([, e]) => e === ext)![0];
    const url = await getSignedUrl(uploadClient, new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType }), { expiresIn: 30 * 60 });
    return { url, key, contentType };
  },

  /**
   * "Before you write: if any of the raw material is too thin to make a scene from, ask me up to three questions." Sends
   * the brief (no pictures) to Claude and returns 0–3 short questions; the owner's answers go back in `material.answers`.
   * Optional: Generate works without it. Small and capped, and it needs a video left in today's quota.
   */
  async storyQuestions(input: { title?: string; story?: Partial<Story>; seconds?: number; photos?: number; clips?: number }) {
    const me = await whoAmI(context);
    checkQuestionRate(me);
    { const u = await usage(me); if (u.remaining === 0) throw userError(u.plan === 'free' ? `You've used your ${u.limit} free videos.` : 'Daily limit reached: the story check waits until it resets at midnight UTC.'); }
    const st = input?.story ?? {};
    const facts = (Array.isArray(st.facts) ? st.facts : []).slice(0, 30).map((f) => String(f ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)).filter(Boolean);
    const material = cleanMaterial(st.material), purpose = cleanPurpose(st.purpose);
    const count = (v: unknown) => Math.min(MAX_STORY_ASSETS, Math.max(0, Math.floor(Number(v)) || 0));
    const questions = await askStoryQuestions(bedrockClient, {
      title: normalizeTopic(input?.title).slice(0, 200), notes: cleanBrief(st.notes), facts, material, purpose, kind: cleanKind(st.kind),
      photos: count(input?.photos), clips: count(input?.clips), seconds: Math.min(90, Math.max(20, Number(input?.seconds) || 45)),
    });
    return { questions };
  },

  /**
   * "Tell the story": starts speech-to-text (Amazon Transcribe, batch; English, French or a mix) on a voice note the owner
   * just uploaded with storyUploadUrl({ kind: 'voice' }). Returns at once; the form polls storyTellResult, because the
   * job takes a minute or two and one API call may not. Counts toward the same hourly soft limit as the story check.
   */
  async storyTellStart(input: { key: string }) {
    const me = await whoAmI(context);
    const key = voiceKeyOf(input?.key, me);
    checkQuestionRate(me);
    { const u = await usage(me); if (u.remaining === 0) throw userError(u.plan === 'free' ? `You've used your ${u.limit} free videos.` : 'Daily limit reached: voice notes wait until it resets at midnight UTC.'); }
    const { bucket } = explainerResources();
    const size = (await s3Client.send(new HeadObjectCommand({ Bucket: bucket, Key: key })).catch(() => undefined))?.ContentLength ?? 0;
    if (!size) throw userError('The voice note did not finish uploading. Try again.');
    if (size > STORY_LIMITS.voice) throw userError(`Voice notes can be at most ${Math.round(STORY_LIMITS.voice / 1024 / 1024)} MB.`);
    const name = tellJobName(key);
    const existing = await transcribeClient.send(new GetTranscriptionJobCommand({ TranscriptionJobName: name })).then((r) => r.TranscriptionJob).catch((e: any) => {
      if (e?.name === 'BadRequestException' && /couldn't be found|not found/i.test(String(e?.message))) return undefined;
      throw e;
    });
    if (!existing) {
      await transcribeClient.send(new StartTranscriptionJobCommand({
        TranscriptionJobName: name,
        MediaFormat: key.slice(key.lastIndexOf('.') + 1) as MediaFormat,
        Media: { MediaFileUri: `s3://${bucket}/${key}` },
        IdentifyMultipleLanguages: true, LanguageOptions: [...TELL_LANGUAGES],
        OutputBucketName: bucket, OutputKey: `${key}.transcript.json`,
      }));
    }
    return { started: !existing };
  },

  /**
   * The other half of "Tell the story": 'working' while speech-to-text runs; once it is done, Claude sorts the transcript
   * into the brief's boxes (once; the result is kept next to the voice note) and both come back for the form to offer.
   */
  async storyTellResult(input: { key: string }): Promise<{ status: 'working' } | { status: 'done'; transcript: string; language?: string; brief: TellBrief }> {
    const me = await whoAmI(context);
    const key = voiceKeyOf(input?.key, me);
    const { bucket } = explainerResources();
    const read = async (k: string) => {
      try { return JSON.parse(await (await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: k }))).Body!.transformToString()); } catch (e: any) { if (e?.name === 'NoSuchKey') return undefined; throw e; }
    };
    const cached = await read(`${key}.brief.json`);
    if (cached?.brief) return { status: 'done', ...cached };
    const job = (await transcribeClient.send(new GetTranscriptionJobCommand({ TranscriptionJobName: tellJobName(key) })).catch(() => undefined))?.TranscriptionJob;
    if (!job) throw userError('That voice note was never sent for speech-to-text. Record it again.');
    if (job.TranscriptionJobStatus === 'FAILED') throw userError(`Speech-to-text could not read that voice note${job.FailureReason ? ` (${job.FailureReason.slice(0, 160)})` : ''}. Try recording it again, closer to the microphone.`);
    if (job.TranscriptionJobStatus !== 'COMPLETED') return { status: 'working' };
    const result = await read(`${key}.transcript.json`);
    if (!result) return { status: 'working' };
    const { transcript, language } = readTranscript(result);
    if (transcript.split(' ').length < 4) throw userError('Nothing much was heard in that voice note. Record it again, closer to the microphone.');
    const brief = await extractTellBrief(bedrockClient, transcript, language);
    const out = { transcript: transcript.slice(0, 12_000), language, brief };
    await s3Client.send(new PutObjectCommand({ Bucket: bucket, Key: `${key}.brief.json`, Body: JSON.stringify(out), ContentType: 'application/json' })).catch(() => {});
    return { status: 'done', ...out };
  },

  /**
   * Queue a story video from uploaded photos and clips. The owner must confirm they have permission to use the pictures
   * of the people in them; the facts list is the only source of numbers the video may show.
   */
  async startStory(input: { title: string; story: Story; format?: '16:9' | '9:16'; seconds?: number; theme?: ThemeChoice; captions?: CaptionChoice; voiceId?: string; narration?: 'self'; requestId?: string; consent?: boolean }) {
    const me = await whoAmI(context);
    if (input?.consent !== true) throw userError('Please confirm you have permission to use these photos and videos of the people in them.');
    const parsed = StorySchema.safeParse({ ...(input?.story ?? {}), consentAt: new Date().toISOString() });
    if (!parsed.success) throw userError(`Story details are not valid: ${parsed.error.issues[0]?.path.join('.')} ${parsed.error.issues[0]?.message}`);
    const story = parsed.data;
    const prefix = assetPrefix(me);
    for (const key of [...story.assets.map((a) => a.key), ...(story.musicKey ? [story.musicKey] : [])]) {
      if (!key.startsWith(prefix) || key.includes('..')) throw userError('One of the uploaded files does not belong to you.');
    }
    if (new Set(story.assets.map((a) => a.id)).size !== story.assets.length) throw userError('Two pictures have the same id. Reload the page and try again.');
    story.facts = story.facts.map((f) => f.replace(/\s+/g, ' ').trim()).filter(Boolean);
    story.notes = cleanBrief(story.notes);
    story.material = cleanMaterial(story.material);
    story.purpose = cleanPurpose(story.purpose);
    story.kind = cleanKind(story.kind);
    const seconds = Math.min(90, Math.max(20, Number(input.seconds) || 45));
    const [job] = await createJobs(me, [{
      topic: input.title, minutes: seconds / 60, format: input.format, theme: input.theme, captions: input.captions, voiceId: input.voiceId, narration: input.narration,
      requestId: input.requestId, story,
    }]);
    return { jobId: job.jobId, reused: !!job.reused };
  },

  /** One page of the video library (newest first), optionally filtered by format, plus queue stats and today's quota. */
  async list(input: { page?: number; pageSize?: number; format?: '16:9' | '9:16'; archived?: boolean } = {}) {
    const me = await whoAmI(context);
    await sweep().catch(() => {});
    const pageSize = Math.min(24, Math.max(1, Math.floor(Number(input?.pageSize ?? 9)) || 9));
    const everything = (await Array.fromAsync(explainerJobsTable.scan())).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const queuedFifo = everything.filter((j) => j.state === 'queued').sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const all = everything.filter((j) => ownerOf(j) === me && !j.deleted && !!j.archived === !!input?.archived && (!input?.format || j.format === input.format));
    const pages = Math.max(1, Math.ceil(all.length / pageSize));
    const page = Math.min(pages, Math.max(1, Math.floor(Number(input?.page ?? 1)) || 1));
    const slice = all.slice((page - 1) * pageSize, page * pageSize);
    const items = await Promise.all(slice.map(async (j) => {
      const status: Record<string, any> = overlayState(j, await readExplainerStatus(j.jobId).catch(() => ({ stage: 'queued', detail: '' })));
      if (j.state === 'queued') {
        const pos = queuedFifo.findIndex((q) => q.jobId === j.jobId) + 1;
        Object.assign(status, { stage: 'queued', detail: `Waiting for a free slot · #${pos} in queue`, queuePosition: pos });
      }
      return { ...j, status };
    }));
    const { maxConcurrent } = await loadConfig();
    const running = (await Array.fromAsync(explainerSlotsTable.scan())).length;
    return { items, page, pageSize, pages, total: all.length, queue: { running, queued: queuedFifo.length, max: maxConcurrent }, quota: quotaView(await usage(me)) };
  },

  /** Job + full status including the event log; `videoUrl`/`posterUrl` are 6-hour signed links. */
  async get(jobId: string) {
    const job = await myJob(jobId, await whoAmI(context));
    if (!job) throw userError('This video does not exist (it may have been deleted).');
    const status: Record<string, any> = overlayState(job, await readExplainerStatus(job.jobId, true));
    if (job.state === 'queued') {
      const queued = (await Array.fromAsync(explainerJobsTable.scan())).filter((j) => j.state === 'queued').sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      const pos = queued.findIndex((q) => q.jobId === job.jobId) + 1;
      Object.assign(status, { stage: 'queued', detail: `Waiting for a free slot · #${pos} in queue`, queuePosition: pos });
    }
    return { ...job, status };
  },

  /** Cancel a queued or running job (stops the durable execution and frees its slot). Safe to call twice. */
  async cancel(jobId: string) {
    const job = await myJob(jobId, await whoAmI(context));
    if (!job) throw userError('This video does not exist.');
    if (TERMINAL.has(job.state ?? '')) return { jobId: job.jobId, state: job.state };
    const wasRunning = job.state === 'running';
    await explainerJobsTable.put({ ...job, state: 'cancelled', error: 'Cancelled by you', finishedAt: new Date().toISOString(), retryable: true });
    if (wasRunning) await stopExecution(job, 'Cancelled by user');
    await releaseSlot(job.jobId);
    await explainerProgress.publish('job', job.jobId, { jobId: job.jobId, event: { at: new Date().toISOString(), stage: 'cancelled', detail: 'Cancelled by you' } });
    return { jobId: job.jobId, state: 'cancelled' as const };
  },

  /** Re-run a failed or cancelled job with the same settings (research + recordings are cached where possible). */
  async retry(jobId: string) {
    const job = await myJob(jobId, await whoAmI(context));
    if (!job) throw userError('This video does not exist.');
    if (job.retriedAs) return { jobId: job.retriedAs, reused: true };
    if (job.state !== 'failed' && job.state !== 'cancelled') throw userError('Only failed or cancelled videos can be retried.');
    if (job.errorKind === 'rejected' && !job.script && !job.sources?.length) throw userError('This topic was rejected by the research agent — rephrase it and start a new video.');
    const [fresh] = await createJobs(ownerOf(job), [{
      topic: job.topic, brief: job.brief, minutes: job.minutes, format: job.format, theme: job.theme, captions: job.captions, level: job.level, voiceId: job.voiceId,
      requestId: `retry:${job.jobId}${job.retryRound ? `:${job.retryRound}` : ''}`, retryOf: job.jobId, batchId: job.batchId, narration: job.narration, resumeFrom: job.narration ? job.jobId : undefined,
      story: job.story, script: job.script, style: job.style, sources: job.sources,
    }]);
    await explainerJobsTable.put({ ...job, retriedAs: fresh.jobId });
    return { jobId: fresh.jobId, reused: !!fresh.reused };
  },

  /**
   * Make a finished narrated video again from its recordings and script, nothing re-recorded: e.g. after a fix to the
   * renderer or the music level. A story can change its music level on the way. Counts toward the daily limit.
   */
  async rebuild(input: { jobId: string; musicLevel?: 'soft' | 'medium' | 'loud'; rerecord?: boolean }) {
    const job = await myJob(input?.jobId, await whoAmI(context));
    if (!job) throw userError('This video does not exist.');
    if (job.state !== 'done') throw userError('Only finished videos can be rebuilt. Use Retry for a failed one.');
    if (!job.narration) throw userError('Only videos narrated with your own voice can be rebuilt from their recordings.');
    const level = input?.musicLevel ? z.enum(['soft', 'medium', 'loud']).parse(input.musicLevel) : undefined;
    const [fresh] = await createJobs(ownerOf(job), [{
      topic: job.topic, brief: job.brief, minutes: job.minutes, format: job.format, theme: job.theme, captions: job.captions, level: job.level, voiceId: job.voiceId,
      requestId: `rebuild:${job.jobId}:${Date.now()}`, narration: job.narration, resumeFrom: job.jobId, rerecord: input?.rerecord === true,
      story: job.story && level ? { ...job.story, musicLevel: level } : job.story, script: job.script, style: job.style, sources: job.sources,
    }]);
    // Re-record: the earlier takes are copied into the new video, so only the scenes that need it are recorded again.
    // Copies get new keys, so every take is cleaned again with the current clean-up.
    if (input?.rerecord) {
      const bucket = explainerResources().bucket;
      for (const [scene, take] of await latestTakes(job.jobId)) {
        const name = take.key.split('/').pop()!;
        await s3Client.send(new CopyObjectCommand({ Bucket: bucket, CopySource: `${bucket}/${encodeURIComponent(take.key).replace(/%2F/g, '/')}`, Key: `explainer/${fresh.jobId}/narration/${scene}/${name}` }));
      }
    }
    return { jobId: fresh.jobId };
  },

  /** Hide a finished, failed or cancelled video from the library (reversible with `restore`). */
  async archive(jobId: string) {
    const job = await myJob(jobId, await whoAmI(context));
    if (!job) throw userError('This video does not exist.', 404);
    if (!TERMINAL.has(job.state ?? '')) throw userError('Cancel the video first — only finished, failed or cancelled videos can be removed.');
    await explainerJobsTable.put({ ...job, archived: true });
    return { jobId: job.jobId, archived: true };
  },

  /** Undo `archive`. */
  async restore(jobId: string) {
    const job = await myJob(jobId, await whoAmI(context));
    if (!job) throw userError('This video does not exist.', 404);
    await explainerJobsTable.put({ ...job, archived: false });
    return { jobId: job.jobId, archived: false };
  },

  /**
   * Permanently removes a finished, failed or cancelled video: everything under its own folder, then its record. Can't be undone.
   * Refuses while something else still needs it. Safe to repeat if it stops part-way.
   */
  async deleteForever(jobId: string) {
    const id = String(jobId ?? '');
    const me = await whoAmI(context);
    const job = await myJob(id, me);
    if (!job) throw userError('This video does not exist (it may have been deleted).', 404);
    if (!TERMINAL.has(job.state ?? '')) throw userError('Cancel the video first. Only finished, failed or cancelled videos can be deleted.');
    const posts = await Array.fromAsync(scheduledPostsTable.scan());
    if (posts.some((p) => p.jobId === id && p.platforms.some((x) => !x.posted))) throw userError('This video is scheduled to be posted. Remove it from the calendar first.');

    // A failed or cancelled retry can still be retried, and reads the recordings and script of the job it came from.
    const folder = `explainer/${id}/`;
    const { bucket } = explainerResources();
    const reads = async (o: ExplainerJob) => {
      if (o.resumeFrom === id) return true;
      for (const name of ['narration-final.json', 'script-final.json']) {
        try {
          const r = await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: `explainer/${o.jobId}/${name}` }));
          if ((await r.Body!.transformToString()).includes(folder)) return true;
        } catch (e: any) { if (e?.name !== 'NoSuchKey') throw e; }
      }
      return false;
    };
    for (const o of await Array.fromAsync(explainerJobsTable.scan())) {
      if (o.jobId !== id && o.state !== 'done' && await reads(o)) throw userError('Another video that is not finished still uses these recordings. Delete that one first.');
    }

    let token: string | undefined;
    do {
      const page = await s3Client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: folder, ContinuationToken: token }));
      const Objects = (page.Contents ?? []).map((o) => ({ Key: o.Key! }));
      if (Objects.length) {
        const r = await s3Client.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects, Quiet: true } }));
        if (r.Errors?.length) throw new Error(`Could not delete ${r.Errors.length} file(s): ${r.Errors[0].Message}`);
      }
      token = page.NextContinuationToken;
    } while (token);

    if (job.retryOf) {
      const parent = await explainerJobsTable.get({ jobId: job.retryOf });
      if (parent?.retriedAs === id) await explainerJobsTable.put({ ...parent, retriedAs: undefined, retryRound: (parent.retryRound ?? 0) + 1 });
    }
    if (me === PRIMARY) {
      await explainerJobsTable.delete({ jobId: id });
    } else {
      // Keep a lightweight tombstone for non-owner accounts so deleting videos cannot reset their 5-video cap.
      await explainerJobsTable.put({ ...job, deleted: true, archived: true });
    }
    return { jobId: id, deleted: true };
  },

  /** The script to record, plus takes already uploaded (survives a closed tab). */
  async narrationScript(jobId: string) {
    const job = await myJob(jobId, await whoAmI(context));
    if (!job) throw userError('This video does not exist.', 404);
    const request = await readNarrationRequest(job.jobId);
    if (!request) throw userError('The script is not ready yet.', 409);
    const takes = await latestTakes(job.jobId);
    const { bucket } = explainerResources();
    return {
      attempt: request.attempt, requestedAt: request.requestedAt, editedAt: request.editedAt ?? null,
      problems: { ...(request.problems ?? {}), ...Object.fromEntries(request.scenes.filter((sc: any) => staleTake(request, sc.id, takes.get(sc.id))).map((sc: any) => [sc.id, STALE_TAKE])) },
      scenes: await Promise.all(request.scenes.map(async (sc: any) => {
        const t = takes.get(sc.id);
        return { id: sc.id, name: sc.name, text: sc.text, spoken: sc.spoken, words: sc.words, estSeconds: sc.estSeconds, take: t ? { url: await sign(bucket, t.key), seconds: t.seconds, at: t.at } : null };
      })),
    };
  },

  /** The words of a script waiting to be recorded: narration (with its {cue} markers) and every piece of on-screen text. */
  async scriptForEditing(jobId: string) {
    const { spec } = await editableScript(jobId, await whoAmI(context));
    const check = validate(spec);
    return { format: spec.format, targetSeconds: spec.targetSeconds ?? null, seconds: check.stats?.seconds ?? null, scenes: editableScenes(spec) };
  },

  /**
   * Checks (dryRun) or saves edits to a script waiting to be recorded. Saves only when the result passes the same validator
   * the pipeline uses, keeps a copy of the previous version, and refreshes the recording page. Takes of scenes whose words
   * changed must be recorded again.
   */
  async saveScript(input: { jobId: string; scenes: SceneEdit[]; dryRun?: boolean }) {
    const { job, request, specKey, spec } = await editableScript(input?.jobId, await whoAmI(context));
    if (!Array.isArray(input?.scenes)) throw userError('Nothing to save.');
    const edited = applyScriptEdits(spec, input.scenes);
    const describe = (i: { where: string; message: string }) => `${i.where}: ${i.message}`;
    if (edited.problems.length) return { ok: false, saved: false, problems: edited.problems, warnings: [] as string[], seconds: null as number | null, rerecord: [] as string[] };
    const check = validate(edited.spec);
    const warnings = check.warnings.filter((w) => w.code === 'DURATION' || w.code === 'TEXT_TOO_LONG').map(describe);
    const seconds = check.stats?.seconds ?? null;
    if (!check.ok) return { ok: false, saved: false, problems: check.errors.slice(0, 12).map(describe), warnings, seconds, rerecord: [] };
    const takes = await latestTakes(job.jobId);
    const rerecord = edited.respoken.filter((id) => takes.has(id));
    if (input.dryRun) return { ok: true, saved: false, problems: [], warnings, seconds, rerecord };

    const now = new Date().toISOString();
    await writeBucketJson(`explainer/${job.jobId}/spec.before-edit-${Date.now().toString(36)}.json`, spec);
    await writeBucketJson(specKey, edited.spec);
    const scenes = (edited.spec.scenes as any[]).filter((x) => x.narration).map((x) => {
      const p = parseNarration(x.narration, edited.spec.pronounce);
      return { id: x.id, name: x.kind === 'title' ? x.title : x.heading ?? x.id, text: p.displayText, spoken: p.spokenText, words: p.tokens.length, estSeconds: Math.round(p.tokens.length / 2.6) };
    });
    const editedAt = { ...(request.editedAt ?? {}), ...Object.fromEntries(edited.respoken.map((id) => [id, now])) };
    await writeBucketJson(`explainer/${job.jobId}/narration-request.json`, { ...request, scenes, editedAt, editedSavedAt: now });
    return { ok: true, saved: true, problems: [], warnings, seconds, rerecord };
  },

  /**
   * Short-lived upload link for one scene's take (a 16-bit PCM WAV prepared in the browser). With `video`, also a link for
   * the camera recording of the same take, and a note of where the trimmed audio starts in it, so the face can follow the audio.
   */
  async narrationUploadUrl(input: { jobId: string; sceneId: string; video?: { type: string; offset: number; seconds: number } }) {
    const job = await myJob(input?.jobId, await whoAmI(context));
    if (!job || job.narration !== 'self') throw userError('This video does not use your own narration.');
    if (TERMINAL.has(job.state ?? '')) throw userError('This video is already finished.');
    const request = await readNarrationRequest(job.jobId);
    if (!request?.scenes.some((x: any) => x.id === input.sceneId)) throw userError('That scene is not part of this script.');
    const { bucket } = explainerResources();
    const key = `explainer/${job.jobId}/narration/${input.sceneId}/${Date.now().toString(36)}.wav`;
    const url = await getSignedUrl(uploadClient, new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: 'audio/wav' }), { expiresIn: 15 * 60 });
    const v = input.video;
    if (!v) return { url, key };
    const ext = ({ 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' } as Record<string, string>)[String(v.type).split(';')[0]];
    if (!ext) throw userError('That video format is not supported. Use MP4, WebM or MOV.');
    const offset = Number(v.offset), seconds = Number(v.seconds);
    if (!(offset >= 0 && seconds > offset && seconds <= 900)) throw userError('That video could not be read. Record it again.');
    const videoKey = key.replace(/\.wav$/, `.presenter.${ext}`);
    await writeBucketJson(key.replace(/\.wav$/, '.presenter.json'), { key: videoKey, offset, seconds });
    const videoUrl = await getSignedUrl(uploadClient, new PutObjectCommand({ Bucket: bucket, Key: videoKey, ContentType: `video/${ext === 'mov' ? 'quicktime' : ext}` }), { expiresIn: 15 * 60 });
    return { url, key, videoUrl, videoContentType: `video/${ext === 'mov' ? 'quicktime' : ext}` };
  },

  /** All scenes recorded: wake the pipeline. `force` accepts takes it flagged as not matching the script. */
  async submitNarration(input: { jobId: string; force?: boolean }) {
    const job = await myJob(input?.jobId, await whoAmI(context));
    if (!job) throw userError('This video does not exist.', 404);
    const request = await readNarrationRequest(job.jobId);
    if (!request) throw userError('The script is not ready yet.', 409);
    const takes = await latestTakes(job.jobId);
    const missing = request.scenes.filter((x: any) => !takes.has(x.id)).map((x: any) => x.name);
    if (missing.length) throw userError(`Still to record: ${missing.join(', ')}`);
    const stale = request.scenes.filter((x: any) => staleTake(request, x.id, takes.get(x.id))).map((x: any) => x.name);
    if (stale.length && !input.force) throw userError(`You changed the words of ${stale.join(', ')} after recording. Record ${stale.length > 1 ? 'them' : 'it'} again.`);
    const payload = { takes: Object.fromEntries([...takes].map(([id, t]) => [id, t.key])), force: !!input.force };
    try {
      await lambdaClient.send(new SendDurableExecutionCallbackSuccessCommand({ CallbackId: request.callbackId, Result: new TextEncoder().encode(JSON.stringify(payload)) }));
    } catch (e: any) {
      // Already submitted (double click): the pipeline has it. Anything else is real.
      if (!/CallbackAlready|InvalidState|ResourceNotFound|CallbackTimeout/i.test(String(e?.name))) throw e;
    }
    return { ok: true };
  },

  /** Realtime channel that receives every pipeline event for this job. */
  async watch(jobId: string) {
    if (!(await myJob(jobId, await whoAmI(context)))) throw userError('This video does not exist.', 404);
    return explainerProgress.getChannel('job', String(jobId));
  },

  /** Narrator voices configured in SSM (/video-explainer/voices). */
  async voices() {
    return (await loadConfig()).voices.map(({ id, name, description }) => ({ id, name, description }));
  },

  /** Called by the pipeline Lambda (token-authenticated) to push live progress; done/failed frees the slot. */
  async report(input: { token: string; jobId: string; event: { at: string; stage: string; detail: string; pct?: number; errorKind?: string; retryable?: boolean } }) {
    const expected = await progressToken.get();
    const a = Buffer.from(String(input?.token ?? ''));
    const b = Buffer.from(String(expected ?? ''));
    if (!expected || a.length !== b.length || !timingSafeEqual(a, b)) throw userError('Forbidden');
    const event = PipelineEventSchema.parse(input.event);
    const jobId = String(input.jobId);
    const job = await explainerJobsTable.get({ jobId });
    if (job?.state === 'cancelled') return { ok: true, ignored: true };
    if (event.stage === 'awaiting-narration') await releaseSlot(jobId); // don't block other videos while waiting for a person
    if (event.stage === 'done') {
      await setState(jobId, 'done', { finishedAt: event.at });
      await releaseSlot(jobId);
    } else if (event.stage === 'failed') {
      await releaseSlot(jobId);
      await loadConfig();
      const canAutoRetry =
        !!job &&
        !job.retryOf &&
        !job.retriedAs &&
        event.retryable !== false &&
        !['rejected', 'config', 'quota'].includes(event.errorKind ?? '');
      let retriedAs: string | undefined;
      if (canAutoRetry) {
        try {
          const [fresh] = await createJobs(ownerOf(job), [{
            topic: job.topic, brief: job.brief, minutes: job.minutes, format: job.format,
            theme: job.theme, captions: job.captions, level: job.level, voiceId: job.voiceId,
            requestId: `auto-retry:${job.jobId}`, retryOf: job.jobId, batchId: job.batchId,
            narration: job.narration, resumeFrom: job.narration ? job.jobId : undefined,
            story: job.story, script: job.script, style: job.style, sources: job.sources,
          }]);
          retriedAs = fresh.jobId;
        } catch {
          // Quota or transient error: leave the job failed so the user can retry manually.
        }
      }
      await setState(jobId, 'failed', {
        finishedAt: event.at,
        error: event.detail,
        errorKind: event.errorKind,
        retryable: event.retryable,
        ...(retriedAs ? { retriedAs } : {}),
      });
    }
    await explainerProgress.publish('job', jobId, { jobId, event });
    return { ok: true };
  },
}, ['report']));

// ─── Content calendar: schedule posts (manual publishing today, platform APIs later) ─────
// A post = when + where + what. "What" is an existing library video (jobId) or a topic to be made later (generateAt).
// `calendar-tick` (EventBridge, every 5 min) starts due generations even with the app closed, and runs the
// self-healing sweep. Times are stored in UTC; the browser displays them in the user's timezone.

const POST_PLATFORMS = ['youtube', 'youtube-shorts', 'tiktok', 'instagram'] as const;
const MAX_SCHEDULE_BATCH = 30;
const MAX_AHEAD_MS = 2 * 366 * 86400_000;
const GENERATION_GRACE_MS = 24 * 3600_000; // stop trying to make a video this long after its post time

export const ScheduledPostSchema = z.object({
  postId: z.string(),
  scheduledAt: z.string(),
  jobId: z.string().optional(),
  topic: z.string().optional(),
  brief: z.string().optional(),
  format: z.enum(['16:9', '9:16']),
  minutes: z.number().optional(),
  theme: z.enum([...THEME_IDS, 'auto']).optional(),
  voiceId: z.string().optional(),
  generateAt: z.string().optional(),
  leadHours: z.number().optional(),
  platforms: z.array(z.object({
    platform: z.enum(POST_PLATFORMS),
    posted: z.boolean(),
    postedAt: z.string().optional(),
    url: z.string().optional(),
  })),
  title: z.string().optional(),
  description: z.string().optional(),
  hashtags: z.array(z.string()).optional(),
  note: z.string().optional(),
  error: z.string().optional(),
  /** Signed-in email of who scheduled it; absent means the studio owner. */
  owner: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
type ScheduledPost = z.infer<typeof ScheduledPostSchema>;
type PostPlatform = (typeof POST_PLATFORMS)[number];

export const scheduledPostsTable = new DistributedTable(scope, 'explainer-posts', {
  schema: ScheduledPostSchema,
  key: { partitionKey: 'postId' },
});

type NewPost = {
  scheduledAt: string;
  platforms: string[];
  /** Schedule an existing library video… */
  jobId?: string;
  /** …or a topic to research and make. */
  topic?: string;
  brief?: string;
  format?: '16:9' | '9:16';
  minutes?: number;
  theme?: ThemeChoice;
  voiceId?: string;
  /** 0 = make it now; N = start N hours before the post time (fresher research). */
  leadHours?: number;
  note?: string;
  /** One id per submit: repeating it returns the same post. */
  requestId?: string;
};

function parseWhen(raw: unknown, now = Date.now()): string {
  const t = new Date(String(raw ?? '')).getTime();
  if (!Number.isFinite(t)) throw userError('Pick a valid date and time.');
  if (t < now - 60_000) throw userError('That time is in the past — pick a future date and time.');
  if (t > now + MAX_AHEAD_MS) throw userError('Posts can be scheduled up to 2 years ahead.');
  return new Date(t).toISOString();
}

function parsePlatforms(raw: unknown): ScheduledPost['platforms'] {
  const list = [...new Set(Array.isArray(raw) ? raw.map(String) : [])];
  const bad = list.filter((p) => !POST_PLATFORMS.includes(p as PostPlatform));
  if (bad.length) throw userError(`Unknown platform: ${bad.join(', ')}`);
  if (!list.length) throw userError('Choose at least one platform.');
  return list.map((platform) => ({ platform: platform as PostPlatform, posted: false }));
}

const cleanText = (v: unknown, max: number) => {
  const s = String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  return s ? s.slice(0, max) : undefined;
};
const cleanHashtags = (v: unknown) => [...new Set((Array.isArray(v) ? v : String(v ?? '').split(/[\s,]+/)).map((h) => String(h).replace(/^#+/, '').replace(/[^\p{L}\p{N}_]/gu, '')).filter(Boolean))].slice(0, 30);

function platformWarnings(format: string, platforms: Array<{ platform: string }>) {
  const names = platforms.map((p) => p.platform);
  const out: string[] = [];
  if (format === '16:9' && names.some((n) => n !== 'youtube')) out.push('This is a 16:9 video — TikTok, Instagram Reels and Shorts expect vertical 9:16.');
  if (format === '9:16' && names.includes('youtube')) out.push('This is a vertical 9:16 video — consider posting it as a YouTube Short instead.');
  return out;
}

/** Follows retries so a post keeps tracking the latest attempt at its video. */
async function resolveJob(jobId?: string): Promise<ExplainerJob | undefined> {
  let job = jobId ? await explainerJobsTable.get({ jobId }) : undefined;
  for (let i = 0; job?.retriedAs && i < 6; i++) {
    const next = await explainerJobsTable.get({ jobId: job.retriedAs });
    if (!next) break;
    job = next;
  }
  return job ?? undefined;
}

type PostStatus = 'planned' | 'making' | 'ready' | 'due' | 'posted' | 'failed';
function postStatus(post: ScheduledPost, job: ExplainerJob | undefined, now = Date.now()): PostStatus {
  if (post.platforms.every((p) => p.posted)) return 'posted';
  const past = new Date(post.scheduledAt).getTime() <= now;
  if (!post.jobId) return past && now - new Date(post.scheduledAt).getTime() > GENERATION_GRACE_MS ? 'failed' : 'planned';
  if (!job || job.state === 'failed' || job.state === 'cancelled') return 'failed';
  if (job.state === 'done') return past ? 'due' : 'ready';
  return 'making';
}

async function describePost(post: ScheduledPost) {
  const job = await resolveJob(post.jobId);
  const status = postStatus(post, job);
  const video: Record<string, any> = job ? await readExplainerStatus(job.jobId).catch(() => ({})) : {};
  const missed = status === 'failed' && !post.jobId;
  return {
    ...post,
    status,
    title: post.title ?? video.title ?? job?.topic ?? post.topic ?? 'Untitled',
    videoJobId: job?.jobId,
    seconds: video.seconds,
    posterUrl: video.posterUrl,
    stage: video.stage,
    canRetry: !!job && status === 'failed' && job.errorKind !== 'rejected',
    error: missed
      ? (post.error ?? 'The video could not be started before its post time.')
      : status === 'failed'
        ? (job ? (job.error ?? video.detail ?? 'The video failed.') : 'This video no longer exists.')
        : post.error,
    warnings: platformWarnings(job?.format ?? post.format, post.platforms),
  };
}

/** Starts a post's video; failures (daily limit, removed voice…) are stored on the post and retried by the tick. */
async function startGeneration(post: ScheduledPost): Promise<ScheduledPost> {
  try {
    const [job] = await createJobs(ownerOf(post), [{
      topic: post.topic!, brief: post.brief, minutes: post.minutes, format: post.format, theme: post.theme, voiceId: post.voiceId,
      requestId: `sched:${post.postId}`,
    }]);
    const next = { ...post, jobId: job.jobId, error: undefined, updatedAt: new Date().toISOString() };
    await scheduledPostsTable.put(next);
    return next;
  } catch (e: any) {
    const next = { ...post, error: e instanceof ApiError ? e.message : 'Could not start the video — will try again in 5 minutes.', updatedAt: new Date().toISOString() };
    await scheduledPostsTable.put(next);
    return next;
  }
}

export const calendarTick = new CronJob(scope, 'calendar-tick', {
  schedule: 'rate(5 minutes)',
  description: 'Starts scheduled video generations and heals stuck pipeline jobs',
  handler: async () => {
    await loadConfig(); // who owns the posts made before the studio had several people
    const now = Date.now();
    for (const post of await Array.fromAsync(scheduledPostsTable.scan())) {
      if (post.jobId || !post.topic || !post.generateAt) continue;
      if (new Date(post.generateAt).getTime() > now) continue;
      if (now - new Date(post.scheduledAt).getTime() > GENERATION_GRACE_MS) continue; // missed: shown as failed, never made late
      await startGeneration(post);
    }
    await sweep().catch(() => {});
  },
});

export const calendar = new ApiNamespace(scope, 'calendar', (context) => locked(context, {
  /** Posts inside [from, to) plus what needs attention right now (anywhere on the calendar). */
  async list(input: { from?: string; to?: string } = {}) {
    const from = input?.from ? new Date(input.from).getTime() : -Infinity;
    const to = input?.to ? new Date(input.to).getTime() : Infinity;
    if (Number.isNaN(from) || Number.isNaN(to)) throw userError('Invalid date range.');
    const me = await whoAmI(context);
    const all = (await Array.fromAsync(scheduledPostsTable.scan())).filter((p) => ownerOf(p) === me).sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt));
    const now = Date.now();
    const unfinished = all.filter((p) => p.platforms.some((x) => !x.posted));
    const attention = await Promise.all(unfinished.filter((p) => new Date(p.scheduledAt).getTime() <= now).map(describePost));
    const next = await Promise.all(unfinished.filter((p) => new Date(p.scheduledAt).getTime() > now).slice(0, 6).map(describePost));
    const items = await Promise.all(all.filter((p) => { const t = new Date(p.scheduledAt).getTime(); return t >= from && t < to; }).map(describePost));
    return { items, attention, next };
  },

  /** One post with its manual-posting kit: download link, caption, hashtags and sources. */
  async get(postId: string) {
    const post = await myPost(postId, await whoAmI(context));
    if (!post) throw userError('This scheduled post no longer exists.', 404);
    const d = await describePost(post);
    const job = await resolveJob(post.jobId);
    const video: Record<string, any> = job ? await readExplainerStatus(job.jobId).catch(() => ({})) : {};
    let meta: Record<string, any> = {};
    let downloadUrl: string | undefined;
    if (job && video.stage === 'done') {
      const { bucket } = explainerResources();
      if (video.metadataKey) {
        try { meta = JSON.parse(await (await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: video.metadataKey }))).Body!.transformToString()); } catch { /* older videos have no metadata */ }
      }
      // Rebuilt and hand-fixed videos have no description: write one from the final script, once, and keep it.
      if (!post.description && !meta.description && video.specKey && video.metadataKey) {
        try {
          const spec = await readBucketJson(video.specKey);
          meta = { ...meta, ...(await writePostCaptions(bedrockClient, spec)) };
          await writeBucketJson(video.metadataKey, meta);
        } catch { /* the kit still works; the description box stays empty to write by hand */ }
      }
      if (video.videoKey) {
        const slug = String(d.title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || job.jobId;
        downloadUrl = await getSignedUrl(s3Client, new GetObjectCommand({ Bucket: bucket, Key: video.videoKey, ResponseContentDisposition: `attachment; filename="${slug}.mp4"` }), { expiresIn: 6 * 3600 });
      }
    }
    return {
      ...d,
      format: job?.format ?? post.format,
      videoUrl: video.videoUrl as string | undefined,
      downloadUrl,
      description: post.description ?? (meta.description as string | undefined) ?? '',
      hashtags: post.hashtags ?? (meta.hashtags as string[] | undefined) ?? [],
      sources: (meta.sources ?? []) as Array<{ title: string; url: string; publisher?: string }>,
    };
  },

  /** Up to 30 posts at once; all are validated before any is written. Each is safe to repeat with its requestId. */
  async createMany(input: { items: NewPost[] }) {
    const items = Array.isArray(input?.items) ? input.items : [];
    if (!items.length) throw userError('Nothing to schedule.');
    if (items.length > MAX_SCHEDULE_BATCH) throw userError(`Schedule up to ${MAX_SCHEDULE_BATCH} posts at a time — you have ${items.length}.`);
    const me = await whoAmI(context);
    const nowIso = new Date().toISOString();
    const now = Date.now();
    const { voices } = await loadConfig();
    const prepared: ScheduledPost[] = [];
    for (const [i, item] of items.entries()) {
      const scheduledAt = parseWhen(item.scheduledAt, now);
      const platforms = parsePlatforms(item.platforms);
      const requestId = cleanText(item.requestId, 120);
      const postId = requestId ? `p-${createHash('sha256').update(me === PRIMARY ? requestId : `${me}|${requestId}`).digest('hex').slice(0, 16)}` : `p-${(now + i).toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const note = cleanText(item.note, 500);
      if (item.jobId) {
        const job = await resolveJob(String(item.jobId));
        if (!job || ownerOf(job) !== me) throw userError('That video no longer exists.');
        if (job.state === 'failed' || job.state === 'cancelled') throw userError('That video failed — retry it first, then schedule it.');
        prepared.push({ postId, scheduledAt, platforms, jobId: job.jobId, format: job.format, note, owner: me, createdAt: nowIso, updatedAt: nowIso });
      } else {
        const topic = normalizeTopic(item.topic);
        checkTopic(topic); // fail now, not at 3am
        if (item.voiceId && !voices.some((v) => v.id === item.voiceId)) throw userError('That narrator voice is no longer available — pick another one.');
        const leadHours = Math.min(24 * 14, Math.max(0, Number(item.leadHours ?? 0) || 0));
        const generateAt = new Date(Math.max(now, new Date(scheduledAt).getTime() - leadHours * 3600_000)).toISOString();
        const format: '16:9' | '9:16' = item.format === '9:16' ? '9:16' : '16:9';
        const minutesRaw = Number(item.minutes);
        prepared.push({
          postId, scheduledAt, platforms, topic, brief: cleanBrief(item.brief), format,
          minutes: Number.isFinite(minutesRaw) && minutesRaw > 0 ? Math.min(10, Math.max(0.5, minutesRaw)) : undefined,
          theme: cleanTheme(item.theme), voiceId: item.voiceId || undefined, generateAt, leadHours, note, owner: me, createdAt: nowIso, updatedAt: nowIso,
        });
      }
    }
    const results: Array<{ postId: string; reused: boolean; error?: string; warnings: string[] }> = [];
    for (const post of prepared) {
      let saved = post;
      let reused = false;
      try { await scheduledPostsTable.put(post, { ifNotExists: true }); } catch (e) {
        if (!isConflict(e)) throw e;
        const existing = await scheduledPostsTable.get({ postId: post.postId });
        if (existing && ownerOf(existing) !== me) throw userError('Could not schedule this post. Try again.', 409);
        saved = existing ?? post;
        reused = true;
      }
      if (!reused && !saved.jobId && saved.generateAt && new Date(saved.generateAt).getTime() <= Date.now()) saved = await startGeneration(saved);
      results.push({ postId: saved.postId, reused, error: saved.error, warnings: platformWarnings(saved.format, saved.platforms) });
    }
    // Warn (don't block) when more videos start on one UTC day than the daily limit allows; the tick retries the rest.
    const { dailyLimit } = await loadConfig();
    const byDay = new Map<string, number>();
    for (const p of await Array.fromAsync(scheduledPostsTable.scan())) {
      if (p.jobId || !p.generateAt || ownerOf(p) !== me) continue;
      const day = p.generateAt.slice(0, 10);
      byDay.set(day, (byDay.get(day) ?? 0) + 1);
    }
    const crowded = [...byDay].filter(([, n]) => n > dailyLimit).map(([d]) => d);
    return { results, warnings: crowded.length ? [`More than ${dailyLimit} videos are set to start on ${crowded.join(', ')} (UTC). Extra ones wait until the daily limit resets.`] : [] };
  },

  /** Reschedule or edit a post (time, platforms, caption, note). Posted platforms keep their posted state. */
  async update(input: { postId: string; scheduledAt?: string; platforms?: string[]; title?: string; description?: string; hashtags?: string[] | string; note?: string }) {
    const post = await myPost(input?.postId, await whoAmI(context));
    if (!post) throw userError('This scheduled post no longer exists.', 404);
    const next: ScheduledPost = { ...post, updatedAt: new Date().toISOString() };
    if (input.scheduledAt !== undefined && new Date(input.scheduledAt).getTime() !== new Date(post.scheduledAt).getTime()) {
      if (post.platforms.every((p) => p.posted)) throw userError('This post is already published — it cannot be moved.');
      next.scheduledAt = parseWhen(input.scheduledAt);
      if (!post.jobId && post.topic) {
        next.generateAt = new Date(Math.max(Date.now(), new Date(next.scheduledAt).getTime() - (post.leadHours ?? 0) * 3600_000)).toISOString();
        next.error = undefined;
      }
    }
    if (input.platforms !== undefined) {
      const wanted = parsePlatforms(input.platforms);
      next.platforms = wanted.map((w) => post.platforms.find((p) => p.platform === w.platform) ?? w);
    }
    if (input.title !== undefined) next.title = cleanText(input.title, 200);
    if (input.description !== undefined) next.description = cleanText(input.description, 5000) ?? '';
    if (input.hashtags !== undefined) next.hashtags = cleanHashtags(input.hashtags);
    if (input.note !== undefined) next.note = cleanText(input.note, 500);
    await scheduledPostsTable.put(next);
    return { postId: next.postId, scheduledAt: next.scheduledAt, warnings: platformWarnings(post.format, next.platforms) };
  },

  /** Tick a platform as posted by hand (optionally with the live URL), or undo it. */
  async markPosted(input: { postId: string; platform: string; posted: boolean; url?: string }) {
    const post = await myPost(input?.postId, await whoAmI(context));
    if (!post) throw userError('This scheduled post no longer exists.', 404);
    const entry = post.platforms.find((p) => p.platform === input.platform);
    if (!entry) throw userError('That platform is not part of this post.');
    let url = cleanText(input.url, 500);
    if (url && !/^https?:\/\//i.test(url)) url = `https://${url}`;
    if (url) {
      try { new URL(url); } catch { throw userError('That link does not look like a valid URL.'); }
    }
    // JSON round-trip: DynamoDB marshalling rejects undefined values nested inside lists
    const platforms: ScheduledPost['platforms'] = JSON.parse(JSON.stringify(post.platforms.map((p) => (p.platform === input.platform
      ? { ...p, posted: !!input.posted, postedAt: input.posted ? (p.postedAt ?? new Date().toISOString()) : undefined, url: input.posted ? (url ?? p.url) : undefined }
      : p))));
    await scheduledPostsTable.put({ ...post, platforms, updatedAt: new Date().toISOString() });
    return { postId: post.postId, allPosted: platforms.every((p) => p.posted) };
  },

  /** Remove a post from the calendar. The video stays in the library; a video not yet started is simply never made. */
  async remove(postId: string) {
    if (!(await myPost(postId, await whoAmI(context)))) return { ok: true };
    await scheduledPostsTable.delete({ postId: String(postId ?? '') });
    return { ok: true };
  },

  /** Finished videos that can be scheduled, newest first. */
  async videos() {
    const me = await whoAmI(context);
    const jobs = (await Array.fromAsync(explainerJobsTable.scan()))
      .filter((j) => j.state === 'done' && !j.archived && ownerOf(j) === me)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 60);
    const posts = await Array.fromAsync(scheduledPostsTable.scan());
    return Promise.all(jobs.map(async (j) => {
      const st: Record<string, any> = await readExplainerStatus(j.jobId).catch(() => ({}));
      return { jobId: j.jobId, title: st.title ?? j.topic, format: j.format, seconds: st.seconds, posterUrl: st.posterUrl, createdAt: j.createdAt, scheduledCount: posts.filter((p) => p.jobId === j.jobId).length };
    }));
  },
}));

// ─── Node-Based Studio Graph (S3-persisted DAG + async executor per job) ─────────────────
function graphStore() {
  return new S3GraphArtifactStore(s3Client, explainerResources().bucket);
}

function brandKitStore() {
  return new S3BrandKitStore(s3Client, explainerResources().bucket);
}

async function invokeSonnetText(prompt: string, maxTokens = 900): Promise<string | null> {
  try {
    const res = await bedrockClient.send(new InvokeModelCommand({
      modelId: 'us.anthropic.claude-sonnet-4-6',
      contentType: 'application/json',
      accept: 'application/json',
      body: JSON.stringify({
        anthropic_version: 'bedrock-2023-05-31',
        max_tokens: maxTokens,
        temperature: 0.6,
        messages: [{ role: 'user', content: prompt }],
      }),
    }));
    const parsed = JSON.parse(Buffer.from(res.body).toString('utf8'));
    const text = parsed?.content?.[0]?.text;
    return typeof text === 'string' && text.trim() ? text.trim() : null;
  } catch {
    return null;
  }
}

/** Load Remotion Lambda coordinates from SSM (/video-explainer/remotion-*). */
async function loadRemotionConfig() {
  const res = await ssmClient.send(new GetParametersCommand({
    Names: ['/video-explainer/remotion-function-name', '/video-explainer/remotion-serve-url', '/video-explainer/render-max-lambdas'],
  }));
  const map = new Map((res.Parameters ?? []).map((p) => [p.Name!.replace('/video-explainer/', ''), p.Value!]));
  const functionName = map.get('remotion-function-name');
  const serveUrl = map.get('remotion-serve-url');
  const maxLambdas = Math.max(1, Number(map.get('render-max-lambdas')) || 150);
  if (!functionName || !serveUrl) throw new Error('Remotion Lambda is not configured in SSM (/video-explainer/remotion-function-name & remotion-serve-url).');
  return { functionName, serveUrl, maxLambdas };
}

/** Async SQS worker that executes a StudioGraph (`full`, `node`, or `from-node`) and streams live `node-status` events. */
export const studioGraphRunner = new AsyncJob(scope, 'studio-graph-runner', {
  batchSize: 1,
  maxBatchingWindowSeconds: 0,
  maxRetries: 2,
  handler: async (payload: { jobId: string; mode: ExecuteGraphMode; targetNodeId?: string; force?: boolean }) => {
    const job = await explainerJobsTable.get({ jobId: payload.jobId });
    if (!job) return;
    const store = graphStore();
    let graph = await store.readGraph(job.jobId);
    if (!graph) {
      graph = defaultGraphForJob(job);
      await store.writeGraph(job.jobId, graph);
    }
    const region = (process.env.AWS_REGION || 'us-east-2') as AwsRegion;
    const { bucket } = explainerResources();

    await executeGraph(graph, {
      mode: payload.mode,
      targetNodeId: payload.targetNodeId,
      force: payload.force,
      store,
      brandKitStore: brandKitStore(),
      job,
      delegates: {
        runScript: async ({ node, upstream }) => {
          const src = Object.values(upstream).find((u) => u.kind === 'source');
          const topic = String(src?.data?.topic ?? job.topic ?? 'Product Explainer');
          const brief = typeof src?.data?.brief === 'string' ? src.data.brief : job.brief;
          const pageText = typeof src?.data?.landingPageText === 'string' ? src.data.landingPageText : undefined;
          const preset: MarketingPreset = node.config.preset ?? 'tech-explainer';
          const language: StudioLanguage = node.config.language ?? 'en';
          const verbatim = node.config.verbatimScript?.trim();
          if (verbatim) {
            const words = verbatim.split(/\s+/).filter(Boolean).length;
            return { script: verbatim, verbatim: true, preset, language, words, estSeconds: Math.round(words / 2.6), minutes: node.config.minutes, pronounce: node.config.pronounce ?? {} };
          }
          const prompt = buildMarketingScriptPrompt({ preset, language, topic, brief, pageText, minutes: node.config.minutes });
          const generated = await invokeSonnetText(prompt, 1000);
          const scriptText = generated || (language === 'fr'
            ? `${topic}. ${brief || 'Découvrez comment transformer votre workflow dès aujourd’hui.'}`
            : `${topic}. ${brief || 'Here is how the core system works in production.'}`);
          const words = scriptText.split(/\s+/).filter(Boolean).length;
          return { script: scriptText, verbatim: false, preset, language, words, estSeconds: Math.round(words / 2.6), minutes: node.config.minutes, pronounce: node.config.pronounce ?? {} };
        },
        runRemotionRender: async ({ node, plan, cacheKey }) => {
          const { functionName, serveUrl, maxLambdas } = await loadRemotionConfig();
          const width = Math.max(1, Math.min(150, maxLambdas));
          const framesPerLambda = Math.max(120, Math.ceil(plan.totalFrames / width));
          const videoKey = `${nodeArtifactPrefix(job.jobId, node.id, cacheKey)}/video.mp4`;
          const planBuf = Buffer.from(JSON.stringify(plan, null, 2), 'utf8');
          const planKey = await store.writeBinaryArtifact(job.jobId, node.id, cacheKey, 'plan.json', planBuf, 'application/json');

          const started = await renderMediaOnLambda({
            region,
            functionName,
            serveUrl,
            composition: 'Explainer',
            inputProps: { plan },
            codec: node.config.codec === 'h265' ? 'h265' : 'h264',
            imageFormat: 'jpeg',
            jpegQuality: 92,
            crf: 16,
            framesPerLambda,
            privacy: 'private',
            outName: { bucketName: bucket, key: videoKey },
            overwrite: true,
            maxRetries: 2,
          });

          for (let poll = 0; poll < 120; poll++) {
            await new Promise((r) => setTimeout(r, 5000));
            const prog = await getRenderProgress({
              renderId: started.renderId,
              bucketName: started.bucketName,
              functionName,
              region,
            });
            if (prog.fatalErrorEncountered) {
              throw new Error(`Remotion render failed: ${prog.errors?.[0]?.message ?? 'unknown error'}`);
            }
            if (prog.done) {
              const videoUrl = await store.getSignedArtifactUrl(videoKey);
              return {
                data: {
                  dryRun: false,
                  renderId: started.renderId,
                  videoKey,
                  videoUrl,
                  format: plan.format,
                  fps: plan.fps,
                  captions: plan.captions,
                  totalFrames: plan.totalFrames,
                  durationSec: Math.round(plan.totalFrames / plan.fps),
                  hasBackdrop: Boolean(plan.backdrop?.src),
                  hasMusic: Boolean(plan.music?.src),
                },
                artifacts: [
                  { name: 'video.mp4', key: videoKey, contentType: 'video/mp4', url: videoUrl },
                  { name: 'plan.json', key: planKey, contentType: 'application/json', bytes: planBuf.byteLength },
                ],
              };
            }
          }
          throw new Error('Remotion render timed out after 10 minutes.');
        },
      },
      onEvent: async (ev) => {
        await explainerProgress.publish('nodeStatus', job.jobId, ev).catch(() => {});
      },
    });
  },
});

async function loadOrCreateGraph(job: ExplainerJob): Promise<{ graph: StudioGraph; source: 's3' | 'generated' }> {
  const store = graphStore();
  const existing = await store.readGraph(job.jobId);
  if (existing) return { graph: existing, source: 's3' };
  const graph = defaultGraphForJob(job);
  await store.writeGraph(job.jobId, graph);
  return { graph, source: 'generated' };
}

export const studioGraph = new ApiNamespace(scope, 'studioGraph', (context) => locked(context, {
  /** Load `explainer/<jobId>/graph.json` from S3, auto-generating a 7-node default DAG on first access. */
  async getGraph(input: { jobId: string }) {
    const job = await myJob(input?.jobId, await whoAmI(context));
    if (!job) throw userError('This video does not exist.', 404);
    return loadOrCreateGraph(job);
  },

  /** Validate (Zod schema + DAG cycle check) and persist `explainer/<jobId>/graph.json` to S3. */
  async saveGraph(input: { jobId: string; graph: StudioGraph }) {
    const job = await myJob(input?.jobId, await whoAmI(context));
    if (!job) throw userError('This video does not exist.', 404);
    const parsed = StudioGraphSchema.safeParse(input?.graph);
    if (!parsed.success) {
      const msg = parsed.error.issues.map((i) => `${i.path.join('.') || 'graph'}: ${i.message}`).join('; ');
      throw userError(`Invalid studio graph: ${msg}`, 400);
    }
    if (parsed.data.jobId !== job.jobId) {
      throw userError(`Graph jobId "${parsed.data.jobId}" does not match "${job.jobId}".`, 400);
    }
    try {
      topologicalLayers(parsed.data);
    } catch (e: any) {
      throw userError(String(e?.message ?? 'Invalid studio graph topology.'), 400);
    }
    const graph: StudioGraph = { ...parsed.data, updatedAt: new Date().toISOString() };
    await graphStore().writeGraph(job.jobId, graph);
    return { ok: true as const, graph };
  },

  /** Queue a full DAG run for this job (reusing cached nodes unless `force: true`). */
  async runGraph(input: { jobId: string; force?: boolean }) {
    const job = await myJob(input?.jobId, await whoAmI(context));
    if (!job) throw userError('This video does not exist.', 404);
    const { graph } = await loadOrCreateGraph(job);
    await studioGraphRunner.submit({ jobId: job.jobId, mode: 'full', force: !!input?.force });
    return { ok: true as const, jobId: job.jobId, mode: 'full' as const, nodeIds: graph.nodes.map((n) => n.id) };
  },

  /** Queue execution of a single node using cached upstream outputs. */
  async runNode(input: { jobId: string; nodeId: string; force?: boolean }) {
    const job = await myJob(input?.jobId, await whoAmI(context));
    if (!job) throw userError('This video does not exist.', 404);
    const { graph } = await loadOrCreateGraph(job);
    const nodeId = String(input?.nodeId ?? '');
    if (!graph.nodes.some((n) => n.id === nodeId)) throw userError(`Unknown node "${nodeId}" in graph.`, 400);
    await studioGraphRunner.submit({ jobId: job.jobId, mode: 'node', targetNodeId: nodeId, force: !!input?.force });
    return { ok: true as const, jobId: job.jobId, mode: 'node' as const, nodeId };
  },

  /** Queue "Run From Here" execution starting at `nodeId` and flowing through all downstream dependents. */
  async runFromNode(input: { jobId: string; nodeId: string; force?: boolean }) {
    const job = await myJob(input?.jobId, await whoAmI(context));
    if (!job) throw userError('This video does not exist.', 404);
    const { graph } = await loadOrCreateGraph(job);
    const nodeId = String(input?.nodeId ?? '');
    let sub;
    try {
      sub = getSubgraphFromNode(graph, nodeId);
    } catch (e: any) {
      throw userError(String(e?.message ?? `Unknown node "${nodeId}".`), 400);
    }
    await studioGraphRunner.submit({ jobId: job.jobId, mode: 'from-node', targetNodeId: nodeId, force: !!input?.force });
    return { ok: true as const, jobId: job.jobId, mode: 'from-node' as const, nodeId, affectedNodeIds: sub.nodeIds };
  },

  /** Return a node's latest `output.json` plus presigned URLs for any media artifacts. */
  async getNodeArtifact(input: { jobId: string; nodeId: string }) {
    const job = await myJob(input?.jobId, await whoAmI(context));
    if (!job) throw userError('This video does not exist.', 404);
    const store = graphStore();
    const { graph } = await loadOrCreateGraph(job);
    const node = graph.nodes.find((n) => n.id === String(input?.nodeId ?? ''));
    if (!node) throw userError(`Unknown node "${input?.nodeId ?? ''}" in graph.`, 404);
    const output = node.outputKey
      ? await store.readOutputByKey(node.outputKey)
      : node.cacheKey
      ? await store.readCachedOutput(job.jobId, node.id, node.cacheKey)
      : null;
    if (!output) return { nodeId: node.id, status: node.status, output: null, artifacts: [] };
    const artifacts = await Promise.all(
      (output.artifacts ?? []).map(async (a) => ({
        ...a,
        url: await store.getSignedArtifactUrl(a.key),
      })),
    );
    return { nodeId: node.id, status: node.status, output: { ...output, artifacts }, artifacts };
  },

  /** Realtime WebSocket channel for live `node-status` events on this job. */
  async watchGraph(input: { jobId: string }) {
    const job = await myJob(input?.jobId, await whoAmI(context));
    if (!job) throw userError('This video does not exist.', 404);
    return explainerProgress.getChannel('nodeStatus', job.jobId);
  },

  /** Synchronously synthesize a copy-ready Ultra prompt for a Visual / Music node and persist it to graph.json. */
  async generateNodePrompt(input: { jobId: string; nodeId: string }) {
    const job = await myJob(input?.jobId, await whoAmI(context));
    if (!job) throw userError('This video does not exist.', 404);
    const store = graphStore();
    const { graph } = await loadOrCreateGraph(job);
    const nodeId = String(input?.nodeId ?? '');
    const target = graph.nodes.find((n) => n.id === nodeId);
    if (!target) throw userError(`Unknown node "${nodeId}" in graph.`, 400);
    if (target.kind !== 'visual' && target.kind !== 'music') {
      throw userError(`Node "${nodeId}" (${target.kind}) does not generate Ultra prompts.`, 400);
    }

    // Ensure the node uses an Ultra prompt provider if it was still on a pass-through provider.
    const nextGraph: StudioGraph = {
      ...graph,
      nodes: graph.nodes.map((n) => {
        if (n.id !== nodeId) return n;
        if (n.kind === 'visual' && !['nano-banana-3', 'omni-veo'].includes(n.provider)) {
          const prov = n.config.mode === 'b-roll' ? 'omni-veo' : 'nano-banana-3';
          return { ...n, provider: prov, model: prov === 'omni-veo' ? 'veo-3-4k' : 'nano-banana-3', config: { ...n.config, uploadedAssetKey: undefined } };
        }
        if (n.kind === 'music' && n.provider !== 'lyria-3') {
          return { ...n, provider: 'lyria-3', model: 'lyria-3', config: { ...n.config, enabled: true, uploadedAssetKey: undefined, musicKey: undefined } };
        }
        if (n.kind === 'visual') return { ...n, config: { ...n.config, uploadedAssetKey: undefined } };
        if (n.kind === 'music') return { ...n, config: { ...n.config, uploadedAssetKey: undefined, musicKey: undefined } };
        return n;
      }),
    };

    const result = await executeGraph(nextGraph, {
      mode: 'node',
      targetNodeId: nodeId,
      force: true,
      store,
      job,
      onEvent: async (ev) => {
        await explainerProgress.publish('nodeStatus', job.jobId, ev).catch(() => {});
      },
    });
    const out = result.outputs[nodeId];
    const generatedPrompt = typeof out?.data?.generatedPrompt === 'string' ? out.data.generatedPrompt : '';
    return {
      ok: true as const,
      nodeId,
      generatedPrompt,
      graph: result.graph,
      node: result.graph.nodes.find((n) => n.id === nodeId),
    };
  },

  /** Presigned S3 PUT URL for direct drag-and-drop uploads onto Visual / Music nodes. */
  async createNodeUploadUrl(input: { jobId: string; nodeId: string; filename: string; contentType: string }) {
    const job = await myJob(input?.jobId, await whoAmI(context));
    if (!job) throw userError('This video does not exist.', 404);
    const { graph } = await loadOrCreateGraph(job);
    const nodeId = String(input?.nodeId ?? '');
    if (!graph.nodes.some((n) => n.id === nodeId)) throw userError(`Unknown node "${nodeId}" in graph.`, 400);

    const ALLOWED_NODE_MIME = new Set([
      'image/png',
      'image/jpeg',
      'image/webp',
      'video/mp4',
      'video/webm',
      'audio/wav',
      'audio/mpeg',
      'audio/mp4',
    ]);
    const rawMime = String(input?.contentType ?? '').split(';')[0].trim().toLowerCase();
    const contentType = rawMime === 'audio/x-wav' ? 'audio/wav' : rawMime === 'audio/x-m4a' ? 'audio/mp4' : rawMime;
    if (!ALLOWED_NODE_MIME.has(contentType)) {
      throw userError(`Unsupported file type "${rawMime || 'unknown'}". Allowed: PNG, JPEG, WebP, MP4, WebM, WAV, MP3, M4A.`, 400);
    }

    const safeFilename = String(input?.filename ?? 'upload')
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .replace(/^\.+/, '')
      .slice(0, 80) || 'upload';
    const s3Key = `explainer/${job.jobId}/nodes/${nodeId}/uploads/${Date.now().toString(36)}-${safeFilename}`;
    const { bucket } = explainerResources();
    const uploadUrl = await getSignedUrl(
      uploadClient,
      new PutObjectCommand({ Bucket: bucket, Key: s3Key, ContentType: contentType }),
      { expiresIn: 15 * 60 },
    );
    return { uploadUrl, s3Key, contentType, filename: safeFilename };
  },

  /** Attach an uploaded S3 asset to a Visual / Music node, cache its output.json, mark it done, and broadcast live nodeStatus. */
  async attachNodeAsset(input: { jobId: string; nodeId: string; s3Key: string; filename: string; contentType: string; promptUsed?: string }) {
    const job = await myJob(input?.jobId, await whoAmI(context));
    if (!job) throw userError('This video does not exist.', 404);
    const store = graphStore();
    const { graph } = await loadOrCreateGraph(job);
    const nodeId = String(input?.nodeId ?? '');
    const existingNode = graph.nodes.find((n) => n.id === nodeId);
    if (!existingNode) throw userError(`Unknown node "${nodeId}" in graph.`, 400);
    if (existingNode.kind !== 'visual' && existingNode.kind !== 'music') {
      throw userError(`Node "${nodeId}" (${existingNode.kind}) does not accept direct media uploads.`, 400);
    }

    const s3Key = String(input?.s3Key ?? '');
    const expectedPrefix = `explainer/${job.jobId}/nodes/${nodeId}/uploads/`;
    if (!s3Key.startsWith(expectedPrefix) || s3Key.includes('..')) {
      throw userError('Invalid upload key for this node.', 400);
    }

    const filename = String(input?.filename ?? s3Key.split('/').pop() ?? 'asset').slice(0, 120);
    const contentType = String(input?.contentType ?? 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const now = new Date().toISOString();

    const updatedNode: StudioGraph['nodes'][number] =
      existingNode.kind === 'visual'
        ? {
            ...existingNode,
            status: 'done',
            error: undefined,
            updatedAt: now,
            config: {
              ...existingNode.config,
              uploadedAssetKey: s3Key,
              uploadedFilename: filename,
              uploadedContentType: contentType,
              ...(input?.promptUsed ? { generatedPrompt: input.promptUsed } : {}),
            },
          }
        : {
            ...existingNode,
            status: 'done',
            error: undefined,
            updatedAt: now,
            config: {
              ...existingNode.config,
              enabled: true,
              musicKey: s3Key,
              uploadedAssetKey: s3Key,
              uploadedFilename: filename,
              uploadedContentType: contentType,
              ...(input?.promptUsed ? { generatedPrompt: input.promptUsed } : {}),
            },
          };

    const upstreamHashes: Record<string, string> = {};
    for (const edge of graph.edges) {
      if (edge.to === nodeId) {
        const parent = graph.nodes.find((n) => n.id === edge.from);
        if (parent?.cacheKey) upstreamHashes[edge.from] = parent.cacheKey;
      }
    }
    const cacheKey = computeNodeCacheKey(updatedNode, upstreamHashes);
    const previewUrl = await store.getSignedArtifactUrl(s3Key);
    const outputKey = await store.writeNodeOutput(job.jobId, nodeId, cacheKey, {
      cacheKey,
      nodeId,
      kind: updatedNode.kind,
      provider: updatedNode.provider,
      model: updatedNode.model,
      data: {
        provider: updatedNode.provider,
        uploadedAssetKey: s3Key,
        filename,
        contentType,
        previewUrl,
        ...(updatedNode.kind === 'visual'
          ? {
              blendMode: updatedNode.config.blendMode ?? 'cutaway',
              brollPlacement: updatedNode.config.brollPlacement ?? 'title-hero',
              sceneSlots: updatedNode.config.sceneSlots,
            }
          : {}),
        ...(updatedNode.kind === 'music' ? { enabled: true, level: updatedNode.config.level, musicKey: s3Key } : {}),
        ...(input?.promptUsed ? { generatedPrompt: input.promptUsed } : {}),
      },
      artifacts: [{ name: filename, key: s3Key, contentType, url: previewUrl }],
      durationMs: 0,
      createdAt: now,
    });

    const finalNode = { ...updatedNode, cacheKey, outputKey };
    const nextGraph: StudioGraph = {
      ...graph,
      updatedAt: now,
      nodes: graph.nodes.map((n) => (n.id === nodeId ? finalNode : n)),
    };
    await store.writeGraph(job.jobId, nextGraph);

    await explainerProgress.publish('nodeStatus', job.jobId, {
      type: 'node-status',
      jobId: job.jobId,
      nodeId,
      status: 'done',
      cacheKey,
      outputKey,
      at: now,
    }).catch(() => {});

    return { ok: true as const, graph: nextGraph, node: finalNode, previewUrl, outputKey };
  },

  // ─── Brand Kit CRUD & Logo Upload ────────────────────────────────────────────────────

  async listBrandKits() {
    await whoAmI(context);
    return { kits: await brandKitStore().list() };
  },

  async saveBrandKit(input: { kit: unknown }) {
    await whoAmI(context);
    const parsed = BrandKitSchema.safeParse(input?.kit);
    if (!parsed.success) {
      throw userError(`Invalid brand kit: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}`, 400);
    }
    const saved = await brandKitStore().save(parsed.data);
    return { ok: true as const, kit: saved };
  },

  async deleteBrandKit(input: { id: string }) {
    await whoAmI(context);
    const id = String(input?.id ?? '').trim();
    if (!id || id === DEFAULT_BRAND_KIT_ID) {
      throw userError('The built-in educloud-academy brand kit cannot be deleted.', 400);
    }
    await brandKitStore().delete(id);
    return { ok: true as const };
  },

  async createBrandLogoUploadUrl(input: { kitId: string; filename: string; contentType: string }) {
    await whoAmI(context);
    const kitId = String(input?.kitId ?? '').toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 48);
    if (!kitId) throw userError('Brand kit id is required.', 400);
    const contentType = String(input?.contentType ?? '').split(';')[0].trim().toLowerCase();
    const allowed: Record<string, string> = {
      'image/png': 'png',
      'image/jpeg': 'jpg',
      'image/webp': 'webp',
      'image/svg+xml': 'svg',
    };
    const ext = allowed[contentType];
    if (!ext) throw userError('Logo must be PNG, JPEG, WebP, or SVG.', 400);
    const s3Key = `${brandLogoPrefix(kitId)}/logo-${Date.now().toString(36)}.${ext}`;
    const { bucket } = explainerResources();
    const uploadUrl = await getSignedUrl(
      s3Client,
      new PutObjectCommand({ Bucket: bucket, Key: s3Key, ContentType: contentType }),
      { expiresIn: 900 },
    );
    return { uploadUrl, s3Key, contentType };
  },

  // ─── One-Click "Generate 3 Hook Variants" A/B Branching ─────────────────────────────

  async generateHookVariants(input: { jobId: string; scriptNodeId: string }) {
    const job = await myJob(input?.jobId, await whoAmI(context));
    if (!job) throw userError('This video does not exist.', 404);
    const store = graphStore();
    const { graph } = await loadOrCreateGraph(job);
    const scriptNodeId = String(input?.scriptNodeId ?? 'script');
    const baseScriptNode = graph.nodes.find((n) => n.id === scriptNodeId && n.kind === 'script') as
      | Extract<StudioGraph['nodes'][number], { kind: 'script' }>
      | undefined;
    if (!baseScriptNode) throw userError(`Unknown script node "${scriptNodeId}" in graph.`, 400);

    const sourceNode = graph.nodes.find((n) => n.kind === 'source');
    const storyboardNode = graph.nodes.find((n) => n.kind === 'storyboard');
    const voiceTemplate = graph.nodes.find((n) => n.kind === 'voice') as
      | Extract<StudioGraph['nodes'][number], { kind: 'voice' }>
      | undefined;
    const renderTemplate = graph.nodes.find((n) => n.kind === 'render') as
      | Extract<StudioGraph['nodes'][number], { kind: 'render' }>
      | undefined;
    const sharedVisualNodes = graph.nodes.filter((n) => n.kind === 'visual');
    const sharedMusicNodes = graph.nodes.filter((n) => n.kind === 'music');

    const baseScript =
      baseScriptNode.config.verbatimScript?.trim() ||
      job.script?.trim() ||
      `${job.topic}. ${job.brief ?? ''}`.trim();
    const language: StudioLanguage = baseScriptNode.config.language ?? 'en';

    // Split opening sentence (0-5s hook) from the body/CTA so only the hook is rewritten
    const sentenceMatch = baseScript.match(/^([^.!?]+[.!?])\s*([\s\S]*)$/);
    const originalHook = sentenceMatch ? sentenceMatch[1].trim() : baseScript.slice(0, 120);
    const bodyRest = sentenceMatch ? sentenceMatch[2].trim() : '';

    const prompt = [
      `Rewrite ONLY the opening 0-5 second hook (1 short punchy sentence, max 18 words) into 3 distinct direct-response angles.`,
      language === 'fr' ? `Language: French (français naturel et percutant).` : `Language: English.`,
      `Topic: ${job.topic}`,
      `Original Hook: ${originalHook}`,
      `Body context: ${bodyRest.slice(0, 300)}`,
      `Return strict JSON only: {"painPoint":"...","boldStat":"...","contrarian":"..."}`,
    ].join('\n');

    let hooks = {
      painPoint: language === 'fr'
        ? `Vous perdez encore des heures à cause de ${job.topic.slice(0, 42)} ?`
        : `Still wasting hours struggling with ${job.topic.slice(0, 42)}?`,
      boldStat: language === 'fr'
        ? `La majorité des équipes ratent 80 % du potentiel sur ${job.topic.slice(0, 38)}.`
        : `Most teams miss 80% of the upside on ${job.topic.slice(0, 42)}.`,
      contrarian: language === 'fr'
        ? `Oubliez tout ce qu’on vous a dit sur ${job.topic.slice(0, 42)}.`
        : `Forget the standard advice everyone repeats about ${job.topic.slice(0, 40)}.`,
    };

    const raw = await invokeSonnetText(prompt, 400);
    if (raw) {
      const jsonMatch = raw.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        try {
          const parsed = JSON.parse(jsonMatch[0]);
          if (typeof parsed.painPoint === 'string' && parsed.painPoint.trim()) hooks.painPoint = parsed.painPoint.trim();
          if (typeof parsed.boldStat === 'string' && parsed.boldStat.trim()) hooks.boldStat = parsed.boldStat.trim();
          if (typeof parsed.contrarian === 'string' && parsed.contrarian.trim()) hooks.contrarian = parsed.contrarian.trim();
        } catch {
          // keep deterministic fallback hooks
        }
      }
    }

    const variantDefs = [
      { key: 'a', label: 'Hook A: Pain Point', hook: hooks.painPoint, yOffset: -260 },
      { key: 'b', label: 'Hook B: Bold Stat', hook: hooks.boldStat, yOffset: 0 },
      { key: 'c', label: 'Hook C: Contrarian', hook: hooks.contrarian, yOffset: 260 },
    ] as const;

    const existingIds = new Set(graph.nodes.map((n) => n.id));
    const uniqueId = (base: string) => {
      if (!existingIds.has(base)) {
        existingIds.add(base);
        return base;
      }
      let n = 2;
      while (existingIds.has(`${base}-${n}`)) n++;
      const id = `${base}-${n}`;
      existingIds.add(id);
      return id;
    };

    const newNodes: StudioGraph['nodes'] = [...graph.nodes];
    const newEdges: StudioGraph['edges'] = [...graph.edges];
    const variantIds: Array<{ label: string; scriptId: string; voiceId: string; renderId: string }> = [];
    const now = new Date().toISOString();

    for (const v of variantDefs) {
      const sId = uniqueId(`script-hook-${v.key}`);
      const vId = uniqueId(`voice-hook-${v.key}`);
      const rId = uniqueId(`render-hook-${v.key}`);
      const combinedScript = bodyRest ? `${v.hook} ${bodyRest}` : v.hook;

      newNodes.push({
        id: sId,
        kind: 'script',
        label: v.label,
        provider: 'creator',
        model: 'verbatim',
        position: { x: baseScriptNode.position.x, y: baseScriptNode.position.y + v.yOffset + 320 },
        status: 'idle',
        updatedAt: now,
        config: {
          ...baseScriptNode.config,
          verbatimScript: combinedScript,
        },
      });

      newNodes.push({
        id: vId,
        kind: 'voice',
        label: `Voice (${v.key.toUpperCase()})`,
        provider: voiceTemplate?.provider ?? 'elevenlabs',
        model: voiceTemplate?.model ?? 'eleven_v3',
        position: { x: (voiceTemplate?.position.x ?? 1400), y: (voiceTemplate?.position.y ?? 100) + v.yOffset + 320 },
        status: 'idle',
        updatedAt: now,
        config: voiceTemplate ? { ...voiceTemplate.config } : { mode: 'ai' },
      });

      newNodes.push({
        id: rId,
        kind: 'render',
        label: `Render (${v.key.toUpperCase()})`,
        provider: renderTemplate?.provider ?? 'remotion-lambda',
        model: renderTemplate?.model ?? 'remotion-4.0',
        position: { x: (renderTemplate?.position.x ?? 1860), y: (renderTemplate?.position.y ?? 300) + v.yOffset + 320 },
        status: 'idle',
        updatedAt: now,
        config: renderTemplate ? { ...renderTemplate.config } : { format: job.format, fps: 30, captions: 'auto', codec: 'h264' },
      });

      if (sourceNode) {
        newEdges.push({ id: `e-${sourceNode.id}-${sId}`, from: sourceNode.id, to: sId, sourceHandle: 'context', targetHandle: 'context' });
      }
      newEdges.push({ id: `e-${sId}-${vId}`, from: sId, to: vId, sourceHandle: 'script', targetHandle: 'spec' });
      newEdges.push({ id: `e-${vId}-${rId}`, from: vId, to: rId, sourceHandle: 'audio', targetHandle: 'audio' });
      if (storyboardNode) {
        newEdges.push({ id: `e-${storyboardNode.id}-${rId}`, from: storyboardNode.id, to: rId, sourceHandle: 'spec', targetHandle: 'spec' });
      }
      // Share the exact same upstream Visual (B-roll) & Music nodes so they stay 100% cached!
      for (const vis of sharedVisualNodes) {
        newEdges.push({ id: `e-${vis.id}-${rId}`, from: vis.id, to: rId, sourceHandle: 'visual', targetHandle: 'visual' });
      }
      for (const mus of sharedMusicNodes) {
        newEdges.push({ id: `e-${mus.id}-${rId}`, from: mus.id, to: rId, sourceHandle: 'music', targetHandle: 'music' });
      }

      variantIds.push({ label: v.label, scriptId: sId, voiceId: vId, renderId: rId });
    }

    const nextGraph = StudioGraphSchema.parse({
      ...graph,
      nodes: newNodes,
      edges: newEdges,
      updatedAt: now,
    });
    topologicalLayers(nextGraph);
    await store.writeGraph(job.jobId, nextGraph);
    return { ok: true as const, graph: nextGraph, variantIds };
  },

  // ─── Quick Create Marketing Campaign ────────────────────────────────────────────────

  async createMarketingCampaign(input: {
    topic: string;
    brief?: string;
    landingPageUrl?: string;
    preset?: MarketingPreset;
    language?: StudioLanguage;
    format?: '9:16' | '16:9';
    voiceId?: string;
    brandKitId?: string;
    autoRender?: boolean;
  }) {
    const me = await whoAmI(context);
    const quota = await usage(me);
    if (quota.remaining <= 0) throw userError(limitMessage(quota, 1), 429);
    const topic = String(input?.topic ?? '').trim();
    if (!topic) throw userError('Product or campaign title is required.', 400);
    const preset: MarketingPreset = MARKETING_PRESETS.includes(input?.preset as MarketingPreset)
      ? (input!.preset as MarketingPreset)
      : 'pas-ad';
    const language: StudioLanguage = LANGUAGES.includes(input?.language as StudioLanguage)
      ? (input!.language as StudioLanguage)
      : 'en';
    const format: '9:16' | '16:9' = input?.format === '16:9' ? '16:9' : '9:16';
    const brandKitId = String(input?.brandKitId || DEFAULT_BRAND_KIT_ID);
    const landingPageUrl = input?.landingPageUrl?.trim() || undefined;

    const kit = (await brandKitStore().get(brandKitId)) ?? undefined;
    const chosenVoiceId = input?.voiceId && input.voiceId !== 'self' ? input.voiceId : kit?.defaultVoiceId;
    const chosenNarration = input?.voiceId === 'self' ? ('self' as const) : undefined;
    const minutes = preset === 'tech-explainer' ? 1.5 : 0.75;

    // Extract landing page copy (if provided) and synthesize the marketing script upfront via Bedrock
    const extracted = landingPageUrl ? await fetchSafeLandingPage(landingPageUrl) : null;
    const mergedBrief = input?.brief?.trim() || extracted?.text.slice(0, 400) || undefined;

    // For live product URLs, extract 2–3 exact verbatim feature lines from the page so ExplainerCapture
    // automatically screenshots the live site and zooms/highlights those features inside the ad!
    let marketingSources: Array<{ url: string; label: string; quotes: string[] }> | undefined;
    if (landingPageUrl && extracted?.text) {
      const quotePrompt = [
        `Extract 2 to 3 short, verbatim feature or proof phrases (4 to 14 words each) copied EXACTLY as they appear in the webpage text below.`,
        `Pick concrete product features, headlines, or metrics that look great highlighted on a website screenshot.`,
        `Return ONLY a JSON array of strings, e.g. ["exact phrase 1", "exact phrase 2"].`,
        `Webpage text:\n${extracted.text.slice(0, 2600)}`,
      ].join('\n\n');
      const rawQuotes = await invokeSonnetText(quotePrompt, 260);
      let quotes: string[] = [];
      if (rawQuotes) {
        const m = rawQuotes.match(/\[[\s\S]*\]/);
        if (m) {
          try {
            const parsed = JSON.parse(m[0]);
            if (Array.isArray(parsed)) {
              quotes = parsed
                .filter((q): q is string => typeof q === 'string' && q.trim().length >= 8 && q.trim().length <= 120)
                .map((q) => q.trim())
                .slice(0, 3);
            }
          } catch {
            // ignore malformed JSON
          }
        }
      }
      if (quotes.length > 0) {
        let host = landingPageUrl;
        try { host = new URL(landingPageUrl).hostname.replace(/^www\./, ''); } catch {}
        marketingSources = [{ url: landingPageUrl, label: (extracted.title || host).slice(0, 60), quotes }];
      }
    }

    const scriptPrompt = buildMarketingScriptPrompt({
      preset,
      language,
      topic,
      brief: mergedBrief,
      pageText: extracted?.text,
      minutes,
    });
    const generatedScript =
      (await invokeSonnetText(scriptPrompt, 1000)) ||
      (language === 'fr'
        ? `${topic}. ${mergedBrief || 'Découvrez comment accélérer vos résultats dès aujourd’hui.'}`
        : `${topic}. ${mergedBrief || 'See how this solves your biggest bottleneck today.'}`);

    let job: ExplainerJob;
    if (input?.autoRender) {
      // Launch the real Phase 1 durable pipeline (ExplainerCapture site screenshots + Claude Opus 4.6 storyboard + ElevenLabs voice + QA + Remotion Lambda)
      const [created] = await createJobs(me, [{
        topic,
        brief: mergedBrief,
        script: generatedScript,
        minutes,
        format,
        theme: kit?.defaultTheme ?? 'auto',
        captions: kit?.defaultCaptions ?? 'auto',
        level: 'beginner',
        voiceId: chosenVoiceId,
        ...(chosenNarration ? { narration: chosenNarration } : {}),
        sources: marketingSources,
        batchId: 'marketing-campaign',
      }], 'marketing-campaign');
      job = created;
    } else {
      const jobId = `ex-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const now = new Date().toISOString();
      job = {
        jobId,
        owner: me,
        topic,
        brief: mergedBrief,
        script: generatedScript,
        minutes,
        format,
        theme: kit?.defaultTheme ?? 'auto',
        captions: kit?.defaultCaptions ?? 'auto',
        level: 'beginner',
        voiceId: chosenVoiceId,
        ...(chosenNarration ? { narration: chosenNarration } : {}),
        sources: marketingSources,
        batchId: 'marketing-campaign',
        state: 'queued',
        createdAt: now,
        createdDay: now.slice(0, 10),
      };
      await explainerJobsTable.put(job);
    }

    const baseGraph = defaultGraphForJob(job);
    const marketingGraph = StudioGraphSchema.parse({
      ...baseGraph,
      nodes: baseGraph.nodes.map((n) => {
        if (n.kind === 'source') {
          return { ...n, config: { ...n.config, ...(landingPageUrl ? { landingPageUrl } : {}) } };
        }
        if (n.kind === 'script') {
          return {
            ...n,
            provider: 'bedrock',
            model: 'us.anthropic.claude-sonnet-4-6',
            config: { ...n.config, preset, language, verbatimScript: generatedScript },
          };
        }
        if (n.kind === 'storyboard') {
          return { ...n, config: { ...n.config, preset, language, format } };
        }
        if (n.kind === 'render') {
          return { ...n, config: { ...n.config, format, brandKitId } };
        }
        return n;
      }),
    });

    await graphStore().writeGraph(job.jobId, marketingGraph);

    return { ok: true as const, jobId: job.jobId, graph: marketingGraph };
  },
}));
