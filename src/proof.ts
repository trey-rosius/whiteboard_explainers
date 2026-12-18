/**
 * Proof style in the composer: the creator talks to camera between the real sources. Each source is a page (with the
 * exact sentences to highlight) or a screenshot the creator uploads, cropped here in the browser first.
 */
import { explainer } from 'aws-blocks';
import { html, nothing } from 'lit-html';

export interface ProofRow {
  id: string;
  label: string;
  url: string;
  /** One sentence per line, copied exactly from the page. */
  quotes: string;
  shot?: { preview: string; key?: string; status: 'uploading' | 'done' | 'error'; error?: string };
}

type Box = { x: number; y: number; w: number; h: number };
interface CropState { rowId: string; src: string; img: HTMLImageElement; box: Box }

const MAX_SOURCES = 8;
const MAX_EDGE = 2400;
const newRow = (): ProofRow => ({ id: Math.random().toString(36).slice(2, 9), label: '', url: '', quotes: '' });

export const proof = { on: false, rows: [newRow()] as ProofRow[], crop: null as CropState | null };

let draw: () => void = () => {};
export function initProof(d: () => void) { draw = d; }

const isUrl = (s: string) => /^https?:\/\/\S+$/i.test(s.trim());
const ready = (r: ProofRow) => r.label.trim() && (r.shot ? r.shot.status === 'done' : isUrl(r.url));

/** Why Generate is off, or '' when the sources are fine. */
export function proofBlocker(): string {
  const used = proof.rows.filter((r) => r.label.trim() || r.url.trim() || r.shot);
  if (!used.length) return 'Add at least one source: a page link or a screenshot.';
  if (used.some((r) => r.shot?.status === 'uploading')) return 'Wait for the screenshots to finish uploading.';
  if (used.some((r) => r.shot?.status === 'error')) return 'A screenshot failed to upload: remove it or try again.';
  if (used.some((r) => !r.label.trim())) return 'Give every source a tag, e.g. "Anthropic" or "X post".';
  if (used.some((r) => !r.shot && !isUrl(r.url))) return 'Each source needs a page link (https://…) or a screenshot.';
  return '';
}

/** What the start request sends. */
export function proofSources() {
  return proof.rows.filter(ready).map((r) => ({
    label: r.label.trim().slice(0, 24),
    ...(isUrl(r.url) ? { url: r.url.trim() } : {}),
    ...(r.shot?.key ? { image: r.shot.key } : { quotes: r.quotes.split('\n').map((q) => q.trim()).filter(Boolean).slice(0, 4) }),
  }));
}

export function resetProof() {
  for (const r of proof.rows) if (r.shot) URL.revokeObjectURL(r.shot.preview);
  proof.rows = [newRow()];
}

// ─── Cropping and upload ──────────────────────────────────────────────────────

/** A real file input per source (a label opens it), so the picker works everywhere, including drag and drop onto it. */
const fileInput = (rowId: string) => html`<input id="proof-file-${rowId}" type="file" accept="image/png,image/jpeg" class="sr-only"
  @change=${(e: Event) => { const el = e.target as HTMLInputElement; const f = el.files?.[0]; el.value = ''; if (f) openCrop(rowId, f); }} />`;
const pickLabel = (rowId: string, text: string, cls: string) => html`<label for="proof-file-${rowId}" class="cursor-pointer ${cls}">${text}</label>`;

function openCrop(rowId: string, file: File) {
  const src = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => { proof.crop = { rowId, src, img, box: { x: 0, y: 0, w: 1, h: 1 } }; draw(); };
  img.onerror = () => { URL.revokeObjectURL(src); setShotError(rowId, 'This image could not be read. Use a PNG or JPEG.'); };
  img.src = src;
}

function closeCrop() {
  if (proof.crop) URL.revokeObjectURL(proof.crop.src);
  proof.crop = null; draw();
}

function setShotError(rowId: string, error: string) {
  const row = proof.rows.find((r) => r.id === rowId);
  if (row) { row.shot = { preview: row.shot?.preview ?? '', status: 'error', error }; draw(); }
}

