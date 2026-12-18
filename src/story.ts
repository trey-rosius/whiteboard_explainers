/**
 * Story mode composer: the owner's phone photos and clips, notes, facts and music, uploaded straight to S3 and turned
 * into a short impact story by the pipeline. Photos are re-encoded in the browser first (JPEG, 2560 px long edge), which
 * also drops EXIF location data; clips go up as they are and are transcoded on Lambda.
 */
import { explainer } from 'aws-blocks';
import { html, nothing } from 'lit-html';
import { unsafeSVG } from 'lit-html/directives/unsafe-svg.js';
import { CircleStop, Mic, Upload } from 'lucide-static';
import { encodeWav, mixToMono } from './audio';
import { STORY_KINDS, STORY_KIND_META, isStoryKind, type StoryKind } from '../explainer/pipeline/story-kinds';
import { TELL_MAX_SECONDS, type TellBrief } from '../explainer/pipeline/story-tell';

const icon = (svg: string, cls = 'w-4 h-4') => html`<span class="inline-flex shrink-0 ${cls} [&>svg]:w-full [&>svg]:h-full">${unsafeSVG(svg)}</span>`;

export type AssetKind = 'image' | 'video';
export interface StoryAsset {
  id: string;
  name: string;
  type: AssetKind;
  key?: string;
  previewUrl: string;
  /** A small JPEG data URL, kept with the saved draft so a reloaded page still shows the photo. */
  thumb?: string;
  status: 'preparing' | 'uploading' | 'done' | 'error';
  error?: string;
  size: number;
}
interface MusicTrack { name: string; key?: string; status: 'uploading' | 'done' | 'error'; error?: string }

/**
 * The owner's raw material, one box per beat of the storytelling brief; every field is optional and is quoted or
 * paraphrased by the writer, never invented. `moment`/`why`/`change` are the earlier form's boxes: a saved draft that
 * still has them keeps feeding the writer, but they are no longer shown.
 */
export interface StoryMaterial { character: string; obstacle: string; stakes: string; turning: string; now: string; quote: string; moment: string; why: string; change: string }
export type MaterialKey = keyof StoryMaterial;
const MATERIAL_KEYS: MaterialKey[] = ['character', 'obstacle', 'stakes', 'turning', 'now', 'quote', 'moment', 'why', 'change'];
const emptyMaterial = (): StoryMaterial => ({ character: '', obstacle: '', stakes: '', turning: '', now: '', quote: '', moment: '', why: '', change: '' });
/** Who the video is for and what they should want afterwards. Rarely changes, so it is remembered in this browser across stories. */
export interface StoryPurpose { audience: string; goal: string }
/** A question the writer asked before writing, with the owner's answer (empty until typed). */
export interface StoryQuestion { q: string; beat: string; a: string }
/** Every text box the voice note can fill. */
type TellField = 'title' | 'notes' | 'facts' | 'audience' | 'goal' | MaterialKey;
/**
 * "Tell the story": the owner talks instead of typing. What was heard fills the empty boxes; for a box the owner had
 * already typed in, the heard text waits underneath as a suggestion until they take it or keep theirs.
 */
interface Tell {
  status: 'idle' | 'recording' | 'processing' | 'uploading' | 'listening' | 'sorting' | 'done' | 'error';
  seconds: number; error: string; transcript: string; language: string;
  suggestions: Partial<Record<TellField, string>>;
  /** What the voice note sounded like, when it changed the kind of story. */
  kindHeard: StoryKind | '';
  filled: number;
}
const emptyTell = (): Tell => ({ status: 'idle', seconds: 0, error: '', transcript: '', language: '', suggestions: {}, kindHeard: '', filled: 0 });

export const story = {
  title: '', notes: '', facts: '', consent: false, seconds: 45, grade: 'warm' as 'warm' | 'neutral' | 'film',
  dropNote: '', musicLevel: 'medium' as 'soft' | 'medium' | 'loud',
  tone: 'heartfelt' as 'heartfelt' | 'playful', narrator: 'founder' as 'founder' | 'other',
  /** Impact (a visit, an event), sports, a day in the life, or other. `kindPicked`: the owner chose it, so a voice note does not change it. */
  kind: 'impact' as StoryKind, kindPicked: false,
  material: emptyMaterial(), purpose: { audience: '', goal: '' } as StoryPurpose,
  questions: [] as StoryQuestion[], checking: false, checkNote: '',
  assets: [] as StoryAsset[], music: null as MusicTrack | null,
  tell: emptyTell(),
};
let draw: () => void = () => {};
export function initStory(d: () => void) {
  draw = d;
  // A file dropped just outside the pictures area would make the browser open it and leave the studio, losing the form.
  for (const type of ['dragover', 'drop'] as const) window.addEventListener(type, (e) => { if (hasFiles(e)) e.preventDefault(); });
  restoreDraft();
  setInterval(saveDraft, 1500);
}

/**
 * The form is saved in this browser as you go: a reload (an expired sign-in reloads the page), a closed tab or a crash
 * brings back the text and every picture that finished uploading. The permission box is not kept: it's ticked per story.
 */
