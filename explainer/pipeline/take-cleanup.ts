/**
 * Clean-up for recorded narration takes: noise removal (ffmpeg) and word timings (Amazon Transcribe), which the
 * pipeline uses to cut sentences the speaker re-read. No third-party credits involved.
 */
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GetTranscriptionJobCommand, StartTranscriptionJobCommand, TranscribeClient } from '@aws-sdk/client-transcribe';
import { pcm16Wav, readPcm16, type TranscriptWord } from '../engine/narration';

/**
 * Removes steady background noise (fans, hum, room hiss) from a recorded take with ffmpeg, and returns the same kind of
 * WAV: same sample rate, same number of samples, so timings and cuts work exactly as on the original.
 * highpass drops rumble below the voice; afftdn tracks the noise floor as it changes; the result is padded/trimmed to the
 * original length because a filter may add or drop a few samples at the edges.
 */
export async function denoise(wav: Uint8Array): Promise<Uint8Array> {
  const { rate, samples } = readPcm16(wav);
  const dir = await mkdtemp(join(tmpdir(), 'take-'));
  try {
    const src = join(dir, 'in.wav'), dst = join(dir, 'out.wav');
    await writeFile(src, wav);
    await new Promise<void>((resolve, reject) => {
      execFile(process.env.FFMPEG_PATH ?? 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', src,
        '-af', 'highpass=f=70,afftdn=nr=12:nf=-45:tn=1', '-ac', '1', '-ar', String(rate), '-c:a', 'pcm_s16le', dst],
        { timeout: 120_000 }, (err, _out, stderr) => (err ? reject(new Error(`Noise removal failed: ${String(stderr || err.message).slice(0, 200)}`)) : resolve()));
    });
    const clean = readPcm16(new Uint8Array(await readFile(dst)));
    const out = new Int16Array(samples.length);
    out.set(clean.samples.subarray(0, Math.min(out.length, clean.samples.length)));
    return pcm16Wav(out, rate);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const transcribeClient = new TranscribeClient({});
const s3 = new S3Client({});

/**
 * Word timings of a take that is already in the bucket, from Amazon Transcribe (batch). The job name is derived from the
 * take, so a retried step picks up the job it started instead of starting another one.
 */
export async function transcribe(audioKey: string, bucket = process.env.EXPLAINER_BUCKET ?? ''): Promise<TranscriptWord[]> {
  const name = `explainer-${crypto.createHash('sha256').update(audioKey).digest('hex').slice(0, 32)}`;
  const outKey = `${audioKey.replace(/\.wav$/, '')}.transcript.json`;
  let job = await transcribeClient.send(new GetTranscriptionJobCommand({ TranscriptionJobName: name })).then((r) => r.TranscriptionJob).catch((e: any) => {
    if (e?.name === 'BadRequestException' && /couldn't be found|not found/i.test(String(e?.message))) return undefined;
    throw e;
  });
  if (!job || job.TranscriptionJobStatus === 'FAILED') {
    // A failed earlier attempt keeps its name, so a fresh attempt needs its own.
    const jobName = job ? `${name}-${Date.now().toString(36)}` : name;
    await transcribeClient.send(new StartTranscriptionJobCommand({
      TranscriptionJobName: jobName, LanguageCode: 'en-US', MediaFormat: 'wav',
      Media: { MediaFileUri: `s3://${bucket}/${audioKey}` },
      OutputBucketName: bucket, OutputKey: outKey,
    }));
    job = { TranscriptionJobName: jobName, TranscriptionJobStatus: 'IN_PROGRESS' };
  }
  const started = Date.now();
  while (job?.TranscriptionJobStatus !== 'COMPLETED') {
    if (job?.TranscriptionJobStatus === 'FAILED') throw new Error(`Speech-to-text failed: ${job.FailureReason ?? 'unknown reason'}`);
    if (Date.now() - started > 8 * 60_000) throw new Error('Speech-to-text took longer than 8 minutes');
    await new Promise((r) => setTimeout(r, 2500));
    job = (await transcribeClient.send(new GetTranscriptionJobCommand({ TranscriptionJobName: job!.TranscriptionJobName! }))).TranscriptionJob;
  }
  const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: outKey }));
  const result: any = JSON.parse(await res.Body!.transformToString());
  return (result.results?.items ?? [])
    .filter((i: any) => i.type === 'pronunciation' && i.start_time != null)
    .map((i: any) => ({ text: String(i.alternatives?.[0]?.content ?? ''), start: Number(i.start_time), end: Number(i.end_time) }));
}
