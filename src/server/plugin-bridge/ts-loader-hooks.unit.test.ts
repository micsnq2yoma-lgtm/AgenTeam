import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve as pathResolve } from 'node:path';
import {
  buildPluginLoadHookResult,
  inferTypeScriptModuleFormat,
  isTypeScriptModuleUrl,
  resolvePluginTypeScriptSpecifier,
  stripUrlSearchAndHash,
  transpilePluginTypeScript,
} from './ts-loader-hooks';

describe('plugin-bridge native TS loader hooks (tsx-free production)', () => {
  it('resolves extensionless relative imports to .ts and /index.ts', () => {
    const root = pathResolve('/tmp/openclaw-plugins/weixin/src');
    const parentUrl = pathToFileURL(pathResolve(root, 'entry.ts')).href;
    const files = new Set([
      pathResolve(root, 'helper.ts'),
      pathResolve(root, 'nested/index.ts'),
    ]);
    const exists = (p: string) => files.has(p);

    expect(resolvePluginTypeScriptSpecifier('./helper', parentUrl, exists)).toBe(
      pathToFileURL(pathResolve(root, 'helper.ts')).href,
    );
    expect(resolvePluginTypeScriptSpecifier('./nested', parentUrl, exists)).toBe(
      pathToFileURL(pathResolve(root, 'nested/index.ts')).href,
    );
    expect(resolvePluginTypeScriptSpecifier('./missing', parentUrl, exists)).toBeNull();
  });

  it('maps TypeScript ESM .js specifiers to sibling .ts files (including query suffixes)', () => {
    const root = pathResolve('/tmp/openclaw-plugins/qqbot/src');
    const parentUrl = pathToFileURL(pathResolve(root, 'gateway.ts')).href;
    const target = pathResolve(root, 'protocol.ts');
    const exists = (p: string) => p === target;

    expect(resolvePluginTypeScriptSpecifier('./protocol.js', parentUrl, exists)).toBe(
      pathToFileURL(target).href,
    );
    expect(resolvePluginTypeScriptSpecifier('./protocol.js?v=1', parentUrl, exists)).toBe(
      `${pathToFileURL(target).href}?v=1`,
    );
  });

  it('ignores bare package specifiers and strips TS syntax via Node native stripTypeScriptTypes', () => {
    const parentUrl = pathToFileURL(pathResolve('/tmp/openclaw-plugins/weixin/src/a.ts')).href;
    expect(resolvePluginTypeScriptSpecifier('openclaw/plugin-sdk', parentUrl, () => true)).toBeNull();

    const js = transpilePluginTypeScript(
      'export interface Foo { id: string }\nexport const greet = (x: Foo): string => x.id;\n',
      'file:///tmp/test.ts',
    );
    expect(js).not.toContain('interface Foo');
    expect(js).toContain('export const greet');
  });

  it('short-circuits node_modules TypeScript files without calling next() so Node 24 never throws ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING', () => {
    const next = vi.fn(() => {
      throw new Error('Stripping types is currently unsupported for files under node_modules');
    });
    const tsSource = 'export interface Cfg { token: string }\nexport const start = (c: Cfg): string => c.token;\n';

    for (const url of [
      'file:///C:/Users/demo/.agenteam/openclaw-plugins/openclaw-weixin/node_modules/@tencent-weixin/openclaw-weixin/src/monitor/monitor.ts',
      'file:///C:/Users/demo/.agenteam/openclaw-plugins/openclaw-weixin/node_modules/@tencent-weixin/openclaw-weixin/src/messaging/process-message.ts?t=1',
      'file:///C:/Users/demo/.agenteam/openclaw-plugins/qqbot/node_modules/@sliverp/qqbot/src/gateway.ts',
      'file:///tmp/openclaw-plugins/demo/node_modules/pkg/src/helper.mts',
    ]) {
      expect(isTypeScriptModuleUrl(url)).toBe(true);
      const result = buildPluginLoadHookResult(url, tsSource, {}, next);
      expect(result.shortCircuit).toBe(true);
      expect(result.format).toBe('module');
      expect(String(result.source)).toContain('export const start');
      expect(String(result.source)).not.toContain('interface Cfg');
    }

    const ctsResult = buildPluginLoadHookResult(
      'file:///tmp/openclaw-plugins/demo/node_modules/pkg/src/legacy.cts',
      'const value: number = 42;\nmodule.exports = { value };\n',
      {},
      next,
    );
    expect(ctsResult.format).toBe('commonjs');
    expect(ctsResult.shortCircuit).toBe(true);
    expect(String(ctsResult.source)).toMatch(/module\.exports\s*=\s*\{\s*value\s*\}/);
    expect(next).not.toHaveBeenCalled();
  });

  it('delegates patched .js files to next() to preserve original format while overriding source', () => {
    const next = vi.fn(() => ({ format: 'commonjs', source: 'old' }));
    const jsUrl = 'file:///tmp/openclaw-plugins/wecom/node_modules/@wecom/wecom-openclaw-plugin/dist/src/chat-queue.js?x=1';
    expect(stripUrlSearchAndHash(jsUrl)).toMatch(/chat-queue\.js$/);
    expect(isTypeScriptModuleUrl(jsUrl)).toBe(false);

    const result = buildPluginLoadHookResult(jsUrl, 'module.exports = 123;', { format: 'commonjs' }, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      format: 'commonjs',
      source: 'module.exports = 123;',
      shortCircuit: true,
    });
  });

  it('infers commonjs format for CJS .ts files when package is not type=module and keeps ESM .ts as module', () => {
    const tsUrl = pathToFileURL(pathResolve('/tmp/non-existent-pkg/index.ts')).href;
    const mtsUrl = pathToFileURL(pathResolve('/tmp/non-existent-pkg/index.mts')).href;
    const ctsUrl = pathToFileURL(pathResolve('/tmp/non-existent-pkg/index.cts')).href;
    expect(
      inferTypeScriptModuleFormat(
        tsUrl,
        'const x: number = 1;\nmodule.exports = { x };\n',
      ),
    ).toBe('commonjs');
    expect(
      inferTypeScriptModuleFormat(
        tsUrl,
        'export const x: number = 1;\n',
      ),
    ).toBe('module');
    expect(
      inferTypeScriptModuleFormat(
        mtsUrl,
        'module.exports = { x: 1 };\n',
      ),
    ).toBe('module');
    expect(
      inferTypeScriptModuleFormat(
        ctsUrl,
        'export const x = 1;\n',
      ),
    ).toBe('commonjs');
  });

  it('wires every compat patch branch in plugin-bridge/index.ts through buildPluginLoadHookResult without calling next() first', () => {
    const indexSrc = readFileSync(fileURLToPath(new URL('./index.ts', import.meta.url)), 'utf8');
    const hookStart = indexSrc.indexOf('registerHooks({');
    const hookEnd = indexSrc.indexOf('\n});', hookStart);
    expect(hookStart).toBeGreaterThan(-1);
    expect(hookEnd).toBeGreaterThan(hookStart);
    const hookBody = indexSrc.slice(hookStart, hookEnd);

    // Every compat patch return in load() must route through buildPluginLoadHookResult.
    const buildCalls = hookBody.match(/buildPluginLoadHookResult\(/g) ?? [];
    expect(buildCalls.length).toBeGreaterThanOrEqual(5);

    // load() must never assign `const original = next(url, context)` before patching,
    // which previously threw ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING on .ts files.
    const loadStart = hookBody.indexOf('load(url, context, next)');
    expect(loadStart).toBeGreaterThan(-1);
    const loadBody = hookBody.slice(loadStart);
    expect(loadBody).not.toMatch(/const\s+original\s*=\s*next\(/);
    // Only direct passthrough returns (`return next(url, context);`) may call next() in load().
    const rawNextCalls = loadBody.match(/\bnext\(/g) ?? [];
    const passthroughNextCalls = loadBody.match(/return\s+next\(url,\s*context\);/g) ?? [];
    expect(rawNextCalls.length).toBe(passthroughNextCalls.length);
  });
});
