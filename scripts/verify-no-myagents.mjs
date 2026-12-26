#!/usr/bin/env node
// Line-hash guard against legacy brand names and upstream repository handles.
//
// Public baseline rules:
// - Every tracked text file is scanned for `myagents`, `hacklyc` and
//   `micsnq2yoma-lgtm` (case-insensitive), except the three gate files
//   themselves. There are no broad legal, history, vendor or fixture
//   exemptions.
// - Surviving occurrences are compatibility identifiers that older installs
//   still read or write (for example `~/.myagents`, `myagents-resource://`,
//   the installed Tauri identifier, vendored package identity), negative test
//   fixtures, or provenance notes. They are locked by the SHA-256 of each
//   normalized line (CR trimmed, surrounding whitespace trimmed) together
//   with its occurrence count in that file.
// - Editing an allowlisted line, adding another copy, or adding a new file
//   that mentions a banned term fails. So `--write` cannot silently widen the
//   guard for arbitrary new prose.
// - `--write` regenerates the allowlist from the working tree and must only
//   be used for an intentional compatibility change; review the diff and the
//   per-file reason.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ALLOWLIST_PATH = join(ROOT, 'scripts', 'myagents-allowlist.json');
export const PATTERN = /myagents|hacklyc|micsnq2yoma-lgtm/i;
const UNREVIEWED_REASON_PREFIX = 'UNREVIEWED:';

export const EXEMPT_PATHS = [
  'scripts/myagents-allowlist.json',
  'scripts/verify-no-myagents.mjs',
  'scripts/verify-no-myagents.test.mjs',
];

export function isExempt(path) {
  return EXEMPT_PATHS.includes(path);
}

export function normalizeLine(line) {
  return line.replace(/\r$/, '').trim();
}

export function hashLine(line) {
  return createHash('sha256').update(normalizeLine(line), 'utf8').digest('hex');
}

export function matchingLines(text) {
  return text.split('\n').filter((line) => PATTERN.test(line));
}

function isBinary(buffer) {
  return buffer.subarray(0, 8000).includes(0);
}

function trackedEntries(root) {
  return execFileSync('git', ['ls-files', '-s', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const tab = entry.indexOf('\t');
      const [mode] = entry.slice(0, tab).split(' ');
      return { mode, path: entry.slice(tab + 1) };
    });
}

function readTrackedBuffer(root, entry) {
  if (entry.mode === '120000') {
    // Symlinks are tracked by target path. Resolve from the index so Windows
    // checkouts with core.symlinks=false scan the target content too.
    const target = execFileSync('git', ['cat-file', 'blob', `:${entry.path}`], {
      cwd: root, encoding: 'utf8',
    }).trim();
    return readFileSync(join(root, dirname(entry.path), target));
  }
  return readFileSync(join(root, entry.path));
}

export function collectMatches(root = ROOT) {
  const entries = trackedEntries(root);
  const matches = {};
  for (const entry of entries) {
    const file = entry.path;
    if (isExempt(file)) continue;
    let buffer;
    try {
      buffer = readTrackedBuffer(root, entry);
    } catch {
      continue; // Deleted in the working tree but still in the index.
    }
    if (isBinary(buffer)) continue;
    const counts = {};
    for (const line of matchingLines(buffer.toString('utf8'))) {
      const hash = hashLine(line);
      counts[hash] = (counts[hash] ?? 0) + 1;
    }
    if (Object.keys(counts).length > 0) matches[file] = counts;
  }
  return Object.fromEntries(Object.entries(matches).sort(([a], [b]) => a.localeCompare(b)));
}

