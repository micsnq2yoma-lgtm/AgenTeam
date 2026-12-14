/**
 * ISS-022 PR C — Standardized QA Evidence Pack Generator (Lock 4).
 *
 * Produces a tamper-evident artifact directory bound to a unique `runId` and
 * the candidate binary's SHA-256 digest:
 *   - `verdict.json`
 *   - `run.json`
 *   - `hashes.sha256`
 *   - `report.md`
 *
 * Supports 4-state verdicts: `PASS | FAIL | BLOCKED | FLAKY`.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const VALID_VERDICTS = Object.freeze(['PASS', 'FAIL', 'BLOCKED', 'FLAKY']);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath));
}

function renderReportMarkdown({ runId, verdict, candidateSha256, candidatePath, summary, checks, createdAt }) {
  const checkRows = checks.length > 0
    ? checks.map((c) => `| ${c.name} | ${c.status} | ${c.detail ?? '-'} |`).join('\n')
    : '| (none) | - | - |';

  return [
    `# QA Acceptance Evidence Report`,
    '',
    `- **Run ID**: \`${runId}\``,
    `- **Verdict**: **${verdict}**`,
    `- **Candidate SHA-256**: \`${candidateSha256}\``,
    candidatePath ? `- **Candidate Path**: \`${candidatePath}\`` : null,
    `- **Generated At**: \`${createdAt}\``,
    '',
    '## Summary',
    '',
    summary || 'No summary provided.',
    '',
    '## Check Matrix',
    '',
    '| Check | Status | Detail |',
    '| --- | --- | --- |',
    checkRows,
    '',
  ]
    .filter((line) => line !== null)
    .join('\n');
}

/**
 * Generate a complete QA evidence pack inside `outputDir`.
 *
 * @param {object} options
 * @param {string} options.outputDir - Directory where evidence pack files will be written.
 * @param {'PASS'|'FAIL'|'BLOCKED'|'FLAKY'} options.verdict
 * @param {string} [options.candidateSha256] - 64-char hex SHA-256 of candidate binary.
 * @param {string} [options.candidatePath] - Optional path to candidate binary (hashed if candidateSha256 omitted).
 * @param {string} [options.runId] - Unique run ID (auto-generated UUID if omitted).
 * @param {string} [options.summary]
 * @param {Array<{name: string, status: string, detail?: string}>} [options.checks]
 * @param {object} [options.metadata] - Extra run metadata (e.g. canaryWatermark, sandboxMode, cdpPort).
 */
export function writeEvidencePack(options) {
  const {
    outputDir,
    verdict,
    candidatePath,
    summary = '',
    checks = [],
    metadata = {},
  } = options;

  if (!VALID_VERDICTS.includes(verdict)) {
    throw new Error(`Invalid verdict "${verdict}". Expected one of: ${VALID_VERDICTS.join(', ')}`);
  }

  let candidateSha256 = options.candidateSha256;
  if (!candidateSha256 && candidatePath) {
    if (!existsSync(candidatePath)) {
      throw new Error(`Candidate file not found for hashing: ${candidatePath}`);
    }
    candidateSha256 = sha256File(candidatePath);
  }
  if (typeof candidateSha256 !== 'string' || !SHA256_HEX_RE.test(candidateSha256)) {
    throw new Error('A valid 64-hex-char candidateSha256 (or existing candidatePath) is required.');
  }
  candidateSha256 = candidateSha256.toLowerCase();

  const absOut = resolve(outputDir);
  mkdirSync(absOut, { recursive: true });

  const runId = options.runId ?? `qa-${randomUUID()}`;
  const createdAt = new Date().toISOString();

  const verdictPayload = {
    schemaVersion: 1,
    runId,
    verdict,
    candidateSha256,
    createdAt,
    summary,
    checkCounts: {
      total: checks.length,
      passed: checks.filter((c) => c.status === 'PASS').length,
      failed: checks.filter((c) => c.status === 'FAIL').length,
      blocked: checks.filter((c) => c.status === 'BLOCKED').length,
      flaky: checks.filter((c) => c.status === 'FLAKY').length,
    },
  };

  const runPayload = {
    schemaVersion: 1,
    runId,
    verdict,
    candidateSha256,
    candidatePath: candidatePath ?? null,
    createdAt,
    platform: process.platform,
    nodeVersion: process.version,
    metadata,
    checks,
  };

  const reportMarkdown = renderReportMarkdown({
    runId,
    verdict,
    candidateSha256,
    candidatePath,
    summary,
    checks,
    createdAt,
  });

  const verdictPath = join(absOut, 'verdict.json');
  const runPath = join(absOut, 'run.json');
  const reportPath = join(absOut, 'report.md');
  const hashesPath = join(absOut, 'hashes.sha256');

  writeFileSync(verdictPath, `${JSON.stringify(verdictPayload, null, 2)}\n`, 'utf8');
  writeFileSync(runPath, `${JSON.stringify(runPayload, null, 2)}\n`, 'utf8');
  writeFileSync(reportPath, `${reportMarkdown}\n`, 'utf8');

  const trackedFiles = ['report.md', 'run.json', 'verdict.json'];
  const hashLines = trackedFiles.map((fileName) => {
    const digest = sha256File(join(absOut, fileName));
    return `${digest}  ${fileName}`;
  });
  hashLines.push(`${candidateSha256}  *candidate`);
  writeFileSync(hashesPath, `${hashLines.join('\n')}\n`, 'utf8');

  return {
    outputDir: absOut,
    runId,
    verdict,
    candidateSha256,
    files: {
      verdictPath,
      runPath,
      reportPath,
      hashesPath,
    },
  };
}

