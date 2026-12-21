/**
 * Proof style: the creator talks to camera between screenshots of the real sources, each with the quoted sentence
 * highlighted. The creator supplies the pages and the exact sentences; the writer only decides which line of the
 * narration shows which card. Screenshots are taken once, up front, by the capture Lambda.
 */
import { foldText, siteOf } from '../engine/quote';

export interface ProofSourceInput {
  /** The page. Optional when `image` is given (then it only names the site under the card). */
  url?: string;
  /** A screenshot the creator uploaded and cropped (a key under explainer/proof-uploads/): shown whole, no highlighter. */
  image?: string;
  /** The tag on the card: who published it. */
  label: string;
  /** Exact sentences from the page to highlight, copied character for character. */
  quotes?: string[];
}

export interface ProofDoc {
  id: string;
  url?: string;
  label: string;
  title?: string;
  site?: string;
  shots: Array<{ quote?: string; key: string; width: number; height: number; boxes: Array<[number, number, number, number]>; whole?: boolean }>;
  /** Quotes the pages could not show (blocked, changed, misquoted): typeset instead. */
  missed: Array<{ quote?: string; reason: string }>;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'source';

/** Stable ids the writer refers to: the label's slug, numbered when two sources share a publisher. */
export function proofIds(sources: ProofSourceInput[]): string[] {
  const seen = new Map<string, number>();
  return sources.map((s) => {
    const base = slug(s.label);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base}-${n}`;
  });
}

/** Where uploaded screenshots live; the key's random part keeps one person's uploads out of another's reach. */
export const UPLOAD_KEY = /^explainer\/proof-uploads\/[A-Za-z0-9._-]{8,}\/[A-Za-z0-9._-]{1,80}\.(png|jpe?g)$/i;

/** Sanitised from the start request: at most 8 sources, 4 quotes each; a real http(s) page and/or an uploaded screenshot. */
export function cleanProofSources(raw: unknown): ProofSourceInput[] {
  if (!Array.isArray(raw)) return [];
  const out: ProofSourceInput[] = [];
  for (const r of raw.slice(0, 8)) {
    const rawUrl = String(r?.url ?? '').trim();
    const url = /^https?:\/\/[^\s]+$/i.test(rawUrl) ? rawUrl : undefined;
    const image = UPLOAD_KEY.test(String(r?.image ?? '')) ? String(r.image) : undefined;
    if (!url && !image) continue;
    const label = String(r?.label ?? '').trim().slice(0, 24) || (url ? siteOf(url) : 'Screenshot');
    // An uploaded screenshot has no page text to find a sentence in, so it takes no quotes.
    const quotes = !image && Array.isArray(r?.quotes) ? r.quotes.map((q: unknown) => String(q ?? '').replace(/\s+/g, ' ').trim().slice(0, 400)).filter(Boolean).slice(0, 4) : [];
    out.push({ ...(url ? { url } : {}), ...(image ? { image } : {}), label, quotes });
  }
  return out;
}

const SKIP_AUTO_PROOF_HOSTS = /(^|\.)(youtube\.com|youtu\.be|vimeo\.com|twitter\.com|x\.com|linkedin\.com|facebook\.com|instagram\.com|tiktok\.com|reddit\.com)$/i;

/**
 * Picks up to `maxSources` authoritative web sources + verifiable claims from the research brief
 * so every explainer video automatically gets real-page proof cards with animated highlights.
 */
export function autoProofSourcesFromResearch(
  research: {
    degraded?: boolean;
    sources?: Array<{ id: number; title: string; url: string; publisher?: string; snippet?: string }>;
    facts?: Array<{ claim: string; sources: number[]; confidence: 'high' | 'medium' | 'low' }>;
    story?: { text: string; sources: number[] };
  } | null | undefined,
  maxSources = 2,
): ProofSourceInput[] {
  if (!research || research.degraded || !research.sources?.length) return [];
  const facts = research.facts ?? [];
  const storyIds = new Set(research.story?.sources ?? []);

  const candidates = research.sources
    .map((s) => {
      const url = String(s.url ?? '').trim();
      if (!/^https?:\/\/[^\s]+$/i.test(url)) return null;
      if (/\.pdf(\?|#|$)/i.test(url)) return null;
      let host = '';
      try { host = new URL(url).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; }
      if (!host || SKIP_AUTO_PROOF_HOSTS.test(host)) return null;

      const linkedFacts = facts.filter((f) => Array.isArray(f.sources) && f.sources.includes(s.id));
      const highFacts = linkedFacts.filter((f) => f.confidence === 'high');
      const medFacts = linkedFacts.filter((f) => f.confidence === 'medium');
      const score = (storyIds.has(s.id) ? 5 : 0) + highFacts.length * 3 + medFacts.length + (s.snippet ? 1 : 0);
      if (score <= 0) return null;

      const quotePool: string[] = [];
      for (const f of [...highFacts, ...medFacts]) {
        const q = String(f.claim ?? '').replace(/\s+/g, ' ').trim();
        if (q.length >= 24 && q.length <= 240 && !quotePool.includes(q)) quotePool.push(q);
        if (quotePool.length >= 2) break;
      }
      if (!quotePool.length && s.snippet) {
        const cleanSnippet = s.snippet.replace(/\s+/g, ' ').trim().slice(0, 220);
        if (cleanSnippet.length >= 24) quotePool.push(cleanSnippet);
      }
      if (!quotePool.length) return null;

      const rawLabel = (s.publisher || s.title || host).replace(/\s+/g, ' ').trim();
      const label = rawLabel.length <= 24 ? rawLabel : (host.length <= 24 ? host : rawLabel.slice(0, 24));
      return { host, score, input: { url, label, quotes: quotePool.slice(0, 2) } satisfies ProofSourceInput };
    })
    .filter((c): c is NonNullable<typeof c> => Boolean(c))
    .sort((a, b) => b.score - a.score);

  const picked: ProofSourceInput[] = [];
  const seenHosts = new Set<string>();
  for (const c of candidates) {
    if (seenHosts.has(c.host)) continue;
    seenHosts.add(c.host);
    picked.push(c.input);
    if (picked.length >= maxSources) break;
  }
  return cleanProofSources(picked);
}

/** Pixel size of a PNG or JPEG from its header; null when it is neither. */
export function imageSize(b: Uint8Array): { width: number; height: number } | null {
  if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    return { width: v.getUint32(16), height: v.getUint32(20) };
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      const len = (b[i + 2] << 8) | b[i + 3];
      // Start-of-frame markers carry the size (not DHT c4, JPG c8, DAC cc).
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { width: (b[i + 7] << 8) | b[i + 8], height: (b[i + 5] << 8) | b[i + 6] };
      i += 2 + len;
    }
  }
  return null;
}

export interface CaptureResult { ok: boolean; reason?: string; key?: string; width: number; height: number; boxes: Array<[number, number, number, number]>; title?: string; site: string }

/** Photographs every quoted sentence (and the top of each page), through the injected capture call. */
export async function captureProofs(
  sources: ProofSourceInput[], keyPrefix: string,
  capture: (req: { url: string; quote?: string; key: string }) => Promise<CaptureResult>,
  measure: (key: string) => Promise<{ width: number; height: number } | null> = async () => null,
): Promise<ProofDoc[]> {
  const ids = proofIds(sources);
  return Promise.all(sources.map(async (s, i) => {
    const doc: ProofDoc = { id: ids[i], url: s.url, label: s.label, site: s.url ? siteOf(s.url) : undefined, shots: [], missed: [] };
    if (s.image) {
      // The creator's own screenshot: nothing to photograph, only its size to read.
      const size = await measure(s.image).catch(() => null);
      if (size && size.width > 0 && size.height > 0) doc.shots.push({ key: s.image, width: size.width, height: size.height, boxes: [], whole: true });
      else doc.missed.push({ reason: 'The uploaded screenshot is missing or is not a PNG or JPEG.' });
      return doc;
    }
    if (!s.url) return doc;
    const url = s.url;
    const wanted: Array<string | undefined> = [undefined, ...(s.quotes ?? [])];
    const results = await Promise.all(wanted.map((quote, k) => capture({ url, quote, key: `${keyPrefix}/${ids[i]}-${k}.png` })
      .catch((e: any): CaptureResult => ({ ok: false, reason: `The screenshot service failed (${String(e?.message ?? e).slice(0, 100)}).`, width: 900, height: 1125, boxes: [], site: siteOf(url) }))));
    results.forEach((r, k) => {
      if (r.title && !doc.title) doc.title = r.title;
      if (r.ok && r.key) doc.shots.push({ quote: wanted[k], key: r.key, width: r.width, height: r.height, boxes: r.boxes });
      else doc.missed.push({ quote: wanted[k], reason: r.reason ?? 'unknown' });
    });
    return doc;
  }));
}

/** The spec's `sources` from the captured docs; `sign` adds the links the renderer loads (only right before a render). */
export async function specSources(docs: ProofDoc[], sign?: (key: string) => Promise<string>) {
  return Promise.all(docs.map(async (d) => ({
    id: d.id, url: d.url, label: d.label, title: d.title, site: d.site,
    shots: await Promise.all(d.shots.map(async (x) => ({ ...x, ...(sign ? { src: await sign(x.key) } : {}) }))),
  })));
}

/**
 * The writer may only quote what the creator supplied. A card quoting anything else keeps its page but loses the
 * quote (it then shows the top of the page), so no sentence is ever put in a source's mouth.
 */
export function keepGivenQuotes(scenes: any[] | undefined, sources: ProofSourceInput[]): any[] | undefined {
  if (!scenes) return scenes;
  const ids = proofIds(sources);
  const given = new Map(ids.map((id, i) => [id, (sources[i].quotes ?? []).map(foldText)]));
  return scenes.map((sc) => sc?.kind !== 'source' || !Array.isArray(sc.cards) ? sc : {
    ...sc,
    cards: sc.cards.map((c: any) => {
      const q = typeof c.quote === 'string' ? c.quote : undefined;
      const ok = q && (given.get(c.source) ?? []).includes(foldText(q));
      const real = ok ? sources[ids.indexOf(c.source)].quotes!.find((x) => foldText(x) === foldText(q!)) : undefined;
      const { quote: _drop, ...rest } = c;
      return real ? { ...rest, quote: real } : rest;
    }),
  });
}

/** What the writer is told: the scene kinds of this style and the pages it may show, with their exact sentences. */
export function proofRule(sources: ProofSourceInput[]): string {
  const ids = proofIds(sources);
  const list = sources.map((s, i) => [
    s.image ? `- id "${ids[i]}" · tag "${s.label}" · a screenshot the creator supplied${s.url ? ` (from ${s.url})` : ''}: show it with no quote` : `- id "${ids[i]}" · tag "${s.label}" · ${s.url}`,
    ...(s.quotes ?? []).map((q) => `    quote: ${JSON.stringify(q)}`),
  ].join('\n')).join('\n');
  return [
    'STYLE: PROOF. The creator talks to camera between screenshots of the real sources, the way news creators show their receipts. Use only two scene kinds besides an optional first title scene:',
    '- `talk` { id, kind: "talk", overlay?, narration }: the creator full screen. Use it for the hook, for explaining in your own words, for the turn and for the ending. `overlay` is an optional short line in big type at the top (at most 44 characters on 9:16), used for the hook only.',
    '- `source` { id, kind: "source", cards: [{ source, quote?, at?, highlight? }], narration }: one to three screenshots slide in on grid paper. `source` is an id from the list below. `quote` must be copied character for character from that source\'s quotes below (or left out to show the top of the page); never write any other quote. `at` is a cue on which the card slides in (later cards in a scene need one), `highlight` a cue on which the quoted sentence is highlighted: put it right before the words that say what the quote says.',
    'Every source in the list below must appear on at least one card: the creator chose each one, so the script is built around all of them (a screenshot the creator supplied included). Use a `source` scene whenever the narration states what a source said, reported or found, and show the quote that backs that sentence; a page appears where it is first mentioned.',
    'A card proves only what its own page says. The narration over a card must be about the same event, report and numbers as that page: never put one incident\'s facts over another incident\'s quote, even from the same publisher. Never two `talk` scenes in a row and never more than two `source` scenes in a row. No `board`, `media` or `numbers` scenes in this style. Do not write a `sources` list: the pipeline adds it.',
    'The pages you may show:',
    list,
  ].join('\n');
}