const REASON_OVERRIDES = {
  'src-tauri/tauri.conf.json': 'Installed app identifier locked by the release red line',
  'src-tauri/src/updater.rs': 'Updater endpoint check for the installed app identifier',
  'vendor/agent-network-protocol/manifest.json': 'Vendored protocol package identity and upstream provenance',
  'package.json': 'Vendored @myagents/agent-network-protocol dependency and guard script names',
  'package-lock.json': 'Vendored @myagents/agent-network-protocol dependency lock entry',
  'scripts/verify-agent-network-protocol.mjs': 'Vendored protocol package identity validation',
  'scripts/verify-agent-network-protocol.test.mjs': 'Tests for vendored protocol package identity validation',
  'CLAUDE.md': 'Related Agenthub repository name and legacy DSH doc filename',
  'AGENTS.md': 'Symlink target CLAUDE.md; related Agenthub repository name and legacy DSH doc filename',
  'specs/ARCHITECTURE.md': 'Related Agenthub repository name and legacy DSH doc link',
  'src-tauri/document-worker/DOCUMENT_PROCESSING_NOTICES.md': 'Third-party notice provenance for the vendored office-crypto patch',
  'src-tauri/vendor/office-crypto/AGENTEAM_PATCH.md': 'Vendored office-crypto patch provenance note',
  'src-tauri/vendor/anydoc/src/render/markdown/mod.rs': 'Vendored anydoc mode comment noting legacy behavior',
  '.gitignore': 'Legacy local paths and generated CLI shim kept ignored',
  'qa/verify-windows-candidate-upgrade.ps1': 'Installer cleanup target for the legacy document-worker executable',
  'src-tauri/nsis/upgrade-trees.ps1': 'Installer cleanup target for the legacy document-worker executable',
  'eslint.config.js': 'Legacy log directory path documented in rule rationale',
  'src-tauri/clippy.toml': 'Legacy log directory path documented in lint config',
  '.github/workflows/test.yml': 'Brand-guard CI step name required by the repository cleanup contract',
};

function inferReason(file, hashes, sampleByHash) {
  if (REASON_OVERRIDES[file]) return REASON_OVERRIDES[file];
  const samples = Object.keys(hashes).map((hash) => sampleByHash.get(hash) ?? '').join('\n');
  if (file.startsWith('vendor/') || file.startsWith('src-tauri/vendor/') || file.startsWith('src-tauri/agent-network-protocol/')) {
    if (/@myagents\/agent-network-protocol|myagents-agent-network-protocol/.test(samples)) {
      return 'Vendored @myagents/agent-network-protocol package identity or provenance';
    }
    return 'Vendored upstream patch note retaining original project name';
  }
  if (/@myagents\/agent-network-protocol|myagents-agent-network-protocol/.test(samples)) {
    return 'Vendored @myagents/agent-network-protocol package identity';
  }
  if (/hacklyc|micsnq2yoma/i.test(samples)) {
    return 'Installed app identifier or upstream provenance locked by compatibility red lines';
  }
  if (file.startsWith('specs/')) {
    return 'Documented legacy compatibility identifier, provenance, or historical note';
  }
  if (/\.(md|txt)$/.test(file)) {
    return 'Documented legacy compatibility identifier or provenance';
  }
  if (file.startsWith('scripts/fixtures/') || /\.(test|unit\.test|dom\.test)\.(ts|tsx|mjs|cjs)$/.test(file)) {
    return 'Legacy compatibility regression test or fixture';
  }
  return 'Legacy ~/.myagents on-disk, protocol, or migration compatibility';
}

export function buildAllowlist(matches, root = ROOT, previous = undefined) {
  const previousFiles = previous && typeof previous.files === 'object' ? previous.files : {};
  const files = {};
  for (const [file, hashes] of Object.entries(matches)) {
    const sampleByHash = new Map();
    let text = '';
    try {
      text = readFileSync(join(root, file), 'utf8');
    } catch {
      // Fall through: reason inference will use the fallback category.
    }
    for (const line of matchingLines(text)) sampleByHash.set(hashLine(line), normalizeLine(line));
    const priorReason = previousFiles[file]?.reason;
    const reason = typeof priorReason === 'string' && priorReason.trim() && !priorReason.startsWith(UNREVIEWED_REASON_PREFIX)
      ? priorReason
      : inferReason(file, hashes, sampleByHash);
    const lines = Object.fromEntries(Object.entries(hashes).sort(([a], [b]) => a.localeCompare(b)));
    files[file] = { reason, lines };
  }
  return {
    version: 2,
    pattern: PATTERN.source,
    normalization: 'line content trimmed; CRLF treated as LF; SHA-256 hex',
    files,
  };
}

