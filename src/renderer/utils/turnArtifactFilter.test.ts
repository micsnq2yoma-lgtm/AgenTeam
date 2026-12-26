import { describe, expect, it } from 'vitest';

import { isUserFacingTurnArtifact } from './turnArtifactFilter';

describe('isUserFacingTurnArtifact', () => {
  it.each([
    'Template.HTML', 'page.TEMPLATE.html', 'foo.tpl.HTML',
    'dispatch.txt', 'docs/DISPATCH.TXT', 'prompt.txt', 'prompt-foo.txt', 'Resume-Abc.TXT',
    'brief.txt', 'notes.tmp', 'x.BAK', 'out.log', 'deps.lock', '.receipt-x.md', '.review-y.md',
    '/tmp/x.txt', '/Temp/out.pdf', 'tmp/a.md', 'C:\\Users\\me\\AppData\\Local\\Temp\\out.html',
    '/workspace/.claude/settings.json', '/workspace/.agenteam/inbox-refs/foo.md',
    '.env.local', '.gitignore', 'src/.git/config', './.private/photo.png',
  ])('hides %s', (path) => {
    expect(isUserFacingTurnArtifact(path)).toBe(false);
  });

  it.each([
    'templates/preview.html', 'mytemplate.html', 'template.htm', 'src/build.mjs',
    'summary.md', 'report.html', 'slides.pptx', 'App.tsx', 'data.csv', 'notes.txt',
    'photo.png', 'movie.mp4', 'data.custom', 'LICENSE', 'mydispatch.txt', 'prompt.txt/a.ts',
    '/workspace/Templates/a.html', 'C:\\Tempest\\a.htm', '../docs/./report.pdf',
    '/workspace/.cache/../report.docx', 'tmp/../report.xlsx', 'src/tmp.ts',
  ])('keeps %s', (path) => {
    expect(isUserFacingTurnArtifact(path)).toBe(true);
  });
});
