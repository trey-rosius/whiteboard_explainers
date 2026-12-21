/** Proof style: source ids, quote guarding, and how source/talk scenes compile into cards. */
import assert from 'node:assert/strict';
import { autoProofSourcesFromResearch, captureProofs, cleanProofSources, imageSize, keepGivenQuotes, proofIds, proofRule } from '../pipeline/proof';
import { validate } from '../engine/validate';
import { cropOf, wholeFit } from '../remotion/source';
import { foldText } from '../engine/quote';

const sources = cleanProofSources([
  { url: 'https://www.anthropic.com/news/disrupting-AI-espionage', label: 'Anthropic', quotes: ['the threat actor was able to use AI to perform 80-90% of the campaign'] },
  { url: 'https://example.com/a', label: 'Anthropic' },
  { url: 'javascript:alert(1)', label: 'Bad' },
  { url: 'https://msrc.microsoft.com/x', label: '' },
]);
assert.equal(sources.length, 3, 'non-http addresses are dropped');
assert.deepEqual(proofIds(sources), ['anthropic', 'anthropic-2', 'msrc-microsoft-com'], 'ids from the tag, numbered on repeats, site when no tag');
assert.ok(proofRule(sources).includes('"the threat actor was able to use AI to perform 80-90% of the campaign"'));

// The writer can only quote what the creator gave; curly quotes and case don't matter, the creator's spelling wins.
const scenes = keepGivenQuotes([
  { id: 'a', kind: 'source', narration: 'x', cards: [{ source: 'anthropic', quote: 'The threat actor was able to use AI to perform 80–90% of the campaign' }] },
  { id: 'b', kind: 'source', narration: 'x', cards: [{ source: 'anthropic', quote: 'An invented sentence.' }] },
  { id: 'c', kind: 'talk', narration: 'x' },
], sources)!;
assert.equal(scenes[0].cards[0].quote, 'the threat actor was able to use AI to perform 80-90% of the campaign');
assert.equal('quote' in scenes[1].cards[0], false, 'an invented quote is removed');
assert.equal(foldText('“Hi” — there'), '"hi" - there');

const spec = {
  id: 'proof-test', title: 'Proof', format: '9:16', theme: 'proof', voice: { provider: 'none' },
  sources: [
    { id: 'anthropic', url: 'https://www.anthropic.com/x', label: 'Anthropic', shots: [{ quote: 'the threat actor was able to use AI to perform 80-90% of the campaign', key: 'k', src: 'https://s/x.png', width: 900, height: 1125, boxes: [[0.27, 0.38, 0.5, 0.02]] }] },
    { id: 'msrc', url: 'https://msrc.microsoft.com/x', label: 'Microsoft', shots: [] },
  ],
  scenes: [
    { id: 'hook', kind: 'talk', overlay: 'AI ran most of this attack', narration: 'An AI agent ran almost the whole hack.' },
    { id: 'p', kind: 'source', cards: [{ source: 'anthropic', quote: 'the threat actor was able to use AI to perform 80-90% of the campaign', highlight: 'pct' }, { source: 'msrc', quote: 'Something', at: 'ms' }], narration: 'Anthropic says AI did {pct} most of it. {ms} Microsoft agrees.' },
  ],
};
const r = validate(spec);
assert.ok(r.ok, JSON.stringify(r.errors));
const cards = r.plan!.scenes[1].source!.cards;
assert.equal(cards[0].fallback, false);
assert.equal(cards[1].fallback, true, 'no screenshot → typeset card');
assert.ok(cards[1].enterFrame > cards[0].enterFrame && cards[0].highlightFrame > cards[0].enterFrame);
assert.equal(r.plan!.captions, 'bold', 'the proof theme captions in bold');
const bad = validate({ ...spec, scenes: [{ id: 'p', kind: 'source', cards: [{ source: 'nope' }], narration: 'Hello there.' }] });
assert.ok(bad.errors.some((i) => i.code === 'BAD_REF'));

