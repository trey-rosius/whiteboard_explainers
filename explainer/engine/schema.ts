/**
 * Explainer DSL — the ONLY thing an LLM writes.
 *
 * Design rules:
 *  - The LLM describes *what* is on the board and *when* it changes (via narration cues).
 *  - It never writes pixels, frames, easing, fonts or hex colours. The harness owns all of that.
 *  - Everything is strictly validated; unknown keys are rejected so typos surface as errors.
 */
import { TITLE_STYLES } from './title';
import { CAPTION_STYLES } from './captions';
import { THEME_IDS } from './theme-list';
import { z } from 'zod';

export const COLORS = ['ink', 'blue', 'cyan', 'green', 'yellow', 'orange', 'red', 'purple', 'pink', 'gray'] as const;
export type ColorName = (typeof COLORS)[number];

const Color = z.enum(COLORS);
const Id = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,39}$/, 'ids must be kebab-case (lowercase letters, digits, dashes), start with a letter');
/** Grid position of the element's centre: [x, y] in grid units (16:9 → x 0..12, y 0..6; 9:16 → x 0..6, y 0..10). */
const Pos = z.tuple([z.number(), z.number()]);
const Size = z.enum(['s', 'm', 'l']);

const placed = {
  id: Id,
  at: Pos,
  size: Size.optional(),
  color: Color.optional(),
  /** When shown, the element flies out of this element (clone / split / spawn effect). */
  emergeFrom: Id.optional(),
};

export const NodeEl = z.object({
  ...placed,
  type: z.literal('node'),
  icon: z.string().min(1),
  label: z.string().min(1),
  sub: z.string().optional(),
}).strict();

export const DbEl = z.object({
  ...placed,
  type: z.literal('db'),
  label: z.string().min(1),
  sub: z.string().optional(),
  icon: z.string().optional(),
}).strict();

export const ServerEl = z.object({
  ...placed,
  type: z.literal('server'),
  label: z.string().min(1),
  sub: z.string().optional(),
  stack: z.number().int().min(1).max(3).optional(),
}).strict();

export const ClientEl = z.object({
  ...placed,
  type: z.literal('client'),
  variant: z.enum(['user', 'laptop', 'phone', 'browser']).default('laptop'),
  label: z.string().min(1),
  sub: z.string().optional(),
}).strict();

export const QueueEl = z.object({
  ...placed,
  type: z.literal('queue'),
  label: z.string().min(1),
  items: z.array(z.string()).max(8).default([]),
  slots: z.number().int().min(3).max(8).default(5),
}).strict();

export const TableEl = z.object({
  ...placed,
  type: z.literal('table'),
  title: z.string().min(1),
  columns: z.array(z.string()).min(1).max(5),
  rows: z.array(z.array(z.string())).max(7),
}).strict();

export const CodeEl = z.object({
  ...placed,
  type: z.literal('code'),
  title: z.string().optional(),
  lines: z.array(z.string()).min(1).max(12),
}).strict();

export const ListEl = z.object({
  ...placed,
  type: z.literal('list'),
  title: z.string().optional(),
  items: z.array(z.string()).min(1).max(6),
  ordered: z.boolean().optional(),
  /** If true, items appear one by one with `reveal` steps instead of all at once on `show`. */
  stepwise: z.boolean().optional(),
}).strict();

/** A chat conversation, the way it looks in a messaging app. Use it for real or realistic exchanges with a chatbot or agent. */
export const ChatEl = z.object({
  ...placed,
  type: z.literal('chat'),
  /** Who the bot is, shown in the header ("Car Dealer Assistant"). */
  title: z.string().optional(),
  messages: z.array(z.object({ from: z.enum(['user', 'bot']), text: z.string() }).strict()).min(1).max(6),
  /** If true, messages appear one by one with `reveal` steps instead of all at once on `show`. */
  stepwise: z.boolean().optional(),
}).strict();

export const TextEl = z.object({
  ...placed,
  type: z.literal('text'),
  text: z.string().min(1),
  /** `stamp`: one huge tilted word that lands with a thud, once, at the turning point. It may sit over the diagram. */
  style: z.enum(['headline', 'statement', 'label', 'stamp']).default('statement'),
}).strict();

