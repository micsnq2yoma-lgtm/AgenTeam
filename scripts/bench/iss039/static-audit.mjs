/**
 * ISS-039 Stage 1 — Read-only Static Payload & Architecture Audit on current repo.
 * Zero production file mutations, zero network, zero writes to ~/.agenteam.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

function safeRead(path) {
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

function measureDirMarkdownBytes(dir) {
  if (!existsSync(dir)) return { files: 0, totalBytes: 0 };
  let files = 0;
  let totalBytes = 0;
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith('.md')) {
        files += 1;
        totalBytes += statSync(full).size;
      }
    }
  };
  walk(dir);
  return { files, totalBytes };
}

export function runStaticAudit(repoRoot) {
  const sysPromptPath = join(repoRoot, 'src/server/system-prompt.ts');
  const extSessionPath = join(repoRoot, 'src/server/runtimes/external-session.ts');
  const agyPath = join(repoRoot, 'src/server/runtimes/antigravity.ts');
  const titleGenPath = join(repoRoot, 'src/server/title-generator.ts');
  const bundledSkillsDir = join(repoRoot, 'bundled-skills');

  const extSrc = safeRead(extSessionPath);
  const agySrc = safeRead(agyPath);
  const titleSrc = safeRead(titleGenPath);
  const sysSrc = safeRead(sysPromptPath);

  const passesPluginDirs = /pluginDirs\s*:\s*claudePluginDirs/.test(extSrc);
  const passesMcpConfigPath = /\bmcpConfigPath\b/.test(extSrc);

  const backoffMatch = agySrc.match(/DEFAULT_SET_MODEL_RETRY_DELAYS_MS[^=]*=\s*\[([^\]]+)\]/);
  const retryDelaysMs = backoffMatch
    ? backoffMatch[1]
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n))
    : [];
  const totalBackoffMs = retryDelaysMs.reduce((a, b) => a + b, 0);

  const titleSystemPromptMatch = titleSrc.match(/const SYSTEM_PROMPT\s*=\s*`([\s\S]*?)`;/);
  const titlePromptBytes = titleSystemPromptMatch
    ? Buffer.byteLength(titleSystemPromptMatch[1], 'utf8')
    : null;
  const titleDisallowedToolsMatch = titleSrc.match(/const TITLE_GEN_DISALLOWED_TOOLS\s*=\s*\[([\s\S]*?)\];/);
  const titleDisallowedToolCount = titleDisallowedToolsMatch
    ? (titleDisallowedToolsMatch[1].match(/'[^']+'/g) ?? []).length
    : 0;
  const titleReportsAuxChannel = /aux_title_gen/.test(titleSrc);

  const bundledSkillsStats = measureDirMarkdownBytes(bundledSkillsDir);

  return {
    systemPromptSourceBytes: Buffer.byteLength(sysSrc, 'utf8'),
    claudeCode: {
      passesPluginDirs,
      passesMcpConfigPath,
    },
    antigravity: {
      retryDelaysMs,
      totalBackoffMs,
      bundledSkillsMdFiles: bundledSkillsStats.files,
      bundledSkillsMdBytes: bundledSkillsStats.totalBytes,
    },
    titleGenerator: {
      systemPromptBytes: titlePromptBytes,
      disallowedToolCount: titleDisallowedToolCount,
      reportsAuxTitleGen: titleReportsAuxChannel,
      spawnsFreshExternalProcess: /new ClaudeCodeRuntime|new CodexRuntime/.test(titleSrc),
    },
  };
}
