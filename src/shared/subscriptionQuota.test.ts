import { describe, expect, it } from 'vitest';

import {
  antigravityQuotaFamilyForModel,
  isOfficialClaudeSubscriptionProviderEnv,
  quotaProvidersByPressure,
  quotaSeverity,
  readingFromClaudeRateLimit,
  readingsFromAntigravityUsage,
  readingsFromClaudeUsage,
  readingsFromCodexRateLimits,
  subscriptionQuotaProviderFor,
  tightestQuotaReading,
  usageLevel,
  type SubscriptionQuotaReading,
} from './subscriptionQuota';

const NOW = 1_800_000_000_000;

function reading(over: Partial<SubscriptionQuotaReading>): SubscriptionQuotaReading {
  return {
    provider: 'claude',
    windowKey: 'five_hour',
    utilization: 10,
    resetsAt: NOW + 3_600_000,
    status: 'allowed',
    windowMinutes: 300,
    observedAt: NOW,
    source: 'claude-sdk',
    ...over,
  };
}

describe('readingFromClaudeRateLimit', () => {
  it('converts the SDK fraction and second timestamps seen in production logs', () => {
    expect(
      readingFromClaudeRateLimit(
        { status: 'allowed_warning', utilization: 0.93, rateLimitType: 'five_hour', resetsAt: 1_796_301_600 },
        'claude-sdk',
        NOW,
      ),
    ).toEqual({
      provider: 'claude',
      windowKey: 'five_hour',
      utilization: 93,
      resetsAt: 1_796_301_600_000,
      status: 'warning',
      windowMinutes: 300,
      observedAt: NOW,
      source: 'claude-sdk',
    });
  });

  it('keeps unknown utilization unknown and ignores events without a window', () => {
    const r = readingFromClaudeRateLimit({ status: 'rejected', rateLimitType: 'seven_day_opus' }, 'claude-code', NOW);
    expect(r).toMatchObject({ utilization: null, resetsAt: null, status: 'rejected', windowMinutes: 10_080, source: 'claude-code' });
    expect(readingFromClaudeRateLimit({ status: 'allowed' }, 'claude-sdk', NOW)).toBeNull();
    expect(readingFromClaudeRateLimit(null, 'claude-sdk', NOW)).toBeNull();
  });
});

describe('readingsFromCodexRateLimits', () => {
  it('maps primary and secondary windows of the app-server snapshot', () => {
    const readings = readingsFromCodexRateLimits(
      {
        rateLimits: {
          limitId: null,
          primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1_796_300_000 },
          secondary: { usedPercent: 104, windowDurationMins: 10_080, resetsAt: 1_796_800_000 },
          planType: 'pro',
        },
      },
      NOW,
    );
    expect(readings).toEqual([
      expect.objectContaining({ provider: 'codex', windowKey: 'codex:primary', utilization: 42, resetsAt: 1_796_300_000_000, windowMinutes: 300, status: null }),
      // Codex may exceed 100%; a full window is the only reliable "rejected".
      expect.objectContaining({ windowKey: 'codex:secondary', utilization: 104, status: 'rejected' }),
    ]);
    expect(readingsFromCodexRateLimits({ rateLimits: { limitId: 'gpt-6-luna', primary: null } }, NOW)).toEqual([]);
    expect(readingsFromCodexRateLimits(undefined, NOW)).toEqual([]);
  });
});

