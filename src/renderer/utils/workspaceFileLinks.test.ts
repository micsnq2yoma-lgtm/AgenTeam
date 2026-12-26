import { describe, expect, it } from 'vitest';

import {
  resolveActionPath,
  resolveAgainstWorkspace,
  resolveFileActionTarget,
  resolveFileLinkTarget,
  filePathDirname,
  resolveDocumentFileLink,
  resolveWorkspaceFileLinkTarget,
  toWorkspaceRelativePath,
} from './workspaceFileLinks';

const WORKSPACE = '/Users/zhihu/Documents/project/AgenTeam';

describe('toWorkspaceRelativePath — total on missing input (restore-old-session crash)', () => {
  // A file-tool chip can pass an undefined `file_path` (partial/streaming or a
  // restored old block). This util must return null, never throw — an uncaught
  // throw here reaches the root error boundary and kills the whole app.
  it('returns null for nullish / empty / whitespace paths', () => {
    expect(toWorkspaceRelativePath(undefined, WORKSPACE)).toBeNull();
    expect(toWorkspaceRelativePath(null, WORKSPACE)).toBeNull();
    expect(toWorkspaceRelativePath('', WORKSPACE)).toBeNull();
    expect(toWorkspaceRelativePath('   ', WORKSPACE)).toBeNull();
  });
});

describe('resolveWorkspaceFileLinkTarget', () => {
  it('turns workspace absolute links into workspace-relative paths', () => {
    expect(resolveWorkspaceFileLinkTarget(
      `${WORKSPACE}/src/renderer/components/Message.tsx`,
      WORKSPACE,
    )).toEqual({
      path: 'src/renderer/components/Message.tsx',
    });
  });

  it('extracts line suffixes from absolute path links', () => {
    expect(resolveWorkspaceFileLinkTarget(
      `${WORKSPACE}/src/renderer/components/Message.tsx:42`,
      WORKSPACE,
    )).toEqual({
      path: 'src/renderer/components/Message.tsx',
      initialLineNumber: 42,
    });
  });

  it('extracts #L line anchors', () => {
    expect(resolveWorkspaceFileLinkTarget(
      `${WORKSPACE}/src/renderer/components/Message.tsx#L12-L18`,
      WORKSPACE,
    )).toEqual({
      path: 'src/renderer/components/Message.tsx',
      initialLineNumber: 12,
    });
  });

  it('supports file URLs and percent-encoded spaces', () => {
    expect(resolveWorkspaceFileLinkTarget(
      'file:///Users/zhihu/Documents/project/AgenTeam/docs/My%20Note.md:7',
      WORKSPACE,
    )).toEqual({
      path: 'docs/My Note.md',
      initialLineNumber: 7,
    });
  });

  it('passes plausible workspace-relative links through', () => {
    expect(resolveWorkspaceFileLinkTarget('./src/renderer/App.tsx', WORKSPACE)).toEqual({
      path: 'src/renderer/App.tsx',
    });
    expect(resolveWorkspaceFileLinkTarget('package.json', WORKSPACE)).toEqual({
      path: 'package.json',
    });
  });

  it('rejects links outside the workspace and non-file schemes', () => {
    expect(resolveWorkspaceFileLinkTarget('/Users/zhihu/Other/file.ts', WORKSPACE)).toBeNull();
    expect(resolveWorkspaceFileLinkTarget('https://example.com/file.ts', WORKSPACE)).toBeNull();
    expect(resolveWorkspaceFileLinkTarget('mailto:a@example.com', WORKSPACE)).toBeNull();
  });

  it('rejects relative traversal that escapes workspace root', () => {
    expect(resolveWorkspaceFileLinkTarget('../outside.ts', WORKSPACE)).toBeNull();
  });
});