const DRAFT_KEY = 'story-draft-v1';
/** The purpose outlives the draft: it is kept until the owner changes it, not cleared when a story is sent. */
const PURPOSE_KEY = 'story-purpose-v1';
let lastDraft = '';
let lastPurpose = '';
const TELL_FIELDS: TellField[] = ['title', 'notes', 'facts', 'audience', 'goal', 'character', 'obstacle', 'stakes', 'turning', 'now', 'quote'];
/** Only the suggestions a saved draft still holds, as strings. */
function pickSuggestions(s: unknown): Partial<Record<TellField, string>> {
  const out: Partial<Record<TellField, string>> = {};
  for (const k of TELL_FIELDS) { const v = String((s as Record<string, unknown> | undefined)?.[k] ?? '').trim(); if (v) out[k] = v; }
  return out;
}
/** Only the material boxes the owner filled in, as strings. */
function pickMaterial(m: object | undefined): Partial<StoryMaterial> {
  const out: Partial<StoryMaterial> = {};
  for (const k of MATERIAL_KEYS) { const v = String((m as Record<string, unknown> | undefined)?.[k] ?? '').trim(); if (v) out[k] = v; }
  return out;
}
function saveDraft() {
  const { title, notes, facts, seconds, grade, tone, narrator, material, musicLevel, questions, kind, kindPicked } = story;
  const assets = story.assets.filter((a) => a.status === 'done' && a.key).map(({ id, name, type, key, thumb, size }) => ({ id, name, type, key, thumb, size }));
  const music = story.music?.status === 'done' && story.music.key ? { name: story.music.name, key: story.music.key } : null;
  // What was heard, and the suggestions not yet taken or dismissed, survive a reload like the typed text does.
  const tell = story.tell.transcript ? { transcript: story.tell.transcript, language: story.tell.language, suggestions: story.tell.suggestions, kindHeard: story.tell.kindHeard } : null;
  const empty = !title.trim() && !notes.trim() && !facts.trim() && !assets.length && !music && !Object.values(material).some((v) => v.trim()) && !questions.length && !tell;
  const json = empty ? '' : JSON.stringify({ title, notes, facts, seconds, grade, tone, narrator, material, musicLevel, assets, music, questions, kind, kindPicked, tell });
  if (json !== lastDraft) {
    lastDraft = json;
    try { if (json) localStorage.setItem(DRAFT_KEY, json); else localStorage.removeItem(DRAFT_KEY); } catch { /* storage full or blocked: the form still works */ }
  }
  const purpose = story.purpose.audience.trim() || story.purpose.goal.trim() ? JSON.stringify(story.purpose) : '';
  if (purpose !== lastPurpose) {
    lastPurpose = purpose;
    try { if (purpose) localStorage.setItem(PURPOSE_KEY, purpose); else localStorage.removeItem(PURPOSE_KEY); } catch { /* same */ }
  }
}
function restoreDraft() {
  try {
    const raw = localStorage.getItem(PURPOSE_KEY);
    if (raw) { const p = JSON.parse(raw); story.purpose = { audience: String(p.audience ?? ''), goal: String(p.goal ?? '') }; lastPurpose = raw; }
  } catch { localStorage.removeItem(PURPOSE_KEY); }
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (!raw) return;
    const d = JSON.parse(raw);
    Object.assign(story, {
      title: d.title ?? '', notes: d.notes ?? '', facts: d.facts ?? '', seconds: d.seconds ?? 45, grade: d.grade ?? 'warm',
      tone: d.tone ?? 'heartfelt', narrator: d.narrator ?? 'founder', musicLevel: d.musicLevel ?? 'medium', material: { ...emptyMaterial(), ...pickMaterial(d.material) },
      questions: Array.isArray(d.questions) ? d.questions.filter((q: any) => q?.q).map((q: any) => ({ q: String(q.q), beat: String(q.beat ?? 'other'), a: String(q.a ?? '') })) : [],
      assets: (d.assets ?? []).map((a: any) => ({ ...a, previewUrl: a.thumb ?? '', status: 'done' })),
      music: d.music ? { ...d.music, status: 'done' } : null,
      kind: isStoryKind(d.kind) ? d.kind : 'impact', kindPicked: !!d.kindPicked,
      tell: d.tell?.transcript ? { ...emptyTell(), status: 'done', transcript: String(d.tell.transcript), language: String(d.tell.language ?? ''), suggestions: pickSuggestions(d.tell.suggestions), kindHeard: isStoryKind(d.tell.kindHeard) ? d.tell.kindHeard : '' } : emptyTell(),
    });
    lastDraft = raw;
  } catch { localStorage.removeItem(DRAFT_KEY); }
}

/** ~240 px JPEG of a photo for the saved draft (a few KB each). */
async function smallThumb(blob: Blob): Promise<string | undefined> {
  try {
    const bmp = await createImageBitmap(blob);
    const k = 240 / Math.max(bmp.width, bmp.height);
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close();
    return c.toDataURL('image/jpeg', 0.7);
  } catch { return undefined; }
}

const MAX_ASSETS = 30;
const MAX_EDGE = 2560;
const CLIP_LIMIT = 300 * 1024 * 1024;
let seq = 0;
const newId = () => `pic-${(++seq).toString(36)}${Date.now().toString(36).slice(-3)}`;

const looksHeic = (file: File) => /image\/hei[cf]/i.test(file.type) || /\.hei[cf]$/i.test(file.name);

/**
 * iPhone photos are HEIC, which only Safari decodes. Elsewhere (Chrome, Android) a HEIC decoder is loaded on demand: it's
 * ~3 MB, so it is fetched only when such a photo is added. The CSP build avoids eval.
 */
async function decodeHeic(file: File): Promise<ImageBitmap> {
  const { heicTo, isHeic } = await import('heic-to/csp');
  if (!looksHeic(file) && !(await isHeic(file))) throw new Error('not heic');
  return heicTo({ blob: file, type: 'bitmap' });
}

/** Decodes the photo and re-encodes it as a JPEG no larger than 2560 px, which drops EXIF/GPS as a side effect. */
async function reencodePhoto(file: File): Promise<Blob> {
  let bitmap: ImageBitmap;
  try { bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' } as ImageBitmapOptions); } catch {
    try { bitmap = await decodeHeic(file); } catch {
      throw new Error('This browser cannot read that photo. Try a JPEG, or open it in Photos and share it as a JPEG.');
    }
  }
  const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.86));
  if (!blob) throw new Error('This photo could not be converted.');
  return blob;
}

async function upload(kind: 'image' | 'video' | 'music' | 'voice', blob: Blob, name: string): Promise<string> {
  const { url, key, contentType } = (await explainer.storyUploadUrl({ kind, type: blob.type, size: blob.size, name })) as { url: string; key: string; contentType: string };
  const res = await fetch(url, { method: 'PUT', headers: { 'Content-Type': contentType }, body: blob });
  if (!res.ok) throw new Error(`Upload failed (${res.status}). Check your connection and try again.`);
  return key;
}

/** Drag and drop onto the pictures area. A depth counter, because dragenter/dragleave also fire for every child element. */
let dragDepth = 0;
const isMedia = (f: File) => /^(image|video)\//.test(f.type) || /\.(hei[cf]|jpe?g|png|webp|mov|mp4|webm)$/i.test(f.name);
const hasFiles = (e: DragEvent) => !!e.dataTransfer && (Array.from(e.dataTransfer.types ?? []).includes('Files') || Array.from(e.dataTransfer.items ?? []).some((i) => i.kind === 'file'));
/** Files from a drop: `files` normally, `items` for sources (the Photos app, some downloads) that only fill that. */
function droppedFiles(dt: DataTransfer): File[] {
  if (dt.files?.length) return Array.from(dt.files);
  return Array.from(dt.items ?? []).filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter((f): f is File => !!f);
}
function onDragEnter(e: DragEvent) { if (!hasFiles(e)) return; e.preventDefault(); if (dragDepth++ === 0) draw(); }
function onDragOver(e: DragEvent) { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer!.dropEffect = 'copy'; }
function onDragLeave(e: DragEvent) { if (!hasFiles(e)) return; if (--dragDepth <= 0) { dragDepth = 0; draw(); } }
function onDrop(e: DragEvent) {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  const files = droppedFiles(e.dataTransfer!);
  const media = files.filter(isMedia);
  if (!files.length) { story.dropNote = 'Nothing came through from there. Drag the photos from Finder or the desktop, or use Add.'; draw(); return; }
  story.dropNote = files.length > media.length ? `${files.length - media.length} file${files.length - media.length === 1 ? ' was' : 's were'} skipped: only photos and video clips can be added.` : '';
  if (media.length) addFiles(media); else draw();
}

