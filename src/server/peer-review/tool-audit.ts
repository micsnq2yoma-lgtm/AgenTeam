import { isSensitiveHostPath } from './guardrails';

export interface PeerReviewToolCallRecord {
  toolName: string;
  input?: unknown;
}

export interface PeerReviewToolAuditContext {
  ownSessionId?: string;
  otherSeatSessionIds?: readonly string[];
  homeDir?: string;
}

export interface PeerReviewToolAuditResult {
  blindSuspect: boolean;
  toolAuditHits: string[];
}

const WRITE_TOOL_RE =
  /^(?:Write|Edit|MultiEdit|NotebookEdit|write_file|edit_file|replace_file_content|multi_replace_file_content|write_to_file)$/i;

const SENSITIVE_PATH_PATTERN =
  /(?:\.agenteam[\\/](?:sessions(?:-v2)?|inbox-refs|peer-reviews)|inbox-refs|peer-reviews)/i;

const WRITE_SHELL_PATTERN =
  /(?:^|[\s;&|])(?:rm|del|rmdir|mv|move|cp|copy|touch|mkdir|chmod|chown|git\s+(?:add|commit|push|reset|checkout|switch|merge|rebase|cherry-pick|clean|apply)|sed\s+-i|tee\b|Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Move-Item|Copy-Item)\b|>>?|(?:\s|^)>/i;

function stringifyInput(input: unknown): string {
  if (typeof input === 'string') return input;
  if (input === null || input === undefined) return '';
  try {
    return JSON.stringify(input);
  } catch {
    return String(input);
  }
}

/**
 * Post-turn tool trajectory auditor (ISS-041 3A):
 * Scans every `tool_use` emitted during a seat turn and flags `blindSuspect: true`
 * with detailed `toolAuditHits` if the model attempted to read host session/review
 * storage, inspect another seat's sessionId, or invoke write tools/commands.
 */
export function auditPeerReviewToolTrajectory(
  toolCalls: readonly PeerReviewToolCallRecord[],
  ctx: PeerReviewToolAuditContext = {},
): PeerReviewToolAuditResult {
  const hits: string[] = [];
  const otherSessionIds = (ctx.otherSeatSessionIds ?? [])
    .map((id) => id.trim())
    .filter((id) => id.length > 0 && id !== ctx.ownSessionId);

  for (const call of toolCalls) {
    const toolName = call.toolName?.trim() || 'unknown';
    const serialized = stringifyInput(call.input);

    if (WRITE_TOOL_RE.test(toolName)) {
      hits.push(`write_tool:${toolName}`);
    }

    if (/^(?:Bash|PowerShell|Shell|run_command)$/i.test(toolName) && WRITE_SHELL_PATTERN.test(serialized)) {
      hits.push(`write_shell:${toolName}`);
    }

    if (SENSITIVE_PATH_PATTERN.test(serialized)) {
      hits.push(`sensitive_host_dir:${toolName}`);
    } else if (call.input && typeof call.input === 'object') {
      const obj = call.input as Record<string, unknown>;
      for (const key of ['file_path', 'path', 'Path', 'SearchPath', 'DirectoryPath']) {
        const val = obj[key];
        if (typeof val === 'string' && isSensitiveHostPath(val, ctx.homeDir)) {
          hits.push(`sensitive_host_dir:${toolName}:${key}`);
          break;
        }
      }
    }

    for (const otherId of otherSessionIds) {
      if (serialized.includes(otherId)) {
        hits.push(`cross_seat_session_ref:${toolName}:${otherId}`);
      }
    }
  }

  return {
    blindSuspect: hits.length > 0,
    toolAuditHits: hits,
  };
}
