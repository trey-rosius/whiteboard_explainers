/**
 * Narration parsing: cue markers, pronunciation substitution, and word-timing alignment.
 *
 *   "Every request {req} lands on one database {db}."
 *   → tokens: Every request lands on one database.   cues: req→2 ("lands"), db→5 ("database.")
 */

export interface Token {
  display: string;
  spoken: string;
  /** Char range of `spoken` inside the full spoken text. */
  s0: number;
  s1: number;
}

export interface ParsedNarration {
  tokens: Token[];
  /** cue name → index of the token it precedes (tokens.length = end of narration). */
  cues: Record<string, number>;
  /** Cues written at the END of a phrase ("becomes a number {ids}." or last in the narration), not before its words. */
  cuesEndingPhrase: string[];
  duplicateCues: string[];
  displayText: string;
  spokenText: string;
}

export interface WordTime { start: number; end: number }

const CUE_RE = /\{([a-z][a-z0-9-]*)\}/g;

export function parseNarration(text: string, pronounce: Record<string, string> = {}): ParsedNarration {
  const tokens: Token[] = [];
  const cues: Record<string, number> = {};
  const duplicateCues: string[] = [];
  const lowerMap = new Map(Object.entries(pronounce).map(([k, v]) => [k.toLowerCase(), v]));

  let last = 0;
  let m: RegExpExecArray | null;
  const pieces: Array<{ text?: string; cue?: string }> = [];
  const cuesEndingPhrase: string[] = [];
  CUE_RE.lastIndex = 0;
  while ((m = CUE_RE.exec(text))) {
    pieces.push({ text: text.slice(last, m.index) });
    pieces.push({ cue: m[1] });
    last = m.index + m[0].length;
    // "number {ids}." or a cue with nothing after it closes the phrase; "go. {arch} Tickets" opens the next one.
    const after = text.slice(last).replace(/\{[a-z][a-z0-9-]*\}/g, '');
    if (/^[.,;:!?)\]"'’”…—–]/u.test(after) || !/[\p{L}\p{N}]/u.test(after)) cuesEndingPhrase.push(m[1]);
  }
  pieces.push({ text: text.slice(last) });

  let spoken = '';
  for (const p of pieces) {
    if (p.cue) {
      if (p.cue in cues) duplicateCues.push(p.cue);
      cues[p.cue] = tokens.length;
      continue;
    }
    for (const word of (p.text ?? '').split(/\s+/).filter(Boolean)) {
      // Punctuation split off by a cue ("machine {cue}.") belongs to the previous word: never speak or show it alone.
      if (!/[\p{L}\p{N}]/u.test(word) && tokens.length && /^[.,;:!?)\]"'’”…]+$/u.test(word)) {
        const prev = tokens[tokens.length - 1];
        prev.display += word; prev.spoken += word; spoken += word; prev.s1 = spoken.length;
        continue;
      }
      const lead = word.match(/^[^\p{L}\p{N}]*/u)![0];
      const trail = word.match(/[^\p{L}\p{N}]*$/u)![0];
      const core = word.slice(lead.length, word.length - trail.length);
      const rep = pronounce[core] ?? lowerMap.get(core.toLowerCase());
      const spokenWord = rep !== undefined && core ? `${lead}${rep}${trail}` : word;
      if (spoken) spoken += ' ';
      const s0 = spoken.length;
      spoken += spokenWord;
      tokens.push({ display: word, spoken: spokenWord, s0, s1: spoken.length });
    }
  }
  return {
    tokens,
    cues,
    cuesEndingPhrase,
    duplicateCues,
    displayText: tokens.map((t) => t.display).join(' '),
    spokenText: spoken,
  };
}

/**
 * Estimator pace relative to eleven_multilingual_v2 at speed 1.0 (measured ~200 wpm).
 * Calibrated: v2 @ 0.9 → 0.81 (≈160 wpm), v3 @ 1.0 → 0.84 (≈166 wpm). Re-check with test/calibrate.ts.
 */
export function estimatePace(voice?: { model?: string; speed?: number }): number {
  const s = voice?.speed ?? 1;
  return (voice?.model ?? 'eleven_v3') === 'eleven_v3' ? 0.84 * s : s * s;
}
/** @deprecated kept for callers that pass a raw pace; equals v3 at speed 1. */
export const DEFAULT_VOICE_SPEED = 0.84;
/** Calibrated against real ElevenLabs timings (eleven_multilingual_v2, speed 1.0: estimate/real = 1.32). */
const CAL = 0.76;