async function confirmCrop() {
  const c = proof.crop;
  if (!c) return;
  const { img, box } = c;
  const sx = Math.round(box.x * img.naturalWidth), sy = Math.round(box.y * img.naturalHeight);
  const sw = Math.max(1, Math.round(box.w * img.naturalWidth)), sh = Math.max(1, Math.round(box.h * img.naturalHeight));
  const scale = Math.min(1, MAX_EDGE / Math.max(sw, sh));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(sw * scale); canvas.height = Math.round(sh * scale);
  canvas.getContext('2d')!.drawImage(img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  closeCrop();
  // PNG keeps screenshot text sharp; a huge one goes as a high-quality JPEG instead.
  let blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'));
  if (blob && blob.size > 12 * 1024 * 1024) blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.92));
  const row = proof.rows.find((r) => r.id === c.rowId);
  if (!row) return;
  if (!blob) { setShotError(row.id, 'This image could not be cropped.'); return; }
  if (row.shot) URL.revokeObjectURL(row.shot.preview);
  row.shot = { preview: URL.createObjectURL(blob), status: 'uploading' };
  draw();
  try {
    const { url, key, contentType } = (await explainer.proofUploadUrl({ type: blob.type, size: blob.size })) as { url: string; key: string; contentType: string };
    const res = await fetch(url, { method: 'PUT', headers: { 'Content-Type': contentType }, body: blob });
    if (!res.ok) throw new Error(`Upload failed (${res.status}). Check your connection and try again.`);
    if (row.shot) { row.shot.key = key; row.shot.status = 'done'; }
  } catch (e: any) {
    if (row.shot) { row.shot.status = 'error'; row.shot.error = e?.message ?? String(e); }
  }
  draw();
}

