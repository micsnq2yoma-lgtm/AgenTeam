import type { RuntimeModelInfo } from './types/runtime';

/**
 * Reasoning effort levels recognized on Antigravity (`agy`) cold slugs and
 * hot ACP `thought_level` config options (verified by Phase 0 PoC-4).
 */
export const ANTIGRAVITY_REASONING_EFFORTS = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export type AntigravityReasoningEffort = (typeof ANTIGRAVITY_REASONING_EFFORTS)[number];

export interface AntigravityRawModelEntry {
  slug: string;
  displayName?: string;
}

export interface AntigravityModelFamily {
  /** Folded family ID used by hot ACP `configOptions[id="model"]` (e.g. `gemini-4-neon`). */
  id: string;
  /** Human-readable family name with trailing effort suffix stripped (e.g. `Gemini 4 Neon`). */
  displayName: string;
  /** Real effort levels supported by this family (empty `[]` for Orchestrator models). */
  supportedReasoningEfforts: AntigravityReasoningEffort[];
  /** Default effort observed first in `agy models` for tiered families; omitted when 0-tier. */
  defaultReasoningEffort?: AntigravityReasoningEffort;
  /** Original un-folded slugs belonging to this family. */
  rawSlugs: string[];
}

export interface AcpConfigOptionValue {
  value: string;
  name?: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: readonly AcpConfigOptionValue[];
}

export interface ParsedAcpModelConfig {
  modelId?: string;
  thoughtLevel?: AntigravityReasoningEffort;
  hasThoughtLevelOption: boolean;
  supportedThoughtLevels: AntigravityReasoningEffort[];
  families: Array<{ id: string; displayName: string }>;
}

export interface ResolvedAcpModelSelection {
  modelId: string;
  /** Explicitly `undefined` when the target family has no `thought_level` option. */
  thoughtLevel: AntigravityReasoningEffort | undefined;
  /** Best matching cold slug (`<family>-<effort>` when tiered, `<family>` when 0-tier). */
  coldSlug: string;
  /** True when a requested effort was unavailable and downgraded or cleared. */
  downgraded: boolean;
}

/**
 * Non-invasive local `agy` readiness states.
 * Never reads or mutates `~/.gemini/antigravity-cli` OAuth files.
 */
export const ANTIGRAVITY_READINESS_STATES = [
  'not_installed',
  'protocol_outdated',
  'auth_required',
  /**
   * Installed and authenticated (or unobservable), but the model catalogue
   * could not be read — a timeout, proxy/egress refusal, eligibility or
   * location check, or an unparseable/empty `agy models` response. NEVER
   * report this as `auth_required`: doing so tells a signed-in user to log in
   * again and hides the real, retryable failure.
   */
  'unavailable',
  'ready',
] as const;

export type AntigravityReadinessState = (typeof ANTIGRAVITY_READINESS_STATES)[number];

export interface AntigravityReadinessReport {
  state: AntigravityReadinessState;
  binaryPath?: string;
  version?: string;
  supportsProcessPerSession: boolean;
  reason?: string;
}

const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;
const DISPLAY_EFFORT_PARENS_RE = /\s*\((?:low|medium|high|extra|xhigh|max)\)\s*$/i;
const AUTH_REQUIRED_RE = /not authenticated|authentication required|not logged in|please sign in|sign in required|authentication failed|login required|unauthenticated/i;

const EFFORT_ORDER: Readonly<Record<AntigravityReasoningEffort, number>> = {
  low: 0,
  medium: 1,
  high: 2,
  xhigh: 3,
  max: 4,
};

const EFFORT_DISPLAY_LABELS: Readonly<Record<AntigravityReasoningEffort, string>> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra',
  max: 'Max',
};

/**
 * Canonical display names for official Antigravity model families (matching
 * live `agy models` / ACP `configOptions` verbatim, so cold startup before the
 * catalog resolves matches the loaded model list with zero casing flicker).
 */
const KNOWN_ANTIGRAVITY_FAMILY_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  'gemini-4-neon': 'Gemini 4 Neon',
  'gemini-4-carbon': 'Gemini 4 Carbon',
  'gemini-4-hydrogen': 'Gemini 4 Hydrogen',
  'claude-opus-5-5': 'Claude Opus 5.5',
  'claude-sonnet-5-5': 'Claude Sonnet 5.5',
  'gemini-pro-orchestrator-neon': 'Orchestrator (Neon)',
  'gemini-pro-orchestrator': 'Orchestrator (Carbon)',
  'gemini-pro-orchestrator-argon': 'Orchestrator (Argon)',
};

