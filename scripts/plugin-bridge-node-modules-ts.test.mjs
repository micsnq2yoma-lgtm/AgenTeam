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

test('shared plugin-bridge host stop -> start cleanly terminates real worker_threads and reuses the same port', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'agenteam-host-restart-'));
  try {
    const workerScriptPath = join(scratch, 'bridge-worker.mjs');
    writeFileSync(
      workerScriptPath,
      [
        "import { createServer } from 'node:http';",
        'const args = process.argv.slice(2);',
        "const portIdx = args.indexOf('--port');",
        'const port = Number(args[portIdx + 1]);',
        "const botIdIdx = args.indexOf('--bot-id');",
        'const botId = args[botIdIdx + 1];',
        "const cfg = JSON.parse(process.env.BRIDGE_PLUGIN_CONFIG || '{}');",
        'const server = createServer((req, res) => {',
        "  if (req.method === 'GET' && req.url === '/health') {",
        "    res.writeHead(200, { 'Content-Type': 'application/json' });",
        '    res.end(JSON.stringify({ ok: true, botId, generation: cfg.generation }));',
        '    return;',
        '  }',
        "  if (req.method === 'POST' && req.url === '/stop') {",
        "    res.writeHead(200, { 'Content-Type': 'application/json' });",
        "    res.end(JSON.stringify({ ok: true }));",
        '    server.close(() => process.exit(0));',
        '    return;',
        '  }',
        '  res.writeHead(404);',
        '  res.end();',
        '});',
        "server.listen(port, '127.0.0.1');",
      ].join('\n'),
    );

    const hostModeUrl = pathToFileURL(join(repoRoot, 'src', 'server', 'plugin-bridge', 'host-mode.ts')).href;
    const hooksUrl = pathToFileURL(join(repoRoot, 'src', 'server', 'plugin-bridge', 'ts-loader-hooks.ts')).href;
    const workerScriptUrl = pathToFileURL(workerScriptPath).href;

    const harnessScript = `
      import assert from 'node:assert/strict';
      import { readFileSync } from 'node:fs';
      import { createServer as createNetServer } from 'node:net';
      import { registerHooks } from 'node:module';
      import { fileURLToPath } from 'node:url';
      import { resolvePluginTypeScriptSpecifier } from ${JSON.stringify(hooksUrl)};

      registerHooks({
        resolve(specifier, context, next) {
          try {
            return next(specifier, context);
          } catch (err) {
            const resolved = resolvePluginTypeScriptSpecifier(specifier, context.parentURL);
            if (resolved) return { url: resolved, shortCircuit: true };
            throw err;
          }
        },
        load(url, context, next) {
          if (url.startsWith('file://') && url.endsWith('.json')) {
            return {
              format: 'json',
              source: readFileSync(fileURLToPath(url), 'utf8'),
              shortCircuit: true,
            };
          }
          return next(url, context);
        },
      });

      const { startPluginBridgeHostServer } = await import(${JSON.stringify(hostModeUrl)});

      async function reserveFreePort() {
        return await new Promise((resolvePort, reject) => {
          const srv = createNetServer();
          srv.once('error', reject);
          srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address();
            const port = typeof addr === 'object' && addr ? addr.port : 0;
            srv.close(() => resolvePort(port));
          });
        });
      }

      async function waitForHealth(port, expectedGeneration) {
        const deadline = Date.now() + 8000;
        let lastErr = '';
        while (Date.now() < deadline) {
          try {
            const res = await fetch('http://127.0.0.1:' + port + '/health');
            if (res.ok) {
              const body = await res.json();
              if (body.generation === expectedGeneration) return body;
              lastErr = 'unexpected generation ' + body.generation;
            }
          } catch (err) {
            lastErr = err instanceof Error ? err.message : String(err);
          }
          await new Promise((r) => setTimeout(r, 80));
        }
        throw new Error('worker did not become healthy: ' + lastErr);
      }

      const botPort = await reserveFreePort();
      const host = await startPluginBridgeHostServer({
        hostPort: 0,
        pluginDir: ${JSON.stringify(scratch)},
        workerScriptUrl: ${JSON.stringify(workerScriptUrl)},
      });
      try {
        const baseUrl = 'http://127.0.0.1:' + host.port;
        const start1 = await fetch(baseUrl + '/host/bots', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            botId: 'wx-restart-1',
            port: botPort,
            rustPort: 31000,
            pluginDir: ${JSON.stringify(scratch)},
            configJson: JSON.stringify({ generation: 1 }),
            stateDir: ${JSON.stringify(scratch)},
            configPath: ${JSON.stringify(join(scratch, 'openclaw.json'))},
            oauthDir: ${JSON.stringify(scratch)},
          }),
        });
        assert.equal(start1.status, 200);
        const h1 = await waitForHealth(botPort, 1);
        assert.equal(h1.botId, 'wx-restart-1');

        // Stop bot via DELETE and verify worker exits + port is released.
        const stopRes = await fetch(baseUrl + '/host/bots/wx-restart-1', { method: 'DELETE' });
        assert.equal(stopRes.status, 200);
        const stopBody = await stopRes.json();
        assert.equal(stopBody.removed, true);
        assert.equal(stopBody.remainingBots, 0);
        assert.deepEqual(host.activeBotIds(), []);

        // Immediately restart on the EXACT same port to prove no lingering worker holds it.
        const start2 = await fetch(baseUrl + '/host/bots', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            botId: 'wx-restart-1',
            port: botPort,
            rustPort: 31000,
            pluginDir: ${JSON.stringify(scratch)},
            configJson: JSON.stringify({ generation: 2 }),
            stateDir: ${JSON.stringify(scratch)},
            configPath: ${JSON.stringify(join(scratch, 'openclaw.json'))},
            oauthDir: ${JSON.stringify(scratch)},
          }),
        });
        assert.equal(start2.status, 200);
        const h2 = await waitForHealth(botPort, 2);
        assert.equal(h2.generation, 2);
        assert.deepEqual(host.activeBotIds(), ['wx-restart-1']);
        console.log('HOST_RESTART_OK');
      } finally {
        await host.close();
      }
    `;

    const harnessPath = join(scratch, 'harness.mjs');
    writeFileSync(harnessPath, harnessScript);
    const res = spawnSync(
      process.execPath,
      [harnessPath],
      { encoding: 'utf8', timeout: 20000 },
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stdout, /HOST_RESTART_OK/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
