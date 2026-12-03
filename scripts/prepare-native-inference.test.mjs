import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ensureLockedGitCheckout } from './prepare-document-processing.mjs';
import {
  orchestrateNativeInferencePreparation,
  parseNativeInferenceArgs,
} from './prepare-native-inference.mjs';
function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function commit(cwd, message) {
  git(cwd, [
    '-c',
    'user.name=MyAgents Test',
    '-c',
    'user.email=myagents-test@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-m',
    message,
  ]);
}

test('native inference preparation holds the resource lock and returns the document runtime', async () => {
  const events = [];
  const runtime = Object.freeze({
    target: 'x86_64-apple-darwin',
    path: '/prepared/document/libonnxruntime.dylib',
  });
  const options = parseNativeInferenceArgs(
    ['x86_64-apple-darwin', '--offline'],
    {},
  );

  const result = await orchestrateNativeInferencePreparation({
    options,
    resourceCacheRoot: '/cache',
    withLock: async (root, action) => {
      events.push(['lock', root]);
      return action();
    },
    prepareDocumentProcessing: async (receivedOptions) => {
      events.push(['document', receivedOptions]);
      return Object.freeze({
        target: receivedOptions.target,
        needsBuild: false,
        runtime,
      });
    },
  });

  assert.deepEqual(result, {
    target: 'x86_64-apple-darwin',
    needsBuild: false,
    runtime,
  });
  assert.deepEqual(events, [
    ['lock', '/cache'],
    ['document', options],
  ]);
});

test('native inference arguments define one target and reject conflicting preflight modes', () => {
  assert.deepEqual(
    parseNativeInferenceArgs(['aarch64-apple-darwin'], {
      AGENTEAM_DOCUMENT_RESOURCES_OFFLINE: '1',
    }),
    {
      target: 'aarch64-apple-darwin',
      force: false,
      checkPrerequisites: false,
      offlineRequested: false,
      documentOffline: true,
    },
  );
  assert.throws(
    () =>
      parseNativeInferenceArgs([
        'aarch64-apple-darwin',
        '--check-prerequisites',
        '--offline',
      ]),
    /cannot be combined/,
  );
  assert.throws(() => parseNativeInferenceArgs(['a', 'b']), /Usage:/);
});

test('managed ORT source cache recovers interrupted Git states without refetching a locked HEAD', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'myagents-ort-source-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const upstreamWork = join(root, 'upstream-work');
  const upstreamBare = join(root, 'upstream.git');
  mkdirSync(upstreamWork);
  git(upstreamWork, ['init', '-q']);
  writeFileSync(join(upstreamWork, 'source.txt'), 'locked\n');
  git(upstreamWork, ['add', 'source.txt']);
  commit(upstreamWork, 'locked source');
  const lockedCommit = git(upstreamWork, ['rev-parse', 'HEAD']);
  git(root, ['clone', '--quiet', '--bare', upstreamWork, upstreamBare]);

  const cache = join(root, 'cache');
  mkdirSync(cache);
  git(cache, ['init', '-q']);
  ensureLockedGitCheckout(cache, upstreamBare, lockedCommit);
  assert.equal(git(cache, ['rev-parse', '--verify', 'HEAD']), lockedCommit);
  assert.equal(git(cache, ['remote', 'get-url', 'origin']), upstreamBare);

  const unavailableUpstream = join(root, 'upstream-offline.git');
  renameSync(upstreamBare, unavailableUpstream);
  try {
    assert.doesNotThrow(() =>
      ensureLockedGitCheckout(cache, upstreamBare, lockedCommit),
    );
  } finally {
    renameSync(unavailableUpstream, upstreamBare);
  }

  writeFileSync(join(cache, 'source.txt'), 'interrupted wrong checkout\n');
  git(cache, ['add', 'source.txt']);
  commit(cache, 'wrong source');
  git(cache, ['remote', 'set-url', 'origin', join(root, 'wrong-origin.git')]);
  ensureLockedGitCheckout(cache, upstreamBare, lockedCommit);
  assert.equal(git(cache, ['rev-parse', '--verify', 'HEAD']), lockedCommit);
  assert.equal(git(cache, ['remote', 'get-url', 'origin']), upstreamBare);
});
