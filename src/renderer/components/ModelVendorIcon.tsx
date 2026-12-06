import { useId } from 'react';

export type ModelVendor =
  | 'orchestrator'
  | 'gemini'
  | 'claude'
  | 'openai'
  | 'deepseek'
  | 'qwen'
  | 'glm'
  | 'kimi'
  | 'minimax'
  | 'doubao'
  | 'grok'
  | 'generic';

const OPENAI_O_SERIES_RE = /(?:^|[\s/_:-])o[134](?:$|[\s._:-])/;
const KIMI_K_SERIES_RE = /(?:^|[\s/_:-])k[23](?:$|[\s._:-])/;
const CLAUDE_ALIAS_RE = /(?:^|[\s/_:-])(?:sonnet|opus|haiku|fable)(?:$|[\s._:-])/;
const ARK_ENDPOINT_RE = /(?:^|[\s/_:-])(?:ep|ark)-/;

/**
 * Resolve a model's vendor family from its model ID and optional display name.
 * Orchestrator / Antigravity is checked ahead of Gemini so Orchestrator entries
 * always keep the Antigravity A mark.
 */
export function resolveModelVendor(modelId: string, modelName?: string): ModelVendor {
  const haystack = `${modelId} ${modelName ?? ''}`.toLowerCase();

  if (haystack.includes('orchestrator') || haystack.includes('antigravity')) {
    return 'orchestrator';
  }
  if (haystack.includes('gemini')) {
    return 'gemini';
  }
  if (
    haystack.includes('claude') ||
    haystack.includes('anthropic') ||
    CLAUDE_ALIAS_RE.test(haystack)
  ) {
    return 'claude';
  }
  if (
    haystack.includes('gpt') ||
    haystack.includes('codex') ||
    haystack.includes('chatgpt') ||
    haystack.includes('openai') ||
    OPENAI_O_SERIES_RE.test(haystack)
  ) {
    return 'openai';
  }
  if (haystack.includes('deepseek')) {
    return 'deepseek';
  }
  if (
    haystack.includes('qwen') ||
    haystack.includes('qwq') ||
    haystack.includes('qvq') ||
    haystack.includes('通义')
  ) {
    return 'qwen';
  }
  if (
    haystack.includes('glm') ||
    haystack.includes('chatglm') ||
    haystack.includes('zai-org') ||
    haystack.includes('zhipu') ||
    haystack.includes('智谱')
  ) {
    return 'glm';
  }
  if (
    haystack.includes('kimi') ||
    haystack.includes('moonshot') ||
    KIMI_K_SERIES_RE.test(haystack)
  ) {
    return 'kimi';
  }
  if (haystack.includes('minimax') || haystack.includes('abab')) {
    return 'minimax';
  }
  if (
    haystack.includes('doubao') ||
    haystack.includes('豆包') ||
    haystack.includes('bytedance') ||
    ARK_ENDPOINT_RE.test(haystack)
  ) {
    return 'doubao';
  }
  if (haystack.includes('grok') || haystack.includes('xai/')) {
    return 'grok';
  }
  return 'generic';
}

interface ModelVendorIconProps {
  modelId: string;
  modelName?: string;
  className?: string;
}

const BASE_CLASS = 'h-4 w-4 shrink-0';

