/**
 * Brand Kit schema & persistence (`explainer/graph/brand-kit.ts`).
 *
 * Allows any video in Node Studio to dynamically render a custom brand's logo,
 * accent palette, and CTA end-card while keeping the built-in `educloud-academy`
 * (`eCA`) brand kit 100% intact for all existing pipelines.
 */
import { z } from 'zod';
import { S3Client, GetObjectCommand, PutObjectCommand, DeleteObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { THEME_IDS } from '../engine/theme-list';
import { CAPTION_STYLES } from '../engine/caption-list';
import type { RenderPlan } from '../engine/plan';

export const DEFAULT_BRAND_KIT_ID = 'educloud-academy';

const HexColorSchema = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/, 'Color must be a 6-digit hex code like #EC4899');

export const BrandKitSchema = z.object({
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{1,47}$/, 'Brand kit id must be lowercase alphanumeric with hyphens'),
  name: z.string().trim().min(1).max(80),
  logoS3Key: z.string().max(300).optional(),
  logoText: z.string().trim().max(24).optional(),
  primaryColor: HexColorSchema.default('#EC4899'),
  accentColor: HexColorSchema.default('#FB923C'),
  defaultTheme: z.enum([...THEME_IDS, 'auto']).default('auto'),
  defaultCaptions: z.enum([...CAPTION_STYLES, 'auto']).default('auto'),
  defaultVoiceId: z.string().max(80).optional(),
  ctaHeadline: z.string().trim().min(1).max(120),
  ctaSubtext: z.string().trim().max(160).optional(),
  ctaUrl: z.string().trim().max(160).optional(),
  updatedAt: z.string().optional(),
}).strict();

export type BrandKit = z.infer<typeof BrandKitSchema>;

export interface ResolvedBrandKit extends BrandKit {
  logoUrl?: string;
  builtIn?: boolean;
}