/** A small solid pill: the thing the story follows. `move` it from stage to stage, `set` its text as it changes. */
export const ChipEl = z.object({
  ...placed,
  type: z.literal('chip'),
  text: z.string().min(1),
}).strict();

export const NoteEl = z.object({
  ...placed,
  type: z.literal('note'),
  text: z.string().min(1),
}).strict();

export const BarsEl = z.object({
  ...placed,
  type: z.literal('bars'),
  title: z.string().optional(),
  unit: z.string().optional(),
  bars: z.array(z.object({ label: z.string(), value: z.number().min(0) }).strict()).min(1).max(6),
  max: z.number().positive().optional(),
}).strict();

/** A circle (hash ring, token ring, round-robin…). Put `marker`s on it; centre shows label/sub. */
export const RingEl = z.object({
  ...placed,
  type: z.literal('ring'),
  label: z.string().optional(),
  sub: z.string().optional(),
}).strict();

/** A point on a ring at `angle` degrees (0 = top, clockwise). kind: server (box), key (dot), vnode (dashed box). */
export const MarkerEl = z.object({
  id: Id,
  type: z.literal('marker'),
  ring: Id,
  angle: z.number().min(0).max(360),
  kind: z.enum(['server', 'key', 'vnode']).default('server'),
  label: z.string().optional(),
  color: Color.optional(),
  emergeFrom: Id.optional(),
}).strict();

export const GroupEl = z.object({
  id: Id,
  type: z.literal('group'),
  label: z.string().min(1),
  contains: z.array(Id).min(1),
  color: Color.optional(),
}).strict();

export const ArrowEl = z.object({
  id: Id,
  type: z.literal('arrow'),
  from: Id,
  to: Id,
  label: z.string().optional(),
  style: z.enum(['solid', 'dashed']).default('solid'),
  both: z.boolean().optional(),
  /** Curvature: -1..1 (0 = straight). Use to route around elements or separate parallel arrows. */
  bend: z.number().min(-1).max(1).optional(),
  color: Color.optional(),
}).strict();

export const Element = z.discriminatedUnion('type', [
  NodeEl, DbEl, ServerEl, ClientEl, QueueEl, TableEl, CodeEl, ListEl, ChatEl, TextEl, ChipEl, NoteEl, BarsEl, RingEl, MarkerEl, GroupEl, ArrowEl,
]);
export type Element = z.infer<typeof Element>;
export type PlacedElement = Exclude<Element, { type: 'group' } | { type: 'arrow' }>;

/**
 * When a step fires:
 *  - "cueName"        → the moment the narrator says the word right after {cueName}
 *  - "cueName+0.6"    → 0.6 s after that cue (negative allowed)
 *  - "start" | "end"  → scene start / just before scene end
 *  - number           → seconds from the start of narration
 */
const At = z.union([z.string().min(1), z.number().min(0)]);

const step = { at: At };
const Targets = z.array(Id).min(1);

