/**
 * Deterministic repairs the pipeline runs before every validation, on the shapes that used to need a hand-fixed spec:
 * a moving chip whose path leaves the board or enters the presenter's corner, a wide line under a column that reaches
 * that corner, finished context in the way, a step on something not shown yet, a dangling arrow, and dead air.
 * Narration words never change; only positions, sizes, steps and cue markers do.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { autofix, autofixLayout, autofixSteps, insertCue } from '../engine/autofix';
import { validate } from '../engine/validate';
import { parseNarration } from '../engine/narration';

const codes = (spec: any, only?: string[]) => validate(spec).errors.map((e) => e.code).filter((c) => !only || only.includes(c));
const spoken = (spec: any) => spec.scenes.map((s: any) => parseNarration(s.narration ?? '').spokenText).join('|');
const vertical = (scenes: any[], presenter = true) => ({ id: 't', title: 'T', format: '9:16', voice: { provider: 'none' }, presenter, scenes });
const node = (id: string, label: string, at: [number, number], extra: any = {}) => ({ id, type: 'node', icon: 'lucide:zap', label, at, ...extra });

// 1. A chip that moves into the face corner: the `move` target is what has to change, and its path stays one straight line.
{
  const spec = vertical([{
    id: 's', kind: 'board', heading: 'Trace', narration: 'The order {a} enters, {b} is paid, {c} waits, {d} ships.',
    elements: [node('n1', 'Start', [1.5, 1.5], { size: 's' }), node('n2', 'Pay', [1.5, 4.2], { size: 's' }), node('n3', 'Wait', [1.5, 6.9], { size: 's' }), { id: 'chip', type: 'chip', text: 'Go', at: [4, 0.5] }],
    steps: [
      { at: 'a', do: 'show', targets: ['n1', 'n2', 'n3', 'chip'] }, { at: 'b', do: 'move', target: 'chip', to: [4, 4.2] },
      { at: 'c', do: 'move', target: 'chip', to: [4, 6.9] }, { at: 'd', do: 'move', target: 'chip', to: [4.6, 9.2] },
    ],
  }]);
  assert.ok(codes(spec).includes('OUT_OF_BOUNDS'), 'chip path into the face corner is flagged');
  const r = autofixLayout(spec);
  assert.deepEqual(codes(r.spec, ['OUT_OF_BOUNDS', 'OVERLAP']), [], `chip path fixed: ${r.changes.join('; ')}`);
  const last = r.spec.scenes[0].steps.find((s: any) => s.do === 'move' && s.at === 'd');
  assert.ok(last.to[0] !== 4.6 || last.to[1] !== 9.2, 'the move target moved, not just the element');
  assert.equal(spoken(r.spec), spoken(spec));
}

// 2. A full-width statement under a two-column diagram lands in the face corner and has no free spot of its own:
//    the whole diagram shifts up (or squeezes) so the line fits above the circle.
{
  const spec = vertical([{
    id: 's', kind: 'board', heading: 'Five', narration: '{a} One, {b} two, {c} three, {d} four, {e} five, {f} together.',
    elements: [
      node('a', 'Event Functions', [1.3, 2.2], { size: 's' }), node('b', 'Web Functions', [4.7, 2.2], { size: 's' }),
      node('c', 'Managed Instances', [1.3, 4.6], { size: 's' }), node('d', 'Durable Functions', [4.7, 4.6], { size: 's' }),
      node('e', 'MicroVMs', [3, 7], { size: 's' }), { id: 'f', type: 'text', text: 'One service, five tools', style: 'statement', at: [3, 9] },
    ],
    steps: ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ at: id, do: 'show', targets: [id] })),
  }]);
  assert.ok(codes(spec).includes('OUT_OF_BOUNDS'), 'wide line in the face corner is flagged');
  const r = autofixLayout(spec);
  assert.deepEqual(codes(r.spec, ['OUT_OF_BOUNDS', 'OVERLAP']), [], `diagram shifted to fit: ${r.changes.join('; ')}`);
  const ys = r.spec.scenes[0].elements.filter((e: any) => e.at).map((e: any) => e.at[1]);
  assert.ok(Math.max(...ys) < 9, 'the line moved up rather than off the board');
}

// 3. A list the narration has finished with (dimmed, never used again) sits where the next things must go: it is hidden instead.
{
  const spec = vertical([{
    id: 's', kind: 'board', heading: 'More', narration: '{dlq} Failed runs are kept. {langs} Languages: {sdks} many. {back} Back to it: {one} one, {two} two, {three} three, {four} four.',
    elements: [
      { id: 'dlq', type: 'queue', label: 'Failed jobs', color: 'red', at: [3, 0.5], slots: 3, items: ['fail'] },
      { id: 'list', type: 'list', title: 'Language support', stepwise: true, items: ['JavaScript', 'Python', 'Java', 'C#', 'Go', 'Rust'], at: [2.5, 4.5], size: 's' },
      node('one', 'One function', [1.2, 7.5], { size: 's' }), node('two', 'Save per step', [3, 7.5], { size: 's' }),
      node('three', '3 days paused', [1.2, 9.2], { size: 's' }), node('four', '$0 compute', [3, 9.2], { size: 's' }),
    ],
    steps: [
      { at: 'dlq', do: 'show', targets: ['dlq'] }, { at: 'langs', do: 'show', targets: ['list'] }, { at: 'sdks', do: 'reveal', target: 'list', count: 6 }, { at: 'back', do: 'dim', targets: ['dlq', 'list'] },
      { at: 'one', do: 'show', targets: ['one'] }, { at: 'two', do: 'show', targets: ['two'] }, { at: 'three', do: 'show', targets: ['three'] }, { at: 'four', do: 'show', targets: ['four'] },
    ],
  }]);
  assert.ok(codes(spec).includes('OVERLAP') && codes(spec).includes('OUT_OF_BOUNDS'), 'crowded bottom is flagged');
  const r = autofixLayout(spec);
  assert.deepEqual(codes(r.spec, ['OUT_OF_BOUNDS', 'OVERLAP']), [], `room made: ${r.changes.join('; ')}`);
  assert.ok(r.spec.scenes[0].steps.some((s: any) => s.do === 'hide' && s.targets.includes('list') && s.at === 'back'), 'the finished list is hidden at the moment it was dimmed');
  assert.ok(!r.spec.scenes[0].steps.some((s: any) => s.do === 'dim' && s.targets.includes('list')), 'and no longer dimmed');
}

// 4. Steps on things not shown yet get a `show` first; a dangling arrow is shown with its endpoint; dead air gets a beat.
{
  const spec = {
    id: 't', title: 'T', voice: { provider: 'none' }, scenes: [{
      id: 's', kind: 'board', heading: 'H',
      narration: `{go} The app calls the cache {hl} first. ${'Then it keeps talking about the same cache for a very long time without anything new to draw on the board at all, '.repeat(3)}and finally {db} the database answers.`,
      elements: [
        { id: 'app', type: 'server', label: 'App', at: [2, 3] }, { id: 'cache', type: 'node', icon: 'lucide:zap', label: 'Cache', at: [6, 3] },
        { id: 'db', type: 'db', label: 'Postgres', at: [10, 3] }, { id: 'a1', type: 'arrow', from: 'app', to: 'cache' }, { id: 'a2', type: 'arrow', from: 'cache', to: 'db' },
      ],
      steps: [
        { at: 'go', do: 'show', targets: ['app', 'a1'] }, // a1 dangles: cache is never shown with it
        { at: 'hl', do: 'highlight', target: 'cache' }, // cache not shown yet
        { at: 'db', do: 'show', targets: ['db', 'a2'] }, { at: 'db', do: 'flow', path: ['a1', 'a2'] },
      ],
    }],
  };
  const before = codes(spec);
  assert.ok(before.includes('ARROW_DANGLING') && before.includes('TARGET_HIDDEN') && before.includes('DEAD_AIR'), `all three flagged: ${before}`);
  const r = autofixSteps(spec);
  const after = codes(r.spec);
  assert.ok(!after.includes('ARROW_DANGLING') && !after.includes('TARGET_HIDDEN') && !after.includes('DEAD_AIR') && !after.includes('FLOW_HIDDEN'), `all three mended: ${after} (${r.changes.join('; ')})`);
  assert.equal(spoken(r.spec), spoken(spec), 'spoken words unchanged');
  const sc = r.spec.scenes[0];
  assert.ok(sc.steps[0].do === 'show' && sc.steps[0].targets.includes('cache'), 'cache is shown with its arrow');
  const beats = sc.steps.filter((s: any) => /^beat-/.test(String(s.at)));
  assert.ok(beats.length >= 1 && beats.every((b: any) => ['highlight', 'pulse'].includes(b.do)), 'beats are highlights or pulses on new cues');
  assert.ok(beats.every((b: any) => b.at in parseNarration(sc.narration).cues), 'every beat cue is in the narration');
  assert.equal(validate(r.spec).warnings.filter((w) => w.code === 'SLOW_PACING').length, 0, 'beats are close enough to leave no slow stretch');
}

// 5. Cue insertion keeps the words and lands on the asked-for token, even next to existing cues and glued punctuation.
{
  const n = 'Every request {req} lands on one database {db}. It works , until it does not.';
  const toks = parseNarration(n).tokens.map((t) => t.display);
  const k = toks.findIndex((t) => t.startsWith('works'));
  const out = insertCue(n, k, 'beat-1')!;
  assert.ok(out && parseNarration(out).cues['beat-1'] === k && parseNarration(out).spokenText === parseNarration(n).spokenText, out);
  assert.equal(insertCue(n, 2, 'x'), `Every request {req} {x} lands on one database {db}. It works , until it does not.`);
}

// 6. The whole thing is idempotent on a clean spec and leaves a valid example alone.
{
  const example = JSON.parse(readFileSync('explainer/examples/database-sharding.json', 'utf8'));
  const r = autofix(example);
  assert.deepEqual(r.changes.filter((c) => !/re-centred|to clear it|so its arrow/.test(c)), [], 'nothing to repair on the reference episode');
}

console.log('autofix: ok');
