/**
 * Quick Create Campaign Modal (`src/node-studio/MarketingCampaignModal.tsx`).
 *
 * Clean 3-step form for non-technical marketers & founders:
 * 1. Product/Offer brief or Landing Page URL
 * 2. Marketing Preset (PAS Ad, Product Launch, Case Study, Listicle), Language (EN/FR), Format, Brand Kit
 * 3. Create & Open in Node Studio OR Create & Render Now
 */
import React, { useEffect, useState } from 'react';
import { studioGraph } from 'aws-blocks';
import type { ResolvedBrandKit } from '../../explainer/graph/brand-kit';
import type { MarketingPreset, StudioLanguage } from '../../explainer/graph/schema';

const sgApi = () => studioGraph as any;

export interface MarketingCampaignModalProps {
  open: boolean;
  onClose: () => void;
  onCreated: (jobId: string) => void;
  onOpenBrandKits: () => void;
}

const PRESET_CARDS: Array<{ id: MarketingPreset; title: string; badge: string; desc: string }> = [
  { id: 'pas-ad', title: 'PAS Ad', badge: '30–45s', desc: '3s Hook → Problem → Agitate → Solution → CTA' },
  { id: 'product-launch', title: 'Product Launch', badge: '45–60s', desc: 'Before vs. After → 3 Benefits → Offer → CTA' },
  { id: 'case-study', title: 'Case Study', badge: '30–45s', desc: 'Big Metric Hook → Bottleneck → Result → CTA' },
  { id: 'listicle', title: 'Listicle (Top 3)', badge: '45s', desc: 'Hook → Top 3 Mistakes/Tips → Summary CTA' },
];

