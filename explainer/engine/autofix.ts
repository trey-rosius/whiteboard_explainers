/**
 * Deterministic repairs. Models are bad at reasoning about pixel geometry and frame timing they cannot see; the harness isn't.
 *
 *  - autofixText:   over-long labels are shortened.
 *  - autofixSteps:  a step that acts on something not shown yet gets a `show` first; an arrow left dangling is shown with
 *                   (or hidden with) its endpoint; a long static stretch gets a beat (highlight/pulse) on a new cue.
 *  - autofixLayout: OVERLAP / OUT_OF_BOUNDS are resolved by moving elements (every position they take, including `move`
 *                   targets) to the nearest free spot, falling back to size "s", then to shifting or squeezing the whole
 *                   diagram, then to hiding finished (dimmed) context that is in the way.
 *
 * Spoken words are never changed, so recorded voice stays valid: only positions, sizes, steps and cue markers move.
 */
import { validate } from './validate';
import { isPlaced, type CompileOptions } from './compile';
import { effectiveSpec, foldScene, type Issue } from './plan';
import { CONTENT, type Format } from './layout';
import { parseNarration } from './narration';
import { screenWords, stem } from './spoken-lists';

const LAYOUT = new Set(['OVERLAP', 'OUT_OF_BOUNDS']);
const NOTE_PROBLEMS = new Set(['ARROW_THROUGH', 'NOTE_CROWDED']);
/** Wall-clock budget for the position search (a Lambda step, not a render). */
const LAYOUT_BUDGET_MS = 40_000;

export interface AutofixResult { spec: any; changes: string[]; remaining: number }

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
const q4 = (v: number) => Math.round(v * 4) / 4;

/** Scenes linked by `continue` share elements, so they must be checked together. */
function chainOf(spec: any, idx: number): [number, number] {
  let a = idx, b = idx;
  while (a > 0 && spec.scenes[a].kind === 'board' && spec.scenes[a].continue) a--;
  while (b + 1 < spec.scenes.length && spec.scenes[b + 1].kind === 'board' && spec.scenes[b + 1].continue) b++;
  return [a, b];
}

/** Just the chain, as its own video (duration limits don't apply to a part). */
const subSpec = (s: any, a: number, b: number) => ({ ...s, targetSeconds: undefined, scenes: s.scenes.slice(a, b + 1).map((x: any, k: number) => (k === 0 ? { ...x, continue: undefined } : x)) });

function layoutIssues(spec: any, opts: CompileOptions): Issue[] {
  const r = validate(spec, opts);
  return r.errors.filter((e) => LAYOUT.has(e.code) && e.scene && e.ids?.length);
}

/** Every grid position an element takes in a chain: its `at`, then each `move` target, in step order. */
interface Slot { get(): [number, number]; set(p: [number, number]): void; label: string }
function slotsOf(spec: any, a: number, b: number, id: string): Slot[] {
  const out: Slot[] = [];
  for (let k = a; k <= b; k++) {
    const el = spec.scenes[k].elements?.find((e: any) => e.id === id && Array.isArray(e.at));
    if (el) out.push({ get: () => el.at, set: (p) => { el.at = p; }, label: 'at' });
  }
  for (let k = a; k <= b; k++) {
    for (const st of spec.scenes[k].steps ?? []) {
      if (st.do === 'move' && st.target === id && Array.isArray(st.to)) out.push({ get: () => st.to, set: (p) => { st.to = p; }, label: `move @${st.at}` });
    }
  }
  return out;
}
/** Where the element is defined (its size lives there). */
function definitionOf(spec: any, a: number, b: number, id: string): { el: any; scene: any } | null {
  for (let k = a; k <= b; k++) {
    const el = spec.scenes[k].elements?.find((e: any) => e.id === id);
    if (el) return { el, scene: spec.scenes[k] };
  }
  return null;
}

/** Nearest-first search offsets (grid units): fine steps near the element, coarser further out. */
const OFFSETS: Array<[number, number]> = (() => {
  const offsets: Array<[number, number]> = [];
  for (let dx = -5; dx <= 5; dx += 0.25) for (let dy = -4; dy <= 4; dy += 0.25) {
    if (!dx && !dy) continue;
    if ((Math.abs(dx) > 1.5 || Math.abs(dy) > 1.5) && (dx * 4) % 2 !== 0 && (dy * 4) % 2 !== 0) continue;
    offsets.push([dx, dy]);
  }
  return offsets.sort((p, q) => Math.hypot(p[0], p[1] * 1.15) - Math.hypot(q[0], q[1] * 1.15));
})();

/** Layout issues in a chain that involve `id` (a ring's markers count as the ring). */
function touching(spec: any, a: number, b: number, id: string, opts: CompileOptions): number {
  const markers = (spec.scenes.slice(a, b + 1).flatMap((x: any) => x.elements ?? []) as any[]).filter((e) => e.type === 'marker' && e.ring === id).map((e) => e.id);
  return layoutIssues(subSpec(spec, a, b), opts).filter((i) => i.ids!.some((x) => x === id || markers.includes(x))).length;
}

/**
 * One issue, one element at a time: move the position at fault (or a moving element's whole path) to the nearest free spot,
 * then try the smaller sizes. Accepts a change only if it clears every issue touching the element and lowers the chain's total.
 */