/** Dragging the crop box (move) or one of its corners (resize), in fractions of the shown image. */
function startDrag(e: PointerEvent, mode: 'move' | 'nw' | 'ne' | 'sw' | 'se') {
  const c = proof.crop;
  const frame = document.getElementById('proof-crop-img')?.getBoundingClientRect();
  if (!c || !frame) return;
  e.preventDefault(); e.stopPropagation();
  const start = { ...c.box }, x0 = e.clientX, y0 = e.clientY;
  const MIN = 0.05;
  const move = (ev: PointerEvent) => {
    const dx = (ev.clientX - x0) / frame.width, dy = (ev.clientY - y0) / frame.height;
    let { x, y, w, h } = start;
    if (mode === 'move') {
      x = Math.min(1 - w, Math.max(0, x + dx)); y = Math.min(1 - h, Math.max(0, y + dy));
    } else {
      if (mode.includes('w')) { const nx = Math.min(x + w - MIN, Math.max(0, x + dx)); w += x - nx; x = nx; }
      if (mode.includes('e')) w = Math.min(1 - x, Math.max(MIN, w + dx));
      if (mode.includes('n')) { const ny = Math.min(y + h - MIN, Math.max(0, y + dy)); h += y - ny; y = ny; }
      if (mode.includes('s')) h = Math.min(1 - y, Math.max(MIN, h + dy));
    }
    c.box = { x, y, w, h }; draw();
  };
  const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

export function cropModal() {
  const c = proof.crop;
  if (!c) return nothing;
  const b = c.box;
  const pct = (v: number) => `${(v * 100).toFixed(3)}%`;
  const handle = (mode: 'nw' | 'ne' | 'sw' | 'se') => html`<div
    class="absolute w-5 h-5 -m-2.5 rounded-full bg-white border-2 border-pink-500 touch-none ${mode === 'nw' || mode === 'se' ? 'cursor-nwse-resize' : 'cursor-nesw-resize'}"
    style="left:${mode.includes('w') ? '0' : '100%'};top:${mode.includes('n') ? '0' : '100%'}"
    @pointerdown=${(e: PointerEvent) => startDrag(e, mode)}></div>`;
  return html`
    <div class="fixed inset-0 z-[90] bg-black/85 flex flex-col items-center justify-center gap-4 p-4" role="dialog" aria-modal="true" aria-label="Crop the screenshot">
      <p class="text-sm text-zinc-300 text-center max-w-md">Drag the box over the part people should read. Tight crops read best on a phone.</p>
      <div id="proof-crop-img" class="relative select-none" style="max-width:min(92vw,900px)">
        <img src=${c.src} class="block max-h-[68vh] max-w-full" draggable="false" alt="" />
        <div class="absolute inset-0 pointer-events-none" style="background:rgba(0,0,0,0.5);clip-path:polygon(0 0,100% 0,100% 100%,0 100%,0 0,${pct(b.x)} ${pct(b.y)},${pct(b.x)} ${pct(b.y + b.h)},${pct(b.x + b.w)} ${pct(b.y + b.h)},${pct(b.x + b.w)} ${pct(b.y)},${pct(b.x)} ${pct(b.y)})"></div>
        <div class="absolute border-2 border-pink-500 cursor-move touch-none" style="left:${pct(b.x)};top:${pct(b.y)};width:${pct(b.w)};height:${pct(b.h)}"
          @pointerdown=${(e: PointerEvent) => startDrag(e, 'move')}>
          ${handle('nw')}${handle('ne')}${handle('sw')}${handle('se')}
        </div>
      </div>
      <div class="flex flex-wrap justify-center gap-2">
        <button type="button" class="rounded-xl border border-zinc-700 px-4 py-2 text-xs text-zinc-300 hover:text-white" @click=${closeCrop}>Cancel</button>
        <button type="button" class="rounded-xl border border-zinc-700 px-4 py-2 text-xs text-zinc-300 hover:text-white" @click=${() => { c.box = { x: 0, y: 0, w: 1, h: 1 }; draw(); }}>Whole image</button>
        <button type="button" class="rounded-xl bg-white text-black px-5 py-2 text-xs font-semibold hover:bg-zinc-200" @click=${confirmCrop}>Crop and add</button>
      </div>
    </div>`;
}

// ─── The sources list ─────────────────────────────────────────────────────────

const field = 'w-full bg-black border border-zinc-800 rounded-xl px-3 py-2 text-sm text-white placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500';

function rowView(r: ProofRow, i: number) {
  const set = (k: 'label' | 'url' | 'quotes') => (e: Event) => { r[k] = (e.target as HTMLInputElement).value; draw(); };
  const s = r.shot;
  return html`
    <div class="rounded-xl border border-zinc-800 p-3 space-y-2" data-proof-row=${r.id}>
      <div class="flex gap-2">
        <input class="${field} sm:max-w-[12rem]" placeholder="Tag, e.g. Anthropic" maxlength="24" .value=${r.label} @input=${set('label')} />
        <input class=${field} placeholder=${s ? 'Page link (optional): shown as the site' : 'Page link: https://…'} .value=${r.url} @input=${set('url')} />
        ${proof.rows.length > 1 ? html`<button type="button" class="px-2 text-zinc-500 hover:text-rose-400" title="Remove this source" aria-label="Remove source ${i + 1}"
          @click=${() => { if (r.shot) URL.revokeObjectURL(r.shot.preview); proof.rows = proof.rows.filter((x) => x !== r); draw(); }}>✕</button>` : nothing}
      </div>
      ${s ? html`
        <div class="flex items-center gap-3">
          ${s.preview ? html`<img src=${s.preview} class="h-20 max-w-[10rem] object-contain rounded-lg border border-zinc-800 bg-white" alt="Screenshot ${i + 1}" />` : nothing}
          <div class="text-xs ${s.status === 'error' ? 'text-rose-400' : 'text-zinc-400'}">
            ${s.status === 'uploading' ? 'Uploading…' : s.status === 'error' ? s.error : 'Screenshot added: shown whole on its card, no highlighter.'}
          </div>
          <div class="ml-auto flex gap-2">
            ${pickLabel(r.id, 'Replace', 'text-xs text-zinc-400 hover:text-white')}
            <button type="button" class="text-xs text-zinc-400 hover:text-rose-400" @click=${() => { URL.revokeObjectURL(s.preview); r.shot = undefined; draw(); }}>Remove</button>
          </div>
        </div>`
      : html`
        <textarea rows="2" class="${field} resize-none" placeholder="Sentences to highlight, one per line, copied exactly from the page (optional)"
          .value=${r.quotes} @input=${set('quotes')}></textarea>
        ${pickLabel(r.id, '+ or upload a screenshot instead (PNG or JPEG)', 'inline-block text-xs font-mono text-zinc-400 hover:text-white')}`}
      ${fileInput(r.id)}
    </div>`;
}

export function proofFields() {
  return html`
    <div class="space-y-2" data-tour="proof">
      <div class="text-[11px] font-mono uppercase tracking-wider text-zinc-500">Sources · <span class="normal-case tracking-normal text-zinc-400">you talk to camera; these appear as cards between your lines</span></div>
      ${proof.rows.map(rowView)}
      ${proof.rows.length < MAX_SOURCES ? html`<button type="button" class="text-xs font-mono text-zinc-400 hover:text-white" @click=${() => { proof.rows = [...proof.rows, newRow()]; draw(); }}>+ add source</button>` : nothing}
    </div>`;
}