/** Narration pace when no audio exists yet, with punctuation pauses. */
export function estimateWordTimes(tokens: Token[], speed = DEFAULT_VOICE_SPEED): { words: WordTime[]; duration: number } {
  const words: WordTime[] = [];
  let t = 0;
  for (const tok of tokens) {
    const letters = tok.spoken.replace(/[^\p{L}\p{N}]/gu, '').length;
    const d = ((0.11 + letters * 0.052) * CAL) / speed;
    words.push({ start: t, end: t + d });
    t += d + (0.04 * CAL) / speed;
    if (/[.!?]$/.test(tok.spoken)) t += (0.38 * CAL) / speed;
    else if (/[,;:—–-]$/.test(tok.spoken)) t += (0.18 * CAL) / speed;
  }
  return { words, duration: Math.max(t, 0.5) };
}

/** Exact alignment from per-character timings of the spoken text (ElevenLabs). */
export function alignFromChars(tokens: Token[], starts: number[], ends: number[]): WordTime[] {
  return tokens.map((tok) => {
    let i0 = tok.s0;
    let i1 = tok.s1 - 1;
    while (i0 < i1 && starts[i0] === undefined) i0++;
    while (i1 > i0 && ends[i1] === undefined) i1--;
    const start = starts[i0] ?? 0;
    return { start, end: Math.max(start + 0.05, ends[i1] ?? start + 0.2) };
  });
}

/**
 * Generic alignment when a provider returns its own word list (which may differ in
 * tokenisation): map by relative character position across the full text.
 */
export function alignProportional(tokens: Token[], provider: Array<{ word: string; start: number; end: number }>): WordTime[] {
  if (!provider.length) return estimateWordTimes(tokens).words;
  if (provider.length === tokens.length) return provider.map((w) => ({ start: w.start, end: w.end }));
  const pLens = provider.map((w) => Math.max(1, w.word.length));
  const pTotal = pLens.reduce((a, b) => a + b + 1, 0);
  const pPos: number[] = [];
  let acc = 0;
  for (const l of pLens) { pPos.push(acc / pTotal); acc += l + 1; }
  const spokenLen = tokens.length ? tokens[tokens.length - 1].s1 : 1;
  const at = (ratio: number) => {
    let i = 0;
    while (i + 1 < pPos.length && pPos[i + 1] <= ratio) i++;
    const w = provider[i];
    const next = pPos[i + 1] ?? 1;
    const frac = Math.min(1, Math.max(0, (ratio - pPos[i]) / Math.max(1e-6, next - pPos[i])));
    return w.start + (w.end - w.start) * frac;
  };
  return tokens.map((tok) => {
    const start = at(tok.s0 / spokenLen);
    const end = Math.max(start + 0.05, at(tok.s1 / spokenLen));
    return { start, end };
  });
}

// ─── Human narration: align a transcript of the recording to the script ───────────────────

export interface TranscriptWord { text: string; start: number; end: number }
export interface TranscriptAlignment {
  words: WordTime[];
  /** Share of script words found in the recording (1 = read exactly as written). */
  coverage: number;
  /** Script words that were not heard (timed by interpolation). */
  missing: string[];
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

const UNITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
/** "forty-five" → 45, "45" / "45," → 45, so a number read aloud matches a transcriber's digits. */
function numberValue(raw: string): number | null {
  const w = raw.toLowerCase().replace(/[^a-z0-9.-]/g, '').replace(/[.]+$/, '');
  if (/^\d+(\.\d+)?$/.test(raw.replace(/[,]/g, '').replace(/[^\d.]/g, '')) && /^\$?[\d,]+(\.\d+)?%?[.,;:!?]*$/.test(raw)) return Number(raw.replace(/[^\d.]/g, '').replace(/[.]+$/, ''));
  const parts = w.split('-');
  if (parts.length === 1) { const u = UNITS.indexOf(w); if (u >= 0) return u; const t = TENS.indexOf(w); return t >= 2 ? t * 10 : null; }
  if (parts.length === 2) { const t = TENS.indexOf(parts[0]), u = UNITS.indexOf(parts[1]); return t >= 2 && u >= 1 && u <= 9 ? t * 10 + u : null; }
  return null;
}

function similar(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a))) return 0.7;
  // Levenshtein ratio, cheap enough for words
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return 1 - prev[b.length] / Math.max(a.length, b.length);
}