describe('quota presentation policy', () => {
  it('recognizes Antigravity catalog ids, aliases and display names', () => {
    for (const id of ['gemini-4-neon-medium', 'Gemini Neon', 'carbon', 'helium', 'hydrogen', 'orchestrator', 'google/gemini-pro-orchestrator']) {
      expect(antigravityQuotaFamilyForModel(id)).toBe('gemini');
    }
    for (const id of ['Claude Opus 5.5', 'claude-sonnet-5-5-high', 'gpt-5', 'openai/o3', 'openai', 'o1', 'o4-mini']) {
      expect(antigravityQuotaFamilyForModel(id)).toBe('3p');
    }
    for (const id of ['', undefined, 'unknown']) expect(antigravityQuotaFamilyForModel(id)).toBeNull();
  });

  it('classifies severity across 60/80 boundaries (blue/orange/red only), and an already reset window is stale rather than full', () => {
    for (const percent of [0, 18, 30, 30.1, 50, 60]) {
      expect(usageLevel(percent)).toBe('steady');
    }
    expect(usageLevel(60.1)).toBe('warning');
    expect(usageLevel(80)).toBe('warning');
    expect(usageLevel(80.1)).toBe('critical');
    expect(usageLevel(100)).toBe('critical');

    for (const [utilization, expected] of [
      [0, 'steady'],
      [18, 'steady'],
      [30, 'steady'],
      [30.1, 'steady'],
      [50, 'steady'],
      [60, 'steady'],
      [60.1, 'warning'],
      [80, 'warning'],
      [80.1, 'critical'],
      [81, 'critical'],
    ] as const) {
      expect(quotaSeverity(reading({ utilization, status: 'allowed' }), NOW)).toBe(expected);
    }
    expect(quotaSeverity(reading({ utilization: 80 }), NOW)).toBe('warning');
    expect(quotaSeverity(reading({ utilization: 20, status: 'warning' }), NOW)).toBe('warning');
    expect(quotaSeverity(reading({ utilization: 45, status: 'warning' }), NOW)).toBe('warning');
    expect(quotaSeverity(reading({ utilization: 95 }), NOW)).toBe('critical');
    expect(quotaSeverity(reading({ utilization: null, status: 'rejected' }), NOW)).toBe('critical');
    expect(quotaSeverity(reading({ utilization: 100, resetsAt: NOW - 1 }), NOW)).toBe('stale');
  });

  it('orders the tightest window and provider first', () => {
    const readings = [
      reading({ windowKey: 'seven_day', utilization: 40 }),
      reading({ windowKey: 'five_hour', utilization: 85 }),
      reading({ provider: 'codex', windowKey: 'codex:primary', utilization: 97, source: 'codex' }),
      reading({ windowKey: 'seven_day_opus', utilization: 99, resetsAt: NOW - 10 }),
    ];
    expect(tightestQuotaReading(readings, 'claude', NOW)?.windowKey).toBe('five_hour');
    expect(tightestQuotaReading(readings, 'codex', NOW)?.windowKey).toBe('codex:primary');
    expect(quotaProvidersByPressure(readings, NOW).map(group => group.provider)).toEqual(['codex', 'claude']);
    expect(quotaProvidersByPressure(readings, NOW)[1].windows.at(-1)?.windowKey).toBe('seven_day_opus');
  });

  it('maps a session to the subscription it draws on and lets explicit external runtimes win over stale builtin providers', () => {
    // Builtin / unspecified runtime resolves from providerId.
    expect(subscriptionQuotaProviderFor({ runtime: 'builtin', providerId: 'anthropic-sub' })).toBe('claude');
    expect(subscriptionQuotaProviderFor({ runtime: 'builtin', providerId: 'claude-code-cli' })).toBe('claude');
    expect(subscriptionQuotaProviderFor({ runtime: 'builtin', providerId: 'codex-sub' })).toBe('codex');
    expect(subscriptionQuotaProviderFor({ runtime: 'builtin', providerId: 'codex-cli' })).toBe('codex');
    expect(subscriptionQuotaProviderFor({ runtime: 'builtin', providerId: 'antigravity-cli' })).toBe('antigravity');
    expect(subscriptionQuotaProviderFor({ runtime: 'builtin', providerId: 'deepseek' })).toBeNull();
    expect(subscriptionQuotaProviderFor({ runtime: 'builtin', providerId: null })).toBeNull();
    expect(subscriptionQuotaProviderFor({ providerId: 'codex-sub' })).toBe('codex');
    expect(subscriptionQuotaProviderFor({ providerId: 'codex-cli' })).toBe('codex');
    expect(subscriptionQuotaProviderFor({ providerId: 'antigravity-cli' })).toBe('antigravity');
    expect(subscriptionQuotaProviderFor({ providerId: 'anthropic-sub' })).toBe('claude');
    expect(subscriptionQuotaProviderFor({ providerId: 'claude-code-cli' })).toBe('claude');
    expect(subscriptionQuotaProviderFor({ providerId: 'deepseek' })).toBeNull();

    // Explicit external runtimes always win over any stale fallback builtin providerId.
    expect(subscriptionQuotaProviderFor({ runtime: 'antigravity' })).toBe('antigravity');
    expect(subscriptionQuotaProviderFor({ runtime: 'antigravity', providerId: 'codex-sub' })).toBe('antigravity');
    expect(subscriptionQuotaProviderFor({ runtime: 'antigravity', providerId: 'anthropic-sub' })).toBe('antigravity');
    expect(subscriptionQuotaProviderFor({ runtime: 'antigravity', providerId: 'deepseek' })).toBe('antigravity');

    expect(subscriptionQuotaProviderFor({ runtime: 'codex' })).toBe('codex');
    expect(subscriptionQuotaProviderFor({ runtime: 'codex', providerId: 'antigravity-cli' })).toBe('codex');
    expect(subscriptionQuotaProviderFor({ runtime: 'codex', providerId: 'anthropic-sub' })).toBe('codex');
    expect(subscriptionQuotaProviderFor({ runtime: 'codex', providerId: 'deepseek' })).toBe('codex');

    expect(subscriptionQuotaProviderFor({ runtime: 'claude-code' })).toBe('claude');
    expect(subscriptionQuotaProviderFor({ runtime: 'claude-code', providerId: 'codex-sub' })).toBe('claude');
    expect(subscriptionQuotaProviderFor({ runtime: 'claude-code', providerId: 'antigravity-cli' })).toBe('claude');
    expect(subscriptionQuotaProviderFor({ runtime: 'claude-code', providerId: 'deepseek' })).toBe('claude');
  });

  it('never leaks a subscription quota through a stale active group or an incompatible model', () => {
    // Builtin non-subscription providers never inherit a subscription quota,
    // even when an in-place target group from an external session is stale.
    for (const group of ['anthropic-sub', 'claude-code-cli', 'codex-sub', 'codex-cli', 'antigravity-cli']) {
      expect(subscriptionQuotaProviderFor({
        runtime: 'builtin',
        providerId: 'deepseek',
        activeProviderGroupId: group,
        selectedModel: 'deepseek-flash',
      })).toBeNull();
      expect(subscriptionQuotaProviderFor({
        runtime: 'builtin',
        providerId: 'org:eentmzk',
        activeProviderGroupId: group,
        selectedModel: 'deepseek-flash',
      })).toBeNull();
    }
    expect(subscriptionQuotaProviderFor({
      runtime: 'builtin',
      providerId: 'custom-anthropic-proxy',
      activeProviderGroupId: 'claude-code-cli',
      selectedModel: 'claude-compat',
    })).toBeNull();

    // External runtimes only show quota for models that belong to that runtime.
    expect(subscriptionQuotaProviderFor({ runtime: 'claude-code', selectedModel: 'deepseek-flash' })).toBeNull();
    expect(subscriptionQuotaProviderFor({ runtime: 'codex', selectedModel: 'deepseek-chat' })).toBeNull();
    expect(subscriptionQuotaProviderFor({ runtime: 'antigravity', selectedModel: 'deepseek-flash' })).toBeNull();
    expect(subscriptionQuotaProviderFor({ runtime: 'claude-code', selectedModel: 'claude-opus-4-6' })).toBe('claude');
    expect(subscriptionQuotaProviderFor({ runtime: 'codex', selectedModel: 'gpt-5.4-codex' })).toBe('codex');
    expect(subscriptionQuotaProviderFor({ runtime: 'antigravity', selectedModel: 'gemini-4-neon' })).toBe('antigravity');

    // Subscription providers also reject stale models from another family.
    expect(subscriptionQuotaProviderFor({
      runtime: 'builtin',
      providerId: 'anthropic-sub',
      selectedModel: 'deepseek-flash',
    })).toBeNull();
    expect(subscriptionQuotaProviderFor({
      runtime: 'builtin',
      providerId: 'anthropic-sub',
      selectedModel: 'claude-sonnet-4-6',
    })).toBe('claude');
    expect(subscriptionQuotaProviderFor({
      runtime: 'builtin',
      providerId: 'codex-sub',
      selectedModel: 'gpt-5.4-codex',
    })).toBe('codex');
    expect(subscriptionQuotaProviderFor({
      runtime: 'builtin',
      providerId: 'antigravity-cli',
      selectedModel: 'gemini-4-neon',
    })).toBe('antigravity');

    // An explicit in-place target on an external runtime still selects its quota.
    expect(subscriptionQuotaProviderFor({
      runtime: 'antigravity',
      activeProviderGroupId: 'claude-code-cli',
      selectedModel: 'claude-sonnet-4-6',
    })).toBe('claude');
    expect(subscriptionQuotaProviderFor({
      runtime: 'antigravity',
      activeProviderGroupId: 'deepseek',
      selectedModel: 'deepseek-chat',
    })).toBeNull();
  });
});

