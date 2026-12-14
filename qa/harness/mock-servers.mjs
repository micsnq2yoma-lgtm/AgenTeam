/**
 * ISS-022 PR C — Loopback-Only Mock Hub & Mock LLM Servers.
 *
 * Strictly binds to `127.0.0.1` (zero outbound internet traffic).
 * Supports synthetic org plugin lists, deterministic model responses,
 * request recording, and controllable error injection.
 */

import { createServer } from 'node:http';

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (chunks.length === 0) {
        resolveBody(null);
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        resolveBody(JSON.parse(raw));
      } catch {
        resolveBody(raw);
      }
    });
    req.on('error', rejectBody);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

const DEFAULT_SYNTHETIC_ORG_PLUGINS = [
  {
    id: 'qa-org-plugin-alpha',
    slug: 'qa-org-plugin-alpha',
    name: 'QA 合成组织插件 Alpha',
    version: '1.0.0',
    description: '合成只读插件，用于组织插件卡片与抽屉回归验证。',
    visibility: 'org',
    orgSlug: 'qa-org',
    installed: true,
    enabled: true,
  },
  {
    id: 'qa-org-plugin-beta',
    slug: 'qa-org-plugin-beta',
    name: 'QA 合成组织插件 Beta',
    version: '1.2.0',
    latestVersion: '1.3.0',
    description: '带可用更新标识的合成组织插件样本。',
    visibility: 'org',
    orgSlug: 'qa-org',
    installed: true,
    enabled: false,
  },
  {
    id: 'qa-org-plugin-gamma',
    slug: 'qa-org-plugin-gamma',
    name: 'QA 合成组织插件 Gamma',
    version: '2.0.0',
    description: '未安装状态的合成组织插件样本。',
    visibility: 'org',
    orgSlug: 'qa-org',
    installed: false,
    enabled: false,
  },
];

const DEFAULT_SYNTHETIC_MODELS = [
  { id: 'claude-sonnet-4-6', provider: 'mock-anthropic', displayName: 'Claude Sonnet 4.6 (Mock)' },
  { id: 'deepseek-v4-pro', provider: 'mock-deepseek', displayName: 'DeepSeek V4 Pro (Mock)' },
  { id: 'gpt-5.4', provider: 'mock-openai', displayName: 'GPT-5.4 (Mock)' },
  { id: 'gemini-4-neon', provider: 'mock-antigravity', displayName: 'Gemini 4 Neon (Mock)' },
];

/**
 * Start a loopback-only Mock Hub HTTP server on `127.0.0.1`.
 */