function moveOne(spec: any, a: number, b: number, iss: Issue, opts: CompileOptions, format: Format, offsets = OFFSETS, shrink = true, deadline = Infinity): string | null {
  const { cols, rows } = CONTENT[format];
  const inGrid = (p: [number, number]) => p[0] >= 0 && p[0] <= cols && p[1] >= 0 && p[1] <= rows;
  const total = (s: any) => layoutIssues(subSpec(s, a, b), opts).length;
  const pos = (iss.data?.pos ?? {}) as Record<string, [number, number]>;
  // movable: has a position in this chain; markers move with their ring; prefer non-ring, then the later element
  const ids = iss.ids!.flatMap((id) => {
    const d = definitionOf(spec, a, b, id);
    return d?.el?.type === 'marker' ? [d.el.ring as string] : [id];
  });
  const movable = [...new Set(ids)]
    .map((id) => ({ id, def: definitionOf(spec, a, b, id), slots: slotsOf(spec, a, b, id) }))
    .filter((c) => c.def && c.slots.length)
    .sort((p, q) => Number(p.def!.el.type === 'ring') - Number(q.def!.el.type === 'ring') || q.def!.scene.elements.indexOf(q.def!.el) - p.def!.scene.elements.indexOf(p.def!.el));
  const before = total(spec);
  for (const { id, def, slots } of movable) {
    const el = def!.el;
    const origSize = el.size;
    // The position at fault: the slot nearest where the validator saw the element. A moving element's whole path is tried first,
    // so a chip keeps its straight line.
    const seen = pos[id];
    const at = seen ? slots.reduce((best, s) => (Math.hypot(s.get()[0] - seen[0], s.get()[1] - seen[1]) < Math.hypot(best.get()[0] - seen[0], best.get()[1] - seen[1]) ? s : best), slots[0]) : slots[0];
    const groups: Slot[][] = slots.length > 1 ? [slots, [at]] : [[at]];
    // try the current size first, then each smaller size (rings included: an "l" ring cannot fit a 16:9 board)
    const order = ['l', 'm', 's'];
    const cur = el.size ?? 'm';
    const sizes = shrink ? [cur, ...order.slice(order.indexOf(cur) + 1)] : [cur];
    for (const size of sizes) {
      const shrunk = size !== cur;
      if (shrunk) el.size = size;
      for (const group of groups) {
        const origs = group.map((s) => [...s.get()] as [number, number]);
        for (const [dx, dy] of shrunk && group.length === 1 ? [[0, 0] as [number, number], ...offsets] : offsets) {
          if (Date.now() > deadline) break;
          // exact original position for the "just shrink it" candidate; snapped quarter-grid otherwise
          const next = origs.map(([x, y]) => (dx || dy ? [q4(x + dx), q4(y + dy)] : [x, y]) as [number, number]);
          if (!next.every(inGrid)) continue;
          group.forEach((s, i) => s.set(next[i]));
          if (touching(spec, a, b, id, opts) === 0 && total(spec) < before) {
            const what = group.length > 1 ? `moved "${id}" and its path by [${dx}, ${dy}]` : `moved "${id}"${at.label === 'at' ? '' : ` (${at.label})`} [${origs[0]}] → [${next[0]}]`;
            return `${what}${shrunk ? ` (size ${size})` : ''}`;
          }
        }
        group.forEach((s, i) => s.set(origs[i]));
      }
      el.size = origSize;
      if (origSize === undefined) delete el.size;
    }
  }
  return null;
}

/**
 * Second order: the offender has nowhere free to go, but it has somewhere in bounds where it only bumps into one or two
 * other things, and those can step aside (two lists side by side on a phone: one goes below, the closing line moves up).
 */
