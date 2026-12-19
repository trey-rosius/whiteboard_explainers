/**
 * Interactive New-User Tutorials Modal (`src/tutorials.ts`).
 *
 * Gives first-time testers clear, step-by-step walkthroughs for every workflow
 * (Marketing Ads with live site screenshots, Whiteboard Explainers, Brand Kits,
 * and Node Studio A/B Hook Variants) with one-click "Try it" actions.
 * Closes strictly via the ✕ Close button (never on backdrop click).
 */
import { html, render, nothing } from 'lit-html';

export interface TutorialActions {
  onTryMarketing: () => void;
  onTryExplainer: () => void;
  onOpenBrandKits: () => void;
  onStartTour: () => void;
}

interface Guide {
  id: string;
  badge: string;
  title: string;
  duration: string;
  summary: string;
  steps: Array<{ heading: string; body: string }>;
  tip: string;
  ctaLabel: string;
  run: (actions: TutorialActions) => void;
}

const GUIDES: Guide[] = [
  {
    id: 'marketing',
    badge: '01 · ADS & LAUNCHES',
    title: 'Turn any product URL into a Marketing Ad',
    duration: '2 min setup · ~4 min render',
    summary:
      'Paste any public website link and Studio scrapes the page, writes a direct-response script, photographs live feature sections with headless Chrome, and zooms/highlights them inside your ad.',
    steps: [
      {
        heading: 'Switch to "Marketing Ad"',
        body: 'In the main composer, click the Marketing Ad tab and paste a product URL (for example, https://yourproduct.com) or a short offer brief.',
      },
      {
        heading: 'Pick a Preset, Brand Kit & Language',
        body: 'Choose PAS Ad (30–45s), Product Launch (45–60s), Case Study, or Listicle — in English (EN) or French (FR), 9:16 vertical or 16:9 widescreen.',
      },
      {
        heading: 'Click Generate Video',
        body: 'Studio extracts 2–3 verbatim feature lines from your site, captures real screenshots, voices the ad with consistent ElevenLabs narration, and renders your finished MP4.',
      },
    ],
    tip: 'Want to tweak the script or test 3 different opening hooks before rendering? Click "Open in Node Studio" instead of Generate Video.',
    ctaLabel: 'Try Marketing Ad →',
    run: (a) => a.onTryMarketing(),
  },
  {
    id: 'explainer',
    badge: '02 · EXPLAINERS',
    title: 'Create a Whiteboard Explainer or Batch',
    duration: '1 min setup · ~4–6 min render',
    summary:
      'Turn any technical concept, news article, or headline into an animated whiteboard explainer with fact-checked research, synchronized narration, and visual QA.',
    steps: [
      {
        heading: 'Enter a topic or link',
        body: 'Stay on the Explainer tab and type a topic (e.g., "How consistent hashing works") or paste an article link. The research swarm verifies facts automatically.',
      },
      {
        heading: 'Choose Format, Length & Voice',
        body: 'Pick 16:9 (YouTube) or 9:16 (Shorts/Reels), select length, and choose either an AI voice or "My own voice (record)" to narrate scene-by-scene yourself.',
      },
      {
        heading: 'Customize style (optional)',
        body: 'Expand "Customize style, captions & advanced" whenever you want a specific chalkboard/paper theme, caption style, Proof mode, or Photo Story mode.',
      },
    ],
    tip: 'Need multiple videos at once? Switch to the Batch tab and paste up to 10 topics (one per line) to queue them all in parallel.',
    ctaLabel: 'Try Explainer →',
    run: (a) => a.onTryExplainer(),
  },
  {
    id: 'brand-kits',
    badge: '03 · BRANDING',
    title: 'Set up your own Brand Kit',
    duration: '60 sec setup',
    summary:
      'Make every video look unmistakably yours. Upload a PNG/SVG logo, choose your brand palette, and set a custom CTA headline & URL for the closing end-card.',
    steps: [
      {
        heading: 'Open Brand Kits from the top bar',
        body: 'Click "Brand Kits" in the header and press "+ New Brand Kit" to create a profile for your product, company, or client.',
      },
      {
        heading: 'Upload logo & pick colors',
        body: 'Upload a transparent PNG or SVG logo (or enter a short watermark badge), pick Primary & Accent hex colors, and preview your live end-card in real time.',
      },
      {
        heading: 'Select it in the Composer or Node Studio',
        body: 'Pick your saved Brand Kit from the Brand Kit dropdown — every rendered video automatically applies your watermark and animated CTA outro.',
      },
    ],
    tip: 'You can keep unlimited Brand Kits for different products or clients. The default EduCloud Academy kit always remains safe as a fallback.',
    ctaLabel: 'Open Brand Kits →',
    run: (a) => a.onOpenBrandKits(),
  },
  {
    id: 'node-studio',
    badge: '04 · CREATIVE IDE',
    title: 'Upgrade videos & A/B test hooks in Node Studio',
    duration: 'Optional Phase 2',
    summary:
      'Open any finished video in Node Studio to inspect every stage as a visual node graph — swap models, add Veo B-roll or Lyria music, or branch 3 A/B hooks without re-rendering cached assets.',
    steps: [
      {
        heading: 'Click "Open in Node Studio" on any video',
        body: 'Every video in your Library has an "Open in Node Studio" button that loads its full Source → Script → Storyboard → Voice / Visual / Music → Render graph.',
      },
      {
        heading: 'Layer B-Roll & Music (without breaking diagrams)',
        body: 'Generate copy-ready prompts for Nano Banana 3, Veo 4K, or Lyria 3 and drag-and-drop your generated clips onto the Visual or Music nodes. By default, video B-roll plays behind the Title Card so your diagrams stay 100% pure.',
      },
      {
        heading: 'One-click "⚡ Generate 3 Hook Variants"',
        body: 'Click the Script node and hit "⚡ Generate 3 Hook Variants" to branch Pain Point, Bold Stat, and Contrarian openings that share your already-cached Visual and Music nodes.',
      },
    ],
    tip: 'Only changed nodes re-run — cached upstream stages skip automatically so iterations are fast and cheap.',
    ctaLabel: 'Start Interactive Tour →',
    run: (a) => a.onStartTour(),
  },
];

