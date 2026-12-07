import { CheckIcon } from '@/components/icons';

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
  size?: 'sm' | 'md';
  verified?: boolean;
}

/** Deterministic rounded-square gradient monogram badge for an organization. */
export function OrgEmblem({
  name,
  slug,
  seed,
  size = 'md',
  verified = false,
}: OrgEmblemProps) {
  const palette = resolveOrgPalette(seed || slug || name);
  const monogram = extractOrgMonogram(name, slug);
  const isSm = size === 'sm';
  const px = isSm ? 22 : 42;
  const isCjk = /[\u3400-\u9FFF]/.test(monogram);
  const fontSize = isSm ? (isCjk ? 9 : 10) : (isCjk ? 14 : 15);

  return (
    <span
      aria-hidden="true"
      data-org-emblem
      data-org-palette={palette.id}
      className="relative inline-flex shrink-0 select-none items-center justify-center font-semibold tracking-tight text-white shadow-xs"
      style={{
        width: px,
        height: px,
        borderRadius: isSm ? 6 : 11,
        fontSize,
        lineHeight: 1,
        backgroundImage: `linear-gradient(145deg, ${palette.from}, ${palette.to})`,
      }}
    >
      <span>{monogram}</span>
      {verified && !isSm && (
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