function pushNeighbours(spec: any, a: number, b: number, iss: Issue, opts: CompileOptions, format: Format, deadline = Infinity): string | null {
  const { cols, rows } = CONTENT[format];
  const inGrid = (p: [number, number]) => p[0] >= 0 && p[0] <= cols && p[1] >= 0 && p[1] <= rows;
  const same = (i: Issue, j: Issue) => i.scene === j.scene && i.ids!.join(',') === j.ids!.join(',');
  const before = layoutIssues(subSpec(spec, a, b), opts);
  const pos = (iss.data?.pos ?? {}) as Record<string, [number, number]>;
  const snapshot = JSON.stringify(spec.scenes.slice(a, b + 1));
  const restore = () => spec.scenes.splice(a, b - a + 1, ...JSON.parse(snapshot));
  for (const id of iss.ids!) {
    const def = definitionOf(spec, a, b, id);
    const slots = slotsOf(spec, a, b, id);
    if (!def || !slots.length || def.el.type === 'ring' || def.el.type === 'marker') continue;
    const seen = pos[id];
    const slot = seen ? slots.reduce((best, s) => (Math.hypot(s.get()[0] - seen[0], s.get()[1] - seen[1]) < Math.hypot(best.get()[0] - seen[0], best.get()[1] - seen[1]) ? s : best), slots[0]) : slots[0];
    const orig = [...slot.get()] as [number, number];
    // Spots where the offender is clear of the edges and only overlaps things it did not overlap before.
    const spots: Array<{ p: [number, number]; partners: string[] }> = [];
    for (const [dx, dy] of OFFSETS) {
      if (spots.length >= 10 || Date.now() > deadline) break;
      const p: [number, number] = [q4(orig[0] + dx), q4(orig[1] + dy)];
      if (!inGrid(p)) continue;
      slot.set(p);
      const mine = layoutIssues(subSpec(spec, a, b), opts).filter((i) => i.ids!.includes(id));
      const partners = [...new Set(mine.flatMap((i) => i.ids!).filter((x) => x !== id))];
      if (!mine.some((i) => i.code === 'OUT_OF_BOUNDS') && partners.length >= 1 && partners.length <= 2 && !partners.some((x) => iss.ids!.includes(x))) spots.push({ p, partners });
    }
    slot.set(orig);
    for (const { p, partners } of spots) {
      if (Date.now() > deadline) break;
      slot.set(p);
      const moved: string[] = [];
      for (const partner of partners) {
        const i = layoutIssues(subSpec(spec, a, b), opts).find((x) => x.ids!.includes(id) && x.ids!.includes(partner));
        if (!i) continue;
        const m = moveOne(spec, a, b, { ...i, ids: [partner] }, opts, format, OFFSETS.slice(0, 400), false, deadline);
        if (m) moved.push(m);
      }
      const now = layoutIssues(subSpec(spec, a, b), opts);
      if (moved.length && now.length < before.length && !now.some((i) => i.ids!.includes(id)) && now.every((i) => before.some((j) => same(i, j)))) {
        return `moved "${id}" [${orig}] → [${p}] and made room: ${moved.join('; ')}`;
      }
      restore();
    }
  }
  return null;
}