export const Step = z.discriminatedUnion('do', [
  z.object({ ...step, do: z.literal('show'), targets: Targets, stagger: z.number().min(0).max(1.5).optional() }).strict(),
  z.object({ ...step, do: z.literal('hide'), targets: Targets }).strict(),
  z.object({
    ...step,
    do: z.literal('flow'),
    /** Arrow ids in travel order (multi-hop allowed). */
    path: z.array(Id).min(1).max(6),
    label: z.string().optional(),
    color: Color.optional(),
    count: z.number().int().min(1).max(5).default(1),
    reverse: z.boolean().optional(),
    speed: z.enum(['slow', 'normal', 'fast']).default('normal'),
  }).strict(),
  z.object({
    ...step,
    do: z.literal('highlight'),
    target: Id,
    color: Color.optional(),
    /** Table: 0-based data row. Code: 0-based line. List: 0-based item. Bars: 0-based bar. */
    row: z.number().int().min(0).optional(),
    /** Seconds; omit to keep highlighted until `unhighlight` or scene end. */
    for: z.number().positive().optional(),
  }).strict(),
  z.object({ ...step, do: z.literal('unhighlight'), target: Id }).strict(),
  z.object({ ...step, do: z.literal('pulse'), target: Id }).strict(),
  z.object({ ...step, do: z.literal('shake'), target: Id, for: z.number().positive().max(6).optional() }).strict(),
  z.object({ ...step, do: z.literal('mark'), target: Id, kind: z.enum(['check', 'cross', 'warn']) }).strict(),
  z.object({ ...step, do: z.literal('unmark'), target: Id }).strict(),
  /** Crosses the element out with a red pen stroke: this rule, formula or idea just stopped working. */
  z.object({ ...step, do: z.literal('strike'), target: Id }).strict(),
  z.object({ ...step, do: z.literal('unstrike'), target: Id }).strict(),
  z.object({ ...step, do: z.literal('dim'), targets: Targets }).strict(),
  z.object({ ...step, do: z.literal('undim'), targets: Targets }).strict(),
  z.object({ ...step, do: z.literal('focus'), targets: Targets, zoom: z.number().min(1.1).max(2.2).optional() }).strict(),
  z.object({ ...step, do: z.literal('unfocus') }).strict(),
  z.object({ ...step, do: z.literal('move'), target: Id, to: Pos }).strict(),
  z.object({
    ...step,
    do: z.literal('set'),
    target: Id,
    label: z.string().optional(),
    sub: z.string().optional(),
    text: z.string().optional(),
    items: z.array(z.string()).optional(),
    rows: z.array(z.array(z.string())).optional(),
    values: z.array(z.number().min(0)).optional(),
  }).strict(),
  z.object({ ...step, do: z.literal('reveal'), target: Id, count: z.number().int().min(1).max(6).default(1) }).strict(),
  z.object({
    ...step,
    do: z.literal('travel'),
    /** A marker (usually a key) whose packet walks CLOCKWISE along its ring to `to`. */
    target: Id,
    to: Id,
    label: z.string().optional(),
    color: Color.optional(),
    speed: z.enum(['slow', 'normal', 'fast']).default('normal'),
  }).strict(),
  z.object({
    ...step,
    do: z.literal('span'),
    /** Ring id; lights up the clockwise arc from marker `from` to marker `to`. */
    target: Id,
    from: Id,
    to: Id,
    color: Color.optional(),
    for: z.number().positive().optional(),
  }).strict(),
  z.object({ ...step, do: z.literal('unspan'), target: Id }).strict(),
]);
export type Step = z.infer<typeof Step>;

export const TitleScene = z.object({
  id: Id,
  kind: z.literal('title'),
  kicker: z.string().optional(),
  title: z.string().min(1),
  subtitle: z.string().optional(),
  /** Title-screen design; picked automatically when left out. */
  titleStyle: z.enum(TITLE_STYLES).optional(),
  /** Topic icon, drawn large by the `hero` design. */
  icon: z.string().optional(),
  narration: z.string().optional(),
}).strict();

export const BoardScene = z.object({
  id: Id,
  kind: z.literal('board'),
  heading: z.string().optional(),
  narration: z.string().min(1),
  /** Keep everything still visible at the end of the previous board scene (same positions, no transition). */
  continue: z.boolean().optional(),
  elements: z.array(Element).default([]),
  steps: z.array(Step).min(1),
}).strict();

// ─── Story mode: real photos and clips, with counters for the owner's own numbers ───

/** A normalised point in the picture: [x, y] from 0..1, left-to-right and top-to-bottom. */
const Focus = z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]);

/**
 * One of the owner's photos or clips, uploaded through the studio and described by the pipeline's analysis step.
 * The writer only refers to assets by id; keys, sizes and the focal point are set by the pipeline.
 */
export const Asset = z.object({
  id: Id,
  /** S3 key of the file the renderer plays: the re-encoded photo, or the 1080p proxy of a clip. */
  key: z.string().min(1),
  type: z.enum(['image', 'video']),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  /** Clips only: seconds. */
  duration: z.number().positive().optional(),
  /** Clips only: S3 key of a still frame, shown while the clip loads and after it ends. */
  poster: z.string().optional(),
  /** What the picture shows, from the analysis step: who, how many, where, mood. */
  description: z.string().optional(),
  /** Where the eye should land (faces first), from the analysis step. */
  focus: Focus.optional(),
  /** Set by the pipeline just before rendering: a signed URL for `key`. */
  src: z.string().optional(),
  posterSrc: z.string().optional(),
}).strict();
export type Asset = z.infer<typeof Asset>;