// The crop zooms onto the text column and keeps the highlighted lines in view.
const c = cropOf({ boxes: [[0.27, 0.38, 0.5, 0.02], [0.2, 0.4, 0.1, 0.02]], width: 900, height: 1125 }, 0.78);
assert.ok(c.left <= 0.2 && c.left + c.w >= 0.77 && c.top <= 0.38 && c.top + c.h >= 0.42, JSON.stringify(c));
// Uploaded screenshots: only keys in the upload folder, no quotes, shown whole.
const up = cleanProofSources([
  { image: 'explainer/proof-uploads/abc123def456/tweet.png', label: 'X post', quotes: ['ignored'] },
  { image: 'explainer/ex-someone-else/sources/a-0.png', label: 'Theirs' },
  { image: '../../etc/passwd.png', label: 'Bad' },
]);
assert.equal(up.length, 1, 'only keys in the upload folder are accepted');
assert.deepEqual(up[0].quotes, [], 'an uploaded screenshot takes no quotes');
assert.ok(proofRule(up).includes('a screenshot the creator supplied'));

const png = new Uint8Array(32); png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); new DataView(png.buffer).setUint32(16, 1170); new DataView(png.buffer).setUint32(20, 2532);
assert.deepEqual(imageSize(png), { width: 1170, height: 2532 });
const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0, 0, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20, 0, 0, 0, 0]);
assert.deepEqual(imageSize(jpg), { width: 800, height: 600 });
assert.equal(imageSize(new Uint8Array([1, 2, 3])), null);

(async () => {
  let captured = 0;
  const docs = await captureProofs(up, 'p', async () => { captured++; throw new Error('should not photograph an upload'); }, async () => ({ width: 1170, height: 2532 }));
  assert.equal(captured, 0, 'an upload is not photographed');
  assert.deepEqual(docs[0].shots, [{ key: 'explainer/proof-uploads/abc123def456/tweet.png', width: 1170, height: 2532, boxes: [], whole: true }]);
  const up2 = validate({ ...spec, sources: [{ id: 'x-post', label: 'X post', shots: [{ ...docs[0].shots[0], src: 'https://example.com/t.png' }] }],
    scenes: [{ id: 'p', kind: 'source', cards: [{ source: 'x-post' }], narration: 'Here is the post itself.' }] });
  assert.ok(up2.plan, JSON.stringify(up2.errors));
  const card = up2.plan!.scenes[0].source!.cards[0];
  assert.ok(card.whole && !card.fallback && card.site === '', 'an uploaded screenshot compiles to a whole card');
  // A tall phone screenshot narrows its card instead of being squashed.
  const fit = wholeFit({ x: 90, y: 170, w: 900, h: 1120 }, 2532 / 1170, true);
  assert.ok(Math.abs(fit.h / fit.w - 2532 / 1170) < 0.01 && fit.x > 90, JSON.stringify(fit));
  // Auto-selecting verified proof sources from a research brief: prefers story/high-confidence distinct domains, skips PDFs & social walls.
  const auto = autoProofSourcesFromResearch({
    sources: [
      { id: 1, title: 'PDF Spec', url: 'https://example.org/whitepaper.pdf', publisher: 'Spec' },
      { id: 2, title: 'Tweet', url: 'https://x.com/user/status/123', publisher: 'X' },
      { id: 3, title: 'ATS Patches 39 Flaws', url: 'https://thehackernews.com/2026/12/ats.html', publisher: 'The Hacker News' },
      { id: 4, title: 'Duplicate Host', url: 'https://thehackernews.com/2026/12/ats-2.html', publisher: 'The Hacker News' },
      { id: 5, title: 'AWS Advisory', url: 'https://aws.amazon.com/blogs/security/ats/', publisher: 'AWS Security' },
    ],
    facts: [
      { claim: 'Apache Traffic Server patched 39 vulnerabilities including two CVSS 10.0 flaws.', sources: [3, 4], confidence: 'high' },
      { claim: 'Duplicated Transfer-Encoding headers desynchronize frontend and backend framing.', sources: [5], confidence: 'high' },
      { claim: 'Ignored PDF fact that should not be selected for web capture.', sources: [1, 2], confidence: 'high' },
    ],
    story: { text: 'Real incident on ATS proxies.', sources: [3] },
  }, 2);
  assert.equal(auto.length, 2, 'selects up to 2 distinct authoritative sources');
  assert.equal(auto[0].label, 'The Hacker News');
  assert.equal(auto[1].label, 'AWS Security');
  assert.ok(auto[0].quotes && auto[0].quotes.length === 1);
  assert.equal(autoProofSourcesFromResearch({ degraded: true, sources: [{ id: 1, title: 'A', url: 'https://a.com' }] }).length, 0);
  console.log('✔ proof');
})();
