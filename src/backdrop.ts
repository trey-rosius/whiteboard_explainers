/**
 * Polylane-inspired animated dot-matrix & emerald wave backdrop (`src/backdrop.ts`).
 * Pure SVG + CSS GPU-composited `translate3d` drift (zero JS animation loops,
 * automatically pauses when `prefers-reduced-motion: reduce` is enabled).
 */
import { html } from 'lit-html';

export function animatedWaves(variant: 'studio' | 'login' = 'studio') {
  const isLogin = variant === 'login';
  return html`
    <div
      aria-hidden="true"
      class="pointer-events-none overflow-hidden select-none ${isLogin
        ? 'absolute inset-0'
        : 'fixed inset-x-0 top-0 h-[560px] z-0'}"
      style="mask-image:linear-gradient(to bottom, rgba(0,0,0,0.95) 0%, rgba(0,0,0,0.75) 55%, transparent 100%);-webkit-mask-image:linear-gradient(to bottom, rgba(0,0,0,0.95) 0%, rgba(0,0,0,0.75) 55%, transparent 100%);"
    >
      <!-- Soft EduCloud pink-orange ambient glow -->
      <div
        class="absolute -top-24 left-1/2 -translate-x-1/2 w-[920px] h-[360px] rounded-full blur-3xl opacity-20"
        style="background:radial-gradient(ellipse at 35% 50%, rgba(236,72,153,0.48) 0%, rgba(251,146,60,0.28) 45%, transparent 72%);"
      ></div>

      <!-- Layered flowing sine-wave ribbons (double-width 2880px viewBox for seamless horizontal drift) -->
      <svg
        class="studio-wave-track studio-wave-a absolute ${isLogin ? 'top-[22%]' : 'top-8'} left-0 w-[200%] h-[340px]"
        viewBox="0 0 2880 340"
        preserveAspectRatio="none"
        fill="none"
      >
        <defs>
          <linearGradient id="wave-grad-a-${variant}" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stop-color="#EC4899" stop-opacity="0.06" />
            <stop offset="25%" stop-color="#EC4899" stop-opacity="0.44" />
            <stop offset="50%" stop-color="#FB923C" stop-opacity="0.22" />
            <stop offset="75%" stop-color="#EC4899" stop-opacity="0.44" />
            <stop offset="100%" stop-color="#FB923C" stop-opacity="0.06" />
          </linearGradient>
          <linearGradient id="wave-fill-a-${variant}" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#EC4899" stop-opacity="0.11" />
            <stop offset="100%" stop-color="#FB923C" stop-opacity="0" />
          </linearGradient>
        </defs>
        <path
          d="M0 175 C 240 95, 480 255, 720 175 C 960 95, 1200 255, 1440 175 C 1680 95, 1920 255, 2160 175 C 2400 95, 2640 255, 2880 175 L 2880 340 L 0 340 Z"
          fill="url(#wave-fill-a-${variant})"
        />
        <path
          d="M0 175 C 240 95, 480 255, 720 175 C 960 95, 1200 255, 1440 175 C 1680 95, 1920 255, 2160 175 C 2400 95, 2640 255, 2880 175"
          stroke="url(#wave-grad-a-${variant})"
          stroke-width="1.6"
        />
        <path
          d="M0 198 C 240 118, 480 278, 720 198 C 960 118, 1200 278, 1440 198 C 1680 118, 1920 278, 2160 198 C 2400 118, 2640 278, 2880 198"
          stroke="#FB923C"
          stroke-opacity="0.26"
          stroke-width="1.2"
          stroke-dasharray="2 10"
          stroke-linecap="round"
        />
      </svg>

      <svg
        class="studio-wave-track studio-wave-b absolute ${isLogin ? 'top-[30%]' : 'top-16'} left-0 w-[200%] h-[340px]"
        viewBox="0 0 2880 340"
        preserveAspectRatio="none"
        fill="none"
      >
        <path
          d="M0 190 C 360 275, 720 105, 1080 190 C 1440 275, 1800 105, 2160 190 C 2520 275, 2700 140, 2880 190"
          stroke="#FB923C"
          stroke-opacity="0.26"
          stroke-width="1.35"
        />
        <path
          d="M0 218 C 360 303, 720 133, 1080 218 C 1440 303, 1800 133, 2160 218 C 2520 303, 2700 168, 2880 218"
          stroke="#EC4899"
          stroke-opacity="0.18"
          stroke-width="1.1"
          stroke-dasharray="1.5 14"
          stroke-linecap="round"
        />
      </svg>
    </div>
  `;
}
