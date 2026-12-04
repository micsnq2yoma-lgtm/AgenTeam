#!/usr/bin/env node
// Ratchet guard for the upstream product name in tracked files.
//
// The internal rename from `myagents` to `agenteam` is done, but some
// occurrences stay on purpose: wire-protocol strings shared with other
// processes or servers, persisted keys and on-disk markers that older
// installs wrote, migration code that reads them, and legal or history texts.
// See specs/handoff/myagents_removal/ASSESSMENT.md for the categories.
//
// Rules:
// - Files under EXEMPT_PATHS may mention the name freely (legal texts,
//   history, vendored code, upstream-signed fixtures).
// - Every other tracked file may contain at most the number of matching lines
//   recorded in scripts/myagents-allowlist.json. A new file or a higher count
//   fails, so new code has to use the AgenTeam name or consciously extend the
//   allowlist in review.
// - `--write` regenerates the allowlist from the working tree after an
//   intentional change (for example when a compatibility path is removed).

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ALLOWLIST_PATH = join(ROOT, 'scripts', 'myagents-allowlist.json');
const PATTERN = /myagents/i;

export const EXEMPT_PATHS = [
  'CHANGELOG.md',
  'LICENSING.md',
  'COMMERCIAL-LICENSING.md',
  'TRADEMARKS.md',
  'THIRD_PARTY_NOTICES.md',
  'CONTRIBUTING.md',
  'CODE_OF_CONDUCT.md',
  'README.md',
  'README.en.md',
  'package-lock.json',
  'scripts/myagents-allowlist.json',
  'scripts/verify-no-myagents.mjs',
  'scripts/verify-no-myagents.test.mjs',
  'specs/handoff/',
  'specs/prd/',
  'specs/research/',
  'vendor/',
  'src-tauri/vendor/',
  'scripts/fixtures/',
];

export function isExempt(path) {
  return EXEMPT_PATHS.some((entry) => (entry.endsWith('/') ? path.startsWith(entry) : path === entry));
}

export function countMatchingLines(text) {
  let count = 0;
  for (const line of text.split('\n')) if (PATTERN.test(line)) count += 1;
  return count;
}

function isBinary(buffer) {
  return buffer.subarray(0, 8000).includes(0);
}

export function collectCounts(root = ROOT) {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0')
    .filter(Boolean);
  const counts = {};
  for (const file of files) {
    if (isExempt(file)) continue;
    let buffer;
    try {
      buffer = readFileSync(join(root, file));
    } catch {
      continue; // Deleted in the working tree but still in the index.
    }
    if (isBinary(buffer)) continue;
    const count = countMatchingLines(buffer.toString('utf8'));
    if (count > 0) counts[file] = count;
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

export function compare(counts, allowlist) {
  const violations = [];
  const shrunk = [];
  for (const [file, count] of Object.entries(counts)) {
    const allowed = allowlist[file] ?? 0;
    if (count > allowed) violations.push({ file, count, allowed });
  }
  for (const [file, allowed] of Object.entries(allowlist)) {
    const count = counts[file] ?? 0;
    if (count < allowed) shrunk.push({ file, count, allowed });
  }
  return { violations, shrunk };
}

function main() {
  const counts = collectCounts();
  if (process.argv.includes('--write')) {
    writeFileSync(ALLOWLIST_PATH, `${JSON.stringify(counts, null, 2)}\n`);
    console.log(`Wrote ${Object.keys(counts).length} entries to scripts/myagents-allowlist.json`);
    return;
  }
  const allowlist = JSON.parse(readFileSync(ALLOWLIST_PATH, 'utf8'));
  const { violations, shrunk } = compare(counts, allowlist);
  if (violations.length > 0) {
    console.error('New "myagents" occurrences found. Use the AgenTeam name instead:');
    for (const { file, count, allowed } of violations) {
      console.error(`  ${file}: ${count} matching lines (allowed ${allowed})`);
    }
    console.error(
      'If the name is required (a wire protocol, a persisted key read for compatibility),'
        + ' run `node scripts/verify-no-myagents.mjs --write` and explain why in the commit.',
    );
    process.exit(1);
  }
  if (shrunk.length > 0) {
    console.log(
      `${shrunk.length} file(s) now have fewer "myagents" lines than allowed;`
        + ' run `node scripts/verify-no-myagents.mjs --write` to tighten the allowlist.',
    );
  }
  console.log('No new "myagents" occurrences.');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