const ANTIGRAVITY_TOKEN_CASING: Readonly<Record<string, string>> = {
  gpt: 'GPT',
  glm: 'GLM',
  deepseek: 'DeepSeek',
  minimax: 'MiniMax',
  claude: 'Claude',
  gemini: 'Gemini',
  qwen: 'Qwen',
  kimi: 'Kimi',
  opus: 'Opus',
  sonnet: 'Sonnet',
  haiku: 'Haiku',
  pro: 'Pro',
  flash: 'Flash',
  mini: 'Mini',
  nano: 'Nano',
  codex: 'Codex',
  orchestrator: 'Orchestrator',
  neon: 'Neon',
  carbon: 'Carbon',
  hydrogen: 'Hydrogen',
  argon: 'Argon',
};

const KNOWN_ANTIGRAVITY_PREFIX_RE =
  /^(?:gemini-|claude-|gpt-|deepseek-|qwen-|kimi-|glm-|minimax-|o\d(?:[-.]|$))/i;

function titleCaseToken(token: string): string {
  const lower = token.toLowerCase();
  if (ANTIGRAVITY_TOKEN_CASING[lower]) {
    return ANTIGRAVITY_TOKEN_CASING[lower];
  }
  if (/^o\d/.test(lower)) {
    return lower;
  }
  if (/^\d/.test(token)) {
    return token;
  }
  return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
}

/**
 * Format an Antigravity model ID or cold slug (e.g. `gemini-4-neon-medium`,
 * `claude-opus-5-5-high`, `gemini-pro-orchestrator-neon`) into a clean display
 * name matching the official `agy models` / ACP catalog casing.
 *
 * Used both when the async catalog has not finished loading yet and when an
 * upstream entry omits a human-readable display name.
 */
export function formatAntigravityModelDisplayName(rawModelId: string): string {
  const trimmed = rawModelId.trim();
  if (!trimmed) return '';

  const { familyId } = splitAntigravityModelSlug(trimmed);
  const lowerFamily = familyId.toLowerCase();
  const known = KNOWN_ANTIGRAVITY_FAMILY_DISPLAY_NAMES[lowerFamily];
  if (known) return known;

  // Dynamic Orchestrator variant (e.g. `gemini-pro-orchestrator-xenon` -> `Orchestrator (Xenon)`)
  const orchMatch = /^gemini-pro-orchestrator-([a-z0-9]+)$/i.exec(lowerFamily);
  if (orchMatch) {
    return `Orchestrator (${titleCaseToken(orchMatch[1])})`;
  }

  // Claude versioned family (e.g. `claude-opus-5-5` -> `Claude Opus 5.5`)
  const claudeVersionMatch = /^claude-([a-z]+)-(\d+)-(\d+)$/i.exec(lowerFamily);
  if (claudeVersionMatch) {
    return `Claude ${titleCaseToken(claudeVersionMatch[1])} ${claudeVersionMatch[2]}.${claudeVersionMatch[3]}`;
  }

  // Known model family slugs (e.g. future `gemini-4-xenon-high` -> `Gemini 4 Xenon`)
  if (KNOWN_ANTIGRAVITY_PREFIX_RE.test(lowerFamily) && familyId.includes('-')) {
    return familyId
      .split('-')
      .filter(Boolean)
      .map(titleCaseToken)
      .join(' ');
  }

  return familyId;
}

export function isAntigravityReasoningEffort(value: unknown): value is AntigravityReasoningEffort {
  return typeof value === 'string'
    && (ANTIGRAVITY_REASONING_EFFORTS as readonly string[]).includes(value);
}

export function normalizeAntigravityReasoningEffort(
  value: string | null | undefined,
): AntigravityReasoningEffort | undefined {
  const trimmed = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!trimmed || trimmed === 'default') return undefined;
  if (trimmed === 'extra') return 'xhigh';
  return isAntigravityReasoningEffort(trimmed) ? trimmed : undefined;
}

/**
 * Split a cold `agy models` slug into `{ familyId, effort }`.
 *
 * Models without a trailing `-(low|medium|high|xhigh|max)` suffix (such as
 * `gemini-pro-orchestrator-neon`, `gemini-pro-orchestrator`, and
 * `gemini-pro-orchestrator-argon`) keep their full ID with `effort: undefined`.
 */