let host: HTMLDivElement | null = null;
let activeId = GUIDES[0].id;
let currentActions: TutorialActions | null = null;

export function closeTutorials() {
  if (!host) return;
  render(nothing, host);
  host.remove();
  host = null;
  currentActions = null;
}

export function openTutorials(actions: TutorialActions, initialGuideId?: string) {
  currentActions = actions;
  if (initialGuideId && GUIDES.some((g) => g.id === initialGuideId)) {
    activeId = initialGuideId;
  }
  if (!host) {
    host = document.createElement('div');
    document.body.appendChild(host);
  }
  draw();
}

function draw() {
  if (!host || !currentActions) return;
  const actions = currentActions;
  const guide = GUIDES.find((g) => g.id === activeId) ?? GUIDES[0];

  render(
    html`
      <div class="fixed inset-0 z-[90] flex items-center justify-center bg-black/75 backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="Studio Tutorials">
        <div class="w-full max-w-4xl max-h-[88vh] flex flex-col rounded-2xl border border-white/15 bg-[#0D0E14] text-white shadow-2xl overflow-hidden animate-rise">
          <!-- Header -->
          <div class="flex items-center justify-between px-6 py-4 border-b border-white/10">
            <div>
              <div class="text-[10px] font-mono uppercase tracking-widest text-[#FB923C]">Getting Started</div>
              <h2 class="text-base font-semibold text-white">Studio Tutorials & Playbooks</h2>
            </div>
            <div class="flex items-center gap-2">
              <button
                type="button"
                class="rounded-lg border border-white/10 px-3 py-1.5 text-xs text-zinc-300 hover:bg-white/10 hover:text-white transition"
                @click=${() => { closeTutorials(); actions.onStartTour(); }}
              >Interactive Tour</button>
              <button
                type="button"
                class="rounded-lg border border-white/15 px-3 py-1.5 text-xs text-white/80 hover:bg-white/10 transition"
                @click=${closeTutorials}
              >✕ Close</button>
            </div>
          </div>

          <!-- Body -->
          <div class="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-12 overflow-hidden">
            <!-- Sidebar Tabs -->
            <div class="md:col-span-4 border-b md:border-b-0 md:border-r border-white/10 p-3 flex md:flex-col gap-2 overflow-x-auto md:overflow-y-auto bg-black/30">
              ${GUIDES.map(
                (g) => html`
                  <button
                    type="button"
                    class="shrink-0 md:shrink w-56 md:w-full text-left rounded-xl border p-3 transition ${g.id === guide.id
                      ? 'border-[#EC4899]/60 bg-gradient-to-r from-[#EC4899]/10 to-[#FB923C]/10'
                      : 'border-white/10 bg-white/[0.02] hover:bg-white/[0.05]'}"
                    @click=${() => { activeId = g.id; draw(); }}
                  >
                    <div class="text-[10px] font-mono tracking-wider ${g.id === guide.id ? 'text-[#FB923C]' : 'text-zinc-500'}">${g.badge}</div>
                    <div class="text-xs font-semibold text-white mt-1 leading-snug">${g.title}</div>
                    <div class="text-[10px] font-mono text-zinc-500 mt-1">${g.duration}</div>
                  </button>
                `,
              )}
            </div>

            <!-- Active Guide Content -->
            <div class="md:col-span-8 p-6 overflow-y-auto space-y-5">
              <div class="space-y-1.5">
                <span class="inline-flex items-center px-2 py-0.5 rounded-md bg-[#EC4899]/10 border border-[#EC4899]/30 text-[10px] font-mono text-[#FB923C]">${guide.badge}</span>
                <h3 class="text-xl font-semibold tracking-tight text-white">${guide.title}</h3>
                <p class="text-sm text-zinc-400 leading-relaxed">${guide.summary}</p>
              </div>

              <div class="space-y-3">
                ${guide.steps.map(
                  (s, i) => html`
                    <div class="rounded-xl border border-white/10 bg-white/[0.02] p-4 flex gap-3.5">
                      <div class="w-6 h-6 rounded-lg bg-zinc-900 border border-zinc-700 text-xs font-mono font-semibold text-[#FB923C] flex items-center justify-center shrink-0 mt-0.5">
                        ${i + 1}
                      </div>
                      <div class="space-y-1">
                        <div class="text-sm font-medium text-white">${s.heading}</div>
                        <p class="text-xs text-zinc-400 leading-relaxed">${s.body}</p>
                      </div>
                    </div>
                  `,
                )}
              </div>

              <div class="rounded-xl border border-amber-400/25 bg-amber-400/5 px-4 py-3 text-xs text-amber-100/90 leading-relaxed">
                <span class="font-mono font-semibold text-amber-300 mr-1.5">PRO TIP:</span>${guide.tip}
              </div>

              <div class="flex items-center justify-between pt-2 border-t border-white/10">
                <span class="text-[11px] font-mono text-zinc-500">${guide.duration}</span>
                <button
                  type="button"
                  class="rounded-xl bg-gradient-to-r from-[#EC4899] to-[#FB923C] hover:brightness-110 text-white text-xs font-semibold px-4 py-2 transition"
                  @click=${() => { closeTutorials(); guide.run(actions); }}
                >${guide.ctaLabel}</button>
              </div>
            </div>
          </div>
        </div>
      </div>
    `,
    host,
  );
}