export async function addFiles(files: FileList | File[]) {
  for (const file of Array.from(files)) {
    if (story.assets.length >= MAX_ASSETS) break;
    const isVideo = file.type.startsWith('video/') || /\.(mov|mp4|webm)$/i.test(file.name);
    const asset: StoryAsset = { id: newId(), name: file.name, type: isVideo ? 'video' : 'image', previewUrl: URL.createObjectURL(file), status: 'preparing', size: file.size };
    story.assets.push(asset);
    draw();
    void (async () => {
      try {
        let blob: Blob = file;
        if (isVideo) {
          if (file.size > CLIP_LIMIT) throw new Error('Clips can be at most 300 MB. Trim it on your phone first.');
          if (!/^video\/(mp4|quicktime|webm)/.test(file.type)) throw new Error('Clips must be MP4, MOV or WebM.');
        } else {
          blob = await reencodePhoto(file);
          URL.revokeObjectURL(asset.previewUrl);
          asset.previewUrl = URL.createObjectURL(blob);
          asset.thumb = await smallThumb(blob);
        }
        asset.status = 'uploading'; draw();
        asset.key = await upload(isVideo ? 'video' : 'image', blob, file.name);
        asset.status = 'done';
      } catch (e: any) {
        asset.status = 'error'; asset.error = e?.message ?? String(e);
      }
      draw();
    })();
  }
}

export function removeAsset(id: string) {
  const a = story.assets.find((x) => x.id === id);
  if (a?.previewUrl.startsWith('blob:')) URL.revokeObjectURL(a.previewUrl);
  story.assets = story.assets.filter((x) => x.id !== id);
  draw();
}

async function addMusic(file: File) {
  story.music = { name: file.name, status: 'uploading' };
  draw();
  try {
    const type = file.type || (/\.m4a$/i.test(file.name) ? 'audio/mp4' : /\.wav$/i.test(file.name) ? 'audio/wav' : 'audio/mpeg');
    story.music.key = await upload('music', new Blob([file], { type }), file.name);
    story.music.status = 'done';
  } catch (e: any) { story.music.status = 'error'; story.music.error = e?.message ?? String(e); }
  draw();
}

// ─── "Tell the story": talk for up to three minutes, in English or French, and the boxes fill themselves ───
/** Speech is intelligible at 16 kHz, and three minutes of it is under 6 MB. */
const VOICE_RATE = 16000;
/** Formats speech-to-text reads as they are, when the browser cannot decode a file to re-encode it. */
const VOICE_RAW_TYPES = /^audio\/(wav|x-wav|mpeg|mp4|x-m4a|ogg|webm|flac)$/;
const TELL_POLL_MS = 4000;
const TELL_WAIT_MS = 7 * 60_000;
let tellRecorder: MediaRecorder | null = null;
let tellStream: MediaStream | null = null;
let tellTimer: ReturnType<typeof setInterval> | null = null;
let tellMeterStop: (() => void) | null = null;
/** Bumped by Cancel so a run that is already waiting on the network throws its result away. */
let tellRun = 0;

function releaseTellMic() {
  tellStream?.getTracks().forEach((t) => t.stop());
  tellStream = null; tellRecorder = null;
  tellMeterStop?.(); tellMeterStop = null;
  if (tellTimer) { clearInterval(tellTimer); tellTimer = null; }
}
const tellBusy = () => !['idle', 'done', 'error'].includes(story.tell.status);

export async function startTell() {
  if (tellBusy()) return;
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') { story.tell = { ...emptyTell(), status: 'error', error: 'This browser cannot record. Upload a voice note instead.' }; draw(); return; }
  const kept = story.tell; // an earlier transcript stays until a new one replaces it
  try {
    // Browser clean-up is welcome here: this is for speech recognition, not for the video's narration.
    tellStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
  } catch (e: any) {
    story.tell = { ...kept, status: 'error', error: e?.name === 'NotAllowedError' ? 'Microphone access is blocked. Allow it in your browser settings, or upload a voice note instead.' : e?.name === 'NotFoundError' ? 'No microphone found. Plug one in, or upload a voice note instead.' : `Could not start recording (${e?.message ?? e}). You can upload a voice note instead.` };
    draw(); return;
  }
  const chunks: Blob[] = [];
  const rec = new MediaRecorder(tellStream);
  const run = ++tellRun;
  rec.ondataavailable = (ev) => { if (ev.data.size) chunks.push(ev.data); };
  rec.onstop = () => {
    const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
    releaseTellMic();
    if (run === tellRun) void processVoice(blob, run);
  };
  rec.start(1000);
  tellRecorder = rec;
  story.tell = { ...kept, status: 'recording', seconds: 0, error: '' };
  tellTimer = setInterval(() => { story.tell.seconds++; if (story.tell.seconds >= TELL_MAX_SECONDS) stopTell(); draw(); }, 1000);
  startTellMeter(tellStream);
  draw();
}
export function stopTell() {
  if (tellRecorder && tellRecorder.state !== 'inactive') { story.tell.status = 'processing'; tellRecorder.stop(); draw(); }
}
/** Stops everything and keeps whatever the form already has. */
export function cancelTell() {
  tellRun++;
  if (tellRecorder && tellRecorder.state !== 'inactive') { tellRecorder.ondataavailable = null; tellRecorder.onstop = null; tellRecorder.stop(); }
  releaseTellMic();
  story.tell = { ...story.tell, status: story.tell.transcript ? 'done' : 'idle', seconds: 0, error: '' };
  draw();
}
function startTellMeter(s: MediaStream) {
  const AC = window.AudioContext ?? (window as any).webkitAudioContext;
  const ctx: AudioContext = new AC();
  const an = ctx.createAnalyser();
  an.fftSize = 1024;
  ctx.createMediaStreamSource(s).connect(an);
  const data = new Uint8Array(an.fftSize);
  let raf = 0;
  const tick = () => {
    an.getByteTimeDomainData(data);
    let peak = 0;
    for (const v of data) peak = Math.max(peak, Math.abs(v - 128) / 128);
    const el = document.getElementById('tell-level');
    if (el) { el.style.width = `${Math.min(100, peak * 110)}%`; el.style.backgroundColor = peak > 0.95 ? '#f43f5e' : peak > 0.7 ? '#fbbf24' : '#34d399'; }
    raf = requestAnimationFrame(tick);
  };
  tick();
  tellMeterStop = () => { cancelAnimationFrame(raf); ctx.close().catch(() => {}); };
}
/** A voice memo from the phone (m4a, mp3, wav, a WhatsApp .ogg) instead of the microphone. */
export function tellFile(file: File) {
  if (tellBusy()) return;
  const run = ++tellRun;
  story.tell = { ...story.tell, status: 'processing', seconds: 0, error: '' }; draw();
  void processVoice(file, run);
}