export function splitAntigravityModelSlug(slug: string): {
  familyId: string;
  effort?: AntigravityReasoningEffort;
} {
  const trimmed = slug.trim();
  const match = EFFORT_SUFFIX_RE.exec(trimmed);
  if (!match) {
    return { familyId: trimmed };
  }
  const effort = match[1].toLowerCase() as AntigravityReasoningEffort;
  const familyId = trimmed.slice(0, trimmed.length - match[0].length);
  if (!familyId) {
    return { familyId: trimmed };
  }
  return { familyId, effort };
}

/**
 * Strip trailing effort qualifiers like `(High)` or `(XHigh)` while preserving
 * variant qualifiers like `Orchestrator (Neon)` or `Orchestrator (Carbon)`.
 * Falls back to `formatAntigravityModelDisplayName` when no human-readable name
 * was provided (never leaks a bare lowercase slug).
 */
export function stripAntigravityEffortDisplaySuffix(
  displayName: string | undefined,
  fallbackFamilyId: string,
): string {
  const cleaned = (displayName ?? '').trim().replace(DISPLAY_EFFORT_PARENS_RE, '').trim();
  if (!cleaned || cleaned.toLowerCase() === fallbackFamilyId.toLowerCase()) {
    return formatAntigravityModelDisplayName(fallbackFamilyId);
  }
  return cleaned;
}

/**
 * Parse raw stdout from `agy models`.
 *
 * Handles:
 *   - Progress/status lines such as `Fetching available models...` (ignored)
 *   - Tab-separated lines `<slug>\t<Display Name>` (official `agy models` format)
 *   - Bare single-token slug lines `<slug>`
 */
export function parseAgyModelsOutput(rawOutput: string): AntigravityRawModelEntry[] {
  const entries: AntigravityRawModelEntry[] = [];
  const seen = new Set<string>();

  for (const rawLine of rawOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const tabIndex = line.indexOf('\t');
    let slug: string;
    let displayName: string | undefined;

    if (tabIndex >= 0) {
      slug = line.slice(0, tabIndex).trim();
      const rest = line.slice(tabIndex + 1).trim();
      displayName = rest || undefined;
    } else {
      // Bare status messages contain spaces (e.g. "Fetching available models...").
      if (/\s/.test(line)) continue;
      slug = line;
    }

    if (!slug || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(slug)) continue;
    if (seen.has(slug)) continue;
    seen.add(slug);
    entries.push({ slug, ...(displayName ? { displayName } : {}) });
  }

  return entries;
}

function sortEfforts(efforts: Iterable<AntigravityReasoningEffort>): AntigravityReasoningEffort[] {
  return [...new Set(efforts)].sort((a, b) => EFFORT_ORDER[a] - EFFORT_ORDER[b]);
}

/**
 * Fold cold `agy models` entries (either raw CLI stdout text or structured
 * slug entries) into deduplicated model families with exact per-family
 * `supportedReasoningEfforts`.
 */
export function foldAntigravityModels(
  input: string | readonly (string | AntigravityRawModelEntry | { modelId: string; name?: string })[],
): AntigravityModelFamily[] {
  const rawEntries: AntigravityRawModelEntry[] = typeof input === 'string'
    ? parseAgyModelsOutput(input)
    : input
      .map((item): AntigravityRawModelEntry | null => {
        if (typeof item === 'string') {
          const slug = item.trim();
          return slug ? { slug } : null;
        }
        if ('slug' in item) {
          const slug = item.slug.trim();
          return slug ? { slug, displayName: item.displayName?.trim() || undefined } : null;
        }
        const slug = item.modelId.trim();
        return slug ? { slug, displayName: item.name?.trim() || undefined } : null;
      })
      .filter((entry): entry is AntigravityRawModelEntry => entry !== null);

  interface MutableFamily {
    id: string;
    displayName: string;
    efforts: AntigravityReasoningEffort[];
    defaultEffort?: AntigravityReasoningEffort;
    rawSlugs: string[];
  }

  const order: string[] = [];
  const byId = new Map<string, MutableFamily>();

  for (const entry of rawEntries) {
    const { familyId, effort } = splitAntigravityModelSlug(entry.slug);
    if (!familyId) continue;

    const formattedFallback = formatAntigravityModelDisplayName(familyId);
    let family = byId.get(familyId);
    if (!family) {
      family = {
        id: familyId,
        displayName: stripAntigravityEffortDisplaySuffix(entry.displayName, familyId),
        efforts: [],
        rawSlugs: [],
      };
      byId.set(familyId, family);
      order.push(familyId);
    } else if (
      (family.displayName === family.id || family.displayName === formattedFallback)
      && entry.displayName
    ) {
      family.displayName = stripAntigravityEffortDisplaySuffix(entry.displayName, familyId);
    }

    if (!family.rawSlugs.includes(entry.slug)) {
      family.rawSlugs.push(entry.slug);
    }
    if (effort) {
      if (!family.defaultEffort) {
        family.defaultEffort = effort;
      }
      if (!family.efforts.includes(effort)) {
        family.efforts.push(effort);
      }
    }
  }

  return order.map((id) => {
    const family = byId.get(id)!;
    const supportedReasoningEfforts = sortEfforts(family.efforts);
    return {
      id: family.id,
      displayName: family.displayName,
      supportedReasoningEfforts,
      ...(supportedReasoningEfforts.length > 0 && family.defaultEffort
        ? { defaultReasoningEffort: family.defaultEffort }
        : {}),
      rawSlugs: family.rawSlugs,
    };
  });
}

