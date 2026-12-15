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
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const VALID_VERDICTS = Object.freeze(['PASS', 'FAIL', 'BLOCKED', 'FLAKY']);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const HASH_CHUNK_BYTES = 1024 * 1024;

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath));
}

/**
 * Independently hash a file in streaming chunks without trusting caller-provided
 * digests or loading the entire candidate binary into memory.
 */
export function hashFileStreaming(filePath) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  let sizeBytes = 0;
  const fd = openSync(filePath, 'r');
  try {
    for (;;) {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead <= 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      sizeBytes += bytesRead;
    }
  } finally {
    closeSync(fd);
  }
  return { sha256: hash.digest('hex'), sizeBytes };
}

function renderReportMarkdown({
  runId,
  verdict,
  candidateSha256,
  candidateSizeBytes,
  candidatePath,
  summary,
  checks,
  createdAt,
}) {
  const checkRows = checks.length > 0
    ? checks.map((c) => `| ${c.name} | ${c.status} | ${c.detail ?? '-'} |`).join('\n')
    : '| (none) | - | - |';

  return [
    `# QA Acceptance Evidence Report`,
    '',
    `- **Run ID**: \`${runId}\``,
    `- **Verdict**: **${verdict}**`,
    `- **Candidate SHA-256**: \`${candidateSha256}\``,
    candidateSizeBytes != null ? `- **Candidate Size (bytes)**: \`${candidateSizeBytes}\`` : null,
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
  let candidateSizeBytes = null;
  if (candidatePath) {
    if (!existsSync(candidatePath)) {
      throw new Error(`Candidate file not found for hashing: ${candidatePath}`);
    }
    const computed = hashFileStreaming(candidatePath);
    candidateSizeBytes = computed.sizeBytes;
    if (candidateSha256 !== undefined && candidateSha256 !== null && candidateSha256 !== '') {
      if (typeof candidateSha256 !== 'string' || !SHA256_HEX_RE.test(candidateSha256)) {
        throw new Error('A valid 64-hex-char candidateSha256 (or existing candidatePath) is required.');
      }
      if (candidateSha256.toLowerCase() !== computed.sha256) {
        throw new Error(
          `Candidate SHA-256 mismatch for ${candidatePath}: provided ${candidateSha256.toLowerCase()} does not match independently computed ${computed.sha256}`,
        );
      }
    }
    // Always bind the evidence pack to the digest recomputed from disk, never a caller-only value.
    candidateSha256 = computed.sha256;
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
    candidateSizeBytes,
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
    candidateSizeBytes,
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
    candidateSizeBytes,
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
    candidateSizeBytes,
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
  if (verdictJson.candidateSizeBytes !== undefined || runJson.candidateSizeBytes !== undefined) {
    if (verdictJson.candidateSizeBytes !== runJson.candidateSizeBytes) {
      errors.push('candidateSizeBytes mismatch between verdict.json and run.json');
    }
    if (runJson.candidatePath && typeof runJson.candidatePath === 'string' && existsSync(runJson.candidatePath)) {
      const recomputed = hashFileStreaming(runJson.candidatePath);
      if (recomputed.sha256 !== verdictJson.candidateSha256) {
        errors.push(`Candidate file SHA-256 does not match evidence pack: ${runJson.candidatePath}`);
      }
      if (recomputed.sizeBytes !== verdictJson.candidateSizeBytes) {
        errors.push(`Candidate file size does not match evidence pack: ${runJson.candidatePath}`);
      }
    }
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