describe('resolveFileLinkTarget', () => {
  it.each([
    ['note%3A12.md', 'note:12.md'],
    ['%23note.md', '#note.md'],
    ['%2520.md', '%20.md'],
  ])('keeps encoded bare filename %s distinct from link syntax', (href, path) => {
    expect(resolveFileLinkTarget(href, WORKSPACE)).toEqual({ scope: 'workspace', path });
    expect(resolveFileLinkTarget('#note.md', WORKSPACE)).toBeNull();
    expect(resolveFileLinkTarget('javascript:note.md', WORKSPACE)).toBeNull();
  });

  it('recognizes native Windows relative directories using the workspace separators', () => {
    expect(resolveFileLinkTarget('src%5Cdocs', 'C:\\work'))
      .toEqual({ scope: 'workspace', path: 'src/docs' });
    expect(toWorkspaceRelativePath('src\\docs', 'C:\\work')).toBe('src/docs');
  });

  it.each([
    ['%2520.png', '%20.png'],
    ['report%3A12', 'report:12'],
    ['report%23L12', 'report#L12'],
    ['a%5Cb%3F%23.png', 'a\\b?#.png'],
  ])('decodes %s once without reinterpreting the resulting filename', (encoded, filename) => {
    expect(resolveFileLinkTarget(`file://${WORKSPACE}/${encoded}`, WORKSPACE))
      .toEqual({ scope: 'workspace', path: filename });
    expect(resolveFileLinkTarget(`${WORKSPACE}/${encoded}`, WORKSPACE))
      .toEqual({ scope: 'workspace', path: filename });
    expect(resolveFileLinkTarget(`file://${WORKSPACE}/${encoded}`, null))
      .toEqual({ scope: 'local', path: `${WORKSPACE}/${filename}` });
    expect(resolveFileActionTarget(`${WORKSPACE}/${filename}`, WORKSPACE))
      .toEqual({ scope: 'workspace', path: filename });
  });
  it('keeps workspace links on the workspace action path', () => {
    expect(resolveFileLinkTarget(`${WORKSPACE}/src/App.tsx#L9`, WORKSPACE)).toEqual({
      scope: 'workspace',
      path: 'src/App.tsx',
      initialLineNumber: 9,
    });
  });

  it('returns absolute local links outside the workspace as local targets', () => {
    expect(resolveFileLinkTarget('/Users/zhihu/Other/file.ts:12', WORKSPACE)).toEqual({
      scope: 'local',
      path: '/Users/zhihu/Other/file.ts',
      initialLineNumber: 12,
    });
  });

  it('supports file URLs outside the workspace', () => {
    expect(resolveFileLinkTarget('file:///Users/zhihu/Other/My%20Note.md#L3', WORKSPACE)).toEqual({
      scope: 'local',
      path: '/Users/zhihu/Other/My Note.md',
      initialLineNumber: 3,
    });
  });

  it('rejects non-file schemes', () => {
    expect(resolveFileLinkTarget('https://example.com/file.ts', WORKSPACE)).toBeNull();
    expect(resolveFileLinkTarget('mailto:a@example.com', WORKSPACE)).toBeNull();
  });
});

describe('document reference base', () => {
  it.each([
    ['/Users/demo/docs/report.md', '/Users/demo/docs'],
    ['/report.md', '/'],
    ['docs/report.md', 'docs'],
    ['report.md', ''],
    ['C:\\Users\\demo\\report.md', 'C:\\Users\\demo'],
    ['C:\\report.md', 'C:\\'],
    ['\\\\server\\share\\docs\\report.md', '\\\\server\\share\\docs'],
    ['/Users/demo/a\\b.md', '/Users/demo'],
  ])('extracts the native directory of %s', (path, directory) => {
    expect(filePathDirname(path)).toBe(directory);
  });

  it('preserves native base characters while interpreting link syntax once', () => {
    const href = resolveDocumentFileLink('next%23note.md#L2', '/Users/demo/%20 #notes');
    expect(resolveFileLinkTarget(href, null)).toEqual({
      scope: 'local', path: '/Users/demo/%20 #notes/next#note.md', initialLineNumber: 2,
    });
    expect(resolveFileLinkTarget(resolveDocumentFileLink('next.md', 'C:\\docs'), null))
      .toEqual({ scope: 'local', path: 'C:/docs/next.md' });
  });

  it.each(['#section', '/Users/demo/file.md', 'https://example.com/a', '//cdn.example.com/a', 'file:///Users/demo/file.md', 'C:/docs/file.md'])('does not rebase %s', href => {
    expect(resolveDocumentFileLink(href, '/Users/demo/docs')).toBe(href);
  });
});