/**
 * Parse hot ACP `configOptions` into active model ID, optional `thought_level`,
 * and available model families.
 *
 * When `thought_level` is omitted by ACP (e.g., Orchestrator models), returns
 * `hasThoughtLevelOption: false`, `thoughtLevel: undefined`, and
 * `supportedThoughtLevels: []`.
 */
export function parseAcpConfigModelSelection(
  configOptions: readonly AcpConfigOption[] | null | undefined,
): ParsedAcpModelConfig {
  if (!configOptions || configOptions.length === 0) {
    return {
      hasThoughtLevelOption: false,
      supportedThoughtLevels: [],
      families: [],
    };
  }

  const modelOpt = configOptions.find(opt => opt.id === 'model');
  const thoughtOpt = configOptions.find(opt => opt.id === 'thought_level');

  const modelId = modelOpt?.currentValue?.trim() || undefined;
  const families = (modelOpt?.options ?? [])
    .map(opt => ({
      id: opt.value.trim(),
      displayName: (opt.name?.trim() || opt.value.trim()),
    }))
    .filter(opt => opt.id.length > 0);

  if (!thoughtOpt) {
    return {
      ...(modelId ? { modelId } : {}),
      thoughtLevel: undefined,
      hasThoughtLevelOption: false,
      supportedThoughtLevels: [],
      families,
    };
  }

  const supportedThoughtLevels = sortEfforts(
    (thoughtOpt.options ?? [])
      .map(opt => normalizeAntigravityReasoningEffort(opt.value))
      .filter((effort): effort is AntigravityReasoningEffort => effort !== undefined),
  );
  const thoughtLevel = normalizeAntigravityReasoningEffort(thoughtOpt.currentValue);

  return {
    ...(modelId ? { modelId } : {}),
    thoughtLevel,
    hasThoughtLevelOption: true,
    supportedThoughtLevels,
    families,
  };
}

function pickNearestSupportedEffort(
  requested: AntigravityReasoningEffort,
  supported: readonly AntigravityReasoningEffort[],
  defaultEffort?: AntigravityReasoningEffort,
): AntigravityReasoningEffort | undefined {
  if (supported.length === 0) return undefined;
  if (supported.includes(requested)) return requested;

  // Prefer the closest lower tier (e.g. xhigh → high on gemini-4-carbon / claude-*).
  const targetRank = EFFORT_ORDER[requested];
  const lower = supported.filter(level => EFFORT_ORDER[level] < targetRank);
  if (lower.length > 0) {
    return lower[lower.length - 1];
  }
  if (defaultEffort && supported.includes(defaultEffort)) {
    return defaultEffort;
  }
  return supported[0];
}

/**
 * Resolve a cold family/slug + requested effort into exact hot ACP
 * `{ modelId, thoughtLevel }` and cold slug, safely downgrading unsupported
 * effort levels and returning `thoughtLevel: undefined` for 0-tier families
 * (such as `gemini-pro-orchestrator*`).
 */