/**
 * Global sequence alignment (script tokens ↔ transcript words), tolerant of ad-libs, skipped words and differences
 * such as "ten thousand" ↔ "10,000". Unmatched script words are interpolated between their matched neighbours,
 * proportionally to length, so every token still gets a monotonic time and cues keep working.
 */
function matchTranscript(tokens: Token[], transcript: TranscriptWord[]) {
  const script = tokens.map((t) => norm(t.spoken));
  // A pronunciation ("2017" said as "twenty seventeen") changes the spoken form, but a transcriber writes digits and
  // acronyms as written, so a heard word may match either form.
  const written = tokens.map((t) => norm(t.display));
  const values = tokens.map((t) => numberValue(t.spoken) ?? numberValue(t.display));
  const heard = transcript.map((w) => ({ ...w, n: norm(w.text), v: numberValue(w.text) })).filter((w) => w.n);
  const heardValue = new Map(heard.map((w) => [w.n, w.v]));
  const like = (i: number, h: string) => {
    const v = values[i];
    if (v !== null && v === heardValue.get(h)) return 1;
    return Math.max(similar(script[i], h), written[i] !== script[i] ? similar(written[i], h) : 0);
  };
  const n = script.length;
  const m = heard.length;
  const GAP = -0.4;
  const score = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  const move = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1)); // 1 diag, 2 skip script word, 3 skip heard word
  for (let i = 1; i <= n; i++) { score[i][0] = i * GAP; move[i][0] = 2; }
  for (let j = 1; j <= m; j++) { score[0][j] = j * GAP; move[0][j] = 3; }
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const sim = like(i - 1, heard[j - 1].n);
      const diag = score[i - 1][j - 1] + (sim >= 0.65 ? 1 + sim : -1);
      const up = score[i - 1][j] + GAP;
      const left = score[i][j - 1] + GAP;
      // The tolerance matters: equal paths differ by float rounding, and a tie must resolve to the match.
      if (diag >= up - 1e-9 && diag >= left - 1e-9) { score[i][j] = diag; move[i][j] = 1; } else if (up >= left) { score[i][j] = up; move[i][j] = 2; } else { score[i][j] = left; move[i][j] = 3; }
    }
  }
  // Walking back from the end and preferring matches means a sentence read twice resolves to its LAST reading.
  const match = new Array<number>(n).fill(-1);
  for (let i = n, j = m; i > 0 || j > 0;) {
    const mv = move[i][j];
    if (mv === 1) { if (like(i - 1, heard[j - 1].n) >= 0.65) match[i - 1] = j - 1; i--; j--; } else if (mv === 2) i--; else j--;
  }
  return { script, heard, match, like };
}

export function alignTranscript(tokens: Token[], transcript: TranscriptWord[], durationSec: number): TranscriptAlignment {
  const { script, heard, match } = matchTranscript(tokens, transcript);
  const n = script.length;

  const words: WordTime[] = new Array(n);
  for (let i = 0; i < n; i++) if (match[i] >= 0) words[i] = { start: heard[match[i]].start, end: Math.max(heard[match[i]].start + 0.03, heard[match[i]].end) };
  const lens = script.map((s) => Math.max(1, s.length));
  for (let i = 0; i < n;) {
    if (words[i]) { i++; continue; }
    let e = i;
    while (e < n && !words[e]) e++;
    const from = i > 0 ? words[i - 1].end : 0;
    const to = e < n ? words[e].start : Math.max(from, durationSec);
    const total = lens.slice(i, e).reduce((a, b) => a + b, 0);
    let t = from;
    for (let k = i; k < e; k++) {
      const d = ((to - from) * lens[k]) / total;
      words[k] = { start: t, end: Math.max(t + 0.01, t + d) };
      t += d;
    }
    i = e;
  }
  for (let i = 1; i < n; i++) if (words[i].start < words[i - 1].start) words[i] = { start: words[i - 1].start, end: Math.max(words[i - 1].start + 0.01, words[i].end) };
  // Tokens with no letters or digits (a lone "." or "—") are never spoken, so they can't count as missed.
  const speakable = script.map((w, i) => (w ? i : -1)).filter((i) => i >= 0);
  const matched = speakable.filter((i) => match[i] >= 0).length;
  return { words, coverage: speakable.length ? matched / speakable.length : 1, missing: speakable.filter((i) => match[i] < 0).map((i) => tokens[i].display).slice(0, 20) };
}

// ─── Human narration: cut mistakes the speaker corrected by re-reading ────────────────────