const REQUIRED_HASH_ENTRIES = Object.freeze([
  'verdict.json',
  'run.json',
  'report.md',
  '*candidate',
]);

/**
 * Verify an evidence pack's `hashes.sha256` and cross-check `runId` + `candidateSha256`.
 * Never throws on corrupt JSON; enforces that all required manifest entries are present.
 */
export function verifyEvidencePack(packDir) {
  const absDir = resolve(packDir);
  const hashesPath = join(absDir, 'hashes.sha256');
  const verdictPath = join(absDir, 'verdict.json');
  const runPath = join(absDir, 'run.json');

  const errors = [];
  for (const required of [hashesPath, verdictPath, runPath, join(absDir, 'report.md')]) {
    if (!existsSync(required)) {
      errors.push(`Missing required evidence file: ${required}`);
    }
  }
  if (errors.length > 0) {
    return { ok: false, reason: 'missing-file', errors };
  }

  let verdictJson;
  let runJson;
  try {
    verdictJson = JSON.parse(readFileSync(verdictPath, 'utf8'));
  } catch (error) {
    return {
      ok: false,
      reason: 'corrupt-json',
      errors: [`Corrupt verdict.json: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
  try {
    runJson = JSON.parse(readFileSync(runPath, 'utf8'));
  } catch (error) {
    return {
      ok: false,
      reason: 'corrupt-json',
      errors: [`Corrupt run.json: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  if (!verdictJson || typeof verdictJson !== 'object') {
    errors.push('verdict.json must be a JSON object');
  }
  if (!runJson || typeof runJson !== 'object') {
    errors.push('run.json must be a JSON object');
  }
  if (errors.length > 0) {
    return { ok: false, reason: 'corrupt-json', errors };
  }

  if (!VALID_VERDICTS.includes(verdictJson.verdict)) {
    errors.push(`Invalid verdict value: ${verdictJson.verdict}`);
  }
  if (verdictJson.runId !== runJson.runId) {
    errors.push(`runId mismatch between verdict.json (${verdictJson.runId}) and run.json (${runJson.runId})`);
  }
  if (verdictJson.candidateSha256 !== runJson.candidateSha256) {
    errors.push('candidateSha256 mismatch between verdict.json and run.json');
  }

  const lines = readFileSync(hashesPath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const seenEntries = new Set();

  for (const line of lines) {
    const match = line.match(/^([0-9a-f]{64})\s+(.+)$/i);
    if (!match) {
      errors.push(`Malformed hash line: ${line}`);
      continue;
    }
    const [, expectedHash, fileLabel] = match;
    seenEntries.add(fileLabel);
    if (fileLabel === '*candidate') {
      if (expectedHash.toLowerCase() !== verdictJson.candidateSha256) {
        errors.push('Candidate SHA-256 in hashes.sha256 does not match verdict.json');
      }
      continue;
    }
    const fullPath = join(absDir, fileLabel);
    if (!existsSync(fullPath)) {
      errors.push(`Hashed file missing: ${fileLabel}`);
      continue;
    }
    const actualHash = sha256File(fullPath);
    if (actualHash !== expectedHash.toLowerCase()) {
      errors.push(`SHA-256 mismatch for ${fileLabel}`);
    }
  }

  for (const requiredEntry of REQUIRED_HASH_ENTRIES) {
    if (!seenEntries.has(requiredEntry)) {
      errors.push(`Missing required hash entry in hashes.sha256: ${requiredEntry}`);
    }
  }

  return {
    ok: errors.length === 0,
    ...(errors.length > 0 ? { reason: 'verification-failed' } : {}),
    runId: verdictJson.runId,
    verdict: verdictJson.verdict,
    candidateSha256: verdictJson.candidateSha256,
    errors,
  };
}
