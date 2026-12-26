import { describe, expect, it } from 'vitest';

import { isUserFacingTurnArtifact, visibleTurnArtifacts } from './turnArtifactFilter';

const hidden = [
  'prompt1.txt', 'prompt2.md', 'dispatch2.txt', 'brief1.md', 'receipt1.txt', 'handoff1.md',
  'prompt_1.txt', 'resume_1.md', 'brief2_extra.md', 'dispatch3-final.txt', 'impl_prompt.md',
  'Template.HTML', 'page.TEMPLATE.html', 'foo.tpl.HTML',
  'dispatch.txt', 'docs/DISPATCH.TXT', 'prompt.txt', 'prompt-foo.txt', 'Resume-Abc.TXT',
  'brief.txt', 'notes.tmp', 'x.BAK', 'out.log', 'deps.lock', '.receipt-x.md', '.review-y.md',
  '/tmp/x.txt', '/Temp/out.pdf', 'tmp/a.md', 'C:\\Users\\me\\AppData\\Local\\Temp\\out.html',
  '/workspace/.claude/settings.json', '/workspace/.agenteam/inbox-refs/foo.md',
  '.env.local', '.gitignore', 'src/.git/config', './.private/photo.png',
  'memory/2026-12-26.md', 'memory/topics/x.md', 'workspace/foo/memory/molts/a.md',
  'CLAUDE.md', 'workspace/x/AGENTS.md', '01-IDENTITY.md', '02-SOUL.md', '03-USER.md',
  '04-MEMORY.md', 'brief.md', 'workspace/impl-brief.md', 'brief-v2-track-a.md',
  'prompt-v2.txt', 'impl-prompt.txt', 'impl-prompt.md', 'dispatch.md', '26-pr-dispatch.md',
  'receipt-pr-612-ready.md', 'x-receipt.txt', 'handoff-x.md', 'x-handoff.md', 'resume-1.md',
  'blocked-and-queued.md', 'profile-task.md', 'profile-report.md', 'goal-objective.txt',
  'task.md', 'scratch/a.ts', 'inbox-refs/a.md', 'src/__pycache__/a.pyc', 'node_modules/x/index.js',
  'src/build.mjs', 'src/check.mjs', 'verify.mjs', 'screenshot.mjs', 'BUILD.js', 'src/check.js',
  'dir/MEMORY/a.md', 'docs/TASK.MD', 'work/PR-HANDOFF.TXT',
];

const kept = [
  'prompting.md', 'prompting-guide.md', 'src/build.ts', 'report.docx', 'preview.html',
  'templates/preview.html', 'mytemplate.html', 'template.htm',
  'summary.md', 'report.html', 'slides.pptx', 'App.tsx', 'data.csv', 'notes.txt',
  'photo.png', 'movie.mp4', 'data.custom', 'LICENSE', 'mydispatch.txt', 'prompt.txt/a.ts',
  '/workspace/Templates/a.html', 'C:\\Tempest\\a.htm', '../docs/./report.pdf',
  '/workspace/.cache/../report.docx', 'tmp/../report.xlsx', 'src/tmp.ts',
  'workspace/1226-hover-and-launcher-preview/index.html', 'demo.html', 'design-contract.md',
  'advisory-iss047-context.md', 'README.md', 'CHANGELOG.md', 'full-report.md', 'qa.md', 'plan.md',
  'src/renderer/App.tsx', 'src-tauri/src/updater.rs', 'package.json', 'docs/guide.md', 'logo.svg',
  'memory-guide/a.md', 'scratch/../report.md', 'resume.md', 'task-list.md', 'briefing.md',
  'foo-brief-bar.md', 'myreceipt.txt', 'verify.js', 'dispatch.json',
];

describe('isUserFacingTurnArtifact', () => {
  it.each(hidden)('hides %s', (path) => {
    expect(isUserFacingTurnArtifact(path)).toBe(false);
  });

  it.each(kept)('keeps %s', (path) => {
    expect(isUserFacingTurnArtifact(path)).toBe(true);
  });
});

it('keeps only live deliverables in input order across a mixed turn', () => {
  const files = [...hidden, ...kept, 'deleted.md'].map((displayPath) => ({
    displayPath,
    identityPath: 'workspace:' + displayPath,
    actionTarget: { scope: 'workspace', path: displayPath },
    status: displayPath === 'deleted.md' ? 'deleted' : 'added',
    added: 1,
    removed: 0,
    statsReliable: true,
  } as const));
  expect(visibleTurnArtifacts(files).map((file) => file.displayPath)).toEqual(kept);
});
