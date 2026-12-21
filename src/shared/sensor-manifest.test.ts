import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';

const root = 'src-tauri/src/knowledge';
test('only the gateway can persist a sensor projection', () => {
  const callers = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter(path => path.endsWith('.rs') &&
      /\.persist_projection\s*\(/.test(readFileSync(join(root, path), 'utf8')));
  expect(callers.map(path => path.replaceAll('\\', '/'))).toEqual(['store/pool/gateway.rs']);
});

test.each(['record', 'plaud'])('bundles %s in the official namespace', id => {
  const manifest = JSON.parse(readFileSync(join(root, 'sensors', id, 'agenteam-plugin.json'), 'utf8'));
  expect(manifest.id).toBe('agenteam.' + id);
  expect(manifest.sensor.feeds.map((f: { id: string }) => f.id)).toEqual([id]);
});
