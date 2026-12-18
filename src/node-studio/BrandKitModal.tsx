/**
 * Brand Kit Manager Modal (`src/node-studio/BrandKitModal.tsx`).
 *
 * Lets creators manage multiple client/product Brand Kits (logo upload, primary/accent
 * palette, CTA headline & URL, default theme/captions) directly inside the Studio UI.
 */
import React, { useEffect, useState } from 'react';
import { THEME_IDS } from '../../explainer/engine/theme-list';
import { CAPTION_STYLES } from '../../explainer/engine/caption-list';
import type { ResolvedBrandKit } from '../../explainer/graph/brand-kit';
import { studioGraph } from 'aws-blocks';

const sgApi = () => studioGraph as any;

export interface BrandKitModalProps {
  open: boolean;
  onClose: () => void;
  onUpdated?: (kits: ResolvedBrandKit[]) => void;
}

const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || `brand-${Date.now().toString(36)}`;

const EMPTY_KIT = (): ResolvedBrandKit => ({
  id: '',
  name: '',
  logoText: '',
  primaryColor: '#6366F1',
  accentColor: '#22D3EE',
  defaultTheme: 'auto',
  defaultCaptions: 'subtle',
  ctaHeadline: 'Start Your Free Trial Today',
  ctaSubtext: 'No credit card required',
  ctaUrl: 'example.com',
});