export function ModelVendorIcon({ modelId, modelName, className }: ModelVendorIconProps) {
  const gradientId = useId();
  const vendor = resolveModelVendor(modelId, modelName);
  const cls = className ? `${BASE_CLASS} ${className}` : BASE_CLASS;

  switch (vendor) {
    case 'gemini':
      return (
        <svg
          aria-hidden="true"
          data-vendor="gemini"
          viewBox="0 0 24 24"
          className={cls}
        >
          <defs>
            <linearGradient id={gradientId} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#EA4335" />
              <stop offset="35%" stopColor="#FBBC04" />
              <stop offset="68%" stopColor="#34A853" />
              <stop offset="100%" stopColor="#4285F4" />
            </linearGradient>
          </defs>
          <path
            fill={`url(#${gradientId})`}
            d="M12 2c.6 5.2 4.8 9.4 10 10-5.2.6-9.4 4.8-10 10-.6-5.2-4.8-9.4-10-10 5.2-.6 9.4-4.8 10-10z"
          />
        </svg>
      );

    case 'orchestrator':
      return (
        <svg
          aria-hidden="true"
          data-vendor="orchestrator"
          viewBox="0 0 24 24"
          fill="none"
          className={`${cls} text-[var(--ink-muted)]`}
        >
          <path
            d="M12 3L4.5 20.5h3.2l1.6-4h5.4l1.6 4h3.2L12 3zm-1.5 10.6L12 9.4l1.5 4.2h-3z"
            fill="currentColor"
          />
        </svg>
      );

    case 'claude':
      return (
        <svg
          aria-hidden="true"
          data-vendor="claude"
          viewBox="0 0 24 24"
          fill="none"
          stroke="#D97757"
          strokeWidth="2"
          strokeLinecap="round"
          className={cls}
        >
          <line x1="12" y1="3" x2="12" y2="21" />
          <line x1="3" y1="12" x2="21" y2="12" />
          <line x1="5.6" y1="5.6" x2="18.4" y2="18.4" />
          <line x1="18.4" y1="5.6" x2="5.6" y2="18.4" />
          <line x1="8.5" y1="3.7" x2="15.5" y2="20.3" />
          <line x1="20.3" y1="8.5" x2="3.7" y2="15.5" />
        </svg>
      );

    case 'openai':
      return (
        <svg
          aria-hidden="true"
          data-vendor="openai"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          className={`${cls} text-[var(--ink)]`}
        >
          <circle cx="12" cy="12" r="8.5" />
          <path d="M12 3.5c2.8 2.4 2.8 6.4 0 8.5s-2.8 6.1 0 8.5M3.5 12c2.4-2.8 6.4-2.8 8.5 0s6.1 2.8 8.5 0" />
        </svg>
      );

    case 'deepseek':
      return (
        <svg
          aria-hidden="true"
          data-vendor="deepseek"
          viewBox="0 0 24 24"
          fill="#4D6BFE"
          className={cls}
        >
          <path d="M12 3C7 3 3 6.8 3 11.5c0 2.9 1.6 5.5 4.2 7l-.7 2.5 3.1-1.3c.8.2 1.6.3 2.4.3 5 0 9-3.8 9-8.5S17 3 12 3zm2.5 9.5c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2z" />
        </svg>
      );

    case 'qwen':
      return (
        <svg
          aria-hidden="true"
          data-vendor="qwen"
          viewBox="0 0 24 24"
          fill="#615CED"
          className={cls}
        >
          <path d="M12 2.5l7.8 4.5v9L12 20.5 4.2 16V7L12 2.5zm0 4.1L7.8 9v5l4.2 2.4 4.2-2.4V9L12 6.6z" />
        </svg>
      );

    case 'glm':
      return (
        <svg
          aria-hidden="true"
          data-vendor="glm"
          viewBox="0 0 24 24"
          fill="none"
          className={cls}
        >
          <rect x="3" y="3" width="18" height="18" rx="4.5" fill="#3B5BFF" />
          <path
            d="M8 8.5h8L8 15.5h8"
            stroke="#FFFFFF"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case 'kimi':
      return (
        <svg
          aria-hidden="true"
          data-vendor="kimi"
          viewBox="0 0 24 24"
          fill="none"
          className={`${cls} text-[var(--ink)]`}
        >
          <path
            d="M7 5v14M16.5 5.5L9.5 12l7.5 6.5"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="17.5" cy="6" r="1.8" fill="#38BDF8" />
        </svg>
      );

    case 'minimax':
      return (
        <svg
          aria-hidden="true"
          data-vendor="minimax"
          viewBox="0 0 24 24"
          fill="none"
          className={cls}
        >
          <path
            d="M4 17V7.5l4.5 6 3.5-5 3.5 5 4.5-6V17"
            stroke="#E8436A"
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case 'doubao':
      return (
        <svg
          aria-hidden="true"
          data-vendor="doubao"
          viewBox="0 0 24 24"
          fill="none"
          className={cls}
        >
          <circle cx="12" cy="12" r="8.5" fill="#0EA5E9" />
          <circle cx="9.2" cy="11" r="1.4" fill="#FFFFFF" />
          <circle cx="14.8" cy="11" r="1.4" fill="#FFFFFF" />
          <path
            d="M9.5 14.8c.7.9 1.6 1.3 2.5 1.3s1.8-.4 2.5-1.3"
            stroke="#FFFFFF"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </svg>
      );

    case 'grok':
      return (
        <svg
          aria-hidden="true"
          data-vendor="grok"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          className={`${cls} text-[var(--ink)]`}
        >
          <path d="M5 19L19 5" />
          <path d="M7.5 7.5a7.5 7.5 0 1 1-1.2 9.4" />
        </svg>
      );

    default:
      return (
        <svg
          aria-hidden="true"
          data-vendor="generic"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={`${cls} text-[var(--ink-muted)] opacity-75`}
        >
          <path d="M12 3.5L19.5 8v8L12 20.5 4.5 16V8L12 3.5z" />
          <circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none" />
        </svg>
      );
  }
}