export function resolveAcpModelSelection(input: {
  model: string;
  requestedEffort?: string | null;
  families?: readonly AntigravityModelFamily[];
  configOptions?: readonly AcpConfigOption[] | null;
}): ResolvedAcpModelSelection {
  const split = splitAntigravityModelSlug(input.model);
  const modelId = split.familyId;
  const requested = normalizeAntigravityReasoningEffort(input.requestedEffort) ?? split.effort;

  const catalogFamily = input.families?.find(
    f => f.id === modelId || f.id.toLowerCase() === modelId.toLowerCase(),
  );
  const hotParsed = parseAcpConfigModelSelection(input.configOptions);
  const useHotCapabilities = Boolean(input.configOptions && hotParsed.modelId === modelId);

  let supported: readonly AntigravityReasoningEffort[] | undefined;
  let defaultEffort: AntigravityReasoningEffort | undefined;

  if (useHotCapabilities) {
    supported = hotParsed.hasThoughtLevelOption ? hotParsed.supportedThoughtLevels : [];
    defaultEffort = hotParsed.thoughtLevel ?? catalogFamily?.defaultReasoningEffort;
  } else if (catalogFamily) {
    supported = catalogFamily.supportedReasoningEfforts;
    defaultEffort = catalogFamily.defaultReasoningEffort;
  }

  // Known 0-tier family (e.g. Orchestrator) → never emit a thought_level.
  if (supported && supported.length === 0) {
    return {
      modelId,
      thoughtLevel: undefined,
      coldSlug: modelId,
      downgraded: requested !== undefined,
    };
  }

  // Unknown catalog: pass through normalized requested effort without fabricating one.
  if (!supported) {
    return {
      modelId,
      thoughtLevel: requested,
      coldSlug: requested ? `${modelId}-${requested}` : modelId,
      downgraded: false,
    };
  }

  if (!requested) {
    const resolved = defaultEffort && supported.includes(defaultEffort)
      ? defaultEffort
      : undefined;
    return {
      modelId,
      thoughtLevel: resolved,
      coldSlug: resolved ? `${modelId}-${resolved}` : modelId,
      downgraded: false,
    };
  }

  const resolved = pickNearestSupportedEffort(requested, supported, defaultEffort);
  return {
    modelId,
    thoughtLevel: resolved,
    coldSlug: resolved ? `${modelId}-${resolved}` : modelId,
    downgraded: resolved !== requested,
  };
}

/**
 * Project folded `AntigravityModelFamily[]` onto `RuntimeModelInfo[]` for UI pickers.
 */
export function antigravityFamiliesToRuntimeModels(
  families: readonly AntigravityModelFamily[],
): RuntimeModelInfo[] {
  return families.map((family, index) => ({
    value: family.id,
    displayName: family.displayName,
    ...(index === 0 ? { isDefault: true } : {}),
    supportedReasoningEfforts: family.supportedReasoningEfforts.map(level => ({
      reasoningEffort: level,
      description: EFFORT_DISPLAY_LABELS[level],
    })),
    ...(family.defaultReasoningEffort
      ? { defaultReasoningEffort: family.defaultReasoningEffort }
      : {}),
  }));
}

/**
 * Detect whether CLI stderr/stdout indicates an unauthenticated `agy` session.
 */
export function isAntigravityAuthErrorText(text: string | null | undefined): boolean {
  return typeof text === 'string' && AUTH_REQUIRED_RE.test(text);
}

function firstAntigravityDiagnosticLine(text: string | null | undefined): string {
  if (typeof text !== 'string') return '';
  const line = text
    .split(/\r?\n/)
    .map(part => part.trim())
    .find(part => part.length > 0 && !/^fetching available models\.\.\.$/i.test(part));
  return line ? line.slice(0, 240) : '';
}

export interface AntigravityModelProbeFailure {
  kind: 'auth_required' | 'unavailable';
  /**
   * First meaningful diagnostic line (never includes the model catalogue).
   * Safe to show in logs and in the retry notice.
   */
  detail: string;
}

/**
 * Classify a failed `agy models` probe.
 *
 * Only a real authentication signal may map to `auth_required`. Every other
 * failure — eligibility/location refusal, proxy/egress block, timeout, or a
 * positional/empty response — is retryable `unavailable`. Conflating the two
 * is what told signed-in users to log in while chat kept working.
 */