/** One photo or clip on screen for the length of its narration, with a slow camera move toward the focal point. */
export const MediaScene = z.object({
  id: Id,
  kind: z.literal('media'),
  /** Asset id from the top-level `assets` list. */
  asset: Id,
  move: z.enum(['push-in', 'pull-out', 'pan-left', 'pan-right', 'hold']).default('push-in'),
  /** Overrides the asset's analysed focal point. */
  focus: Focus.optional(),
  /** `cover` fills the frame (crops toward the focal point); `fill` shows the whole picture over a blurred copy of itself. Left out: cover, unless the picture's shape is far from the frame's. */
  fit: z.enum(['cover', 'fill']).optional(),
  /** A short line in big type over the picture: the hook, a name, a place. At most 40 characters. */
  overlay: z.string().max(40).optional(),
  /** Lower-third caption: who or where this is. At most 60 characters. */
  caption: z.string().max(60).optional(),
  /** Clips only: seconds into the clip to start from. */
  trimIn: z.number().min(0).optional(),
  narration: z.string().min(1),
}).strict();

/**
 * Up to three counters that roll up to the owner's real numbers, each on its own cue. Every value must appear in the
 * top-level `facts` list, so no number is invented.
 */
export const NumbersScene = z.object({
  id: Id,
  kind: z.literal('numbers'),
  heading: z.string().optional(),
  /** Shown behind the counters when set, dimmed; otherwise the theme background. */
  asset: Id.optional(),
  items: z.array(z.object({
    value: z.number().min(0),
    /** Printed before the number ("$") or after it ("%", "+"). */
    prefix: z.string().max(3).optional(),
    suffix: z.string().max(6).optional(),
    label: z.string().min(1).max(28),
    /** Cue in the narration on which this counter starts rolling. */
    at: z.string().min(1),
  }).strict()).min(1).max(3),
  narration: z.string().min(1),
}).strict();

// ─── Proof style: the narrator on camera, and screenshots of the real sources with the quoted line highlighted ───

/** Normalised [x, y, w, h] in a screenshot, 0..1. */
const Box = z.tuple([z.number(), z.number(), z.number(), z.number()]);

/**
 * A page the video quotes. The writer gives its address, the tag shown on the card and the sentences it quotes;
 * the pipeline photographs each sentence where it sits on the page (`shots`).
 */
export const SourceDoc = z.object({
  id: Id,
  /** The page; optional for a screenshot the creator uploaded. */
  url: z.string().url().optional(),
  /** The tag pinned to the card: who published it ("Anthropic", "Microsoft", "Bank of Ghana"). */
  label: z.string().min(1).max(24),
  /** Set by the pipeline: the page's headline and site, for the card's caption and the typeset fallback. */
  title: z.string().optional(),
  site: z.string().optional(),
  /** Set by the pipeline: one screenshot per quoted sentence (none when the page couldn't be photographed). */
  shots: z.array(z.object({
    quote: z.string().optional(),
    key: z.string(),
    src: z.string().optional(),
    width: z.number().positive(),
    height: z.number().positive(),
    boxes: z.array(Box).default([]),
    /** A screenshot the creator uploaded (already cropped): shown whole, with no highlighter. */
    whole: z.boolean().optional(),
  }).strict()).default([]),
}).strict();
export type SourceDoc = z.infer<typeof SourceDoc>;

/** One to three source cards that slide in on the grid paper; each can sweep a highlighter over the sentence it quotes. */
export const SourceScene = z.object({
  id: Id,
  kind: z.literal('source'),
  cards: z.array(z.object({
    /** Id from the top-level `sources` list. */
    source: Id,
    /** The exact sentence from the page, copied character for character; it is what gets highlighted. Leave out to show the top of the page. */
    quote: z.string().max(400).optional(),
    /** Cue on which the card slides in. Left out: the first card at the start, later ones spread over the narration. */
    at: z.string().optional(),
    /** Cue on which the highlighter sweeps the quote. Left out: just after the card lands. */
    highlight: z.string().optional(),
  }).strict()).min(1).max(3),
  narration: z.string().min(1),
}).strict();