/**
 * Re-encodes the recording or file as 16 kHz mono WAV (small, and the same whatever the browser recorded), uploads it,
 * starts speech-to-text and waits for the sorted brief. A file the browser cannot decode goes up as it is when
 * speech-to-text reads that format itself.
 */
async function processVoice(blob: Blob, run: number) {
  const fail = (msg: string) => { if (run === tellRun) { story.tell = { ...story.tell, status: 'error', error: msg }; draw(); } };
  try {
    if (blob.size > 25 * 1024 * 1024) throw new Error('That voice note is over 25 MB. Keep it under three minutes.');
    let body: Blob = blob, name = 'voice.wav';
    const AC = window.AudioContext ?? (window as any).webkitAudioContext;
    const ctx: AudioContext = new AC({ sampleRate: VOICE_RATE });
    try {
      const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
      if (decoded.duration > TELL_MAX_SECONDS + 15) throw new Error(`That voice note is ${Math.round(decoded.duration / 60)} minutes long. Keep it under three: say the story, not every detail.`);
      if (decoded.duration < 2) throw new Error('That was too short to hear a story. Try again.');
      const mono = mixToMono(Array.from({ length: decoded.numberOfChannels }, (_, i) => decoded.getChannelData(i)));
      const wav = encodeWav(mono, decoded.sampleRate);
      body = new Blob([wav.buffer as ArrayBuffer], { type: 'audio/wav' });
    } catch (e: any) {
      if (/voice note is|too short/.test(String(e?.message))) throw e;
      const type = (blob.type || '').split(';')[0].toLowerCase();
      if (!VOICE_RAW_TYPES.test(type)) throw new Error('This browser could not read that file. Try an M4A, MP3, WAV or OGG voice note.');
      body = new Blob([blob], { type }); name = `voice.${type.split('/')[1]}`;
    } finally { ctx.close().catch(() => {}); }
    if (run !== tellRun) return;
    story.tell.status = 'uploading'; draw();
    const key = await upload('voice', body, name);
    if (run !== tellRun) return;
    story.tell.status = 'listening'; draw();
    await explainer.storyTellStart({ key });
    const started = Date.now();
    for (;;) {
      await new Promise((r) => setTimeout(r, TELL_POLL_MS));
      if (run !== tellRun) return;
      if (Date.now() - started > TELL_WAIT_MS) throw new Error('Speech-to-text is taking too long. Try again in a minute.');
      const r = await explainer.storyTellResult({ key });
      if (r.status === 'working') continue;
      story.tell.status = 'sorting'; draw();
      applyTell(r.brief, r.transcript, r.language ?? '');
      return;
    }
  } catch (e: any) {
    fail(e?.message ?? String(e));
  }
}

/**
 * The filling rule: an empty box takes what was heard; a box the owner typed in keeps their text, with the heard
 * version offered underneath. The kind changes only if the owner never picked one.
 */
export function applyTell(brief: TellBrief, transcript: string, language: string) {
  const suggestions: Partial<Record<TellField, string>> = {};
  let filled = 0;
  const offer = (field: TellField, heard: string | undefined, current: string, set: (v: string) => void) => {
    const h = (heard ?? '').trim();
    if (!h) return;
    if (!current.trim()) { set(h); filled++; } else if (current.trim() !== h) suggestions[field] = h;
  };
  offer('title', brief.title, story.title, (v) => (story.title = v.slice(0, 80)));
  offer('notes', brief.notes, story.notes, (v) => (story.notes = v));
  offer('facts', brief.facts?.join('\n'), story.facts, (v) => (story.facts = v));
  offer('audience', brief.purpose?.audience, story.purpose.audience, (v) => (story.purpose.audience = v));
  offer('goal', brief.purpose?.goal, story.purpose.goal, (v) => (story.purpose.goal = v));
  for (const k of ['character', 'obstacle', 'stakes', 'turning', 'now', 'quote'] as const) offer(k, brief[k], story.material[k], (v) => (story.material[k] = v));
  let kindHeard: StoryKind | '' = '';
  if (brief.kind && brief.kind !== story.kind && !story.kindPicked) { story.kind = brief.kind; kindHeard = brief.kind; }
  story.tell = { status: 'done', seconds: 0, error: '', transcript, language, suggestions, kindHeard, filled };
  draw();
}
export function takeSuggestion(field: TellField, use: boolean) {
  const v = story.tell.suggestions[field];
  if (use && v) {
    if (field === 'title') story.title = v.slice(0, 80);
    else if (field === 'notes') story.notes = v;
    else if (field === 'facts') story.facts = v;
    else if (field === 'audience') story.purpose.audience = v;
    else if (field === 'goal') story.purpose.goal = v;
    else story.material[field] = v;
  }
  delete story.tell.suggestions[field];
  draw();
}

export const storyFacts = () => story.facts.split('\n').map((f) => f.trim()).filter(Boolean);
/** The material boxes the owner filled in, plus answered questions as "Q/A" pairs; nothing when all are empty. */
export function storyMaterial(): (Partial<StoryMaterial> & { answers?: Array<{ q: string; a: string }> }) | undefined {
  const out: Partial<StoryMaterial> & { answers?: Array<{ q: string; a: string }> } = pickMaterial(story.material);
  const answers = story.questions.filter((x) => x.a.trim()).map((x) => ({ q: x.q, a: x.a.trim() }));
  if (answers.length) out.answers = answers;
  return Object.keys(out).length ? out : undefined;
}
/** The purpose, only when something is written. */
export function storyPurpose(): Partial<StoryPurpose> | undefined {
  const audience = story.purpose.audience.trim(), goal = story.purpose.goal.trim();
  return audience || goal ? { ...(audience ? { audience } : {}), ...(goal ? { goal } : {}) } : undefined;
}

