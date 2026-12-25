import { useState } from 'react';

import { AgenTeamBrandMarkIcon, CheckIcon, ORG_PRESET_GLYPHS, type AppIconComponent } from '@/components/icons';
import type { HubOrgIconMode, HubOrgIconPreset } from '@/config/services/hubAccountService';

import { useAccount } from './useAccount';

export interface OrgPaletteEntry {
  id: string;
  from: string;
  to: string;
}

const ORG_PALETTE: readonly OrgPaletteEntry[] = [
  { id: 'jade', from: '#236B58', to: '#16493C' },
  { id: 'terracotta', from: '#C26D3A', to: '#944A22' },
  { id: 'cobalt', from: '#2F5D8A', to: '#1F3F61' },
  { id: 'indigo', from: '#4F4688', to: '#373066' },
  { id: 'amber', from: '#9A6324', to: '#6E4416' },
  { id: 'teal', from: '#1E6B7B', to: '#124854' },
];

const PINNED_PALETTE: Record<string, number> = {
  eentmzk: 0,
};

/** Fixed whitelist of official preset keys (`agenteam` frameless brand mark + 10 Lucide glyphs). */
export const ORG_ICON_PRESETS: readonly HubOrgIconPreset[] = [
  'agenteam',
  'building',
  'hospital',
  'flask',
  'graduation',
  'briefcase',
  'shield',
  'globe',
  'cpu',
  'stethoscope',
  'sparkles',
] as const;

const PRESET_ICON_MAP: Record<HubOrgIconPreset, AppIconComponent> = {
  agenteam: AgenTeamBrandMarkIcon,
  ...ORG_PRESET_GLYPHS,
};
const DefaultBuildingGlyph = ORG_PRESET_GLYPHS.building;

const SAFE_RASTER_DATA_URL_PREFIXES = [
  'data:image/png;base64,',
  'data:image/webp;base64,',
] as const;

export function sanitizeOrgIconDataUrl(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  return SAFE_RASTER_DATA_URL_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
    ? trimmed
    : null;
}

function resolvePresetKey(raw: string | null | undefined): HubOrgIconPreset | null {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) return null;
  return Object.prototype.hasOwnProperty.call(PRESET_ICON_MAP, normalized)
    ? (normalized as HubOrgIconPreset)
    : null;
}

/**
 * Returns true when an organization has explicitly configured a `uploaded` or
 * valid `preset` icon (used to preserve #394 single-model vendor icon fallback
 * when `icon_mode` is `"none"` or absent).
 */
export function hasExplicitOrgIcon(
  iconMode?: HubOrgIconMode | null,
  iconPreset?: string | null,
  iconSha256?: string | null,
): boolean {
  if (iconMode === 'uploaded') return Boolean(iconSha256?.trim());
  if (iconMode === 'preset') return resolvePresetKey(iconPreset) !== null;
  return false;
}