describe('resolveAgainstWorkspace', () => {
  it('joins a workspace-relative path to an absolute path', () => {
    expect(resolveAgainstWorkspace('agenteam_files/generated_audio/tts_x.mp3', WORKSPACE))
      .toBe('/Users/zhihu/Documents/project/AgenTeam/agenteam_files/generated_audio/tts_x.mp3');
  });

  it('normalizes ./ and collapses redundant segments', () => {
    expect(resolveAgainstWorkspace('./a/b.mp3', WORKSPACE)).toBe(`${WORKSPACE}/a/b.mp3`);
    expect(resolveAgainstWorkspace('a/./b/../c.mp3', WORKSPACE)).toBe(`${WORKSPACE}/a/c.mp3`);
  });

  it('passes an already-absolute path through unchanged (posix)', () => {
    expect(resolveAgainstWorkspace('/Users/me/.agenteam/generated/x.mp3', WORKSPACE))
      .toBe('/Users/me/.agenteam/generated/x.mp3');
  });

  it('passes an already-absolute Windows path through unchanged', () => {
    expect(resolveAgainstWorkspace('C:\\Users\\me\\x.mp3', 'C:\\ws')).toBe('C:\\Users\\me\\x.mp3');
  });

  it('joins under a Windows workspace (forward-slashed; PathBuf normalizes)', () => {
    expect(resolveAgainstWorkspace('audio/x.mp3', 'C:\\Users\\me\\ws'))
      .toBe('C:/Users/me/ws/audio/x.mp3');
  });

  it('returns null for a relative path with no workspace', () => {
    expect(resolveAgainstWorkspace('audio/x.mp3', null)).toBeNull();
    expect(resolveAgainstWorkspace('audio/x.mp3', '')).toBeNull();
  });

  it('returns null when the relative path escapes the workspace root', () => {
    expect(resolveAgainstWorkspace('../../etc/passwd', WORKSPACE)).toBeNull();
  });

  it('returns null for empty input', () => {
    expect(resolveAgainstWorkspace('', WORKSPACE)).toBeNull();
  });
});

describe('resolveActionPath', () => {
  it('normalizes an in-workspace absolute path to workspace-relative', () => {
    expect(resolveActionPath(`${WORKSPACE}/CLAUDE.md`, WORKSPACE)).toBe('CLAUDE.md');
    expect(resolveActionPath(`${WORKSPACE}/.claude/rules/04-MEMORY.md`, WORKSPACE))
      .toBe('.claude/rules/04-MEMORY.md');
  });

  it('passes a workspace-relative path through (normalized)', () => {
    expect(resolveActionPath('memory/2026-02-06.md', WORKSPACE)).toBe('memory/2026-02-06.md');
    expect(resolveActionPath('./src/App.tsx', WORKSPACE)).toBe('src/App.tsx');
  });

  it('leaves an absolute path OUTSIDE the workspace unchanged (backend will reject)', () => {
    expect(resolveActionPath('/etc/passwd', WORKSPACE)).toBe('/etc/passwd');
    expect(resolveActionPath('/Users/zhihu/Other/file.ts', WORKSPACE)).toBe('/Users/zhihu/Other/file.ts');
  });

  it('passes the raw path through when no workspace is known', () => {
    expect(resolveActionPath('memory/2026-02-06.md', null)).toBe('memory/2026-02-06.md');
    expect(resolveActionPath(`${WORKSPACE}/CLAUDE.md`, undefined)).toBe(`${WORKSPACE}/CLAUDE.md`);
  });

  it('passes a non-file-reference token through unchanged', () => {
    // toWorkspaceRelativePath can\'t classify it → fall back to the raw input.
    expect(resolveActionPath('foo', WORKSPACE)).toBe('foo');
  });
});