export function autofixLayout(raw: unknown, opts: CompileOptions = {}, maxMoves = 40): AutofixResult {
  const spec: any = clone(raw);
  const changes: string[] = [];
  if (!spec?.scenes?.length) return { spec, changes, remaining: 0 };
  const format: Format = spec.format === '9:16' ? '9:16' : '16:9';
  const { cols, rows } = CONTENT[format];
  const started = Date.now();
  const inBudget = () => Date.now() - started < LAYOUT_BUDGET_MS;
  const key = (i: Issue) => `${i.scene}|${i.ids!.join(',')}`;
  const sameIssue = (i: Issue, j: Issue) => i.scene === j.scene && i.ids!.join(',') === j.ids!.join(',');

  // ── 1. Move the offending element(s); 2. failing that, shift or squeeze the whole diagram and tidy what that disturbs ──
  // An issue given up on is retried once another fix has changed the board around it (same chain), and not before.
  let issues = layoutIssues(spec, opts);
  const version = new Map<string, number>();
  const skip = new Map<string, number>();
  for (let pass = 0; pass < 3 && issues.length && inBudget(); pass++) {
    const n0 = changes.length;
    for (let move = 0; move < maxMoves && issues.length && inBudget(); move++) {
      const chainKey = (i: Issue) => chainOf(spec, spec.scenes.findIndex((s: any) => s.id === i.scene)).join('-');
      const iss = issues.find((i) => skip.get(key(i)) !== (version.get(chainKey(i)) ?? 0));
      if (!iss) break;
      const si = spec.scenes.findIndex((s: any) => s.id === iss.scene);
      const [a, b] = chainOf(spec, si);
      const t0 = Date.now();
      let done = moveOne(spec, a, b, iss, opts, format, OFFSETS, true, started + LAYOUT_BUDGET_MS);
      const t1 = Date.now();
      // Finished context in the way: what is dimmed and never used again is hidden instead (what a person does by hand).
      if (!done && iss.code === 'OVERLAP' && typeof iss.data?.frame === 'number') done = hideFinished(spec, iss, opts);
      const t2 = Date.now();
      if (!done && inBudget()) done = transformChain(spec, a, b, iss, opts, format, started + LAYOUT_BUDGET_MS);
      const t3 = Date.now();
      if (!done && inBudget()) done = pushNeighbours(spec, a, b, iss, opts, format, started + LAYOUT_BUDGET_MS);
      if (process.env.AUTOFIX_DEBUG) console.error(`[autofix] ${key(iss)} ${iss.code}: move ${t1 - t0}ms, hide ${t2 - t1}ms, transform ${t3 - t2}ms, push ${Date.now() - t3}ms → ${done ?? 'skip'}`);
      if (done) { changes.push(`${iss.scene}: ${done}`); version.set(`${a}-${b}`, (version.get(`${a}-${b}`) ?? 0) + 1); }
      else skip.set(key(iss), version.get(`${a}-${b}`) ?? 0);
      issues = layoutIssues(spec, opts);
    }
    if (changes.length === n0) break;
  }

  // Re-centre: shift every positioned element of a continue-chain by the validator's suggested offset.
  const centred = new Set<string>();
  for (const iss of validate(spec, opts).warnings.filter((w) => w.code === 'OFF_CENTER' && w.scene && w.data)) {
    const si = spec.scenes.findIndex((s: any) => s.id === iss.scene);
    const [a, b] = chainOf(spec, si);
    const chainKey = `${a}-${b}`;
    if (centred.has(chainKey)) continue;
    centred.add(chainKey);
    const { dx, dy } = iss.data as { dx: number; dy: number };
    const snapshot = JSON.stringify(spec.scenes.slice(a, b + 1));
    const errorsBefore = validate(spec, opts).errors.length;
    translateChain(spec, a, b, (x, y) => [q4(x + dx), q4(y + dy)]);
    if (validate(spec, opts).errors.length > errorsBefore) {
      spec.scenes.splice(a, b - a + 1, ...JSON.parse(snapshot));
    } else {
      changes.push(`${spec.scenes[si].id}: re-centred diagram by [${dx}, ${dy}]`);
    }
  }
  // Stacks too tight for their arrows: shrink the nodes a size rather than ask the model to re-lay the scene.
  for (let pass = 0; pass < 6; pass++) {
    const cramped = validate(spec, opts).warnings.filter((w) => w.code === 'ARROW_CRAMPED' && w.scene && w.ids?.length);
    let shrunk = false;
    for (const iss of cramped) {
      const sc = spec.scenes.find((s: any) => s.id === iss.scene);
      for (const id of iss.ids!) {
        const el = sc?.elements?.find((e: any) => e.id === id);
        if (!el || !Array.isArray(el.at) || el.type === 'ring') continue;
        const size = el.size ?? 'm';
        if (size === 's') continue;
        el.size = size === 'l' ? 'm' : 's';
        changes.push(`${sc.id}: resized "${id}" to ${el.size} so its arrow has room`);
        shrunk = true;
      }
    }
    if (!shrunk) break;
  }
  // Notes crossed by an arrow or crowding something: a note can go anywhere, and moving one never touches narration.
  const noteIssues = (s: any, id: string, a: number, b: number) => {
    const r = validate(subSpec(s, a, b), opts);
    return {
      mine: r.warnings.filter((w) => NOTE_PROBLEMS.has(w.code) && w.ids?.includes(id)).length + r.errors.filter((e) => LAYOUT.has(e.code) && e.ids?.includes(id)).length,
      others: r.warnings.filter((w) => NOTE_PROBLEMS.has(w.code)).length + r.errors.filter((e) => LAYOUT.has(e.code)).length,
    };
  };
  const tried = new Set<string>();
  for (let pass = 0; pass < 8; pass++) {
    const iss = validate(spec, opts).warnings.find((w) => NOTE_PROBLEMS.has(w.code) && w.scene && w.ids?.[0] && !tried.has(`${w.scene}|${w.ids[0]}`));
    if (!iss) break;
    const id = iss.ids![0];
    tried.add(`${iss.scene}|${id}`);
    const si = spec.scenes.findIndex((s: any) => s.id === iss.scene);
    const [a, b] = chainOf(spec, si);
    const owner = spec.scenes.slice(a, b + 1).find((s: any) => s.elements?.some((e: any) => e.id === id));
    const el = owner?.elements.find((e: any) => e.id === id);
    if (!el || el.type !== 'note' || !Array.isArray(el.at)) continue;
    const orig: [number, number] = [...el.at] as [number, number];
    const before = noteIssues(spec, id, a, b);
    let fixed = false;
    // Nearby first, then anywhere on the board: a note may be far from what it annotates, but never on top of it.
    const anywhere: Array<[number, number]> = [];
    for (let x = 0; x <= cols; x += 0.5) for (let y = 0; y <= rows; y += 0.5) anywhere.push([x - orig[0], y - orig[1]]);
    anywhere.sort((p, q) => Math.hypot(p[0], p[1]) - Math.hypot(q[0], q[1]));
    for (const [dx, dy] of [...OFFSETS, ...anywhere]) {
      const x = q4(orig[0] + dx);
      const y = q4(orig[1] + dy);
      if (x < 0 || x > cols || y < 0 || y > rows) continue;
      el.at = [x, y];
      const now = noteIssues(spec, id, a, b);
      if (now.mine === 0 && now.others <= before.others - before.mine) {
        changes.push(`${iss.scene}: moved "${id}" [${orig}] → [${x}, ${y}] to clear it`);
        fixed = true;
        break;
      }
    }
    if (!fixed) el.at = orig;
  }
  return { spec, changes, remaining: layoutIssues(spec, opts).length };
}

/** Apply `f` to every grid position in the chain: element `at`s and `move` targets. */
function translateChain(spec: any, a: number, b: number, f: (x: number, y: number) => [number, number]) {
  for (let k = a; k <= b; k++) {
    for (const el of spec.scenes[k].elements ?? []) if (Array.isArray(el.at)) el.at = f(el.at[0], el.at[1]);
    for (const st of spec.scenes[k].steps ?? []) if (st.do === 'move' && Array.isArray(st.to)) st.to = f(st.to[0], st.to[1]);
  }
}

/**
 * The diagram as a whole doesn't fit (a wide line under a column that reaches the face corner, a stack that runs off the bottom):
 * shift it away from the edge it crosses, or squeeze it toward its top/left so everything stays in the same arrangement.
 * Accepts the first (smallest) change that clears the issue without creating new layout errors.
 */