describe('readingsFromAntigravityUsage (Phase 0 PoC-5 schema)', () => {
  it('inverts remaining_fraction, filters 1970 sentinel reset_time, and maps windows and statuses', () => {
    const readings = readingsFromAntigravityUsage({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          description: 'Current usage',
          groups: [
            {
              name: 'Gemini Models',
              description: 'Gemini 4 family',
              buckets: [
                {
                  id: 'gemini-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 0.8,
                  reset_time: '2026-12-12T00:00:00Z',
                },
                {
                  id: 'gemini-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 1,
                  reset_time: '1970-01-01T00:00:00Z',
                },
              ],
            },
            {
              name: 'Claude and GPT models',
              description: '3P models',
              buckets: [
                {
                  id: '3p-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 0.15,
                  reset_time: '2026-12-10T12:00:00Z',
                },
                {
                  id: '3p-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 0,
                  reset_time: '2026-12-06T15:00:00Z',
                },
              ],
            },
          ],
        },
      },
    }, NOW);

    expect(readings).toEqual([
      {
        provider: 'antigravity',
        windowKey: 'gemini-weekly',
        utilization: 20,
        resetsAt: Date.parse('2026-12-12T00:00:00Z'),
        status: 'allowed',
        windowMinutes: 10_080,
        observedAt: NOW,
        source: 'antigravity-cli',
      },
      {
        provider: 'antigravity',
        windowKey: 'gemini-5h',
        utilization: 0,
        resetsAt: null,
        status: 'allowed',
        windowMinutes: 300,
        observedAt: NOW,
        source: 'antigravity-cli',
      },
      {
        provider: 'antigravity',
        windowKey: '3p-weekly',
        utilization: 85,
        resetsAt: Date.parse('2026-12-10T12:00:00Z'),
        status: 'warning',
        windowMinutes: 10_080,
        observedAt: NOW,
        source: 'antigravity-cli',
      },
      {
        provider: 'antigravity',
        windowKey: '3p-5h',
        utilization: 100,
        resetsAt: Date.parse('2026-12-06T15:00:00Z'),
        status: 'rejected',
        windowMinutes: 300,
        observedAt: NOW,
        source: 'antigravity-cli',
      },
    ]);
  });

  it('clamps out-of-range remaining_fraction and rejects non-SUCCESS or malformed payloads', () => {
    const clamped = readingsFromAntigravityUsage({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [{
            name: 'Gemini Models',
            buckets: [
              { id: 'over', window: '5h', remaining_fraction: 1.25, reset_time: '1970-01-02T00:00:00Z' },
              { id: 'under', window: 'weekly', remaining_fraction: -0.2, reset_time: '2026-12-09T00:00:00Z' },
            ],
          }],
        },
      },
    }, NOW);
    expect(clamped).toEqual([
      expect.objectContaining({ windowKey: 'over', utilization: 0, resetsAt: null, status: 'allowed', windowMinutes: 300 }),
      expect.objectContaining({ windowKey: 'under', utilization: 100, status: 'rejected', windowMinutes: 10_080 }),
    ]);

    expect(readingsFromAntigravityUsage({ status: 'ERROR', command: { data: { groups: [] } } }, NOW)).toEqual([]);
    expect(readingsFromAntigravityUsage(null, NOW)).toEqual([]);
    expect(readingsFromAntigravityUsage({}, NOW)).toEqual([]);
  });

  it('skips disabled buckets because unmetered pools have no remaining quota', () => {
    const readings = readingsFromAntigravityUsage({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.8, reset_time: '2026-12-25T03:21:51Z' },
                { id: 'gemini-5h', window: '5h', remaining_fraction: 0.98, reset_time: '2026-12-19T19:44:18Z' },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                { id: '3p-weekly', window: 'weekly', remaining_fraction: 0, reset_time: '2026-12-23T02:32:27Z' },
                { id: '3p-5h', window: '5h', remaining_fraction: 1, disabled: true },
              ],
            },
          ],
        },
      },
    }, NOW);
    expect(readings.map(r => r.windowKey)).toEqual(['gemini-weekly', 'gemini-5h', '3p-weekly']);
    expect(readings.find(r => r.windowKey === '3p-5h')).toBeUndefined();
  });
});