export interface RestartCut { from: number; to: number; said: string }
export interface RestartEdit {
  cuts: RestartCut[];
  /** The transcript with cut words removed and later words moved earlier, matching the edited audio. */
  transcript: TranscriptWord[];
  durationSec: number;
}

/**
 * Finds false starts: words heard but not needed by the script, which the speaker then re-reads. Anything extra that is
 * NOT re-read (an ad-lib, "um", a number transcribed as digits) stays, because cutting it would damage a good reading.
 */
/** Short words every sentence shares; on their own they say nothing about whether a sentence was read twice. */
const FUNCTION_WORDS = new Set(['the', 'a', 'an', 'to', 'of', 'and', 'or', 'in', 'on', 'at', 'for', 'is', 'are', 'was', 'were', 'has', 'have', 'had', 'it', 'its', 'that', 'this', 'which', 'who', 'where', 'when', 'what', 'with', 'by', 'as', 'be', 'so', 'but', 'from', 'we', 'you', 'they', 'he', 'she', 'i', 'um', 'uh']);

/**
 * The script's last words when the recording stops before them (the take was cut off, not misread): a retake is needed,
 * because the video would end the scene mid-sentence. Returns the missing ending, or null when the take reaches it.
 */
export function missingEnding(tokens: Token[], transcript: TranscriptWord[], minWords = 4): string | null {
  const { match } = matchTranscript(tokens, transcript);
  let k = tokens.length;
  while (k > 0 && match[k - 1] < 0) k--;
  const tail = tokens.slice(k);
  return tail.filter((t) => norm(t.spoken)).length >= minWords ? tail.map((t) => t.display).join(' ') : null;
}

/**
 * Stumbles the transcriber never wrote down: "The re… withdrawal" can come back as just "The" (stretched over the
 * stumble) and then "withdrawal", so no extra word exists to cut. The audio shows it: inside a sentence, a pause where
 * speech rises again after the last heard word's syllable has died down, and stays loud past that word's end. A word
 * that simply fades out (a transcriber cutting its ending short) never rises again, so it is left alone.
 * Returns cuts from the dip before the stumble to just before the next heard word.
 */
