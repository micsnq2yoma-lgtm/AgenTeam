import type { PeerReviewPhase, PeerReviewRun } from '../../shared/types/peer-review';

/**
 * ISS-041 6A: All intermediate peer-review phases and sub-sessions are 100%
 * silent on IM channels. Only the terminal `wait_for_user` summary is mirrored.
 */
export function shouldMirrorPeerReviewPhaseToIm(phase: PeerReviewPhase): boolean {
  return phase === 'wait_for_user';
}

export function peerReviewShortId(runId: string): string {
  const cleaned = runId.replace(/[^A-Za-z0-9]/g, '');
  return cleaned.slice(-6).toLowerCase() || runId.slice(0, 6).toLowerCase();
}

/**
 * Strips Windows drive paths (`C:\...`, `D:/...`), UNC paths (`\\host\share\...`),
 * `file://` URIs, `~/.agenteam/...`, and POSIX absolute paths (`/Users/...`,
 * `/home/...`, `/var/...`, `/tmp/...`, `/opt/...`, `/mnt/...`, `/etc/...`, `/root/...`)
 * so outbound IM text leaks zero local directory structure.
 */
export function redactLocalPathsForIm(text: string): string {
  let out = text;
  // 1. file:// URIs
  out = out.replace(/file:\/\/\/[^\s"'`<>()[\]]+/gi, '[本地路径已隐藏]');
  // 2. Windows UNC paths (\\server\share\...)
  out = out.replace(/\\\\[A-Za-z0-9._-]+\\[^\s"'`<>()[\]]+/g, '[本地路径已隐藏]');
  // 3. Windows drive-letter paths (C:\... or C:/...)
  out = out.replace(/\b[A-Za-z]:[\\/][^\s"'`<>()[\]]+/g, '[本地路径已隐藏]');
  // 4. Home tilde .agenteam paths
  out = out.replace(/~[\\/]\.agenteam(?:[\\/][^\s"'`<>()[\]]*)?/gi, '[本地路径已隐藏]');
  // 5. Common POSIX absolute paths
  out = out.replace(
    /(?<![A-Za-z0-9_.:])\/(?:Users|home|var|tmp|opt|mnt|etc|root|private|Volumes)(?:\/[^\s"'`<>()[\]]*)+/g,
    '[本地路径已隐藏]',
  );
  return out;
}

/**
 * Formats a single compact plain-text IM summary when a peer-review run reaches
 * `wait_for_user`. All local paths are strictly redacted.
 */
export function formatPeerReviewImSummary(run: PeerReviewRun): string {
  const shortId = peerReviewShortId(run.runId);
  const card = run.cardPayload;
  const seats = run.seats.map((s) => `${s.spec.displayName}(${s.spec.modelId ?? s.spec.runtime})`);
  const tier = card?.consensusTier ?? run.hostTally?.consensusTier ?? 'unknown';
  const lines: string[] = [
    `【多模型评审待拍板 #${shortId}】`,
    `参审席位：${seats.join(' / ')}`,
    `共识状态：${tier}`,
  ];

  const dims = card?.dimensions ?? run.hostTally?.dimensions ?? [];
  if (dims.length > 0) {
    lines.push('分歧与计票：');
    for (const d of dims) {
      const votes = Object.entries(d.voteCounts)
        .map(([choice, count]) => `${choice}:${count}票`)
        .join('，');
      const rec = d.tied ? '（平票需拍板）' : d.recommendedChoice ? `（多数推荐 ${d.recommendedChoice}）` : '';
      lines.push(`- ${d.dimensionId}：${votes}${rec}`);
    }
  }

  if (card?.summaryMarkdown?.trim()) {
    const brief = card.summaryMarkdown.trim().slice(0, 400);
    lines.push(`摘要：${brief}`);
  }

  lines.push(`回复「拍板 #${shortId} 1A 2B」即可提交拍板（可选附「备注：...」）。`);
  return redactLocalPathsForIm(lines.join('\n'));
}

export type StrictImDecisionParseResult =
  | { kind: 'not_a_decision' }
  | { kind: 'needs_disambiguation'; candidateShortIds: string[]; message: string }
  | { kind: 'missing_dimensions'; runId: string; missingDimensions: string[]; message: string }
  | {
      kind: 'parsed';
      runId: string;
      selections: Record<string, string>;
      customNote?: string;
    };

const STRICT_DECISION_PREFIX_RE = /^(?:拍板|\/decide)\s+(.+)$/i;
const SHORT_ID_TOKEN_RE = /^#([A-Za-z0-9_-]{4,16})$/;
const SELECTION_TOKEN_RE = /^(\d+|D\d+)([A-Za-z])$/i;
const NOTE_MARKER_RE = /(?:备注|note)\s*[:：]\s*([\s\S]+)$/i;

/**
 * Strictly parses explicit IM decision commands (`拍板 1A 2B`, `拍板 #a1b2 1A 2B 备注：...`,
 * `/decide 1A 2B`). Ordinary natural-language chat NEVER triggers a decision.
 */
export function parseStrictImPeerReviewDecision(
  text: string,
  pendingRuns: readonly PeerReviewRun[],
  quotedRunShortId?: string,
): StrictImDecisionParseResult {
  const trimmed = text.trim();
  const prefixMatch = STRICT_DECISION_PREFIX_RE.exec(trimmed);
  if (!prefixMatch) {
    return { kind: 'not_a_decision' };
  }

  const eligibleRuns = pendingRuns.filter((r) => r.phase === 'wait_for_user');
  if (eligibleRuns.length === 0) {
    return { kind: 'not_a_decision' };
  }

  let body = prefixMatch[1].trim();
  let customNote: string | undefined;
  const noteMatch = NOTE_MARKER_RE.exec(body);
  if (noteMatch) {
    customNote = noteMatch[1].trim() || undefined;
    body = body.slice(0, noteMatch.index).trim();
  }

  const tokens = body.split(/[\s,，;；]+/).filter(Boolean);
  let explicitShortId: string | undefined = quotedRunShortId?.replace(/^#/, '').toLowerCase();
  const selections: Record<string, string> = {};

  for (const token of tokens) {
    const idMatch = SHORT_ID_TOKEN_RE.exec(token);
    if (idMatch && !explicitShortId) {
      explicitShortId = idMatch[1].toLowerCase();
      continue;
    }
    const selMatch = SELECTION_TOKEN_RE.exec(token);
    if (!selMatch) {
      // Any unrecognized free-form token disqualifies strict command parsing
      return { kind: 'not_a_decision' };
    }
    const dimRaw = selMatch[1].toUpperCase();
    const dimKey = dimRaw.startsWith('D') ? dimRaw : `D${dimRaw}`;
    const choice = `${dimRaw.replace(/^D/, '')}${selMatch[2].toUpperCase()}`;
    selections[dimKey] = choice;
  }

  if (Object.keys(selections).length === 0) {
    return { kind: 'not_a_decision' };
  }

  let targetRun: PeerReviewRun | undefined;
  if (explicitShortId) {
    targetRun = eligibleRuns.find(
      (r) =>
        peerReviewShortId(r.runId) === explicitShortId ||
        r.runId.toLowerCase() === explicitShortId,
    );
  } else if (eligibleRuns.length === 1) {
    targetRun = eligibleRuns[0];
  } else {
    const candidateShortIds = eligibleRuns.map((r) => `#${peerReviewShortId(r.runId)}`);
    return {
      kind: 'needs_disambiguation',
      candidateShortIds,
      message: `当前有多个待拍板评审（${candidateShortIds.join(' / ')}），请带短单号回复，例如：拍板 ${candidateShortIds[0]} 1A`,
    };
  }

  if (!targetRun) {
    const candidateShortIds = eligibleRuns.map((r) => `#${peerReviewShortId(r.runId)}`);
    return {
      kind: 'needs_disambiguation',
      candidateShortIds,
      message: `未找到对应短单号的待拍板评审，可选单号：${candidateShortIds.join(' / ')}`,
    };
  }

  const requiredDims = (targetRun.cardPayload?.dimensions ?? targetRun.hostTally?.dimensions ?? [])
    .filter((d) => d.tied || !d.unanimous)
    .map((d) => d.dimensionId.toUpperCase());

  const missingDimensions = requiredDims.filter((dim) => !(dim in selections));
  if (missingDimensions.length > 0) {
    return {
      kind: 'missing_dimensions',
      runId: targetRun.runId,
      missingDimensions,
      message: `请补选以下必选分歧维度：${missingDimensions.join(', ')}`,
    };
  }

  return {
    kind: 'parsed',
    runId: targetRun.runId,
    selections,
    customNote,
  };
}