/** The narrator full screen, talking to camera. Without a recorded face, the overlay line on the theme instead. */
export const TalkScene = z.object({
  id: Id,
  kind: z.literal('talk'),
  /** A short hook in big type at the top ("The exponential time hypothesis is false"). At most 60 characters. */
  overlay: z.string().max(60).optional(),
  narration: z.string().min(1),
}).strict();

export const Scene = z.discriminatedUnion('kind', [TitleScene, BoardScene, MediaScene, NumbersScene, SourceScene, TalkScene]);
export type Scene = z.infer<typeof Scene>;
export type BoardScene = z.infer<typeof BoardScene>;
export type TitleScene = z.infer<typeof TitleScene>;
export type MediaScene = z.infer<typeof MediaScene>;
export type NumbersScene = z.infer<typeof NumbersScene>;
export type SourceScene = z.infer<typeof SourceScene>;
export type TalkScene = z.infer<typeof TalkScene>;

/** What a scene is called in the recording page and progress messages. */
export function sceneName(sc: { kind: string; id: string; title?: string; heading?: string; caption?: string }): string {
  if (sc.kind === 'title') return sc.title ?? sc.id;
  return sc.heading ?? sc.caption ?? sc.id;
}

export const GRADES = ['warm', 'neutral', 'film'] as const;
export type Grade = (typeof GRADES)[number];

export const VideoSpec = z.object({
  id: Id,
  title: z.string().min(1),
  format: z.enum(['16:9', '9:16']).default('16:9'),
  theme: z.enum(THEME_IDS).default('chalkboard'),
  /** Leave out: the harness varies the caption design between videos. */
  captions: z.enum(CAPTION_STYLES).optional(),
  brand: z.string().max(24).optional(),
  /** Set by the pipeline, not the writer: corner logo and closing card. */
  brandKit: z.object({ logo: z.string(), mark: z.string(), url: z.string(), line: z.string().optional() }).strict().optional(),
  voice: z
    .object({
      provider: z.enum(['elevenlabs', 'none']).default('elevenlabs'),
      voiceId: z.string().optional(),
      model: z.string().optional(),
      stability: z.number().min(0).max(1).optional(),
      /** How closely to match the source voice. Set high for clones so they keep the speaker's accent. */
      similarity: z.number().min(0).max(1).optional(),
      style: z.number().min(0).max(1).optional(),
      speed: z.number().min(0.7).max(1.2).optional(),
    })
    .strict()
    .default({ provider: 'elevenlabs' }),
  /** Spoken replacements, e.g. { "PostgreSQL": "post-gress Q L", "K8s": "Kubernetes" }. Captions still show the key. */
  pronounce: z.record(z.string()).default({}),
  music: z.object({ src: z.string(), volume: z.number().min(0).max(1).default(0.12) }).strict().optional(),
  /** Optional atmospheric background plate (Nano Banana 3 image or muted Omni/Veo clip) rendered behind boards and titles. */
  backdrop: z.object({
    src: z.string().min(1),
    type: z.enum(['image', 'video']).optional(),
    opacity: z.number().min(0.05).max(0.8).default(0.28),
    blur: z.number().min(0).max(24).default(6),
  }).strict().optional(),
  /** Set by the pipeline, not the writer: the narrator records their face, shown in a circle in the bottom-right corner, so the board keeps that corner clear. */
  presenter: z.boolean().optional(),
  /** Requested length; the validator rejects videos more than 20% off (warns beyond 10%). */
  targetSeconds: z.number().positive().optional(),
  /** Story mode: the owner's photos and clips (set by the pipeline; the writer refers to them by id). */
  assets: z.array(Asset).max(30).default([]),
  /** Story mode: the owner's own numbers, one per line ("80 students attended"). Every counter must come from here. */
  facts: z.array(z.string()).max(30).default([]),
  /** Story mode: the colour grade that unifies phone photos shot in different light. */
  grade: z.enum(GRADES).optional(),
  /** Proof style: the pages the video quotes (the pipeline adds the screenshots). */
  sources: z.array(SourceDoc).max(8).default([]),
  scenes: z.array(Scene).min(1),
}).strict();
export type VideoSpec = z.infer<typeof VideoSpec>;
export type VideoSpecInput = z.input<typeof VideoSpec>;