export const BrandKitModal: React.FC<BrandKitModalProps> = ({ open, onClose, onUpdated }) => {
  const [kits, setKits] = useState<ResolvedBrandKit[]>([]);
  const [selectedId, setSelectedId] = useState<string>('educloud-academy');
  const [draft, setDraft] = useState<ResolvedBrandKit>(EMPTY_KIT());
  const [isNew, setIsNew] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [uploadingLogo, setUploadingLogo] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadKits = async (pickId?: string) => {
    setLoading(true);
    setError(null);
    try {
      const res = await sgApi().listBrandKits();
      const list: ResolvedBrandKit[] = res?.kits ?? [];
      setKits(list);
      onUpdated?.(list);
      const target = list.find((k) => k.id === (pickId ?? selectedId)) ?? list[0];
      if (target) {
        setSelectedId(target.id);
        setDraft(target);
        setIsNew(false);
      }
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load brand kits');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) void loadKits();
  }, [open]);

  if (!open) return null;

  const inputCls =
    'w-full rounded-lg border border-white/10 bg-black/50 px-2.5 py-1.5 text-xs text-white placeholder-white/30 focus:border-orange-400 focus:outline-none';
  const labelCls = 'block text-[10px] font-mono uppercase tracking-wider text-white/50 mb-1';

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const id = isNew ? slugify(draft.id || draft.name) : draft.id;
      const payload = {
        id,
        name: draft.name.trim() || 'Custom Brand',
        logoS3Key: draft.logoS3Key || undefined,
        logoText: draft.logoText?.trim() || undefined,
        primaryColor: draft.primaryColor,
        accentColor: draft.accentColor,
        defaultTheme: draft.defaultTheme,
        defaultCaptions: draft.defaultCaptions,
        defaultVoiceId: draft.defaultVoiceId?.trim() || undefined,
        ctaHeadline: draft.ctaHeadline.trim() || 'Learn More',
        ctaSubtext: draft.ctaSubtext?.trim() || undefined,
        ctaUrl: draft.ctaUrl?.trim() || undefined,
      };
      const res = await sgApi().saveBrandKit({ kit: payload });
      setNotice(`Saved "${res.kit.name}"`);
      await loadKits(res.kit.id);
    } catch (e: any) {
      setError(e?.message ?? 'Failed to save brand kit');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    if (id === 'educloud-academy') return;
    setSaving(true);
    setError(null);
    try {
      await sgApi().deleteBrandKit({ id });
      setNotice('Brand kit deleted');
      await loadKits('educloud-academy');
    } catch (e: any) {
      setError(e?.message ?? 'Failed to delete brand kit');
    } finally {
      setSaving(false);
    }
  };

  const handleLogoFile = async (file: File) => {
    setUploadingLogo(true);
    setError(null);
    try {
      const kitId = isNew ? slugify(draft.id || draft.name || 'brand') : draft.id;
      const { uploadUrl, s3Key, contentType } = await sgApi().createBrandLogoUploadUrl({
        kitId,
        filename: file.name,
        contentType: file.type || 'image/png',
      });
      const putRes = await fetch(uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': contentType },
        body: file,
      });
      if (!putRes.ok) throw new Error(`Logo upload failed (${putRes.status})`);
      const previewUrl = URL.createObjectURL(file);
      setDraft((d) => ({ ...d, id: isNew ? kitId : d.id, logoS3Key: s3Key, logoUrl: previewUrl }));
      setNotice('Logo uploaded — click Save Brand Kit to persist.');
    } catch (e: any) {
      setError(e?.message ?? 'Logo upload failed');
    } finally {
      setUploadingLogo(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-4xl max-h-[88vh] flex flex-col rounded-2xl border border-white/15 bg-[#0D0E14] text-white shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-white/10">
          <div>
            <div className="text-[10px] font-mono uppercase tracking-widest text-orange-300">Marketing Engine</div>
            <h2 className="text-sm font-semibold text-white">Brand Kit Manager</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-white/10 px-2.5 py-1 text-xs text-white/70 hover:bg-white/10"
          >
            ✕ Close
          </button>
        </div>

        {(error || notice) && (
          <div
            className={`px-5 py-2 text-xs font-mono border-b ${
              error
                ? 'bg-rose-500/15 border-rose-500/30 text-rose-200'
                : 'bg-emerald-500/15 border-emerald-500/30 text-emerald-200'
            }`}
          >
            {error || notice}
          </div>
        )}

        <div className="flex-1 min-h-0 grid grid-cols-12 overflow-hidden">
          {/* Left sidebar: kit list */}
          <div className="col-span-4 border-r border-white/10 p-3 flex flex-col gap-2 overflow-y-auto bg-black/25">
            <button
              type="button"
              onClick={() => {
                setIsNew(true);
                setSelectedId('');
                setDraft(EMPTY_KIT());
                setError(null);
                setNotice(null);
              }}
              className="w-full rounded-xl bg-gradient-to-r from-[#FF7A18] to-[#FF3D81] px-3 py-2 text-xs font-semibold text-white hover:brightness-110"
            >
              + New Brand Kit
            </button>
            {loading && <div className="text-xs text-white/40 font-mono px-2 py-2">Loading…</div>}
            {kits.map((k) => (
              <button
                key={k.id}
                type="button"
                onClick={() => {
                  setIsNew(false);
                  setSelectedId(k.id);
                  setDraft(k);
                  setError(null);
                  setNotice(null);
                }}
                className={`w-full text-left rounded-xl border p-2.5 transition ${
                  !isNew && selectedId === k.id
                    ? 'border-orange-400/70 bg-orange-500/10'
                    : 'border-white/10 bg-white/[0.03] hover:bg-white/[0.06]'
                }`}
              >
                <div className="flex items-center gap-2">
                  <span
                    className="h-3.5 w-3.5 rounded-full shrink-0 border border-white/20"
                    style={{ background: `linear-gradient(135deg, ${k.primaryColor}, ${k.accentColor})` }}
                  />
                  <span className="text-xs font-medium text-white truncate">{k.name}</span>
                </div>
                <div className="mt-1 flex items-center justify-between text-[10px] font-mono text-white/45">
                  <span className="truncate">{k.ctaUrl || k.id}</span>
                  {k.builtIn && <span className="text-amber-300">Default</span>}
                </div>
              </button>
            ))}
          </div>

          {/* Right editor */}
          <div className="col-span-8 p-5 overflow-y-auto space-y-4">
            {/* Live End-Card Mini Preview */}
            <div
              className="rounded-xl border border-white/10 p-5 text-center relative overflow-hidden"
              style={{
                background: `radial-gradient(ellipse at 25% 30%, ${draft.primaryColor}44, transparent 58%), radial-gradient(ellipse at 78% 72%, ${draft.accentColor}38, transparent 58%), #0B0B10`,
              }}
            >
              {draft.logoUrl ? (
                <img src={draft.logoUrl} alt="Logo" className="h-10 mx-auto object-contain mb-2" />
              ) : (
                <div className="text-lg font-extrabold tracking-tight text-white mb-1">
                  {draft.logoText || draft.name || 'Your Brand'}
                </div>
              )}
              <div className="text-sm font-semibold text-white">{draft.ctaHeadline || 'CTA Headline'}</div>
              {draft.ctaSubtext && <div className="text-[11px] text-white/70 mt-0.5">{draft.ctaSubtext}</div>}
              {draft.ctaUrl && (
                <div
                  className="text-sm font-bold mt-1.5 bg-clip-text text-transparent"
                  style={{ backgroundImage: `linear-gradient(90deg, ${draft.primaryColor}, ${draft.accentColor})` }}
                >
                  {draft.ctaUrl}
                </div>
              )}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>Brand Name</label>
                <input
                  className={inputCls}
                  placeholder="Acme Cloud"
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                />
              </div>
              <div>
                <label className={labelCls}>Watermark Badge Text</label>
                <input
                  className={inputCls}
                  placeholder="ACME"
                  value={draft.logoText ?? ''}
                  onChange={(e) => setDraft({ ...draft, logoText: e.target.value })}
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>Primary Color</label>
                <div className="flex items-center gap-2">
                  <input
                    type="color"
                    value={draft.primaryColor}
                    onChange={(e) => setDraft({ ...draft, primaryColor: e.target.value })}
                    className="h-8 w-10 rounded border border-white/15 bg-transparent cursor-pointer"
                  />
                  <input
                    className={inputCls}
                    value={draft.primaryColor}
                    onChange={(e) => setDraft({ ...draft, primaryColor: e.target.value })}
                  />
                </div>
              </div>
              <div>
                <label className={labelCls}>Accent Color</label>
                <div className="flex items-center gap-2">
                  <input
                    type="color"
                    value={draft.accentColor}
                    onChange={(e) => setDraft({ ...draft, accentColor: e.target.value })}
                    className="h-8 w-10 rounded border border-white/15 bg-transparent cursor-pointer"
                  />
                  <input
                    className={inputCls}
                    value={draft.accentColor}
                    onChange={(e) => setDraft({ ...draft, accentColor: e.target.value })}
                  />
                </div>
              </div>
            </div>

            <div>
              <label className={labelCls}>Brand Logo (PNG / SVG / WebP)</label>
              <label className="flex items-center justify-center rounded-xl border border-dashed border-white/20 bg-white/[0.03] px-3 py-2.5 text-xs text-white/70 hover:border-orange-400/60 cursor-pointer">
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/svg+xml"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleLogoFile(f);
                  }}
                />
                {uploadingLogo ? 'Uploading logo…' : draft.logoS3Key ? '✓ Logo uploaded (click to replace)' : 'Click to upload brand logo'}
              </label>
            </div>

            <div>
              <label className={labelCls}>CTA End-Card Headline</label>
              <input
                className={inputCls}
                value={draft.ctaHeadline}
                onChange={(e) => setDraft({ ...draft, ctaHeadline: e.target.value })}
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>CTA Subtext</label>
                <input
                  className={inputCls}
                  value={draft.ctaSubtext ?? ''}
                  onChange={(e) => setDraft({ ...draft, ctaSubtext: e.target.value })}
                />
              </div>
              <div>
                <label className={labelCls}>CTA URL</label>
                <input
                  className={inputCls}
                  placeholder="yourbrand.com"
                  value={draft.ctaUrl ?? ''}
                  onChange={(e) => setDraft({ ...draft, ctaUrl: e.target.value })}
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>Default Theme</label>
                <select
                  className={inputCls}
                  value={draft.defaultTheme}
                  onChange={(e) => setDraft({ ...draft, defaultTheme: e.target.value as any })}
                >
                  <option value="auto">auto</option>
                  {THEME_IDS.map((t) => (
                    <option key={t} value={t}>{t}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelCls}>Default Captions</label>
                <select
                  className={inputCls}
                  value={draft.defaultCaptions}
                  onChange={(e) => setDraft({ ...draft, defaultCaptions: e.target.value as any })}
                >
                  <option value="auto">auto</option>
                  {CAPTION_STYLES.map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
              </div>
            </div>

            <div className="flex items-center justify-between pt-2 border-t border-white/10">
              {!isNew && draft.id && draft.id !== 'educloud-academy' ? (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleDelete(draft.id)}
                  className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-200 hover:bg-rose-500/20 disabled:opacity-40"
                >
                  Delete Kit
                </button>
              ) : (
                <span className="text-[11px] font-mono text-white/40">
                  {draft.id === 'educloud-academy' ? 'Built-in default kit (protected)' : ''}
                </span>
              )}
              <button
                type="button"
                disabled={saving || !draft.name.trim()}
                onClick={() => void handleSave()}
                className="rounded-xl bg-white px-4 py-1.5 text-xs font-semibold text-black hover:bg-white/90 disabled:opacity-40"
              >
                {saving ? 'Saving…' : 'Save Brand Kit'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