function transformChain(spec: any, a: number, b: number, iss: Issue, opts: CompileOptions, format: Format, deadline = Infinity): string | null {
  const { cols, rows } = CONTENT[format];
  const pts: Array<[number, number]> = [];
  for (let k = a; k <= b; k++) {
    for (const el of spec.scenes[k].elements ?? []) if (Array.isArray(el.at)) pts.push(el.at);
    for (const st of spec.scenes[k].steps ?? []) if (st.do === 'move' && Array.isArray(st.to)) pts.push(st.to);
  }
  if (pts.length < 2) return null;
  const top = Math.min(...pts.map((p) => p[1])), left = Math.min(...pts.map((p) => p[0]));
  const cx = pts.reduce((s, p) => s + p[0], 0) / pts.length, cy = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  const side = String(iss.data?.side ?? '');
  type T = { f: (x: number, y: number) => [number, number]; what: string; cost: number };
  const cands: T[] = [];
  // Away from the edge it crosses first (a wide line that spills left may still have to go up, so every direction is tried).
  const hinted: Array<[number, number]> = side === 'left' ? [[1, 0]] : side === 'right' ? [[-1, 0]] : side === 'top' ? [[0, 1]] : side === 'bottom' ? [[0, -1]] : side === 'face' ? [[0, -1], [-1, 0]] : [];
  const dirs: Array<[number, number]> = [...hinted, ...([[0, -1], [-1, 0], [1, 0], [0, 1]] as Array<[number, number]>).filter((d) => !hinted.some((h) => h[0] === d[0] && h[1] === d[1]))];
  if (iss.code !== 'OVERLAP') for (let t = 0.25; t <= 3; t += 0.25) dirs.forEach(([ux, uy], i) => cands.push({ f: (x, y) => [q4(x + ux * t), q4(y + uy * t)], what: `shifted the diagram by [${ux * t}, ${uy * t}]`, cost: t + (i < hinted.length ? 0 : 1.5) }));
  // Squeezing keeps the top row (under the heading) and the left column where they are.
  for (const s of [0.92, 0.85, 0.78, 0.7]) {
    for (const t of [0, 0.5, 1]) {
      cands.push({ f: (x, y) => [x, q4(top + (y - top) * s - t)], what: `squeezed the diagram to ${Math.round(s * 100)}% of its height${t ? ` and up by ${t}` : ''}`, cost: 2 + (1 - s) * 10 + t });
      cands.push({ f: (x, y) => [q4(left + (x - left) * s), y], what: `squeezed the diagram to ${Math.round(s * 100)}% of its width`, cost: 2.5 + (1 - s) * 10 + t });
    }
  }
  // Overlaps on a board with room: spread everything a little from its centre.
  if (iss.code === 'OVERLAP') for (const s of [1.08, 1.16, 1.25]) {
    cands.push({ f: (x, y) => [x, q4(cy + (y - cy) * s)], what: `spread the diagram to ${Math.round(s * 100)}% of its height`, cost: 2 + (s - 1) * 10 });
    cands.push({ f: (x, y) => [q4(cx + (x - cx) * s), y], what: `spread the diagram to ${Math.round(s * 100)}% of its width`, cost: 2 + (s - 1) * 10 });
  }
  cands.sort((p, q) => p.cost - q.cost);
  const snapshot = JSON.stringify(spec.scenes.slice(a, b + 1));
  const before = layoutIssues(subSpec(spec, a, b), opts);
  const allBefore = validate(subSpec(spec, a, b), opts).errors.length;
  const same = (i: Issue, j: Issue) => i.scene === j.scene && i.ids!.join(',') === j.ids!.join(',');
  const near = OFFSETS.slice(0, 220);
  for (const c of cands) {
    if (Date.now() > deadline) break;
    translateChain(spec, a, b, c.f);
    const tidied: string[] = [];
    const ok = (() => {
      for (let k = a; k <= b; k++) {
        for (const el of spec.scenes[k].elements ?? []) if (Array.isArray(el.at) && (el.at[0] < 0 || el.at[0] > cols || el.at[1] < 0 || el.at[1] > rows)) return false;
        for (const st of spec.scenes[k].steps ?? []) if (st.do === 'move' && Array.isArray(st.to) && (st.to[0] < 0 || st.to[0] > cols || st.to[1] < 0 || st.to[1] > rows)) return false;
      }
      let now = layoutIssues(subSpec(spec, a, b), opts);
      if (now.length > before.length) return false;
      // The move made room but not for the right thing yet: slide the offender into it, then nudge anything the shift disturbed.
      const leftover = [...now.filter((i) => same(i, iss)), ...now.filter((i) => !same(i, iss) && !before.some((j) => same(i, j)))];
      for (const i of leftover.slice(0, 4)) {
        if (!layoutIssues(subSpec(spec, a, b), opts).some((j) => same(i, j))) continue;
        const m = moveOne(spec, a, b, i, opts, format, near, false, deadline);
        if (m) tidied.push(m);
      }
      now = layoutIssues(subSpec(spec, a, b), opts);
      // Strictly better: the issue is gone, nothing new appeared (no element pushed off another edge), no other error either.
      return now.length < before.length && !now.some((i) => same(i, iss)) && now.every((i) => before.some((j) => same(i, j))) && validate(subSpec(spec, a, b), opts).errors.length < allBefore;
    })();
    if (ok) return [c.what, ...tidied].join('; then ');
    spec.scenes.splice(a, b - a + 1, ...JSON.parse(snapshot));
  }
  return null;
}

/**
 * Two things overlap and one of them is dimmed, i.e. finished context the narration has left behind. If nothing refers to it
 * again, hiding it (with its arrows) at the moment it was dimmed frees the space, which is what a person does by hand.
 */
