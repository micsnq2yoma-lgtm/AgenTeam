import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const repoRoot = resolve(import.meta.dirname, '..');

test('plugin-bridge native TS hooks load static and dynamic .ts imports under node_modules without ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'agenteam-openclaw-ts-'));
  try {
    const pkgRoot = join(
      scratch,
      'openclaw-plugins',
      'openclaw-weixin',
      'node_modules',
      '@tencent-weixin',
      'openclaw-weixin',
    );
    mkdirSync(join(pkgRoot, 'src', 'monitor'), { recursive: true });
    writeFileSync(
      join(pkgRoot, 'package.json'),
      JSON.stringify({ name: '@tencent-weixin/openclaw-weixin', type: 'module' }),
    );
    writeFileSync(
      join(pkgRoot, 'src', 'monitor', 'monitor.ts'),
      [
        'export interface MonitorOpts { accountId: string }',
        'export async function monitorWeixinProvider(opts: MonitorOpts): Promise<string> {',
        '  const tag: string = "MONITOR_OK";',
        '  return `${tag}:${opts.accountId}`;',
        '}',
      ].join('\n'),
    );
    writeFileSync(
      join(pkgRoot, 'src', 'channel.ts'),
      [
        'export async function startAccount(accountId: string): Promise<string> {',
        '  const { monitorWeixinProvider } = await import("./monitor/monitor.js");',
        '  return monitorWeixinProvider({ accountId });',
        '}',
      ].join('\n'),
    );
    writeFileSync(
      join(pkgRoot, 'index.ts'),
      [
        'import { startAccount } from "./src/channel.js";',
        'export async function run(id: string): Promise<string> {',
        '  return startAccount(id);',
        '}',
      ].join('\n'),
    );

    const entryUrl = pathToFileURL(join(pkgRoot, 'index.ts')).href;
    const monitorUrl = pathToFileURL(join(pkgRoot, 'src', 'monitor', 'monitor.ts')).href;
    const hooksUrl = pathToFileURL(join(repoRoot, 'src', 'server', 'plugin-bridge', 'ts-loader-hooks.ts')).href;

    // 1) Confirm baseline Node 24 rejects direct node_modules TypeScript import.
    const baseline = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `await import(${JSON.stringify(monitorUrl)});`],
      { encoding: 'utf8' },
    );
    assert.notEqual(baseline.status, 0);
    assert.match(baseline.stderr, /ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING|Stripping types is currently unsupported/i);

    // 2) Confirm our loader hooks load both static and dynamic imports (including
    //    a patched monitor.ts that previously called next(url, context)) cleanly.
    const harnessScript = `
      import { readFileSync } from 'node:fs';
      import { registerHooks } from 'node:module';
      import { fileURLToPath } from 'node:url';
      import {
        buildPluginLoadHookResult,
        resolvePluginTypeScriptSpecifier,
        stripUrlSearchAndHash,
      } from ${JSON.stringify(hooksUrl)};

      const PLUGIN_PATH_RE = /[/\\\\]openclaw-plugins[/\\\\][^/\\\\]+[/\\\\]node_modules[/\\\\]/;
      registerHooks({
        resolve(specifier, context, next) {
          try {
            return next(specifier, context);
          } catch (err) {
            if (context.parentURL && PLUGIN_PATH_RE.test(context.parentURL)) {
              const resolved = resolvePluginTypeScriptSpecifier(specifier, context.parentURL);
              if (resolved) return { url: resolved, shortCircuit: true };
            }
            throw err;
          }
        },
        load(url, context, next) {
          const cleanUrl = stripUrlSearchAndHash(url);
          if (!cleanUrl.startsWith('file://') || !/\\.[cm]?[jt]s$/i.test(cleanUrl) || !PLUGIN_PATH_RE.test(cleanUrl)) {
            return next(url, context);
          }
          let src = readFileSync(fileURLToPath(cleanUrl), 'utf8');
          if (cleanUrl.endsWith('/monitor/monitor.ts')) {
            src = src.replace('"MONITOR_OK"', '"MONITOR_PATCHED_OK"');
          }
          return buildPluginLoadHookResult(cleanUrl, src, context, next);
        },
      });

      const mod = await import(${JSON.stringify(entryUrl)});
      const out = await mod.run('wx-account-1');
      console.log(out);
    `;

    const hooked = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', harnessScript],
      { encoding: 'utf8' },
    );
    assert.equal(hooked.status, 0, hooked.stderr || hooked.stdout);
    assert.equal(hooked.stdout.trim(), 'MONITOR_PATCHED_OK:wx-account-1');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