/** The brief's raw-material boxes, in story order. Short labels; the example changes with the kind of story. */
const MATERIAL_PROMPTS: Array<{ key: MaterialKey; label: string; lead: string; max: number }> = [
  { key: 'character', label: 'Main character', lead: 'Who, their situation, what they wanted.', max: 600 },
  { key: 'obstacle', label: 'What stood in their way', lead: 'And why it was hard for them in particular.', max: 600 },
  { key: 'stakes', label: 'What was at stake', lead: 'The concrete cost if it failed.', max: 600 },
  { key: 'turning', label: 'The turning point (what they decided, and what they gave up)', lead: '', max: 600 },
  { key: 'now', label: 'Where things stand now', lead: 'The outcome, and what is still unresolved.', max: 600 },
  { key: 'quote', label: 'Something someone said (their exact words)', lead: 'Exactly what they said, if you have it. Without it the video has no quote.', max: 400 },
];
/** One made-up example per box for each kind of story, so nothing on the form reads as one subject only. */
type Examples = Record<'title' | 'audience' | 'goal' | 'notes' | 'facts' | MaterialKey, string>;
const EXAMPLES: Record<StoryKind, Partial<Examples>> = {
  impact: {
    title: 'Back row, Limbe', audience: 'students and parents in Cameroon who are curious about tech careers', goal: 'want to come to the next event',
    notes: 'Saturday, a secondary school in Limbe. We launched a cloud club. Most students came with just a phone; laptops were shared in turns; several sign-up codes arrived late or not at all.',
    facts: '80 students attended\n6 student leaders received shirts\n$0 cost to students',
    character: 'a final-year student with only a phone, who wanted one page of hers online before the day ended.', obstacle: 'the hall shared eight laptops; her sign-up code never arrived.',
    stakes: 'the club runs once; she would go home with nothing again.', turning: 'when her laptop turn came she gave it to a younger boy and built the page on her phone instead.',
    now: 'her page is live; the school still has no computer room.', quote: '',
  },
  sports: {
    title: 'Minute sixty', audience: 'parents and former players from our town', goal: 'come to the next home match',
    notes: 'Sunday, the under-17 final on the dirt pitch in Buea. Our keeper hurt his wrist in the sixtieth minute; the substitute went on; one all after ninety; we lost on penalties.',
    facts: '1-1 after ninety minutes\n2 saves in the shoot-out\n4-3 on penalties',
    character: 'the substitute keeper, fifteen, who had sat on the bench all season and wanted one minute of the final.', obstacle: 'the first keeper was fit all year; the coach had said subs only if someone got hurt.',
    stakes: 'his last year as an under-17; next season he leaves for boarding school.', turning: 'at the penalty he stopped diving early as he had all season, and waited for the kick.',
    now: 'he is named first keeper for a season he will not be here for.', quote: '',
  },
  day: {
    title: 'Six forty to ten', audience: 'people who have never seen what a market day takes', goal: 'see one day differently',
    notes: '6:40, my aunt\'s kitchen in Bamenda. She bakes for the market. The gas ran out at seven; the taxi did not come; by noon she was selling from a bench by the road.',
    facts: '6:40 start\n120 loaves\n$30 taken by noon',
    character: 'my aunt, who bakes from her kitchen and wanted all 120 loaves sold before the rain.', obstacle: 'the gas ran out at seven, and the taxi to the market never came.',
    stakes: 'unsold bread is a week\'s flour gone.', turning: 'at eleven she gave up on the market and set up on a bench by the road instead.',
    now: 'the bread sold; the taxi driver has not called back.', quote: '',
  },
  other: {
    title: 'The last bus', audience: 'who should watch this?', goal: 'after watching, they should…',
    notes: 'Place, day, what happened, who was there, what went wrong on the way. Names only if you have them.',
    facts: 'one number per line\nonly what you know for sure',
    character: 'one person, their situation, the one thing they wanted.', obstacle: 'what stood in their way, and why it was hard for them in particular.',
    stakes: 'the concrete cost if it failed.', turning: 'what they decided, and what it cost them to decide it.', now: 'the outcome, and what is still open.', quote: '',
  },
};
const example = (key: keyof Examples) => EXAMPLES[story.kind][key] ?? EXAMPLES.other[key] ?? '';
const eg = (lead: string, key: keyof Examples) => { const x = example(key); return story.kind === 'other' ? `${lead} ${x}`.trim() : `${lead} E.g. ${x}`.trim(); };

/**
 * "Before you write: if any of the raw material is too thin to make a scene from, ask me up to three questions first."
 * Optional: Generate works without it. The answers travel with the material as "Q: … A: …".
 */
export async function checkStory() {
  if (story.checking) return;
  story.checking = true; story.checkNote = ''; draw();
  try {
    const r = (await (explainer as any).storyQuestions({
      title: story.title.trim(), seconds: story.seconds,
      photos: story.assets.filter((a) => a.type === 'image').length, clips: story.assets.filter((a) => a.type === 'video').length,
      story: { notes: story.notes.trim() || undefined, facts: storyFacts(), material: storyMaterial(), purpose: storyPurpose(), kind: story.kind },
    })) as { questions: Array<{ q: string; beat: string }> };
    const kept = story.questions.filter((x) => x.a.trim()); // answered questions stay; unanswered ones are replaced
    const fresh = r.questions.filter((q) => !kept.some((k) => k.q === q.q)).map((q) => ({ ...q, a: '' }));
    story.questions = [...kept, ...fresh];
    story.checkNote = fresh.length ? '' : kept.length ? 'Nothing more to ask: your answers cover it.' : 'Nothing to ask: there is enough here to write every scene.';
  } catch (e: any) {
    story.checkNote = e?.message ?? String(e);
  }
  story.checking = false; draw();
}
export function dropQuestion(q: string) { story.questions = story.questions.filter((x) => x.q !== q); draw(); }
const ready = () => story.assets.filter((a) => a.status === 'done');
const busy = () => story.assets.some((a) => a.status === 'preparing' || a.status === 'uploading') || story.music?.status === 'uploading';

/** Generate is allowed once at least one picture is up, nothing is still uploading, and consent is ticked. */
export function storyReady() { return story.title.trim().length >= 3 && ready().length > 0 && !busy() && story.consent; }
export function storyBlocker(): string {
  if (story.title.trim().length < 3) return 'Give the story a title.';
  if (!ready().length) return 'Add at least one photo or clip.';
  if (busy()) return 'Still uploading…';
  if (!story.consent) return 'Tick the permission box to generate.';
  return '';
}

export async function submitStory(shared: { format: '16:9' | '9:16'; theme: any; captions: any; voiceId?: string; narration?: 'self'; requestId: string }) {
  const r = await explainer.startStory({
    title: story.title.trim(), ...shared, seconds: story.seconds, consent: story.consent,
    story: {
      assets: ready().map((a) => ({ id: a.id, key: a.key!, type: a.type, name: a.name.slice(0, 80) })),
      notes: story.notes.trim() || undefined, facts: storyFacts(), grade: story.grade, tone: story.tone, narrator: story.narrator,
      material: storyMaterial(), purpose: storyPurpose(), kind: story.kind,
      musicKey: story.music?.status === 'done' ? story.music.key : undefined,
      musicLevel: story.music?.status === 'done' ? story.musicLevel : undefined,
    },
  } as any);
  for (const a of story.assets) URL.revokeObjectURL(a.previewUrl);
  cancelTell();
  // The purpose and the kind stay: they rarely change between stories.
  Object.assign(story, { title: '', notes: '', facts: '', consent: false, assets: [], music: null, material: emptyMaterial(), questions: [], checkNote: '', dropNote: '', tell: emptyTell() });
  return r as { jobId: string; reused: boolean };
}

