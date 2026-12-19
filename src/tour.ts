/**
 * First-visit tour: dims the page and lights up one part of the studio at a time, with a short note on what it does.
 * Targets are elements marked `data-tour="<id>"`; a step whose target isn't on screen is skipped. Shown once per
 * browser (localStorage), and again from the "Tour" button in the header.
 */
import { html, render, nothing } from 'lit-html';

type Step = { target: string; title: string; text: string };

const STEPS: Step[] = [
  { target: 'modes', title: 'Choose what to create', text: 'Switch between Explainer (animated whiteboard breakdowns), Marketing Ad (high-converting ads with live site screenshots), or Batch (up to 10 videos at once).' },
  { target: 'topic', title: 'Start with a topic or URL', text: 'Type a topic, brief, or paste any product URL. In Marketing Ad mode, Studio automatically photographs your site and zooms/highlights key features.' },
  { target: 'shape', title: 'Set format, voice & brand', text: 'Pick 9:16 for Reels/Shorts or 16:9 for YouTube, choose an AI voice (or record your own), and select your Brand Kit.' },
  { target: 'advanced', title: 'Optional style controls', text: 'Auto picks clean themes and captions for you. Expand this anytime to customize themes, captions, Proof mode, or Photo Story mode.' },
  { target: 'generate', title: 'Generate your video', text: 'Hit Generate Video to render end-to-end in the cloud (~4 min), or open any video in Node Studio to add B-roll, music, and 3 A/B hook variants.' },
  { target: 'brandkits', title: 'Your Brand Kits', text: 'Upload your logo, pick brand colors, and set your CTA headline & URL so every video finishes with your own branded outro.' },
  { target: 'tutorials', title: 'Tutorials & playbooks', text: 'Open step-by-step guides for Marketing Ads, Explainers, Brand Kits, and Node Studio anytime from here.' },
  { target: 'library', title: 'Your private library', text: 'Everything you make appears here — only you can see it. Click any video to watch, download, or open in Node Studio.' },
  { target: 'calendar', title: 'Schedule & publish', text: 'Plan posts for TikTok, YouTube, and Instagram with auto-generated captions and hashtags.' },
];

const SEEN_KEY = 'studio-tour-v2';
let host: HTMLDivElement | null = null;
let index = 0;
let steps: Step[] = [];
let beforeStart: (() => void) | undefined;

/** The visible element for a step (the phone and desktop layouts each mark their own copy). */
function targetOf(step: Step): HTMLElement | null {
  const all = [...document.querySelectorAll<HTMLElement>(`[data-tour="${step.target}"]`)];
  return all.find((el) => el.offsetParent !== null || getComputedStyle(el).position === 'fixed') ?? null;
}

export function tourSeen() { return localStorage.getItem(SEEN_KEY) === 'done'; }

/** `prepare` puts the page in the state the tour describes (library view, single-video composer). */
export function startTour(prepare?: () => void) {
  beforeStart = prepare;
  beforeStart?.();
  index = 0;
  // Let the page draw before measuring it.
  requestAnimationFrame(() => {
    steps = STEPS.filter((s) => targetOf(s));
    if (!steps.length) return;
    if (!host) {
      host = document.createElement('div');
      document.body.appendChild(host);
      window.addEventListener('resize', place);
      window.addEventListener('scroll', place, true);
      window.addEventListener('keydown', onKey);
    }
    show();
  });
}

function finish() {
  localStorage.setItem(SEEN_KEY, 'done');
  if (host) {
    render(nothing, host);
    host.remove();
    host = null;
  }
  window.removeEventListener('resize', place);
  window.removeEventListener('scroll', place, true);
  window.removeEventListener('keydown', onKey);
}

function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') finish();
  else if (e.key === 'ArrowRight' || e.key === 'Enter') { e.preventDefault(); go(1); }
  else if (e.key === 'ArrowLeft') go(-1);
}

function go(delta: number) {
  const next = index + delta;
  if (next >= steps.length) return finish();
  if (next < 0) return;
  index = next;
  show();
}

function show() {
  const el = targetOf(steps[index]);
  if (!el) { // the page changed under the tour: skip what's gone
    steps.splice(index, 1);
    if (index >= steps.length) return finish();
    return show();
  }
  const r = el.getBoundingClientRect();
  if (r.top < 70 || r.bottom > window.innerHeight - 90) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  place();
  setTimeout(place, 350); // after the smooth scroll settles
  host?.querySelector<HTMLButtonElement>('[data-next]')?.focus();
}

function place() {
  if (!host || !steps[index]) return;
  const step = steps[index];
  const el = targetOf(step);
  if (!el) return;
  const pad = 8;
  const r = el.getBoundingClientRect();
  const box = { top: r.top - pad, left: r.left - pad, width: r.width + pad * 2, height: r.height + pad * 2 };
  const phone = window.innerWidth < 640;
  const cardW = Math.min(340, window.innerWidth - 24);
  const below = box.top + box.height + 12;
  const roomBelow = window.innerHeight - below > 190;
  const cardStyle = phone
    ? 'left:12px;right:12px;bottom:calc(16px + env(safe-area-inset-bottom))'
    : `width:${cardW}px;left:${Math.max(12, Math.min(window.innerWidth - cardW - 12, box.left))}px;${roomBelow ? `top:${below}px` : `bottom:${window.innerHeight - box.top + 12}px`}`;
  const last = index === steps.length - 1;
  render(html`
    <div class="fixed inset-0 z-[100]" role="dialog" aria-modal="true" aria-labelledby="tour-title">
      <!-- clicks outside the card do nothing, so the tour can't be lost by accident -->
      <div class="absolute inset-0"></div>
      <div class="fixed rounded-xl ring-2 ring-white/90 transition-all duration-300 pointer-events-none"
        style="top:${box.top}px;left:${box.left}px;width:${box.width}px;height:${box.height}px;box-shadow:0 0 0 9999px rgba(0,0,0,.72)"></div>
      <div class="fixed rounded-2xl bg-zinc-900 border border-zinc-700 shadow-2xl p-4 space-y-3 animate-rise" style=${cardStyle}>
        <div class="flex items-center justify-between gap-3">
          <h2 id="tour-title" class="text-sm font-semibold text-white">${step.title}</h2>
          <span class="text-[11px] font-mono text-zinc-500 tabular-nums">${index + 1} / ${steps.length}</span>
        </div>
        <p class="text-sm leading-relaxed text-zinc-300">${step.text}</p>
        <div class="flex items-center gap-2 pt-1">
          ${last ? nothing : html`<button type="button" class="py-2 text-xs text-zinc-500 hover:text-white" @click=${finish}>Skip tour</button>`}
          <span class="flex-1"></span>
          ${index > 0 ? html`<button type="button" class="rounded-lg border border-zinc-700 px-3 py-2 text-xs text-zinc-200 hover:border-zinc-500" @click=${() => go(-1)}>Back</button>` : nothing}
          <button type="button" data-next class="rounded-lg bg-white px-4 py-2 text-xs font-semibold text-black hover:bg-zinc-200" @click=${() => go(1)}>${last ? 'Got it' : 'Next'}</button>
        </div>
      </div>
    </div>`, host);
}