it('keeps overage flags from passive Claude events', () => {
  for (const isUsingOverage of [true, false]) {
    expect(readingFromClaudeRateLimit({ rateLimitType: 'five_hour', isUsingOverage }, 'claude-sdk', NOW))
      .toMatchObject({ isUsingOverage });
  }
});

describe('readingsFromClaudeUsage', () => {
  it('maps get_usage windows onto the passive window keys (0-100, ISO resets)', () => {
    const readings = readingsFromClaudeUsage({
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 92, resets_at: '2026-12-06T05:00:00.000Z' },
        seven_day: { utilization: 40.5, resets_at: null },
        seven_day_opus: null,
        seven_day_oauth_apps: { utilization: 10, resets_at: null },
      },
    }, 'claude-sdk', 1_000);
    expect(readings.map(r => [r.windowKey, r.utilization, r.resetsAt, r.windowMinutes, r.source])).toEqual([
      ['five_hour', 92, Date.parse('2026-12-06T05:00:00.000Z'), 300, 'claude-sdk'],
      ['seven_day', 40.5, null, 10_080, 'claude-sdk'],
    ]);
    expect(readings.every(r => r.provider === 'claude' && r.observedAt === 1_000)).toBe(true);
  });

  it('marks a full window rejected and ignores missing data', () => {
    expect(readingsFromClaudeUsage({ rate_limits: { five_hour: { utilization: 100, resets_at: null } } }, 'claude-code', 1)[0].status).toBe('rejected');
    expect(readingsFromClaudeUsage({ rate_limits: null }, 'claude-sdk', 1)).toEqual([]);
    expect(readingsFromClaudeUsage({ rate_limits: { five_hour: { utilization: null, resets_at: null } } }, 'claude-sdk', 1)).toEqual([]);
    expect(readingsFromClaudeUsage(null, 'claude-sdk', 1)).toEqual([]);
  });
});