describe('resolveFileActionTarget', () => {
  it('normalizes an in-workspace absolute path to a workspace target', () => {
    expect(resolveFileActionTarget(`${WORKSPACE}/CLAUDE.md`, WORKSPACE)).toEqual({
      scope: 'workspace',
      path: 'CLAUDE.md',
    });
  });

  it('keeps an outside absolute path as a local target', () => {
    expect(resolveFileActionTarget('/Users/zhihu/Other/file.ts', WORKSPACE)).toEqual({
      scope: 'local',
      path: '/Users/zhihu/Other/file.ts',
    });
  });

  it('returns null for relative paths when no workspace is known', () => {
    expect(resolveFileActionTarget('src/App.tsx', null)).toBeNull();
  });

  it('supports file URLs, encoded spaces and line suffixes through the shared resolver', () => {
    expect(resolveFileActionTarget(
      'file:///Users/zhihu/Documents/project/AgenTeam/docs/My%20Note.md:7',
      WORKSPACE,
    )).toEqual({
      scope: 'workspace',
      path: 'docs/My Note.md',
      initialLineNumber: 7,
    });
    expect(resolveFileActionTarget(
      'file:///Users/zhihu/Documents/project/AgenTeam/docs/Issue%231.md',
      WORKSPACE,
    )).toEqual({
      scope: 'workspace',
      path: 'docs/Issue#1.md',
    });
  });

  it('preserves structured native filenames unless inline line parsing is requested', () => {
    expect(resolveFileActionTarget('/tmp/report:12', WORKSPACE)).toEqual({
      scope: 'local',
      path: '/tmp/report:12',
    });
    expect(resolveFileActionTarget('/tmp/report#L12', WORKSPACE)).toEqual({
      scope: 'local',
      path: '/tmp/report#L12',
    });
    expect(resolveFileActionTarget('/tmp/report:12', WORKSPACE, { parseLineReference: true })).toEqual({
      scope: 'local',
      path: '/tmp/report',
      initialLineNumber: 12,
    });
  });

  it('recognizes Windows UNC paths as local targets', () => {
    expect(resolveFileActionTarget('\\\\server\\share\\docs\\Guide.md', 'C:\\work')).toEqual({
      scope: 'local',
      path: '\\\\server\\share\\docs\\Guide.md',
    });
    expect(resolveFileActionTarget('file://server/share/docs/Guide.md', 'C:\\work')).toEqual({
      scope: 'local',
      path: '\\\\server\\share\\docs\\Guide.md',
    });
  });

  it('normalizes Windows drive paths and drive file URLs across separator forms', () => {
    const windowsWorkspace = 'C:\\Users\\me\\work';
    expect(resolveFileActionTarget('C:\\Users\\me\\work\\docs\\Guide.md', windowsWorkspace)).toEqual({
      scope: 'workspace',
      path: 'docs/Guide.md',
    });
    expect(resolveFileActionTarget('C:/Users/me/work/docs/Guide.md', windowsWorkspace)).toEqual({
      scope: 'workspace',
      path: 'docs/Guide.md',
    });
    expect(resolveFileActionTarget('file:///C:/Users/me/work/docs/Guide.md', windowsWorkspace)).toEqual({
      scope: 'workspace',
      path: 'docs/Guide.md',
    });
    expect(resolveFileActionTarget('\\\\?\\C:\\Users\\me\\docs\\Guide.md', windowsWorkspace)).toEqual({
      scope: 'local',
      path: '\\\\?\\C:\\Users\\me\\docs\\Guide.md',
    });
  });

  it('keeps an encoded Windows Task candidate link outside the workspace', () => {
    expect(resolveFileActionTarget(
      'file:///C:/Users/me/.agenteam/task-discussions/discussion%201/candidates/review/task.md',
      'C:\\Users\\me\\work',
    )).toEqual({
      scope: 'local',
      path: 'C:\\Users\\me\\.agenteam\\task-discussions\\discussion 1\\candidates\\review\\task.md',
    });
  });
});


describe('file reference syntax preserves native identity', () => {
  it.each(['src/App.tsx:42:7', 'file:///workspace/src/App.tsx:42:7'])('parses line before column in %s', reference => {
    expect(resolveFileLinkTarget(reference, '/workspace')).toEqual({scope:'workspace', path:'src/App.tsx', initialLineNumber:42});
  });
  it.each(['Makefile', 'x', 'src/app/[id]/page.tsx', 'docs/plan (final).md', 'docs/rate%20.md', 'docs/note#chapter.md'])('preserves native %s', reference => {
    expect(resolveFileActionTarget(reference, '/workspace', {parseLineReference:true})).toEqual({scope:'workspace', path:reference});
  });
  it('separates a document fragment from the filename', () => {
    expect(resolveFileLinkTarget('docs/note.md#overview', '/workspace')).toEqual({scope:'workspace', path:'docs/note.md'});
  });
  it('routes home and sibling references through the local file owner', () => {
    expect(resolveFileLinkTarget('~/notes.md', '/workspace')).toEqual({scope:'local', path:'~/notes.md'});
    expect(resolveFileLinkTarget('../notes.md', '/workspace')).toEqual({scope:'local', path:'/workspace/../notes.md'});
  });
  it('handles filesystem root workspaces without doubling the separator', () => {
    expect(resolveFileLinkTarget('D:/a.md', 'D:/')).toEqual({scope:'workspace', path:'a.md'});
    expect(resolveFileLinkTarget('/a.md', '/')).toEqual({scope:'workspace', path:'a.md'});
  });
});