function hashSeed(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function resolveOrgPalette(seed: string): OrgPaletteEntry {
  const normalized = seed.trim().toLowerCase();
  if (normalized in PINNED_PALETTE) {
    return ORG_PALETTE[PINNED_PALETTE[normalized]];
  }
  if (!normalized) return ORG_PALETTE[0];
  return ORG_PALETTE[hashSeed(normalized) % ORG_PALETTE.length];
}

const LEADING_LATIN_RE = /^[A-Za-z0-9]{2,}/;
const CJK_CHARS_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/g;

/**
 * Extract a crisp 1–2 glyph monogram for an organization badge:
 * - Leading 2+ Latin/alphanumeric prefix (e.g. "EENT 麻醉科" -> "EE")
 * - Pure/leading CJK names (e.g. "核心团队" -> "核心")
 * - Fallback to first 2 uppercase graphemes of name or slug.
 */
export function extractOrgMonogram(name: string, slug?: string): string {
  const trimmed = name.trim();
  const latin = trimmed.match(LEADING_LATIN_RE);
  if (latin) {
    return latin[0].slice(0, 2).toUpperCase();
  }
  const cjk = trimmed.match(CJK_CHARS_RE);
  if (cjk && cjk.length >= 2) {
    return `${cjk[0]}${cjk[1]}`;
  }
  const compact = trimmed.replace(/\s+/g, '');
  if (compact.length > 0) {
    return Array.from(compact).slice(0, 2).join('').toUpperCase();
  }
  const fallback = (slug ?? '').replace(/[^A-Za-z0-9\u3400-\u9FFF]/g, '');
  if (fallback.length > 0) {
    return Array.from(fallback).slice(0, 2).join('').toUpperCase();
  }
  return 'OR';
}

export interface OrgEmblemProps {
  name: string;
  slug?: string;
  seed?: string;
  teamId?: string;
  iconMode?: HubOrgIconMode | null;
  iconPreset?: string | null;
  iconSha256?: string | null;
  /** Optional pre-resolved safe raster data URL (used by tests/previews). */
  iconUrl?: string | null;
  size?: 'xs' | 'sm' | 'md' | number;
  verified?: boolean;
  /** Grayscale muted presentation for NeedsRelogin placeholder cards/groups. */
  muted?: boolean;
  className?: string;
}

function resolvePixelSize(size: OrgEmblemProps['size']): number {
  if (typeof size === 'number' && Number.isFinite(size) && size > 0) {
    return Math.round(size);
  }
  if (size === 'xs') return 18;
  if (size === 'sm') return 22;
  return 42;
}

/**
 * Unified organization emblem rendered across all 4 product slots (ISS-029 7A):
 * 1. `uploaded` with verified local PNG/WebP data URL from private Rust cache;
 * 2. `preset` matching the 10-icon whitelist (official Lucide glyphs);
 * 3. Fallback to crisp organization monogram / default Building2 glyph.
 */
export function OrgEmblem({
  name,
  slug,
  seed,
  teamId,
  iconMode,
  iconPreset,
  iconSha256,
  iconUrl,
  size = 'md',
  verified = false,
  muted = false,
  className,
}: OrgEmblemProps) {
  const { orgIcons } = useAccount();
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  const px = resolvePixelSize(size);
  const borderRadius = px <= 18 ? 5 : px <= 26 ? 6 : 11;
  const palette = resolveOrgPalette(seed || slug || name);

  const storeKey = teamId && iconSha256 ? `${teamId}:${iconSha256}` : null;
  const candidateUrl = iconUrl ?? (storeKey ? orgIcons?.[storeKey] : null);
  const safeUploadedUrl =
    iconMode === 'uploaded' && !muted ? sanitizeOrgIconDataUrl(candidateUrl) : null;
  const showUploaded = Boolean(safeUploadedUrl && failedUrl !== safeUploadedUrl);

  const presetKey = iconMode === 'preset' ? resolvePresetKey(iconPreset) : null;
  const PresetIcon = presetKey ? PRESET_ICON_MAP[presetKey] : null;

  const monogram = extractOrgMonogram(name, slug);
  const isCjk = /[\u3400-\u9FFF]/.test(monogram);
  const fontSize =
    px <= 18 ? (isCjk ? 8 : 9) : px <= 26 ? (isCjk ? 9 : 10) : isCjk ? 14 : 15;
  const iconGlyphPx = Math.max(11, Math.round(px * 0.56));
  const showVerifiedDot = verified && px >= 32;

  const mode = showUploaded ? 'uploaded' : PresetIcon ? 'preset' : 'fallback';
  const isFramelessPreset = mode === 'preset' && presetKey === 'agenteam';
  const showDefaultBuilding = mode === 'fallback' && !name.trim() && !slug?.trim();

  const surfaceStyle = isFramelessPreset
    ? {
        width: px,
        height: px,
      }
    : showUploaded
      ? {
          width: px,
          height: px,
          borderRadius,
        }
      : muted
        ? {
            width: px,
            height: px,
            borderRadius,
            fontSize,
            lineHeight: 1,
          }
        : {
            width: px,
            height: px,
            borderRadius,
            fontSize,
            lineHeight: 1,
            backgroundImage: `linear-gradient(145deg, ${palette.from}, ${palette.to})`,
          };

  return (
    <span
      aria-hidden="true"
      data-org-emblem
      data-org-emblem-mode={mode}
      data-org-icon-preset={mode === 'preset' ? (presetKey ?? undefined) : undefined}
      data-org-emblem-frameless={isFramelessPreset ? 'true' : undefined}
      data-org-emblem-muted={muted ? 'true' : undefined}
      data-org-palette={palette.id}
      className={`relative inline-flex shrink-0 select-none items-center justify-center ${
        isFramelessPreset
          ? muted
            ? 'opacity-50 grayscale'
            : ''
          : `overflow-hidden font-semibold tracking-tight shadow-xs ${
              showUploaded
                ? 'bg-[var(--paper-elevated)] ring-1 ring-[var(--line)]'
                : muted
                  ? 'bg-[var(--paper-inset)] text-[var(--ink-muted)] ring-1 ring-[var(--line)]'
                  : 'text-white'
            }`
      }${className ? ` ${className}` : ''}`}
      style={surfaceStyle}
    >
      {showUploaded && safeUploadedUrl ? (
        <img
          src={safeUploadedUrl}
          alt=""
          draggable={false}
          className="h-full w-full object-cover"
          onError={() => setFailedUrl(safeUploadedUrl)}
        />
      ) : PresetIcon ? (
        isFramelessPreset ? (
          <PresetIcon size={px} />
        ) : (
          <PresetIcon size={iconGlyphPx} strokeWidth={2} />
        )
      ) : showDefaultBuilding ? (
        <DefaultBuildingGlyph size={iconGlyphPx} strokeWidth={2} />
      ) : (
        <span>{monogram}</span>
      )}
      {showVerifiedDot && (
        <span
          className="absolute -bottom-0.5 -right-0.5 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-[var(--success)] text-[var(--on-success)] ring-2 ring-[var(--paper-elevated)]"
          data-org-verified-dot
        >
          <CheckIcon className="h-2 w-2" strokeWidth={3} />
        </span>
      )}
    </span>
  );
}
