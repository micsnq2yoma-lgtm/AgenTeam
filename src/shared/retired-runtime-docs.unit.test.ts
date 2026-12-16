import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

// Narrow exceptions for existing read-only history and rejected legacy overrides.
const retirementNotes = [
  /^- (?:The )?DeepSeek Harness Runtime[：:] ?(?:已下线|retired)/,
  /^\| (?:已下线的 Integrated DSH|Integrated DSH（已下线）)/,
  /^### [\d.]+ (?:Integrated DSH（已下线）|已下线的 DSH 会话)/,
  /^DSH 已于 .* 下线/,
  /^DSH 会话的冻结绑定.*retired-runtime/,
  /^- 旧 Task 的.*载入时清除/,
  /^\| runtime 为已下线的 .*拒绝/,
]

it('keeps retired runtimes out of current runtime guidance', () => {
  const files = ['README.md', 'README.en.md', 'DEVELOPMENT.md', 'CLAUDE.md', 'specs/ARCHITECTURE.md']
  for (const root of [
    'bundled-skills/agenteam-docs', 'bundled-skills/agenteam-cli', 'bundled-skills/tool-creator',
    'bundled-agents/agenteam_helper/.claude/skills/support', 'specs/design', 'specs/guides', 'specs/tech_docs',
  ]) {
    for (const name of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      if (name.endsWith('.md')) files.push(join(root, name))
    }
  }
  const violations: string[] = []
  for (const file of files) {
    const doc = readFileSync(file, 'utf8')
    if (doc.startsWith('# Integrated DSH 下线记录')) continue
    doc.split(/\r?\n/).forEach((line, i) => {
      if (!/deepseek\s+harness|\bdsh\b|DshAttachmentRegistry/i.test(line)) return
      if (retirementNotes.some(pattern => pattern.test(line))) return
      violations.push(`${file}:${i + 1}`)
    })
  }
  expect(violations).toEqual([])
})
