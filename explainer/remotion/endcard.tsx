/** Closing brand card: the same dark look on every theme, because the full logo has a white wordmark. */
import React from 'react';
import { AbsoluteFill, Img, interpolate, spring, staticFile, useCurrentFrame, useVideoConfig } from 'remotion';
import type { RenderPlan } from '../engine/plan';

const resolveAsset = (s: string) => (/^https?:\/\//.test(s) ? s : staticFile(s));

const hexToRgba = (hex: string, alpha: number) => {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return `rgba(236,72,153,${alpha})`;
  return `rgba(${parseInt(m[1], 16)},${parseInt(m[2], 16)},${parseInt(m[3], 16)},${alpha})`;
};

export const BrandEndCard: React.FC<{ plan: RenderPlan }> = ({ plan }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const kit = plan.brandKit!;
  const vertical = plan.format === '9:16';
  const logoIn = spring({ frame: frame - 2, fps, config: { damping: 15, stiffness: 120 } });
  const urlIn = spring({ frame: frame - 14, fps, config: { damping: 18, stiffness: 120 } });
  const fade = interpolate(frame, [0, 8], [0, 1], { extrapolateRight: 'clamp' });
  const primary = kit.primaryColor || '#EC4899';
  const accent = kit.accentColor || '#FB923C';
  return (
    <AbsoluteFill style={{ opacity: fade, background: '#0B0B10', alignItems: 'center', justifyContent: 'center', fontFamily: "'Space Grotesk', sans-serif" }}>
      <AbsoluteFill style={{ background: `radial-gradient(ellipse at 28% 34%, ${hexToRgba(primary, 0.28)}, transparent 58%), radial-gradient(ellipse at 76% 68%, ${hexToRgba(accent, 0.24)}, transparent 58%)`, transform: `scale(${1 + frame * 0.0006})` }} />
      <div style={{ position: 'relative', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: vertical ? 48 : 34, padding: '0 64px', maxWidth: vertical ? 960 : 1400 }}>
        {kit.logo ? (
          <Img src={resolveAsset(kit.logo)} style={{ maxWidth: vertical ? 780 : 860, maxHeight: vertical ? 240 : 210, objectFit: 'contain', opacity: logoIn, transform: `translateY(${(1 - logoIn) * 26}px) scale(${0.95 + 0.05 * logoIn})` }} />
        ) : kit.logoText ? (
          <div style={{ fontWeight: 800, fontSize: vertical ? 96 : 84, letterSpacing: '-0.02em', color: '#FFFFFF', opacity: logoIn, transform: `translateY(${(1 - logoIn) * 26}px) scale(${0.95 + 0.05 * logoIn})` }}>
            {kit.logoText}
          </div>
        ) : null}
        <div style={{ opacity: urlIn, transform: `translateY(${(1 - urlIn) * 18}px)`, textAlign: 'center' }}>
          {kit.ctaHeadline && kit.id && kit.id !== 'educloud-academy' ? (
            <div style={{ color: '#FFFFFF', fontWeight: 700, fontSize: vertical ? 58 : 52, lineHeight: 1.15, marginBottom: 18 }}>
              {kit.ctaHeadline}
            </div>
          ) : null}
          {kit.line ? <div style={{ color: 'rgba(255,255,255,0.78)', fontSize: vertical ? 40 : 36, marginBottom: 18 }}>{kit.line}</div> : null}
          {kit.url ? (
            <div style={{ fontWeight: 700, fontSize: vertical ? 70 : 62, letterSpacing: '-0.01em', backgroundImage: `linear-gradient(90deg, ${primary}, ${accent})`, WebkitBackgroundClip: 'text', backgroundClip: 'text', color: 'transparent', paddingBottom: 8 }}>{kit.url}</div>
          ) : null}
        </div>
      </div>
    </AbsoluteFill>
  );
};