export function findUnheardStumbles(
  tokens: Token[], heard: TranscriptWord[], scriptAt: Map<number, number>, audio: { samples: Int16Array; rate: number }, skip: Set<number>,
): RestartCut[] {
  const { samples, rate } = audio;
  const STEP = 0.02;
  const frame = Math.max(1, Math.round(rate * STEP));
  const frames = Math.floor(samples.length / frame);
  const level = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    let e = 0;
    for (let i = f * frame; i < (f + 1) * frame; i++) e += samples[i] * samples[i];
    level[f] = Math.sqrt(e / frame);
  }
  const at = (t: number) => Math.max(0, Math.min(frames - 1, Math.floor(t / STEP)));
  // Typical loudness of speech in this take, from frames inside heard words.
  const inWords: number[] = [];
  for (const w of heard) for (let f = at(w.start); f <= at(w.end) && f < frames; f++) inWords.push(level[f]);
  if (inWords.length < 10) return [];
  inWords.sort((a, b) => a - b);
  const speech = inWords[Math.floor(inWords.length / 2)];
  const loud = speech * 0.3, quiet = speech * 0.12;

  const cuts: RestartCut[] = [];
  for (let j = 0; j + 1 < heard.length; j++) {
    if (skip.has(j) || skip.has(j + 1)) continue;
    const a = heard[j], b = heard[j + 1];
    const token = tokens[scriptAt.get(j) ?? -1];
    // Between sentences a pause (and a breath) is normal; only a pause inside a sentence is suspect.
    if (!token || /[.!?:;]["'”)]*$/.test(token.spoken)) continue;
    if (b.start - a.end < 0.3) continue;
    // Where the next word really begins (transcribed starts can be late): walk back through its sound, across the short
    // dips inside a word ("Post·gres"), until a real silence. A stumble is always followed by such a silence.
    let onset = at(b.start), still = 0;
    for (let f = onset - 1; f > at(a.end) && still < 8; f--) {
      if (level[f] > quiet) { onset = f; still = 0; } else still++;
    }
    // Loud speech after the heard word ended and before the next one began.
    let voiced = 0, peak = 0, peakAt = -1;
    for (let f = at(a.end) + 1; f < onset; f++) {
      if (level[f] > loud) voiced++;
      if (level[f] > peak) { peak = level[f]; peakAt = f; }
    }
    if (voiced * STEP < 0.12 || peakAt < 0) continue;
    // It must rise again: a clear dip between the heard word's start and the stumble's loudest point.
    let dip = Infinity, dipAt = -1;
    for (let f = at(a.start + 0.06); f < peakAt; f++) if (level[f] < dip) { dip = level[f]; dipAt = f; }
    if (dipAt < 0 || dip > peak * 0.4) continue;
    const from = Math.max(a.start + 0.06, dipAt * STEP);
    const to = Math.max(from, onset * STEP - 0.08);
    if (to - from >= 0.15) cuts.push({ from, to, said: `(unclear) between "${a.text}" and "${b.text}"` });
  }
  return cuts;
}

export function findRestarts(tokens: Token[], transcript: TranscriptWord[], durationSec: number, audio?: { samples: Int16Array; rate: number }): RestartEdit {
  const scriptNorm = tokens.map((t) => norm(t.spoken));
  const rawHeard = transcript.map((w) => ({ ...w, n: norm(w.text) })).filter((w) => w.n);
  // Two heard words are "the same word said again" only on a close match: short words must be identical ("2nd" is not
  // "and", though one letter apart), longer ones nearly so, a cut-off word may be the start of the full one
  // ("develop" → "development"), and numbers match by value.
  const same = (a: string | undefined, b: string | undefined) => {
    if (!a || !b) return false;
    if (a === b) return true;
    const va = numberValue(a), vb = numberValue(b);
    if (va !== null && va === vb) return true;
    if (Math.min(a.length, b.length) >= 4 && (b.startsWith(a) || a.startsWith(b))) return true;
    return a.length >= 5 && b.length >= 5 && similar(a, b) >= 0.8;
  };
  const meaningfulWord = (n: string) => !FUNCTION_WORDS.has(n) && n.length > 1;
  const lcsCount = (mine: string[], theirs: string[]) => {
    const t = Array.from({ length: mine.length + 1 }, () => new Array<number>(theirs.length + 1).fill(0));
    for (let x = 1; x <= mine.length; x++) {
      for (let y = 1; y <= theirs.length; y++) {
        t[x][y] = same(mine[x - 1], theirs[y - 1]) ? t[x - 1][y - 1] + 1 : Math.max(t[x - 1][y], t[x][y - 1]);
      }
    }
    return t[mine.length][theirs.length];
  };
  /** Guard: never cut a phrase that genuinely appears twice in the script itself. */
  const scriptRepeatsPhrase = (words: string[]) => {
    const sig = words.filter(meaningfulWord);
    if (sig.length < 2) return false;
    let hits = 0;
    for (let i = 0; i + 1 < scriptNorm.length; i++) {
      if (same(scriptNorm[i], sig[0])) {
        let j = i + 1, k = 1;
        while (j < scriptNorm.length && j < i + words.length + 4 && k < sig.length) {
          if (same(scriptNorm[j], sig[k])) k++;
          j++;
        }
        if (k === sig.length) { hits++; i = j - 1; if (hits >= 2) return true; }
      }
    }
    return false;
  };

  // Pass 1 (Transcript-first, right-to-left): collapse direct false starts BEFORE alignment can scatter matches across
  // attempts (e.g. "Each CI job requests a fresh token valid for only | Each CI job requests a fresh token value for only
  // a few minutes", or 4 chained restarts of "HashiCorp found no evidence..."). Scanning right-to-left keeps the speaker's
  // LAST (complete) reading intact and collapses every truncated earlier attempt against it.
  const cutWords = new Set<number>();
  const active: number[] = rawHeard.map((_, i) => i);
  const isDirectRestart = (ai: number, ki: number) => {
    const len = ki - ai;
    if (len < 2 || len > 35 || ki >= active.length) return false;
    const mine = active.slice(ai, ki).map((idx) => rawHeard[idx].n);
    const theirs = active.slice(ki, Math.min(active.length, ki + len + 4)).map((idx) => rawHeard[idx].n);
    if (!theirs.length || !mine.some(meaningfulWord)) return false;

    const firstExact = same(mine[0], theirs[0]);
    // Allow a variably-transcribed proper noun at the start ("Hajkop found" → "Hashikov found") when word 2 is an exact meaningful match.
    const firstFuzzyAnchored = !firstExact && len >= 2 && theirs.length >= 2 && meaningfulWord(mine[1]) && same(mine[1], theirs[1]) && similar(mine[0], theirs[0]) >= 0.4;
    if (!firstExact && !firstFuzzyAnchored) return false;

    // Never start a cut in the middle of a repeated phrase: if the word right before `ai` also matches the word right
    // before `ki` (or is a fuzzy variant preceded by a match, like "The lock" / "The log"), wait for the real start.
    const prevA = ai > 0 ? rawHeard[active[ai - 1]].n : undefined;
    const prevK = ki > 0 ? rawHeard[active[ki - 1]].n : undefined;
    if (prevA && prevK && same(prevA, prevK)) return false;
    const prev2A = ai > 1 ? rawHeard[active[ai - 2]].n : undefined;
    const prev2K = ki > 1 ? rawHeard[active[ki - 2]].n : undefined;
    if (prevA && prevK && prev2A && prev2K && same(prev2A, prev2K) && (similar(prevA, prevK) >= 0.4 || (!meaningfulWord(prevA) && !meaningfulWord(prevK)))) return false;

    if (len === 2) {
      if (theirs.length < 2) return false;
      const secondOk = same(mine[1], theirs[1]) || (meaningfulWord(mine[0]) && similar(mine[1], theirs[1]) >= 0.6);
      return secondOk && !scriptRepeatsPhrase(mine);
    }

    // If word 0 is a function word ("The", "A", "In"), require word 1 or 2 to also anchor the restart so two unrelated
    // sentences starting with "The" are never merged.
    if (firstExact && !meaningfulWord(mine[0])) {
      const anchored = same(mine[1], theirs[1]) || (theirs.length > 2 && same(mine[2], theirs[2])) || (mine.length > 1 && theirs.length > 1 && similar(mine[1], theirs[1]) >= 0.5 && (theirs.length > 2 && same(mine[2], theirs[2])));
      if (!anchored) return false;
    }

    const shared = lcsCount(mine, theirs) + (firstFuzzyAnchored ? 1 : 0);
    const minRatio = len >= 6 ? 0.45 : 0.55;
    if (shared < 2 || shared < Math.ceil(len * minRatio) || scriptRepeatsPhrase(mine)) return false;

    // Parallel-clause guard: a long span ("team which is the offensive team and a blue" before
    // "team which is the defensive team") can match 4+ function words + one repeated noun ("team").
    // Require at least 2 distinct meaningful words in common for spans >= 5 words, and never cut
    // a span that drops meaningful script words ("blue", "offense") that do NOT appear in `theirs`.
    const mineMeaningful = [...new Set(mine.filter(meaningfulWord))];
    const theirsMeaningful = theirs.filter(meaningfulWord);
    if (len >= 5) {
      const distinctShared = mineMeaningful.filter((m) => theirsMeaningful.some((t) => same(m, t))).length + (firstFuzzyAnchored ? 1 : 0);
      if (distinctShared < 2) return false;
    }
    const droppedScriptContent = mineMeaningful.filter(
      (m) => scriptNorm.some((s) => same(m, s)) && !theirsMeaningful.some((t) => same(m, t) || similar(m, t) >= 0.5),
    );
    if (droppedScriptContent.length >= 1) return false;
    return true;
  };

  for (let ki = active.length - 1; ki >= 2; ki--) {
    // Prefer the longest valid false-start span ending right at `ki`
    let bestAi = -1;
    const minAi = Math.max(0, ki - 35);
    for (let ai = minAi; ai <= ki - 2; ai++) {
      if (isDirectRestart(ai, ki)) { bestAi = ai; break; }
    }
    if (bestAi >= 0) {
      for (let x = bestAi; x < ki; x++) cutWords.add(active[x]);
      active.splice(bestAi, ki - bestAi);
      // Re-anchor `ki` at the start of the surviving final reading so chained restarts collapse into it cleanly
      ki = bestAi + 1;
    }
  }

  // Pass 2: align the surviving transcript to the script, then catch any remaining single-word stutters or partial repeats.
  const survivingTranscript = rawHeard.filter((_, i) => !cutWords.has(i));
  const survivingIdx = rawHeard.map((_, i) => i).filter((i) => !cutWords.has(i));
  const { script, heard, match } = matchTranscript(tokens, survivingTranscript);
  const scriptAt = new Map<number, number>();
  match.forEach((j, i) => { if (j >= 0) scriptAt.set(j, i); });

  const sameRun = (from: number, at: number, max: number) => {
    let k = 0;
    while (k < max && at + k < heard.length && same(heard[from + k].n, heard[at + k].n)) k++;
    return k;
  };
  const isRepeat = (from: number, length: number, at: number) => {
    if (at >= heard.length || !same(heard[from].n, heard[at].n)) return false;
    const mine = heard.slice(from, from + length).map((w) => w.n);
    if (length === 1) return meaningfulWord(mine[0]);
    if (!meaningfulWord(mine[0]) && !same(mine[1], heard[at + 1]?.n)) return false;
    const theirs = heard.slice(at, at + length + 2).map((w) => w.n);
    const shared = lcsCount(mine, theirs);
    if (shared < 2 || shared < Math.ceil(mine.length * 0.4) || !mine.some(meaningfulWord)) return false;
    if (length >= 4 && sameRun(from, at, 2) < 2) {
      const mineM = [...new Set(mine.filter(meaningfulWord))];
      const theirsM = theirs.filter(meaningfulWord);
      const distinctShared = mineM.filter((m) => theirsM.some((t) => same(m, t))).length;
      if (distinctShared < 2) return false;
    }
    return true;
  };

  for (let j = 0; j < heard.length;) {
    if (scriptAt.has(j)) { j++; continue; }
    let e = j;
    while (e < heard.length && !scriptAt.has(e)) e++;
    const prevAt = j > 0 ? scriptAt.get(j - 1) ?? -1 : -1;
    const next = e < heard.length ? scriptAt.get(e)! : script.length;
    const misheard = script.slice(prevAt + 1, next).some((w) => w);
    let start = -1;
    if (e < heard.length) {
      for (let p = misheard ? j + 1 : j; p < e && start < 0; p++) if (isRepeat(p, e - p, e)) start = p;
    }
    if (!misheard && start < 0 && j > 0) {
      const len = e - j;
      for (let s = Math.max(0, j - len - 2); s < j && start < 0; s++) if (sameRun(j, s, len) >= Math.min(len, 3) && sameRun(j, s, len) >= 2 && isRepeat(j, len, s)) start = j;
    }
    if (start >= 0) {
      for (let k = start; k < e; k++) cutWords.add(survivingIdx[k]);
    }
    j = e;
  }

  // Build final scriptAt map in original `rawHeard` index space for sentence-break padding & unheard-stumble detection.
  const origScriptAt = new Map<number, number>();
  scriptAt.forEach((tokIdx, sIdx) => {
    const oIdx = survivingIdx[sIdx];
    if (!cutWords.has(oIdx)) origScriptAt.set(oIdx, tokIdx);
  });

  // Merge contiguous cut word runs into clean time cuts.
  const cuts: RestartCut[] = [];
  for (let i = 0; i < rawHeard.length;) {
    if (!cutWords.has(i)) { i++; continue; }
    let e = i;
    while (e < rawHeard.length && cutWords.has(e)) e++;
    const run = rawHeard.slice(i, e);
    const prev = i > 0 ? rawHeard[i - 1] : null;
    const prevToken = prev ? tokens[origScriptAt.get(i - 1) ?? -1] : undefined;
    const pad = prevToken && /[.!?]["'”)]*$/.test(prevToken.spoken) ? 0.2 : 0.08;
    const from = prev ? Math.min(prev.end + pad, run[0].start) : 0;
    const to = e < rawHeard.length ? Math.max(rawHeard[e].start - pad, run[run.length - 1].end) : run[run.length - 1].end;
    if (to > from) {
      cuts.push({ from, to, said: run.map((w) => w.text).join(' ') });
    }
    i = e;
  }

  if (audio) {
    for (const c of findUnheardStumbles(tokens, rawHeard, origScriptAt, audio, cutWords)) {
      if (cuts.some((x) => c.from < x.to && x.from < c.to)) continue;
      cuts.push(c);
      rawHeard.forEach((w, k) => { if (!cutWords.has(k) && w.start < c.from && w.end > c.from) rawHeard[k] = { ...w, end: c.from }; });
    }
    cuts.sort((x, y) => x.from - y.from);
  }

  const removedBefore = (t: number) => cuts.reduce((sum, c) => sum + (c.to <= t ? c.to - c.from : 0), 0);
  return {
    cuts,
    transcript: rawHeard.filter((_, j) => !cutWords.has(j)).map((w) => { const d = removedBefore(w.start); return { text: w.text, start: w.start - d, end: w.end - d }; }),
    durationSec: durationSec - cuts.reduce((sum, c) => sum + (c.to - c.from), 0),
  };
}

/** The samples of a mono 16-bit PCM WAV (the app normalises every recording to one). */
export function readPcm16(b: Uint8Array): { rate: number; samples: Int16Array } {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const tag = (o: number) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
  let rate = 0, channels = 0, bits = 0, dataAt = -1, dataSize = 0;
  for (let o = 12; o + 8 <= b.length;) {
    const id = tag(o), size = v.getUint32(o + 4, true);
    if (id === 'fmt ') { channels = v.getUint16(o + 10, true); rate = v.getUint32(o + 12, true); bits = v.getUint16(o + 22, true); }
    if (id === 'data') { dataAt = o + 8; dataSize = Math.min(size, b.length - dataAt); break; }
    o += 8 + size + (size % 2);
  }
  if (dataAt < 0 || channels !== 1 || bits !== 16 || !rate) throw new Error('Expected a mono 16-bit PCM WAV');
  const samples = new Int16Array(Math.floor(dataSize / 2));
  for (let i = 0; i < samples.length; i++) samples[i] = v.getInt16(dataAt + i * 2, true);
  return { rate, samples };
}

/** A mono 16-bit PCM WAV of these samples. */
export function pcm16Wav(samples: Int16Array, rate: number): Uint8Array {
  const out = new Uint8Array(44 + samples.length * 2);
  const w = new DataView(out.buffer);
  const str = (o: number, t: string) => { for (let i = 0; i < t.length; i++) w.setUint8(o + i, t.charCodeAt(i)); };
  str(0, 'RIFF'); w.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); w.setUint32(16, 16, true); w.setUint16(20, 1, true); w.setUint16(22, 1, true);
  w.setUint32(24, rate, true); w.setUint32(28, rate * 2, true); w.setUint16(32, 2, true); w.setUint16(34, 16, true);
  str(36, 'data'); w.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) w.setInt16(44 + i * 2, samples[i], true);
  return out;
}