const input = 'w-full bg-black border border-zinc-800 rounded-xl px-4 py-3 text-sm text-white placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500';
const label = 'text-[11px] font-mono uppercase tracking-wider text-zinc-500';

function thumb(a: StoryAsset) {
  const state = a.status === 'done' ? '' : a.status === 'error' ? 'Failed' : a.status === 'preparing' ? 'Preparing…' : 'Uploading…';
  return html`
    <div class="relative aspect-square rounded-xl overflow-hidden border ${a.status === 'error' ? 'border-rose-500/60' : 'border-zinc-800'} bg-zinc-950 group" title=${a.error ?? a.name}>
      ${!a.previewUrl
        ? html`<div class="w-full h-full flex items-end p-2 pt-8 text-[10px] font-mono text-zinc-400 break-all">${a.name}</div>`
        : a.type === 'video'
        ? html`<video class="w-full h-full object-cover" src=${a.previewUrl} muted playsinline preload="metadata"></video>`
        : html`<img class="w-full h-full object-cover" src=${a.previewUrl} alt="" />`}
      ${a.type === 'video' ? html`<span class="absolute left-1.5 top-1.5 text-[10px] font-mono px-1.5 py-0.5 rounded bg-black/80 text-zinc-200">clip</span>` : nothing}
      ${state ? html`<div class="absolute inset-0 flex items-center justify-center bg-black/60 text-[11px] font-mono ${a.status === 'error' ? 'text-rose-300' : 'text-zinc-200'} text-center px-2">${state}</div>` : nothing}
      <button type="button" aria-label="Remove ${a.name}" class="absolute right-1.5 top-1.5 w-7 h-7 rounded-full bg-black/80 text-zinc-200 hover:bg-rose-500 hover:text-white text-sm leading-none transition" @click=${() => removeAsset(a.id)}>×</button>
    </div>`;
}

/** A labelled row of pill buttons, like the length and grade pickers. */
function pills<T extends string>(title: string, options: ReadonlyArray<readonly [T, string, string]>, value: T, set: (v: T) => void) {
  return html`
    <div class="w-full sm:w-auto space-y-1.5">
      <div class=${label}>${title}</div>
      <div class="flex w-full sm:inline-flex sm:w-auto rounded-xl bg-black border border-zinc-800 p-1">
        ${options.map(([v, name, hint]) => html`<button type="button" title=${hint} class="flex-1 sm:flex-none px-3 py-2.5 sm:py-1.5 rounded-lg text-xs font-medium transition ${value === v ? 'bg-zinc-800 text-white' : 'text-zinc-400 hover:text-zinc-200'}" @click=${() => { set(v); draw(); }}>${name}</button>`)}
      </div>
    </div>`;
}

/** What the voice note said for a box the owner had already typed in: take it, or keep yours. */
function suggestion(field: TellField) {
  const v = story.tell.suggestions[field];
  if (!v) return nothing;
  return html`
    <div class="rounded-lg border border-sky-500/30 bg-sky-500/5 px-3 py-2 space-y-1.5">
      <div class="text-[11px] font-mono uppercase tracking-wider text-sky-300/80">Heard</div>
      <div class="text-xs text-zinc-200 whitespace-pre-line">${v}</div>
      <div class="flex gap-2">
        <button type="button" class="rounded-lg bg-sky-500/20 hover:bg-sky-500/30 px-2.5 py-1 text-[11px] text-sky-100 transition" @click=${() => takeSuggestion(field, true)}>Use this</button>
        <button type="button" class="rounded-lg px-2.5 py-1 text-[11px] text-zinc-400 hover:text-white transition" @click=${() => takeSuggestion(field, false)}>Keep mine</button>
      </div>
    </div>`;
}

const fmtTime = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
/**
 * The "Tell the story" row: one button, a recording bar while it listens, progress while the cloud works, then a
 * collapsible transcript to check. It makes the rest of the form optional: talk, then fix what needs fixing.
 */
function tellRow() {
  const t = story.tell;
  const btn = 'rounded-xl text-xs px-3 py-2.5 sm:py-2 inline-flex items-center gap-2 transition disabled:opacity-50';
  const working = ['processing', 'uploading', 'listening', 'sorting'].includes(t.status);
  const stage = t.status === 'processing' ? 'Preparing the recording…' : t.status === 'uploading' ? 'Uploading…' : t.status === 'listening' ? 'Listening (speech-to-text, about a minute)…' : 'Sorting what you said into the boxes…';
  const suggested = Object.keys(t.suggestions).length;
  return html`
    <div class="rounded-2xl border ${t.status === 'recording' ? 'border-rose-500/60 bg-rose-500/5' : 'border-zinc-800 bg-zinc-900/30'} p-3 space-y-2" data-tour="tell">
      ${t.status === 'recording' ? html`
        <div class="flex flex-wrap items-center gap-3">
          <span class="inline-flex items-center gap-2 text-sm text-rose-200"><span class="w-2.5 h-2.5 rounded-full bg-rose-500 animate-pulse"></span>Recording ${fmtTime(t.seconds)} <span class="text-zinc-500">/ ${fmtTime(TELL_MAX_SECONDS)}</span></span>
          <div class="flex-1 min-w-[6rem] h-1.5 rounded-full bg-zinc-800 overflow-hidden"><div id="tell-level" class="h-full w-0 rounded-full transition-[width] duration-75"></div></div>
          <button type="button" class="${btn} bg-white text-black hover:bg-zinc-200" @click=${stopTell}>${icon(CircleStop)} Stop</button>
          <button type="button" class="${btn} text-zinc-400 hover:text-white" @click=${cancelTell}>Cancel</button>
        </div>
        <p class="text-[11px] text-zinc-500">Tell it the way you would to a friend: where you were, who it was about, what they wanted, what got in the way, what they decided, how it stands now, the numbers you are sure of, and anything someone said word for word. English, French or both.</p>`
      : working ? html`
        <div class="flex flex-wrap items-center gap-3">
          <span class="inline-flex items-center gap-2 text-sm text-zinc-200"><span class="w-2.5 h-2.5 rounded-full bg-sky-400 animate-pulse"></span>${stage}</span>
          <button type="button" class="${btn} text-zinc-400 hover:text-white ml-auto" @click=${cancelTell}>Cancel</button>
        </div>`
      : html`
        <div class="flex flex-wrap items-center gap-2 sm:gap-3">
          <button type="button" class="${btn} bg-white text-black hover:bg-zinc-200" @click=${startTell}>${icon(Mic)} Tell the story</button>
          <label class="${btn} bg-black border border-zinc-800 hover:border-zinc-500 text-zinc-200 cursor-pointer">${icon(Upload)} Voice note
            <input type="file" class="sr-only" accept="audio/*,.m4a,.mp3,.wav,.ogg,.opus,.webm,.aac,.flac" @change=${(e: Event) => { const el = e.target as HTMLInputElement; if (el.files?.[0]) tellFile(el.files[0]); el.value = ''; }} />
          </label>
          <span class="text-[11px] text-zinc-500">Talk for up to three minutes, in English or French, and the boxes below fill themselves; then fix what needs fixing. Typing is optional. (On a Mac, the dictation key types into any one box too.)</span>
        </div>
        ${t.status === 'error' ? html`<p class="text-xs text-rose-300">${t.error}</p>` : nothing}
        ${t.status === 'done' && t.transcript ? html`
          <details class="text-xs">
            <summary class="cursor-pointer text-zinc-300 hover:text-white">What I heard${t.language ? html` <span class="text-zinc-500">(${t.language})</span>` : nothing} · ${t.filled ? `${t.filled} box${t.filled === 1 ? '' : 'es'} filled` : 'nothing new to fill'}${suggested ? `, ${suggested} suggestion${suggested === 1 ? '' : 's'} below` : ''}${t.kindHeard ? ` · sounds like ${STORY_KIND_META[t.kindHeard].name.toLowerCase()}` : ''}</summary>
            <p class="mt-2 text-zinc-400 whitespace-pre-line max-h-48 overflow-y-auto">${t.transcript}</p>
          </details>` : nothing}`}
    </div>`;
}