function hideFinished(spec: any, iss: Issue, opts: CompileOptions): string | null {
  const si = spec.scenes.findIndex((s: any) => s.id === iss.scene);
  const [a, b] = chainOf(spec, si);
  const frame = Number(iss.data!.frame);
  const r = validate(subSpec(spec, a, b), opts);
  const ps = r.plan?.scenes[si - a];
  if (!ps) return null;
  const st = foldScene(ps, frame);
  if (process.env.AUTOFIX_DEBUG) console.error(`[autofix] hideFinished ${iss.ids!.join(',')} @${frame}: dimmed=${iss.ids!.map((id) => st.els[id]?.dimmed).join(',')}`);
  const arrowsOf = (id: string) => (spec.scenes.slice(a, b + 1).flatMap((x: any) => x.elements ?? []) as any[]).filter((e) => e.type === 'arrow' && (e.from === id || e.to === id)).map((e) => e.id);
  for (const id of iss.ids!) {
    if (!st.els[id]?.dimmed) continue;
    const mine = new Set([id, ...arrowsOf(id)]);
    const refers = (s: any) => mine.has(s.target) || (s.targets ?? []).some((t: string) => mine.has(t)) || (s.path ?? []).some((t: string) => mine.has(t)) || mine.has(s.from) || mine.has(s.to);
    // Used again later in this scene, or anywhere in the scenes that carry on from it? Then it is not finished.
    const laterHere = (ps.actions as any[]).some((x) => x.frame > frame && refers(x));
    const laterOn = spec.scenes.slice(si + 1, b + 1).some((sc: any) => (sc.steps ?? []).some(refers));
    if (laterHere || laterOn) continue;
    // The dim that put it to rest: the last one at or before this moment, searching back through the chain.
    let dimScene: any = null, dimIdx = -1, dimK = -1;
    for (let k = si; k >= a && !dimScene; k--) {
      const steps: any[] = spec.scenes[k].steps ?? [];
      for (let i = steps.length - 1; i >= 0; i--) {
        if (steps[i].do !== 'dim' || !steps[i].targets?.includes(id)) continue;
        if (k === si && !(ps.actions as any[]).some((x) => x.stepIndex === i && x.do === 'dim' && x.target === id && x.frame <= frame)) continue;
        dimScene = spec.scenes[k]; dimIdx = i; dimK = k; break;
      }
    }
    if (!dimScene) continue;
    const snapshot = JSON.stringify(spec.scenes.slice(a, b + 1));
    const errorsBefore = r.errors.length;
    const dim = dimScene.steps[dimIdx];
    // Its arrows go with it, if they exist by then (elements of later scenes in the chain don't yet).
    const existsBy = (x: string) => spec.scenes.slice(a, dimK + 1).some((sc: any) => sc.elements?.some((e: any) => e.id === x));
    const hide = { at: dim.at, do: 'hide', targets: [id, ...arrowsOf(id).filter(existsBy)] };
    dim.targets = dim.targets.filter((t: string) => t !== id);
    if (dim.targets.length) dimScene.steps.splice(dimIdx + 1, 0, hide);
    else dimScene.steps.splice(dimIdx, 1, hide);
    const after = validate(subSpec(spec, a, b), opts);
    if (after.errors.length < errorsBefore && !layoutIssues(subSpec(spec, a, b), opts).some((i) => i.scene === iss.scene && i.ids!.join(',') === iss.ids!.join(','))) {
      return `"${id}" is hidden instead of dimmed at {${dim.at}} to make room (nothing refers to it again)`;
    }
    spec.scenes.splice(a, b - a + 1, ...JSON.parse(snapshot));
  }
  return null;
}

// ─── Steps ───────────────────────────────────────────────────────────────────────

/** Char offset where spoken token `k` starts in the raw narration (same tokenisation as parseNarration). */
function tokenStart(narration: string, k: number): number | null {
  const CUE = /\{[a-z][a-z0-9-]*\}/g;
  let count = 0;
  let last = 0;
  const pieces: Array<[number, string]> = [];
  let m: RegExpExecArray | null;
  while ((m = CUE.exec(narration))) { pieces.push([last, narration.slice(last, m.index)]); last = m.index + m[0].length; }
  pieces.push([last, narration.slice(last)]);
  for (const [base, text] of pieces) {
    const W = /\S+/g;
    let w: RegExpExecArray | null;
    while ((w = W.exec(text))) {
      const word = w[0];
      if (!/[\p{L}\p{N}]/u.test(word) && count && /^[.,;:!?)\]"'’”…]+$/u.test(word)) continue; // glued to the previous token
      if (count === k) return base + w.index;
      count++;
    }
  }
  return null;
}

/** Puts `{cue}` right before spoken token `k`; null if the narration can't be marked there without changing its words. */
export function insertCue(narration: string, k: number, cue: string, pronounce: Record<string, string> = {}): string | null {
  const at = tokenStart(narration, k);
  if (at === null) return null;
  const next = `${narration.slice(0, at)}{${cue}} ${narration.slice(at)}`;
  const was = parseNarration(narration, pronounce), now = parseNarration(next, pronounce);
  return now.spokenText === was.spokenText && now.cues[cue] === k ? next : null;
}

