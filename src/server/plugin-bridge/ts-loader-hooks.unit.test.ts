import { describe, expect, it } from 'vitest';
import { pathToFileURL } from 'node:url';
import { resolve as pathResolve } from 'node:path';
import {
  resolvePluginTypeScriptSpecifier,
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

  it('maps TypeScript ESM .js specifiers to sibling .ts files', () => {
    const root = pathResolve('/tmp/openclaw-plugins/qqbot/src');
    const parentUrl = pathToFileURL(pathResolve(root, 'gateway.ts')).href;
    const target = pathResolve(root, 'protocol.ts');
    const exists = (p: string) => p === target;

    expect(resolvePluginTypeScriptSpecifier('./protocol.js', parentUrl, exists)).toBe(
      pathToFileURL(target).href,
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
});