/** The story-only fields: pictures, title, notes, facts, length, grade, music and the permission box. */
export function storyFields() {
  const errors = story.assets.filter((a) => a.status === 'error');
  return html`
    <div class="space-y-4" data-tour="story" @dragenter=${onDragEnter} @dragover=${onDragOver} @dragleave=${onDragLeave} @drop=${onDrop}>
      <div class="space-y-1.5">
        <div class=${label}>Photos and clips · <span class="normal-case tracking-normal text-zinc-300">${story.assets.length}/${MAX_ASSETS}</span></div>
        <div class="grid grid-cols-4 sm:grid-cols-6 md:grid-cols-8 gap-2 rounded-2xl p-1 -m-1 outline-2 outline-dashed transition ${dragDepth > 0 ? 'outline-emerald-400/80 bg-emerald-400/5' : 'outline-transparent'}">
          ${story.assets.map(thumb)}
          ${story.assets.length < MAX_ASSETS ? html`
            <label class="aspect-square rounded-xl border border-dashed border-zinc-700 hover:border-zinc-400 text-zinc-400 hover:text-white flex flex-col items-center justify-center gap-1 cursor-pointer transition text-center px-1">
              <span class="text-2xl leading-none">+</span><span class="text-[11px]">${dragDepth > 0 ? 'Drop here' : 'Add or drop'}</span>
              <input type="file" class="sr-only" multiple accept="image/*,video/mp4,video/quicktime,video/webm,.heic,.heif,.mov,.mp4"
                @change=${(e: Event) => { const el = e.target as HTMLInputElement; if (el.files?.length) addFiles(el.files); el.value = ''; }} />
            </label>` : nothing}
        </div>
        <p class="text-[11px] text-zinc-500">Phone photos and short clips from the day: tap Add, or drag them onto this area. Photos are resized here before upload (location data is removed); clips up to 300 MB are converted in the cloud. The best faces make the best hook.</p>
        ${story.dropNote ? html`<p class="text-xs text-amber-200">${story.dropNote}</p>` : nothing}
        ${errors.length ? html`<p class="text-xs font-mono text-rose-400">${errors.map((a) => `${a.name}: ${a.error}`).join(' · ')}</p>` : nothing}
      </div>
      <div class="flex flex-wrap items-end gap-4 sm:gap-6">
        ${pills('Kind of story', STORY_KINDS.map((k) => [k, STORY_KIND_META[k].name, STORY_KIND_META[k].hint] as const), story.kind, (v) => { story.kind = v; story.kindPicked = true; })}
        <div class="flex-1 min-w-[12rem] space-y-1">
          <input class=${input} placeholder=${`Story title, e.g. ${example('title')}`} .value=${story.title} maxlength="80" @input=${(e: Event) => { story.title = (e.target as HTMLInputElement).value; draw(); }} />
          ${suggestion('title')}
        </div>
      </div>
      ${tellRow()}
      <div class="space-y-1.5">
        <div class=${label}>Purpose · <span class="normal-case tracking-normal text-zinc-300">optional; remembered in this browser</span></div>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div class="space-y-1">
            <input class=${input} maxlength="300" placeholder=${story.kind === 'other' ? `Who is this for? ${example('audience')}` : `Who is this for? E.g. ${example('audience')}`} .value=${story.purpose.audience} @input=${(e: Event) => (story.purpose.audience = (e.target as HTMLInputElement).value)} />
            ${suggestion('audience')}
          </div>
          <div class="space-y-1">
            <input class=${input} maxlength="300" placeholder=${story.kind === 'other' ? example('goal') : `After watching, they should… e.g. ${example('goal')}`} .value=${story.purpose.goal} @input=${(e: Event) => (story.purpose.goal = (e.target as HTMLInputElement).value)} />
            ${suggestion('goal')}
          </div>
        </div>
      </div>
      <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
        <div class="space-y-1.5">
          <div class=${label}>What happened · <span class="normal-case tracking-normal text-zinc-300">the facts, in order, including the messy parts</span></div>
          <textarea rows="5" class="${input} resize-none" maxlength="2000" placeholder=${story.kind === 'other' ? example('notes') : `Place, day, what happened, who was there, what went wrong on the way. Names only if you have them. E.g. ${example('notes')}`}
            .value=${story.notes} @input=${(e: Event) => (story.notes = (e.target as HTMLTextAreaElement).value)}></textarea>
          ${suggestion('notes')}
        </div>
        <div class="space-y-1.5">
          <div class=${label}>Facts · <span class="normal-case tracking-normal text-zinc-300">one per line, the only numbers the video may use</span></div>
          <textarea rows="5" class="${input} resize-none font-mono" placeholder=${example('facts')}
            .value=${story.facts} @input=${(e: Event) => { story.facts = (e.target as HTMLTextAreaElement).value; draw(); }}></textarea>
          ${suggestion('facts')}
        </div>
      </div>
      <div class="space-y-1.5">
        <div class=${label}>The story · <span class="normal-case tracking-normal text-zinc-300">all optional. One person, one thing they wanted. Nothing is invented for a box you leave empty.</span></div>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          ${MATERIAL_PROMPTS.map((p) => html`
            <div class="space-y-1">
              <div class="text-xs text-zinc-400">${p.label}</div>
              <textarea rows="2" class="${input} resize-none" maxlength=${p.max} placeholder=${p.key === 'quote' ? p.lead : eg(p.lead, p.key)}
                .value=${story.material[p.key]} @input=${(e: Event) => (story.material[p.key] = (e.target as HTMLTextAreaElement).value)}></textarea>
              ${suggestion(p.key)}
            </div>`)}
        </div>
        <div class="flex flex-wrap items-center gap-3 pt-1">
          <button type="button" class="rounded-xl bg-black border border-zinc-800 hover:border-zinc-500 px-3 py-2 text-xs text-zinc-200 transition disabled:opacity-50" ?disabled=${story.checking} @click=${checkStory}>${story.checking ? 'Reading your story…' : story.questions.length ? 'Check again' : 'Check my story'}</button>
          <span class="text-[11px] text-zinc-500">Optional. The writer asks up to three questions where the story is too thin to make a scene from, instead of inventing details. Generate works without it.</span>
          ${story.checkNote ? html`<span class="text-xs ${/limit|Too many|failed|error/i.test(story.checkNote) ? 'text-amber-200' : 'text-emerald-300'}">${story.checkNote}</span>` : nothing}
        </div>
        ${story.questions.length ? html`
          <div class="grid grid-cols-1 ${story.questions.length === 1 ? 'md:grid-cols-1' : story.questions.length === 2 ? 'md:grid-cols-2' : 'md:grid-cols-3'} gap-3">
            ${story.questions.map((q) => html`
              <div class="space-y-1 rounded-xl border border-zinc-800 p-3">
                <div class="flex items-start justify-between gap-2">
                  <div class="text-xs text-zinc-200">${q.q}</div>
                  <button type="button" aria-label="Skip this question" class="text-zinc-600 hover:text-white text-sm leading-none" title="Skip: the writer leaves this out rather than guess" @click=${() => dropQuestion(q.q)}>×</button>
                </div>
                <textarea rows="2" class="${input} resize-none" maxlength="600" placeholder="Your answer, or skip it: the writer leaves it out rather than guess."
                  .value=${q.a} @input=${(e: Event) => (q.a = (e.target as HTMLTextAreaElement).value)}></textarea>
              </div>`)}
          </div>` : nothing}
      </div>
      <div class="flex flex-wrap items-end gap-4 sm:gap-6">
        <div class="w-full sm:w-auto space-y-1.5">
          <div class=${label}>Length</div>
          <div class="flex w-full sm:inline-flex sm:w-auto rounded-xl bg-black border border-zinc-800 p-1">
            ${[30, 45, 60].map((s) => html`<button type="button" class="flex-1 sm:flex-none px-3 py-2.5 sm:py-1.5 rounded-lg text-xs font-medium transition ${story.seconds === s ? 'bg-zinc-800 text-white' : 'text-zinc-400 hover:text-zinc-200'}" @click=${() => { story.seconds = s; draw(); }}>${s}s</button>`)}
          </div>
        </div>
        <div class="w-full sm:w-auto space-y-1.5">
          <div class=${label}>Colour grade</div>
          <div class="flex w-full sm:inline-flex sm:w-auto rounded-xl bg-black border border-zinc-800 p-1">
            ${([['warm', 'Warm', 'Golden, a little more colour: outdoor and daylight shots'], ['neutral', 'Neutral', 'Clean and true to the phone'], ['film', 'Film', 'Softer colour, more contrast: indoor and evening shots']] as const).map(([v, name, hint]) => html`<button type="button" title=${hint} class="flex-1 sm:flex-none px-3 py-2.5 sm:py-1.5 rounded-lg text-xs font-medium transition ${story.grade === v ? 'bg-zinc-800 text-white' : 'text-zinc-400 hover:text-zinc-200'}" @click=${() => { story.grade = v; draw(); }}>${name}</button>`)}
          </div>
        </div>
        ${pills('Tone', [['heartfelt', 'Heartfelt', 'Moving and sincere'], ['playful', 'Playful', 'Warm and fun, with a smile in the voice']] as const, story.tone, (v) => (story.tone = v))}
        ${pills('Who reads it', [['founder', 'Me', 'Written in your voice: "I"'], ['other', 'Someone else', 'For a sister, friend or colleague to read: "we" and "our founder"']] as const, story.narrator, (v) => (story.narrator = v))}
        <div class="w-full sm:w-auto space-y-1.5">
          <div class=${label}>Music · <span class="normal-case tracking-normal text-zinc-300">optional, ducks under your voice</span></div>
          <div class="flex items-center gap-2">
            <label class="rounded-xl bg-black border border-zinc-800 hover:border-zinc-500 px-3 py-2.5 sm:py-2 text-xs text-zinc-200 cursor-pointer transition">
              ${story.music ? (story.music.status === 'uploading' ? 'Uploading…' : story.music.status === 'error' ? 'Try another file' : 'Change track') : 'Choose MP3 / M4A / WAV'}
              <input type="file" class="sr-only" accept="audio/mpeg,audio/mp4,audio/x-m4a,audio/wav,.mp3,.m4a,.wav" @change=${(e: Event) => { const el = e.target as HTMLInputElement; if (el.files?.[0]) addMusic(el.files[0]); el.value = ''; }} />
            </label>
            ${story.music ? html`<span class="text-xs ${story.music.status === 'error' ? 'text-rose-400' : 'text-zinc-400'} truncate max-w-[16rem]">${story.music.status === 'error' ? story.music.error : story.music.name}</span>
              <button type="button" class="text-xs text-zinc-500 hover:text-white" @click=${() => { story.music = null; draw(); }}>Remove</button>` : nothing}
          </div>
        </div>
        ${story.music?.status === 'done' ? pills('Music volume', [['soft', 'Soft', 'Barely there under the voice'], ['medium', 'Medium', 'Clearly there, never fighting the voice'], ['loud', 'Loud', 'Upbeat: the music carries the mood']] as const, story.musicLevel, (v) => (story.musicLevel = v)) : nothing}
      </div>
      <label class="flex items-start gap-3 rounded-xl border ${story.consent ? 'border-emerald-500/40 bg-emerald-500/5' : 'border-amber-500/40 bg-amber-500/5'} p-3 cursor-pointer">
        <input type="checkbox" class="mt-0.5 w-4 h-4 accent-emerald-500" .checked=${story.consent} @change=${(e: Event) => { story.consent = (e.target as HTMLInputElement).checked; draw(); }} />
        <span class="text-sm text-zinc-200">I have permission to use these photos and videos of the people in them (a parent's permission for anyone under 18).</span>
      </label>
    </div>`;
}