describe('isOfficialClaudeSubscriptionProviderEnv', () => {
  it('allows only official Claude subscription env and rejects DeepSeek, org gateways, API keys, and custom baseUrls', () => {
    expect(isOfficialClaudeSubscriptionProviderEnv(undefined)).toBe(true);
    expect(isOfficialClaudeSubscriptionProviderEnv(null)).toBe(true);
    expect(isOfficialClaudeSubscriptionProviderEnv({ providerId: 'anthropic-sub' })).toBe(true);
    expect(
      isOfficialClaudeSubscriptionProviderEnv({
        providerId: 'anthropic-sub',
        baseUrl: 'https://api.anthropic.com',
      }),
    ).toBe(true);

    expect(isOfficialClaudeSubscriptionProviderEnv({ providerId: 'deepseek' })).toBe(false);
    expect(
      isOfficialClaudeSubscriptionProviderEnv({
        baseUrl: 'https://api.deepseek.com/anthropic',
      }),
    ).toBe(false);
    expect(
      isOfficialClaudeSubscriptionProviderEnv({
        providerId: 'org:eentmzk',
        endpointSource: { kind: 'org-hub', slug: 'eentmzk' },
      }),
    ).toBe(false);
    expect(
      isOfficialClaudeSubscriptionProviderEnv({
        providerId: 'anthropic-sub',
        apiKey: 'sk-ant-api03-test',
      }),
    ).toBe(false);
    expect(
      isOfficialClaudeSubscriptionProviderEnv({
        baseUrl: 'https://proxy.example.com/anthropic',
      }),
    ).toBe(false);
  });
});