describe('document paths crossing the workspace', () => {
  it('retains rebased parent traversal as a local read target', () => {
    expect(resolveFileLinkTarget('docs/../../outside.md', '/work/project')).toEqual({ scope: 'local', path: '/work/project/docs/../../outside.md' });
  });
  it('accepts native Windows parent references', () => {
    expect(resolveFileLinkTarget('docs\\..\\..\\outside.md', 'C:\\work', 'native')).toEqual({ scope: 'local', path: 'C:/work/docs\\..\\..\\outside.md' });
  });
});

describe('Windows drive paths with a leading slash (Antigravity ACP on Windows)', () => {
  const WINDOWS_WORKSPACE = 'C:\\Users\\me\\work';

  it('resolves an in-workspace "/C:/..." path to a workspace target', () => {
    expect(resolveFileActionTarget('/C:/Users/me/work/docs/Guide.md', WINDOWS_WORKSPACE)).toEqual({
      scope: 'workspace',
      path: 'docs/Guide.md',
    });
    expect(resolveFileActionTarget('/C:/Users/me/work/docs/Guide.md', 'C:/Users/me/work')).toEqual({
      scope: 'workspace',
      path: 'docs/Guide.md',
    });
    expect(resolveFileActionTarget('/C:/Users/me/work/src/a.ts', 'c:/Users/me/Work')).toEqual({
      scope: 'workspace',
      path: 'src/a.ts',
    });
  });

  it('resolves an out-of-workspace "/D:/..." path to a local target without the leading slash', () => {
    expect(resolveFileActionTarget('/D:/other/a.txt', WINDOWS_WORKSPACE)).toEqual({
      scope: 'local',
      path: 'D:/other/a.txt',
    });
  });

  it('normalizes "/C:/..." through the other workspace path helpers', () => {
    expect(resolveAgainstWorkspace('/C:/Users/me/work/audio/x.mp3', WINDOWS_WORKSPACE))
      .toBe('C:/Users/me/work/audio/x.mp3');
    expect(toWorkspaceRelativePath('/C:/Users/me/work/a.txt', WINDOWS_WORKSPACE)).toBe('a.txt');
    expect(resolveActionPath('/C:/Users/me/work/a.txt', WINDOWS_WORKSPACE)).toBe('a.txt');
    expect(resolveActionPath('/D:/other/a.txt', WINDOWS_WORKSPACE)).toBe('D:/other/a.txt');
    expect(resolveFileLinkTarget('/C:/Users/me/work/src/a.ts#L3', WINDOWS_WORKSPACE)).toEqual({
      scope: 'workspace',
      path: 'src/a.ts',
      initialLineNumber: 3,
    });
    expect(resolveFileLinkTarget('/D:/other/note.md', WINDOWS_WORKSPACE)).toEqual({
      scope: 'local',
      path: 'D:/other/note.md',
    });
  });

  it('handles drive-root workspaces', () => {
    expect(resolveFileActionTarget('/C:/a.md', 'C:/')).toEqual({ scope: 'workspace', path: 'a.md' });
    expect(resolveFileActionTarget('/D:/other/a.md', 'C:/')).toEqual({ scope: 'local', path: 'D:/other/a.md' });
  });

  it('leaves POSIX absolute paths untouched', () => {
    expect(resolveFileActionTarget('/Users/zhihu/Other/file.ts', WORKSPACE)).toEqual({
      scope: 'local',
      path: '/Users/zhihu/Other/file.ts',
    });
    expect(resolveAgainstWorkspace('/Users/zhihu/Other/x.mp3', WORKSPACE))
      .toBe('/Users/zhihu/Other/x.mp3');
    expect(resolveFileActionTarget(`${WORKSPACE}/CLAUDE.md`, WORKSPACE)).toEqual({
      scope: 'workspace',
      path: 'CLAUDE.md',
    });
    expect(resolveActionPath('/etc/passwd', WORKSPACE)).toBe('/etc/passwd');
  });
});