/**
 * Steps that can't play as written: a target that isn't on screen yet is shown first; a dangling arrow is shown with its
 * endpoint (or hidden with it); a long static stretch gets a beat on a new cue. Narration words are never changed.
 */
export function autofixSteps(raw: unknown, opts: CompileOptions = {}): AutofixResult {
  const spec: any = clone(raw);
  const changes: string[] = [];
  if (!spec?.scenes?.length) return { spec, changes, remaining: 0 };
  const CODES = new Set(['TARGET_HIDDEN', 'FLOW_HIDDEN', 'ARROW_DANGLING', 'DEAD_AIR']);
  const sceneOf = (id: string) => spec.scenes.find((s: any) => s.id === id);

  for (let round = 0; round < 4; round++) {
    const r = validate(spec, opts);
    if (!r.plan) break;
    let did = false;
    // 1. Acting on something not shown: show it in the same moment, right before the step.
    const hidden = r.errors.filter((e) => (e.code === 'TARGET_HIDDEN' || e.code === 'FLOW_HIDDEN') && e.scene && typeof e.data?.stepIndex === 'number');
    const byScene = new Map<string, Map<number, Set<string>>>();
    for (const e of hidden) {
      const m = byScene.get(e.scene!) ?? new Map<number, Set<string>>();
      const set = m.get(Number(e.data!.stepIndex)) ?? new Set<string>();
      for (const id of e.data!.ids as string[]) set.add(id);
      m.set(Number(e.data!.stepIndex), set);
      byScene.set(e.scene!, m);
    }
    for (const [sceneId, m] of byScene) {
      const sc = sceneOf(sceneId);
      if (!sc?.steps) continue;
      // Later steps first, so earlier insertions don't shift the indexes still to come.
      for (const idx of [...m.keys()].sort((p, q) => q - p)) {
        const step = sc.steps[idx];
        if (!step) continue;
        const ids = [...m.get(idx)!];
        sc.steps.splice(idx, 0, { at: step.at, do: 'show', targets: ids });
        changes.push(`${sceneId}: added show ${ids.map((i) => `"${i}"`).join(', ')} before the ${step.do} at {${step.at}} that needs it`);
        did = true;
      }
    }
    // 2. A visible arrow whose endpoint isn't: show the endpoint with the arrow, or hide the arrow with the endpoint.
    const seenArrow = new Set<string>();
    for (const e of r.errors.filter((x) => x.code === 'ARROW_DANGLING' && x.scene && x.data?.arrow)) {
      const { arrow, missing, frame } = e.data as { arrow: string; missing: string; frame: number };
      if (seenArrow.has(`${e.scene}|${arrow}`)) continue;
      seenArrow.add(`${e.scene}|${arrow}`);
      const si = spec.scenes.findIndex((s: any) => s.id === e.scene);
      const sc = spec.scenes[si], ps = r.plan.scenes[si];
      if (!sc?.steps || !ps) continue;
      const acts = ps.actions as any[];
      const lastOf = (pred: (x: any) => boolean) => [...acts].filter((x) => x.frame <= frame && pred(x)).pop();
      const shownMissing = lastOf((x) => x.do === 'show' && x.target === missing);
      const hidMissing = lastOf((x) => x.do === 'hide' && x.target === missing);
      const shownArrow = lastOf((x) => x.do === 'show' && x.target === arrow);
      const el = ps.elements.find((x) => x.id === missing);
      if (hidMissing && (!shownMissing || hidMissing.frame >= shownMissing.frame)) {
        const step = sc.steps[hidMissing.stepIndex];
        if (step?.do === 'hide' && !step.targets.includes(arrow)) { step.targets.push(arrow); changes.push(`${e.scene}: arrow "${arrow}" is hidden with "${missing}" at {${step.at}}`); did = true; }
      } else if (!shownMissing && !el?.initiallyVisible && shownArrow) {
        const step = sc.steps[shownArrow.stepIndex];
        if (step?.do === 'show' && !step.targets.includes(missing)) { step.targets.unshift(missing); changes.push(`${e.scene}: "${missing}" is shown with its arrow "${arrow}" at {${step.at}}`); did = true; }
      }
    }
    if (!did) break;
  }

  // 3. Dead air: a beat every ≤ 7 s through the gap, on a cue placed at the nearest word, aimed at what the words are about.
  const r = validate(spec, opts);
  if (r.plan) {
    for (const e of r.errors.filter((x) => x.code === 'DEAD_AIR' && x.scene && x.data)) {
      const si = spec.scenes.findIndex((s: any) => s.id === e.scene);
      const sc = spec.scenes[si], ps = r.plan.scenes[si], fps = r.plan.fps;
      if (!sc?.narration || !ps) continue;
      const { from, to } = e.data as { from: number; to: number };
      const beats = Math.ceil((to - from) / fps / 7) - 1;
      if (beats < 1) continue;
      const taken = new Set(Object.keys(parseNarration(sc.narration, spec.pronounce).cues));
      let n = 0;
      const added: string[] = [];
      for (let i = 1; i <= beats; i++) {
        const f = from + ((to - from) * i) / (beats + 1);
        // the word nearest the beat, well inside the gap
        let k = -1;
        ps.words.forEach((w, idx) => { if (/[\p{L}\p{N}]/u.test(w.text) && w.startFrame > from + fps / 2 && w.startFrame < to - fps / 2 && (k < 0 || Math.abs(w.startFrame - f) < Math.abs(ps.words[k].startFrame - f))) k = idx; });
        if (k < 0) continue;
        const st = foldScene(ps, ps.words[k].startFrame);
        const visible = ps.elements.filter((el) => st.els[el.id]?.visible && !st.els[el.id].dimmed && isPlaced(el.spec) && (el.spec as any).style !== 'stamp');
        if (!visible.length) continue;
        const said = new Set(ps.words.slice(Math.max(0, k - 6), k + 7).map((w) => stem(w.text)).filter(Boolean));
        const scored = visible.map((el) => ({ el, score: [...screenWords(effectiveSpec(el, st.els[el.id]))].filter((w) => said.has(w)).length }));
        const best = scored.reduce((p, q) => (q.score > p.score ? q : p));
        const target = best.score > 0 ? best.el : visible.reduce((p, q) => ((st.els[q.id].shownAt ?? -1) >= (st.els[p.id].shownAt ?? -1) ? q : p));
        let cue = `beat-${++n}`;
        while (taken.has(cue)) cue = `beat-${++n}`;
        const narration = insertCue(sc.narration, k, cue, spec.pronounce);
        if (!narration) continue;
        sc.narration = narration;
        taken.add(cue);
        sc.steps.push(best.score > 0 ? { at: cue, do: 'highlight', target: target.id, for: 2.5 } : { at: cue, do: 'pulse', target: target.id });
        added.push(`${best.score > 0 ? 'highlight' : 'pulse'} "${target.id}" at new cue {${cue}} ("${ps.words[k].text}")`);
      }
      if (added.length) changes.push(`${e.scene}: ${((to - from) / fps).toFixed(0)}s with no visual change → ${added.join('; ')}`);
    }
  }
  return { spec, changes, remaining: validate(spec, opts).errors.filter((e) => CODES.has(e.code)).length };
}