export function compare(matches, allowlist) {
  const violations = [];
  const shrunk = [];
  const allowedFiles = allowlist && typeof allowlist.files === 'object' ? allowlist.files : {};
  for (const [file, hashes] of Object.entries(matches)) {
    const allowedLines = allowedFiles[file]?.lines ?? {};
    for (const [hash, count] of Object.entries(hashes)) {
      const allowed = allowedLines[hash] ?? 0;
      if (count > allowed) violations.push({ file, hash, count, allowed });
    }
  }
  for (const [file, entry] of Object.entries(allowedFiles)) {
    const hashes = matches[file] ?? {};
    for (const [hash, allowed] of Object.entries(entry.lines ?? {})) {
      const count = hashes[hash] ?? 0;
      if (count < allowed) shrunk.push({ file, hash, count, allowed });
    }
  }
  return { violations, shrunk };
}

export function validateAllowlist(allowlist) {
  const problems = [];
  if (!allowlist || allowlist.version !== 2 || typeof allowlist.files !== 'object' || allowlist.files === null) {
    return ['allowlist must be version 2 with a files object'];
  }
  for (const [file, entry] of Object.entries(allowlist.files)) {
    if (typeof entry?.reason !== 'string' || !entry.reason.trim()) {
      problems.push(`${file}: missing reason`);
    } else if (entry.reason.startsWith(UNREVIEWED_REASON_PREFIX)) {
      problems.push(`${file}: unreviewed reason`);
    }
    if (!entry?.lines || Object.keys(entry.lines).length === 0) {
      problems.push(`${file}: no locked line hashes`);
    }
  }
  return problems;
}

function findSamples(file, hashes) {
  const samples = new Map();
  try {
    const text = readFileSync(join(ROOT, file), 'utf8');
    for (const line of matchingLines(text)) {
      const hash = hashLine(line);
      if (hashes.has(hash) && !samples.has(hash)) samples.set(hash, normalizeLine(line));
    }
  } catch {
    // Ignore; missing files are reported by git.
  }
  return samples;
}

function main() {
  const matches = collectMatches();
  if (process.argv.includes('--write')) {
    let previous;
    try {
      previous = JSON.parse(readFileSync(ALLOWLIST_PATH, 'utf8'));
    } catch {
      previous = undefined;
    }
    const allowlist = buildAllowlist(matches, ROOT, previous);
    writeFileSync(ALLOWLIST_PATH, `${JSON.stringify(allowlist, null, 2)}\n`);
    console.log(`Wrote ${Object.keys(allowlist.files).length} entries to scripts/myagents-allowlist.json`);
    return;
  }
  const allowlist = JSON.parse(readFileSync(ALLOWLIST_PATH, 'utf8'));
  const problems = validateAllowlist(allowlist);
  if (problems.length > 0) {
    console.error('Invalid scripts/myagents-allowlist.json:');
    for (const problem of problems) console.error(`  ${problem}`);
    process.exit(1);
  }
  const { violations, shrunk } = compare(matches, allowlist);
  if (violations.length > 0) {
    console.error('New occurrences of banned legacy brand terms found:');
    const byFile = new Map();
    for (const v of violations) {
      if (!byFile.has(v.file)) byFile.set(v.file, []);
      byFile.get(v.file).push(v);
    }
    for (const [file, items] of byFile) {
      const samples = findSamples(file, new Set(items.map((item) => item.hash)));
      for (const { hash, count, allowed } of items) {
        const sample = samples.get(hash);
        console.error(`  ${file}: "${sample ?? hash}" (${count} occurrence(s), allowed ${allowed})`);
      }
    }
    console.error(
      'Use the AgenTeam name instead. If the exact line is required for compatibility,'
        + ' rerun `node scripts/verify-no-myagents.mjs --write`, review the diff and supply a reason.',
    );
    process.exit(1);
  }
  if (shrunk.length > 0) {
    console.log(
      `${shrunk.length} allowlisted line(s) are no longer present;`
        + ' run `node scripts/verify-no-myagents.mjs --write` to tighten the allowlist.',
    );
  }
  console.log('No new legacy brand occurrences.');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