export async function startMockHubServer(options = {}) {
  const port = options.port ?? 0;
  let orgPlugins = structuredClone(options.orgPlugins ?? DEFAULT_SYNTHETIC_ORG_PLUGINS);
  let models = structuredClone(options.models ?? DEFAULT_SYNTHETIC_MODELS);
  let errorMode = null;
  const requests = [];

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const body = await readJsonBody(req);
    requests.push({
      method: req.method,
      pathname: url.pathname,
      search: url.search,
      body,
      timestamp: new Date().toISOString(),
    });

    if (url.pathname === '/health') {
      sendJson(res, 200, { ok: true, service: 'qa-mock-hub' });
      return;
    }

    if (errorMode) {
      sendJson(res, errorMode.status ?? 500, {
        error: {
          code: errorMode.code ?? 'mock_hub_error',
          message: errorMode.message ?? 'Injected mock hub error',
        },
      });
      return;
    }

    if (
      url.pathname === '/v1/plugins' ||
      /^\/api\/v1\/orgs\/[^/]+\/plugins$/.test(url.pathname)
    ) {
      sendJson(res, 200, { ok: true, plugins: orgPlugins });
      return;
    }

    if (
      url.pathname === '/v1/models' ||
      url.pathname === '/api/v1/models'
    ) {
      sendJson(res, 200, { ok: true, models });
      return;
    }

    if (/^\/api\/v1\/orgs\/[^/]+\/team-bundles$/.test(url.pathname)) {
      sendJson(res, 200, {
        ok: true,
        bundles: [
          {
            slug: 'qa-synthetic-team-bundle',
            version: '1.0.0',
            description: '合成团队模板包',
            employeeCount: 4,
          },
        ],
      });
      return;
    }

    sendJson(res, 404, { error: { code: 'not_found', message: `Unknown route: ${url.pathname}` } });
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, '127.0.0.1', () => resolveListen());
  });

  const address = server.address();
  const boundPort = typeof address === 'object' && address ? address.port : port;
  const baseUrl = `http://127.0.0.1:${boundPort}`;

  return {
    baseUrl,
    port: boundPort,
    setOrgPlugins(nextPlugins) {
      orgPlugins = structuredClone(nextPlugins);
    },
    setModels(nextModels) {
      models = structuredClone(nextModels);
    },
    setErrorMode(mode) {
      errorMode = mode ? { ...mode } : null;
    },
    getRequests() {
      return [...requests];
    },
    resetRequests() {
      requests.length = 0;
    },
    async close() {
      await new Promise((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

/**
 * Start a loopback-only Mock LLM HTTP server on `127.0.0.1`.
 * Supports Anthropic `/v1/messages` and OpenAI `/v1/chat/completions`.
 */
export async function startMockLlmServer(options = {}) {
  const port = options.port ?? 0;
  let defaultReplyText = options.defaultReplyText ?? 'QA Mock LLM deterministic reply.';
  let nextReplyQueue = [];
  let errorMode = null;
  const requests = [];

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const body = await readJsonBody(req);
    requests.push({
      method: req.method,
      pathname: url.pathname,
      body,
      timestamp: new Date().toISOString(),
    });

    if (url.pathname === '/health') {
      sendJson(res, 200, { ok: true, service: 'qa-mock-llm' });
      return;
    }

    if (errorMode) {
      if (errorMode.delayMs && errorMode.delayMs > 0) {
        await new Promise((resolveTimer) => setTimeout(resolveTimer, errorMode.delayMs));
      }
      sendJson(res, errorMode.status ?? 503, {
        type: 'error',
        error: {
          type: errorMode.type ?? 'overloaded_error',
          message: errorMode.message ?? 'Injected mock LLM error',
        },
      });
      return;
    }

    const replyText = nextReplyQueue.length > 0 ? nextReplyQueue.shift() : defaultReplyText;

    if (req.method === 'POST' && url.pathname === '/v1/messages') {
      sendJson(res, 200, {
        id: `msg_qa_${requests.length}`,
        type: 'message',
        role: 'assistant',
        model: body?.model ?? 'claude-sonnet-4-6',
        content: [{ type: 'text', text: replyText }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 16, output_tokens: 12 },
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      sendJson(res, 200, {
        id: `chatcmpl_qa_${requests.length}`,
        object: 'chat.completion',
        model: body?.model ?? 'gpt-5.4',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: replyText },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 16, completion_tokens: 12, total_tokens: 28 },
      });
      return;
    }

    sendJson(res, 404, { error: { type: 'not_found', message: `Unknown route: ${url.pathname}` } });
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, '127.0.0.1', () => resolveListen());
  });

  const address = server.address();
  const boundPort = typeof address === 'object' && address ? address.port : port;
  const baseUrl = `http://127.0.0.1:${boundPort}`;

  return {
    baseUrl,
    port: boundPort,
    setDefaultReply(text) {
      defaultReplyText = text;
    },
    enqueueReply(text) {
      nextReplyQueue.push(text);
    },
    setErrorMode(mode) {
      errorMode = mode ? { ...mode } : null;
    },
    getRequests() {
      return [...requests];
    },
    resetRequests() {
      requests.length = 0;
    },
    async close() {
      await new Promise((resolveClose) => server.close(() => resolveClose()));
    },
  };
}