export const DEFAULT_BRAND_KIT: BrandKit = {
  id: DEFAULT_BRAND_KIT_ID,
  name: 'EduCloud Academy (eCA)',
  logoText: 'eCA',
  primaryColor: '#EC4899',
  accentColor: '#FB923C',
  defaultTheme: 'educloud',
  defaultCaptions: 'subtle',
  ctaHeadline: 'Master Cloud & AI Architecture',
  ctaSubtext: 'Hands-on labs & weekly system design breakdowns',
  ctaUrl: 'educloud.academy',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

export const brandKitJsonKey = (kitId: string) => `explainer/brand-kits/${kitId}.json`;

export const brandLogoPrefix = (kitId: string) => `explainer/brand-kits/${kitId}`;

export function brandKitToPlanBrandKit(
  kit: BrandKit,
  logoUrl?: string,
): NonNullable<RenderPlan['brandKit']> {
  if (kit.id === DEFAULT_BRAND_KIT_ID && !logoUrl) {
    return {
      id: kit.id,
      logo: 'brand/educloud-full.png',
      mark: 'brand/educloud-mark.png',
      url: kit.ctaUrl || 'educloud.academy',
      line: kit.ctaSubtext || 'Hands-on labs & weekly system design breakdowns',
      ctaHeadline: kit.ctaHeadline,
      primaryColor: kit.primaryColor,
      accentColor: kit.accentColor,
      logoText: kit.logoText || 'eCA',
    };
  }
  return {
    id: kit.id,
    logo: logoUrl ?? '',
    mark: logoUrl ?? '',
    url: kit.ctaUrl || '',
    line: kit.ctaSubtext,
    ctaHeadline: kit.ctaHeadline,
    primaryColor: kit.primaryColor,
    accentColor: kit.accentColor,
    logoText: kit.logoText || kit.name.slice(0, 14),
  };
}

export interface BrandKitStore {
  list(): Promise<ResolvedBrandKit[]>;
  get(id: string): Promise<ResolvedBrandKit | null>;
  save(kit: BrandKit): Promise<ResolvedBrandKit>;
  delete(id: string): Promise<void>;
}

export class InMemoryBrandKitStore implements BrandKitStore {
  public readonly kits = new Map<string, BrandKit>();

  constructor(initial?: BrandKit[]) {
    if (initial) {
      for (const k of initial) this.kits.set(k.id, BrandKitSchema.parse(k));
    }
  }

  async list(): Promise<ResolvedBrandKit[]> {
    const out: ResolvedBrandKit[] = [{ ...DEFAULT_BRAND_KIT, builtIn: true }];
    for (const k of this.kits.values()) {
      if (k.id === DEFAULT_BRAND_KIT_ID) {
        out[0] = { ...k, builtIn: true, logoUrl: k.logoS3Key ? `https://memory.local/${k.logoS3Key}` : undefined };
      } else {
        out.push({ ...k, logoUrl: k.logoS3Key ? `https://memory.local/${k.logoS3Key}` : undefined });
      }
    }
    return out;
  }

  async get(id: string): Promise<ResolvedBrandKit | null> {
    if (id === DEFAULT_BRAND_KIT_ID) {
      const custom = this.kits.get(id);
      const kit = custom ?? DEFAULT_BRAND_KIT;
      return { ...kit, builtIn: true, logoUrl: kit.logoS3Key ? `https://memory.local/${kit.logoS3Key}` : undefined };
    }
    const kit = this.kits.get(id);
    if (!kit) return null;
    return { ...kit, logoUrl: kit.logoS3Key ? `https://memory.local/${kit.logoS3Key}` : undefined };
  }

  async save(kit: BrandKit): Promise<ResolvedBrandKit> {
    const parsed = BrandKitSchema.parse({ ...kit, updatedAt: new Date().toISOString() });
    this.kits.set(parsed.id, parsed);
    return {
      ...parsed,
      builtIn: parsed.id === DEFAULT_BRAND_KIT_ID,
      logoUrl: parsed.logoS3Key ? `https://memory.local/${parsed.logoS3Key}` : undefined,
    };
  }

  async delete(id: string): Promise<void> {
    if (id === DEFAULT_BRAND_KIT_ID) {
      throw new Error('The built-in educloud-academy brand kit cannot be deleted.');
    }
    this.kits.delete(id);
  }
}

export class S3BrandKitStore implements BrandKitStore {
  constructor(
    private readonly s3: S3Client,
    private readonly bucket: string,
    private readonly urlExpiresSeconds = 21600,
  ) {}

  private async resolveLogoUrl(logoS3Key?: string): Promise<string | undefined> {
    if (!logoS3Key) return undefined;
    return getSignedUrl(
      this.s3,
      new GetObjectCommand({ Bucket: this.bucket, Key: logoS3Key }),
      { expiresIn: this.urlExpiresSeconds },
    );
  }

  async list(): Promise<ResolvedBrandKit[]> {
    const res = await this.s3.send(
      new ListObjectsV2Command({ Bucket: this.bucket, Prefix: 'explainer/brand-kits/' }),
    );
    const jsonKeys = (res.Contents ?? [])
      .map((o) => o.Key)
      .filter((k): k is string => Boolean(k && /^explainer\/brand-kits\/[^/]+\.json$/.test(k)));

    const loaded = await Promise.all(
      jsonKeys.map(async (Key) => {
        try {
          const obj = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key }));
          const text = await obj.Body?.transformToString();
          if (!text) return null;
          const kit = BrandKitSchema.parse(JSON.parse(text));
          const logoUrl = await this.resolveLogoUrl(kit.logoS3Key);
          return { ...kit, logoUrl, builtIn: kit.id === DEFAULT_BRAND_KIT_ID } as ResolvedBrandKit;
        } catch {
          return null;
        }
      }),
    );

    const byId = new Map<string, ResolvedBrandKit>();
    byId.set(DEFAULT_BRAND_KIT_ID, { ...DEFAULT_BRAND_KIT, builtIn: true });
    for (const k of loaded) {
      if (k) byId.set(k.id, k);
    }
    return Array.from(byId.values()).sort((a, b) =>
      a.id === DEFAULT_BRAND_KIT_ID ? -1 : b.id === DEFAULT_BRAND_KIT_ID ? 1 : a.name.localeCompare(b.name),
    );
  }

  async get(id: string): Promise<ResolvedBrandKit | null> {
    try {
      const obj = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: brandKitJsonKey(id) }));
      const text = await obj.Body?.transformToString();
      if (text) {
        const kit = BrandKitSchema.parse(JSON.parse(text));
        const logoUrl = await this.resolveLogoUrl(kit.logoS3Key);
        return { ...kit, logoUrl, builtIn: kit.id === DEFAULT_BRAND_KIT_ID };
      }
    } catch (e: any) {
      if (e?.name !== 'NoSuchKey' && e?.$metadata?.httpStatusCode !== 404) throw e;
    }
    if (id === DEFAULT_BRAND_KIT_ID) {
      return { ...DEFAULT_BRAND_KIT, builtIn: true };
    }
    return null;
  }

  async save(kit: BrandKit): Promise<ResolvedBrandKit> {
    const parsed = BrandKitSchema.parse({ ...kit, updatedAt: new Date().toISOString() });
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: brandKitJsonKey(parsed.id),
        Body: JSON.stringify(parsed, null, 2),
        ContentType: 'application/json',
      }),
    );
    const logoUrl = await this.resolveLogoUrl(parsed.logoS3Key);
    return { ...parsed, logoUrl, builtIn: parsed.id === DEFAULT_BRAND_KIT_ID };
  }

  async delete(id: string): Promise<void> {
    if (id === DEFAULT_BRAND_KIT_ID) {
      throw new Error('The built-in educloud-academy brand kit cannot be deleted.');
    }
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: brandKitJsonKey(id) }));
  }
}
