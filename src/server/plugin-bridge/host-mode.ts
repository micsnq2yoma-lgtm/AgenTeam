import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Worker } from 'node:worker_threads';
import { cancellableFetch } from '../utils/cancellation';

export interface HostBotLaunchPayload {
  botId: string;
  port: number;
  rustPort: number;
  pluginDir: string;
  configJson: string;
  stateDir: string;
  configPath: string;
  oauthDir: string;
}

export interface HostedWorkerHandle {
  botId: string;
  port: number;
  terminate: () => Promise<number>;
}

export type WorkerSpawner = (
  payload: HostBotLaunchPayload,
  onExit: (code: number) => void,
) => HostedWorkerHandle;

export interface PluginBridgeHostOptions {
  hostPort: number;
  pluginDir: string;
  workerScriptUrl: string;
  spawner?: WorkerSpawner;
  onShutdown?: () => void;
}

export interface PluginBridgeHostServer {
  port: number;
  activeBotIds: () => string[];
  close: () => Promise<void>;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function createDefaultWorkerSpawner(workerScriptUrl: string): WorkerSpawner {
  return (payload, onExit) => {
    const worker = new Worker(new URL(workerScriptUrl), {
      argv: [
        '--agenteam-sidecar',
        '--plugin-dir',
        payload.pluginDir,
        '--port',
        String(payload.port),
        '--rust-port',
        String(payload.rustPort),
        '--bot-id',
        payload.botId,
      ],
      env: {
        ...process.env,
        BRIDGE_PLUGIN_CONFIG: payload.configJson,
        OPENCLAW_STATE_DIR: payload.stateDir,
        OPENCLAW_CONFIG_PATH: payload.configPath,
        OPENCLAW_OAUTH_DIR: payload.oauthDir,
      },
      stdout: true,
      stderr: true,
    });

    worker.stdout?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (const line of text.split(/\r?\n/)) {
        if (line.length > 0) {
          console.log(`[bot:${payload.botId}] ${line}`);
        }
      }
    });
    worker.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (const line of text.split(/\r?\n/)) {
        if (line.length > 0) {
          console.error(`[bot:${payload.botId}] ${line}`);
        }
      }
    });
    worker.on('error', (err) => {
      console.error(`[plugin-bridge-host][${payload.botId}] Worker error:`, err);
    });
    worker.on('exit', (code) => {
      console.log(`[plugin-bridge-host][${payload.botId}] Worker exited with code ${code}`);
      onExit(code);
    });

    return {
      botId: payload.botId,
      port: payload.port,
      terminate: async () => {
        // Best-effort graceful stop before hard worker termination.
        try {
          await cancellableFetch(
            `http://127.0.0.1:${payload.port}/stop`,
            { method: 'POST' },
            { timeoutMs: 1500 },
          ).catch(() => {});
        } catch {
          // ignore graceful stop errors
        }
        return worker.terminate();
      },
    };
  };
}

/**
 * C1 shared plugin host: runs one OS Node process per OpenClaw pluginId,
 * hosting multiple bots of the same plugin in isolated `worker_threads` with
 * independent env (`OPENCLAW_STATE_DIR`, `BRIDGE_PLUGIN_CONFIG`) and ports.
 */
export async function startPluginBridgeHostServer(
  options: PluginBridgeHostOptions,
): Promise<PluginBridgeHostServer> {
  const spawner = options.spawner ?? createDefaultWorkerSpawner(options.workerScriptUrl);
  const workers = new Map<string, HostedWorkerHandle>();

  const stopBot = async (botId: string): Promise<boolean> => {
    const existing = workers.get(botId);
    if (!existing) return false;
    workers.delete(botId);
    try {
      await existing.terminate();
    } catch {
      // ignore termination failure
    }
    return true;
  };

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const path = url.pathname;

      if (req.method === 'GET' && path === '/host/health') {
        sendJson(res, 200, {
          ok: true,
          pluginDir: options.pluginDir,
          activeBots: Array.from(workers.keys()),
          botCount: workers.size,
        });
        return;
      }

      if (req.method === 'POST' && path === '/host/bots') {
        try {
          const body = await readJsonBody(req);
          const botId = typeof body.botId === 'string' ? body.botId.trim() : '';
          const port = typeof body.port === 'number' ? body.port : Number(body.port);
          const rustPort = typeof body.rustPort === 'number' ? body.rustPort : Number(body.rustPort);
          const pluginDir = typeof body.pluginDir === 'string' ? body.pluginDir : options.pluginDir;
          const configJson = typeof body.configJson === 'string' ? body.configJson : '{}';
          const stateDir = typeof body.stateDir === 'string' ? body.stateDir : '';
          const configPath = typeof body.configPath === 'string' ? body.configPath : '';
          const oauthDir = typeof body.oauthDir === 'string' ? body.oauthDir : '';

          if (!botId || !Number.isFinite(port) || port <= 0 || !Number.isFinite(rustPort) || rustPort <= 0) {
            sendJson(res, 400, { ok: false, error: 'Missing or invalid botId/port/rustPort' });
            return;
          }

          // Replace any stale worker for the same botId.
          await stopBot(botId);

          const handle = spawner(
            { botId, port, rustPort, pluginDir, configJson, stateDir, configPath, oauthDir },
            () => {
              if (workers.get(botId) === handle) {
                workers.delete(botId);
              }
            },
          );
          workers.set(botId, handle);
          sendJson(res, 200, { ok: true, botId, port, botCount: workers.size });
        } catch (err) {
          sendJson(res, 500, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      if (req.method === 'DELETE' && path.startsWith('/host/bots/')) {
        const botId = decodeURIComponent(path.slice('/host/bots/'.length));
        const removed = await stopBot(botId);
        sendJson(res, 200, { ok: true, botId, removed, remainingBots: workers.size });
        return;
      }

      if (req.method === 'POST' && path === '/host/shutdown') {
        const ids = Array.from(workers.keys());
        await Promise.all(ids.map((id) => stopBot(id)));
        sendJson(res, 200, { ok: true });
        setTimeout(() => {
          server.close();
          options.onShutdown?.();
        }, 50);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.hostPort, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : options.hostPort;

  return {
    port: actualPort,
    activeBotIds: () => Array.from(workers.keys()),
    close: async () => {
      const ids = Array.from(workers.keys());
      await Promise.all(ids.map((id) => stopBot(id)));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