export function classifyAntigravityModelProbeFailure(input: {
  output?: string | null;
  stderr?: string | null;
  exitCode?: number | null;
}): AntigravityModelProbeFailure {
  const combined = [input.stderr ?? '', input.output ?? ''].join('\n');
  const detail =
    firstAntigravityDiagnosticLine(input.stderr)
    || firstAntigravityDiagnosticLine(input.output);
  if (isAntigravityAuthErrorText(combined)) {
    return {
      kind: 'auth_required',
      detail: detail || 'not authenticated',
    };
  }
  return {
    kind: 'unavailable',
    detail: detail || `agy models exited with code ${input.exitCode ?? 'unknown'}`,
  };
}

/**
 * Evaluate non-invasive local `agy` readiness from probe outputs.
 *
 * The final fallback is deliberately `unavailable`, never `auth_required`:
 * readiness may only report "not signed in" when the CLI said so.
 */
export function evaluateAntigravityReadiness(probe: {
  installed: boolean;
  binaryPath?: string;
  version?: string;
  acpHelpOutput?: string | null;
  supportsProcessPerSession?: boolean;
  modelsExitCode?: number | null;
  modelsOutput?: string | null;
  modelsStderr?: string | null;
}): AntigravityReadinessReport {
  if (!probe.installed) {
    return {
      state: 'not_installed',
      supportsProcessPerSession: false,
      reason: 'agy binary not found in PATH',
    };
  }

  const supportsProcessPerSession = probe.supportsProcessPerSession
    ?? Boolean(probe.acpHelpOutput && probe.acpHelpOutput.includes('--process-per-session'));

  if (!supportsProcessPerSession) {
    return {
      state: 'protocol_outdated',
      ...(probe.binaryPath ? { binaryPath: probe.binaryPath } : {}),
      ...(probe.version ? { version: probe.version } : {}),
      supportsProcessPerSession: false,
      reason: 'agy acp does not support --process-per-session',
    };
  }

  const modelsFailed =
    typeof probe.modelsExitCode === 'number' && probe.modelsExitCode !== 0;
  if (modelsFailed) {
    const failure = classifyAntigravityModelProbeFailure({
      output: probe.modelsOutput,
      stderr: probe.modelsStderr,
      exitCode: probe.modelsExitCode,
    });
    return {
      state: failure.kind,
      ...(probe.binaryPath ? { binaryPath: probe.binaryPath } : {}),
      ...(probe.version ? { version: probe.version } : {}),
      supportsProcessPerSession: true,
      reason: failure.kind === 'auth_required'
        ? 'agy CLI is not authenticated'
        : `agy models probe failed: ${failure.detail}`,
    };
  }

  if (
    probe.modelsExitCode === 0
    || (probe.modelsExitCode === undefined && probe.modelsOutput && foldAntigravityModels(probe.modelsOutput).length > 0)
  ) {
    return {
      state: 'ready',
      ...(probe.binaryPath ? { binaryPath: probe.binaryPath } : {}),
      ...(probe.version ? { version: probe.version } : {}),
      supportsProcessPerSession: true,
    };
  }

  return {
    state: 'unavailable',
    ...(probe.binaryPath ? { binaryPath: probe.binaryPath } : {}),
    ...(probe.version ? { version: probe.version } : {}),
    supportsProcessPerSession: true,
    reason: 'agy models did not return a model catalog',
  };
}

export interface AntigravityCatalogReadinessSignals {
  installed: boolean;
  protocolOutdated?: boolean;
  modelCount: number;
  loading?: boolean;
  /** Result of the catalogue fetch, when it belongs to the current request. */
  fetchStatus?: 'ready' | 'error';
  fetchErrorText?: string;
  binaryPath?: string;
  version?: string;
}

/**
 * Derive the UI readiness from detection + catalogue fetch state.
 *
 * An empty successful catalogue is `unavailable` (retryable), not
 * `auth_required`: an empty response carries no authentication evidence.
 */
export function resolveAntigravityCatalogReadiness(
  signals: AntigravityCatalogReadinessSignals,
): AntigravityReadinessState {
  if (!signals.installed) return 'not_installed';
  if (signals.protocolOutdated) return 'protocol_outdated';
  if (signals.modelCount > 0) return 'ready';
  // Avoid flashing a warning or Login CTA while the first query is in flight.
  if (signals.loading) return 'ready';
  if (signals.fetchStatus === 'error') {
    return evaluateAntigravityReadiness({
      installed: true,
      binaryPath: signals.binaryPath,
      version: signals.version,
      supportsProcessPerSession: true,
      modelsExitCode: 1,
      modelsStderr: signals.fetchErrorText ?? '',
      modelsOutput: '',
    }).state;
  }
  return 'unavailable';
}
