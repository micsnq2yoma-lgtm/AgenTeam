#!/usr/bin/env node
/**
 * connector-smoke.mjs — read-only acceptance check for marketplace connectors.
 *
 * Run AFTER authorizing connectors in the app (Settings → Plugins → 插件市场).
 * For every `plugin-*` server with a saved OAuth token it:
 *   1. connects over MCP Streamable HTTP with that token;
 *   2. runs `tools/list` (never calls a tool);
 *   3. prints tool names with their read/write annotations.
 *
 * Tokens: the packaged app keeps them in the OS keychain (Rust owned, only the
 * Sidecar can read them), so this script cannot see them there. It reads the
 * development vault file `mcp_oauth_secrets.json` (used by `npm run dev:server`
 * without the Rust shell) and pre-vault plaintext in `mcp_oauth_state.json`.
 * In the packaged app, run the acceptance through a chat instead.
 *
 * It never prints, logs or writes a token. It does not refresh tokens: an
 * expired one is reported so the tester reconnects in the app (which also
 * exercises the app's own refresh path).
 *
 * Usage:
 *   node scripts/connector-smoke.mjs                 # all plugin-* servers
 *   node scripts/connector-smoke.mjs notion linear   # selected plugins
 *   AGENTEAM_CONFIG_DIR=/path node scripts/connector-smoke.mjs
 *   node scripts/connector-smoke.mjs --json > report.json
 *
 * Behind an HTTP(S) proxy, Node's global fetch ignores HTTPS_PROXY unless
 * told to: prefix the command with NODE_USE_ENV_PROXY=1.
 *
 * Exit code: 0 when every checked connector listed tools, 1 otherwise.
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const PREFIX = 'plugin-';
const args = process.argv.slice(2);
const asJson = args.includes('--json');
const selected = new Set(args.filter(a => !a.startsWith('--')));

const configDir = process.env.AGENTEAM_CONFIG_DIR || join(homedir(), '.agenteam');

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw new Error(`Cannot read ${path}: ${error instanceof Error ? error.message : error}`);
  }
}

const oauthState = readJson(join(configDir, 'mcp_oauth_state.json')) ?? {};
const devSecrets = readJson(join(configDir, 'mcp_oauth_secrets.json')) ?? {};
const config = readJson(join(configDir, 'config.json')) ?? {};
const servers = new Map(
  (Array.isArray(config.mcpServers) ? config.mcpServers : [])
    .filter(s => typeof s?.id === 'string' && s.id.startsWith(PREFIX) && typeof s.url === 'string')
    .map(s => [s.id.slice(PREFIX.length), s]),
);

function classify(tool) {
  const a = tool.annotations ?? {};
  if (a.destructiveHint === true) return 'destructive';
  if (a.readOnlyHint === true) return 'read';
  if (a.readOnlyHint === false) return 'write';
  return 'unknown';
}

async function check(name, server) {
  const state = oauthState[server.id];
  const accessToken = devSecrets[`mcp-oauth:${server.id}`]?.accessToken ?? state?.token?.accessToken;
  const token = state?.token ? { ...state.token, accessToken } : undefined;
  if (!token?.accessToken) return { name, status: 'not-authorized' };
  if (token.expiresAt && token.expiresAt <= Date.now()) return { name, status: 'token-expired' };

  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: { Authorization: `${token.tokenType || 'Bearer'} ${token.accessToken}` } },
  });
  const client = new Client({ name: 'agenteam-connector-smoke', version: '1.0.0' });
  const started = Date.now();
  try {
    await client.connect(transport);
    const tools = [];
    let cursor;
    do {
      const page = await client.listTools(cursor ? { cursor } : {});
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    return {
      name,
      status: 'ok',
      ms: Date.now() - started,
      server: client.getServerVersion()?.name,
      tools: tools.map(t => ({ name: t.name, kind: classify(t) })),
    };
  } catch (error) {
    // SDK errors can echo request details; keep only the first line and drop anything token-like.
    const message = String(error instanceof Error ? error.message : error).split('\n')[0]
      .replace(/Bearer\s+\S+/gi, 'Bearer <redacted>');
    return { name, status: 'failed', error: message.slice(0, 300) };
  } finally {
    try { await client.close(); } catch { /* noop */ }
  }
}

const names = [...servers.keys()].filter(n => selected.size === 0 || selected.has(n)).sort();
for (const n of selected) {
  if (!servers.has(n)) names.push(n);
}

const results = [];
for (const name of names) {
  const server = servers.get(name);
  results.push(server ? await check(name, server) : { name, status: 'not-installed' });
}

if (asJson) {
  process.stdout.write(`${JSON.stringify({ checkedAt: new Date().toISOString(), results }, null, 2)}\n`);
} else if (results.length === 0) {
  console.log(`No marketplace connectors installed under ${configDir}.`);
} else {
  for (const r of results) {
    if (r.status !== 'ok') {
      console.log(`✗ ${r.name}: ${r.status}${r.error ? ` — ${r.error}` : ''}`);
      continue;
    }
    const counts = r.tools.reduce((acc, t) => ({ ...acc, [t.kind]: (acc[t.kind] ?? 0) + 1 }), {});
    const summary = Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ');
    console.log(`✓ ${r.name}: ${r.tools.length} tools (${summary}) in ${r.ms} ms${r.server ? ` · ${r.server}` : ''}`);
    for (const t of r.tools) console.log(`    ${t.kind.padEnd(11)} ${t.name}`);
  }
}

process.exitCode = results.length > 0 && results.every(r => r.status === 'ok') ? 0 : 1;