/** Text → steps → layout, in the order each one makes the next easier. */
export function autofix(raw: unknown, opts: CompileOptions = {}): AutofixResult {
  const text = autofixText(raw, opts);
  const steps = autofixSteps(text.spec, opts);
  const layout = autofixLayout(steps.spec, opts);
  return { spec: layout.spec, changes: [...text.changes, ...steps.changes, ...layout.changes], remaining: validate(layout.spec, opts).errors.length };
}

// ─── Text fitting ────────────────────────────────────────────────────────────────
// Models count characters badly (they see tokens), so "31 chars, max 30" can survive several repair rounds.
// On-screen text is a label; shortening it never desyncs narration, so the harness does it deterministically.

const ABBREV: Array<[RegExp, string]> = [
  [/\s+and\s+/gi, ' & '], [/\bthird[- ]party\b/gi, '3rd-party'], [/\s*=\s*/g, '='], [/\s*->\s*/g, '→'],
  [/\bwith\b/gi, 'w/'], [/\bwithout\b/gi, 'w/o'], [/\bconfiguration\b/gi, 'config'], [/\bapplication(s?)\b/gi, 'app$1'],
  [/\bdatabase(s?)\b/gi, 'DB$1'], [/\bmilliseconds?\b/gi, 'ms'], [/\bseconds?\b/gi, 's'], [/\bnumber\b/gi, '#'],
  [/\bversus\b/gi, 'vs'], [/\bthrough\b/gi, 'thru'], [/[.]$/, ''],
];

export function shortenText(text: string, max: number): string {
  const len = (s: string) => [...s].length;
  let t = text.trim().replace(/\s+/g, ' ');
  if (len(t) <= max) return t;
  for (const [re, to] of ABBREV) { t = t.replace(re, to).replace(/\s+/g, ' ').trim(); if (len(t) <= max) return t; }
  t = t.replace(/^(the|a|an)\s+/i, '').replace(/\s+(the|a|an)\s+/gi, ' ');
  if (len(t) <= max) return t;
  // cut at a word boundary, leaving room for the ellipsis
  const chars = [...t].slice(0, max - 1).join('');
  const cut = chars.lastIndexOf(' ');
  const head = (cut >= Math.floor(max * 0.5) ? chars.slice(0, cut) : chars).replace(/[\s,;:&=→\-–]+$/, '');
  return `${head}…`;
}

export function autofixText(raw: unknown, opts: CompileOptions = {}): AutofixResult {
  const spec: any = clone(raw);
  const changes: string[] = [];
  for (const iss of validate(spec, opts).errors) {
    if (iss.code !== 'TEXT_TOO_LONG' || !Array.isArray(iss.data?.path)) continue;
    const path = iss.data!.path as Array<string | number>;
    const max = Number(iss.data!.max);
    let parent: any = spec;
    for (const k of path.slice(0, -1)) parent = parent?.[k];
    const key = path[path.length - 1];
    if (!parent || typeof parent[key] !== 'string') continue;
    const before = parent[key];
    parent[key] = shortenText(before, max);
    changes.push(`${iss.where}: "${before}" → "${parent[key]}"`);
  }
  return { spec, changes, remaining: validate(spec, opts).errors.filter((e) => e.code === 'TEXT_TOO_LONG').length };
}