export const MarketingCampaignModal: React.FC<MarketingCampaignModalProps> = ({
  open,
  onClose,
  onCreated,
  onOpenBrandKits,
}) => {
  const [topic, setTopic] = useState('');
  const [brief, setBrief] = useState('');
  const [landingPageUrl, setLandingPageUrl] = useState('');
  const [preset, setPreset] = useState<MarketingPreset>('pas-ad');
  const [language, setLanguage] = useState<StudioLanguage>('en');
  const [format, setFormat] = useState<'9:16' | '16:9'>('9:16');
  const [brandKitId, setBrandKitId] = useState('educloud-academy');
  const [kits, setKits] = useState<ResolvedBrandKit[]>([]);
  const [submitting, setSubmitting] = useState<'studio' | 'render' | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    sgApi()
      .listBrandKits?.()
      .then((res: any) => {
        if (Array.isArray(res?.kits)) setKits(res.kits);
      })
      .catch(() => {});
  }, [open]);

  if (!open) return null;

  const submit = async (autoRender: boolean) => {
    if (!topic.trim()) {
      setError('Enter a product or campaign title first.');
      return;
    }
    setSubmitting(autoRender ? 'render' : 'studio');
    setError('');
    try {
      const res = await sgApi().createMarketingCampaign({
        topic: topic.trim(),
        brief: brief.trim() || undefined,
        landingPageUrl: landingPageUrl.trim() || undefined,
        preset,
        language,
        format,
        brandKitId,
        autoRender,
      });
      if (res?.jobId) {
        onCreated(res.jobId);
      }
    } catch (e: any) {
      setError(e?.message ?? 'Failed to create marketing campaign');
    } finally {
      setSubmitting(null);
    }
  };

  const inputCls =
    'w-full rounded-xl border border-white/10 bg-black/50 px-3 py-2 text-xs text-white placeholder-white/30 focus:border-orange-400 focus:outline-none';
  const labelCls = 'block text-[10px] font-mono uppercase tracking-wider text-white/50 mb-1.5';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div className="w-full max-w-2xl max-h-[90vh] flex flex-col rounded-2xl border border-white/15 bg-[#0D0E14] text-white shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-6 py-4 border-b border-white/10">
          <div>
            <div className="text-[10px] font-mono uppercase tracking-widest text-orange-300">Digital Marketing Engine</div>
            <h2 className="text-base font-semibold text-white">New Marketing Video</h2>
          </div>
          <button
            type="button"
            disabled={!!submitting}
            onClick={onClose}
            className="rounded-lg border border-white/10 px-2.5 py-1 text-xs text-white/70 hover:bg-white/10"
          >
            ✕ Close
          </button>
        </div>

        {error && (
          <div className="px-6 py-2 text-xs font-mono bg-rose-500/15 border-b border-rose-500/30 text-rose-200">
            {error}
          </div>
        )}

        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
          {/* Step 1: Offer / Landing Page */}
          <div className="space-y-3">
            <div className="text-xs font-semibold text-white/90">1. Product, Offer or Landing Page</div>
            <div>
              <label className={labelCls}>Product / Campaign Title</label>
              <input
                className={inputCls}
                placeholder="e.g. Acme AI — Cut Cloud Spend by 42% in 10 Minutes"
                value={topic}
                onChange={(e) => setTopic(e.target.value)}
              />
            </div>
            <div>
              <label className={labelCls}>Landing Page URL (Optional — we extract offer copy automatically)</label>
              <input
                type="url"
                className={inputCls}
                placeholder="https://yourproduct.com/launch"
                value={landingPageUrl}
                onChange={(e) => setLandingPageUrl(e.target.value)}
              />
            </div>
            <div>
              <label className={labelCls}>Key Offer / Pain Points (Optional)</label>
              <textarea
                rows={3}
                className={inputCls}
                placeholder="Target audience, main pain point, pricing/offer, and desired CTA..."
                value={brief}
                onChange={(e) => setBrief(e.target.value)}
              />
            </div>
          </div>

          {/* Step 2: Preset, Language, Format, Brand Kit */}
          <div className="space-y-3 pt-2 border-t border-white/10">
            <div className="text-xs font-semibold text-white/90">2. Creative Format & Brand Kit</div>
            <div className="grid grid-cols-2 gap-2.5">
              {PRESET_CARDS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setPreset(p.id)}
                  className={`text-left rounded-xl border p-3 transition ${
                    preset === p.id
                      ? 'border-orange-400/80 bg-orange-500/10'
                      : 'border-white/10 bg-white/[0.02] hover:bg-white/[0.05]'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-white">{p.title}</span>
                    <span className="text-[10px] font-mono text-orange-300">{p.badge}</span>
                  </div>
                  <div className="text-[11px] text-white/55 mt-1 leading-snug">{p.desc}</div>
                </button>
              ))}
            </div>

            <div className="grid grid-cols-3 gap-3 pt-1">
              <div>
                <label className={labelCls}>Language</label>
                <select className={inputCls} value={language} onChange={(e) => setLanguage(e.target.value as StudioLanguage)}>
                  <option value="en">English (EN)</option>
                  <option value="fr">Français (FR)</option>
                </select>
              </div>
              <div>
                <label className={labelCls}>Format</label>
                <select className={inputCls} value={format} onChange={(e) => setFormat(e.target.value as '9:16' | '16:9')}>
                  <option value="9:16">9:16 (Reels / Shorts)</option>
                  <option value="16:9">16:9 (YouTube / Web)</option>
                </select>
              </div>
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="text-[10px] font-mono uppercase tracking-wider text-white/50">Brand Kit</label>
                  <button
                    type="button"
                    onClick={onOpenBrandKits}
                    className="text-[10px] font-mono text-orange-300 hover:text-orange-200"
                  >
                    Manage
                  </button>
                </div>
                <select className={inputCls} value={brandKitId} onChange={(e) => setBrandKitId(e.target.value)}>
                  {kits.length === 0 && <option value="educloud-academy">EduCloud Academy (eCA)</option>}
                  {kits.map((k) => (
                    <option key={k.id} value={k.id}>{k.name}</option>
                  ))}
                </select>
              </div>
            </div>
          </div>
        </div>

        {/* Step 3: Actions */}
        <div className="px-6 py-4 border-t border-white/10 bg-black/40 flex items-center justify-end gap-2.5">
          <button
            type="button"
            disabled={!!submitting}
            onClick={() => void submit(false)}
            className="rounded-xl border border-white/15 bg-white/5 hover:bg-white/10 px-4 py-2 text-xs font-semibold text-white transition disabled:opacity-40"
          >
            {submitting === 'studio' ? 'Creating…' : 'Create & Open in Node Studio'}
          </button>
          <button
            type="button"
            disabled={!!submitting}
            onClick={() => void submit(true)}
            className="rounded-xl bg-gradient-to-r from-[#FF7A18] to-[#FF3D81] hover:brightness-110 px-4 py-2 text-xs font-semibold text-white shadow-lg shadow-orange-500/20 transition disabled:opacity-40"
          >
            {submitting === 'render' ? 'Launching…' : '▶ Create & Render Now'}
          </button>
        </div>
      </div>
    </div>
  );
};
