import {
  SYSTEM_REMINDER_CLOSE,
  SYSTEM_REMINDER_OPEN,
  truncateUtf8ToBytes,
  utf8ByteLength,
} from '../../shared/systemReminder';
import { toPosixReviewPath } from './guardrails';

export const PEER_REVIEW_CONTEXT_PACKET_MAX_BYTES = 24 * 1024;

export interface ContextPacketMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
  attachments?: ReadonlyArray<{
    name?: string;
    mimeType?: string;
    path?: string;
  }>;
}

export interface BuildPeerReviewContextPacketInput {
  userQuestion: string;
  messages?: readonly ContextPacketMessage[];
  callerWorkspacePath?: string;
  referencedFiles?: readonly string[];
  quotedText?: string;
  maxBytes?: number;
}

const SECRET_PATTERNS: ReadonlyArray<{ re: RegExp; replacement: string }> = [
  { re: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: '[REDACTED_API_KEY]' },
  { re: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, replacement: '[REDACTED_GH_TOKEN]' },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '[REDACTED_AWS_KEY]' },
  { re: /(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, replacement: '$1[REDACTED_TOKEN]' },
  {
    re: /((?:api[_-]?key|secret|token|password)\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{12,}/gi,
    replacement: '$1[REDACTED]',
  },
];

const SYSTEM_REMINDER_BLOCK_RE = new RegExp(
  `${SYSTEM_REMINDER_OPEN}[\\s\\S]*?${SYSTEM_REMINDER_CLOSE}`,
  'g',
);

export function redactSecretsInContext(text: string): string {
  let out = text;
  for (const { re, replacement } of SECRET_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

function stripRemindersAndToolNoise(text: string): string {
  let cleaned = text.replace(SYSTEM_REMINDER_BLOCK_RE, '').trim();
  // Strip verbose fenced tool-output dumps over 1500 chars
  cleaned = cleaned.replace(/```(?:tool|output|log)[\s\S]{1500,}?```/gi, '[已省略冗长工具输出]');
  return redactSecretsInContext(cleaned);
}

/**
 * Builds a stratified, path-normalized (POSIX forward slashes), secret-redacted
 * context packet strictly bounded at `<= 24 KiB` UTF-8 bytes (ISS-041 3A + D4-A).
 */
export function buildPeerReviewContextPacket(
  input: BuildPeerReviewContextPacketInput,
): string {
  const maxBytes = Math.min(
    input.maxBytes ?? PEER_REVIEW_CONTEXT_PACKET_MAX_BYTES,
    PEER_REVIEW_CONTEXT_PACKET_MAX_BYTES,
  );

  const sections: string[] = [];

  sections.push(`## 当前评审议题\n${redactSecretsInContext(input.userQuestion.trim())}`);

  if (input.callerWorkspacePath?.trim()) {
    sections.push(
      `## 只读业务工作区路径（统一正斜杠）\n${toPosixReviewPath(input.callerWorkspacePath)}`,
    );
  }

  if (input.referencedFiles && input.referencedFiles.length > 0) {
    const normalized = Array.from(
      new Set(
        input.referencedFiles
          .map((f) => toPosixReviewPath(f))
          .filter((f) => f.length > 0),
      ),
    );
    if (normalized.length > 0) {
      sections.push(`## 引用文件索引\n${normalized.map((f) => `- ${f}`).join('\n')}`);
    }
  }

  if (input.quotedText?.trim()) {
    sections.push(`## 引用摘录\n${stripRemindersAndToolNoise(input.quotedText)}`);
  }

  if (input.messages && input.messages.length > 0) {
    const recent = input.messages.slice(-12);
    const lines: string[] = [];
    for (const msg of recent) {
      const body = stripRemindersAndToolNoise(msg.content ?? '');
      const attNotes = (msg.attachments ?? []).map((att) => {
        const mime = att.mimeType ?? 'unknown';
        const label = att.name ?? (att.path ? toPosixReviewPath(att.path) : 'unnamed');
        return `[附件元信息: ${label} (${mime}) — 非多模态席位请注意图片内容未内联]`;
      });
      const combined = [body, ...attNotes].filter(Boolean).join('\n');
      if (!combined) continue;
      lines.push(`### ${msg.role}\n${combined}`);
    }
    if (lines.length > 0) {
      sections.push(`## 近期对话上下文摘要\n${lines.join('\n\n')}`);
    }
  }

  const full = sections.join('\n\n');
  if (utf8ByteLength(full) <= maxBytes) {
    return full;
  }
  return truncateUtf8ToBytes(full, maxBytes);
}
