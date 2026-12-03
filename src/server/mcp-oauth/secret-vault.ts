/**
 * MCP connector secret vault client (connector catalog C2).
 *
 * Rust owns MCP secrets in the OS keychain (`src-tauri/src/mcp_credentials.rs`).
 * This Sidecar reaches them through the management API using a per-process
 * credential capability that Rust writes once to stdin at spawn. The capability
 * is never placed in an env var or file, so Agent child processes (which do
 * inherit the internal CLI token) cannot replay it.
 *
 * Outside the app (unit / integration tests, `npm run dev:server` without the
 * Rust shell) there is no management port; secrets then go to a separate 0600
 * file next to the OAuth state so tests and local development keep working.
 * Production always has the port, and never falls back to a file from Node.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { join } from 'path';

import { cancellableFetch } from '../utils/cancellation';
import { managementRequestHeaders } from '../utils/management-api-client';
import { ensureDirSync } from '../utils/fs-utils';

export type SecretDocument = Record<string, string>;

export interface SecretVault {
  readonly kind: 'rust' | 'file';
  get(key: string): Promise<SecretDocument | null>;
  /** An empty document deletes the entry. */
  put(key: string, secrets: SecretDocument): Promise<void>;
  delete(key: string): Promise<void>;
}

export const CREDENTIAL_CAPABILITY_HEADER = 'X-AgenTeam-Credential-Capability';
const CAPABILITY_STDIN_ENV = 'AGENTEAM_CREDENTIAL_CAPABILITY_STDIN';
const VAULT_TIMEOUT_MS = 15_000;

let capability: string | null = null;

/**
 * Read the capability Rust wrote to stdin. Must run once at Sidecar startup,
 * before any child process is spawned. Only reads when Rust set the flag, so a
 * developer terminal on stdin never blocks startup.
 */
export function initCredentialCapability(readStdin: () => string = () => readFileSync(0, 'utf8')): void {
  if (process.env[CAPABILITY_STDIN_ENV] !== '1') return;
  delete process.env[CAPABILITY_STDIN_ENV];
  try {
    const value = readStdin().split('\n', 1)[0]?.trim() ?? '';
    capability = /^[0-9a-f]{64}$/.test(value) ? value : null;
    if (!capability) console.warn('[mcp-oauth] Credential capability missing; connector credentials unavailable');
  } catch (error) {
    capability = null;
    console.warn('[mcp-oauth] Failed to read credential capability:', error instanceof Error ? error.message : error);
  }
}

export function vaultKeyForOAuth(serverId: string): string {
  return `mcp-oauth:${serverId}`;
}

export class VaultUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VaultUnavailableError';
  }
}

class RustSecretVault implements SecretVault {
  readonly kind = 'rust' as const;
  constructor(private readonly port: string) {}

  private async call(op: 'get' | 'put' | 'delete', body: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!capability) throw new VaultUnavailableError('credential capability unavailable');
    let response: Response;
    try {
      response = await cancellableFetch(`http://127.0.0.1:${this.port}/api/credentials/mcp/${op}`, {
        method: 'POST',
        // The management API gates every route on the internal caller identity;
        // the capability additionally proves this is the Sidecar Rust spawned.
        headers: { ...managementRequestHeaders(), [CREDENTIAL_CAPABILITY_HEADER]: capability },
        body: JSON.stringify(body),
      }, { timeoutMs: VAULT_TIMEOUT_MS });
    } catch (error) {
      throw new VaultUnavailableError(`credential vault unreachable: ${error instanceof Error ? error.message : String(error)}`);
    }
    const json = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok || json.ok !== true) {
      throw new VaultUnavailableError(`credential vault ${op} failed: ${String(json.code ?? response.status)}`);
    }
    return json;
  }

  async get(key: string): Promise<SecretDocument | null> {
    const json = await this.call('get', { key });
    return isSecretDocument(json.secrets) ? json.secrets : null;
  }

  async put(key: string, secrets: SecretDocument): Promise<void> {
    await this.call('put', { key, secrets });
  }

  async delete(key: string): Promise<void> {
    await this.call('delete', { key });
  }
}

/** Development / test fallback: a separate 0600 file, never the state file. */
export class FileSecretVault implements SecretVault {
  readonly kind = 'file' as const;
  constructor(private readonly path: string) {}

  private read(): Record<string, SecretDocument> {
    if (!existsSync(this.path)) return {};
    try {
      return JSON.parse(readFileSync(this.path, 'utf8')) as Record<string, SecretDocument>;
    } catch {
      return {};
    }
  }

  private write(entries: Record<string, SecretDocument>): void {
    const dir = join(this.path, '..');
    ensureDirSync(dir);
    const tmp = `${this.path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(entries), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, this.path);
  }

  async get(key: string): Promise<SecretDocument | null> {
    return this.read()[key] ?? null;
  }

  async put(key: string, secrets: SecretDocument): Promise<void> {
    const entries = this.read();
    if (Object.keys(secrets).length === 0) delete entries[key];
    else entries[key] = secrets;
    this.write(entries);
  }

  async delete(key: string): Promise<void> {
    const entries = this.read();
    if (!(key in entries)) return;
    delete entries[key];
    this.write(entries);
  }
}

function isSecretDocument(value: unknown): value is SecretDocument {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.values(value).every(v => typeof v === 'string');
}

let override: SecretVault | null = null;

export function getSecretVault(configDir: string): SecretVault {
  if (override) return override;
  const port = process.env.AGENTEAM_MANAGEMENT_PORT;
  if (port) return new RustSecretVault(port);
  return new FileSecretVault(join(configDir, 'mcp_oauth_secrets.json'));
}

export function setSecretVaultForTests(vault: SecretVault | null): void {
  override = vault;
}

export function resetCredentialCapabilityForTests(value: string | null = null): void {
  capability = value;
}