/** Removes time ranges from a mono 16-bit PCM WAV, with short fades so the joins don't click. */
/**
 * The stretches of a take that survive the cuts, in take seconds, in order. The narrator's video plays exactly these,
 * so their face stays in step with the edited audio.
 */
export function keptSegments(cuts: Array<{ from: number; to: number }>, durationSec: number): Array<{ from: number; to: number }> {
  const out: Array<{ from: number; to: number }> = [];
  let at = 0;
  for (const c of [...cuts].sort((x, y) => x.from - y.from)) {
    const a = Math.max(at, Math.min(durationSec, c.from));
    const z = Math.max(a, Math.min(durationSec, c.to));
    if (a > at) out.push({ from: at, to: a });
    at = z;
  }
  if (at < durationSec) out.push({ from: at, to: durationSec });
  return out;
}

export function cutWav(b: Uint8Array, cuts: Array<{ from: number; to: number }>): Uint8Array {
  const { rate, samples } = readPcm16(b);
  const total = samples.length;
  const keep: Array<[number, number]> = [];
  let at = 0;
  for (const c of [...cuts].sort((x, y) => x.from - y.from)) {
    const a = Math.max(at, Math.min(total, Math.round(c.from * rate)));
    const z = Math.max(a, Math.min(total, Math.round(c.to * rate)));
    if (a > at) keep.push([at, a]);
    at = z;
  }
  if (at < total) keep.push([at, total]);

  const out = new Int16Array(keep.reduce((sum, [a, z]) => sum + z - a, 0));
  const fade = Math.floor(rate * 0.02);
  let o = 0;
  keep.forEach(([a, z], n) => {
    for (let i = a; i < z; i++) {
      const fromStart = n > 0 ? (i - a) / fade : 1;
      const fromEnd = n < keep.length - 1 ? (z - 1 - i) / fade : 1;
      out[o++] = Math.round(samples[i] * Math.min(1, fromStart, fromEnd));
    }
  });
  return pcm16Wav(out, rate);
}

/** Duration of a PCM WAV (the app normalises every recording to one); null when the file isn't a readable WAV. */
export function wavDuration(b: Uint8Array): number | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const tag = (o: number) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
  if (b.length < 44 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
  let byteRate = 0;
  for (let o = 12; o + 8 <= b.length;) {
    const id = tag(o), size = v.getUint32(o + 4, true);
    if (id === 'fmt ') byteRate = v.getUint32(o + 16, true);
    if (id === 'data') return byteRate ? Math.min(size, b.length - o - 8) / byteRate : null;
    o += 8 + size + (size % 2);
  }
  return null;
}

/** Shown on every scene when clean-up (noise removal, speech-to-text) fails; the studio offers "Try again" instead of a re-record. */
export const CLEANUP_UNAVAILABLE = 'Clean-up could not run: noise removal or speech-to-text failed. Press Try again in a few minutes. You do not need to record again.';
