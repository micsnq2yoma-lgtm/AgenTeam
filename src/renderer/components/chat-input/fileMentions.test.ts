import { describe, expect, it } from 'vitest';
import {
  formatFileReferenceToken,
  normalizePathLookupKey,
  parseInputFileMentions,
  removeFileMentionSpan,
  splitTextByFileMentions,
} from './fileMentions';

describe('input file & folder mention parser', () => {
  it('parses single and mixed file/folder mentions alongside plain text', () => {
    const text = '请对比 @agenteam_files/report.pdf 和 @src/components/ 里的 @src/App.tsx#L10-L25 改动';
    const mentions = parseInputFileMentions(text);
    expect(mentions.map(m => ({ raw: m.raw, kind: m.kind, label: m.label, path: m.path, lineRange: m.lineRange }))).toEqual([
      { raw: '@agenteam_files/report.pdf', kind: 'file', label: 'report.pdf', path: 'agenteam_files/report.pdf', lineRange: undefined },
      { raw: '@src/components/', kind: 'folder', label: 'components/', path: 'src/components/', lineRange: undefined },
      { raw: '@src/App.tsx#L10-L25', kind: 'file', label: 'App.tsx#L10-L25', path: 'src/App.tsx', lineRange: '#L10-L25' },
    ]);

    const segments = splitTextByFileMentions(text, mentions);
    expect(segments.map(s => (s.type === 'text' ? s.text : s.mention.raw)).join('')).toBe(text);
  });

  it('handles quoted long paths with spaces and Windows/POSIX absolute folder paths', () => {
    const text = '看看 @"C:\\Users\\jielu\\My Docs\\Q4 report.pdf" 和 @"C:\\Users\\jielu\\My Project\\specs" 以及 @/Users/alice/workspace/AgenTeam';
    const mentions = parseInputFileMentions(text);
    expect(mentions).toHaveLength(3);
    expect(mentions[0]).toMatchObject({
      raw: '@"C:\\Users\\jielu\\My Docs\\Q4 report.pdf"',
      path: 'C:\\Users\\jielu\\My Docs\\Q4 report.pdf',
      kind: 'file',
      label: 'Q4 report.pdf',
    });
    expect(mentions[1]).toMatchObject({
      raw: '@"C:\\Users\\jielu\\My Project\\specs"',
      path: 'C:\\Users\\jielu\\My Project\\specs',
      kind: 'folder',
      label: 'specs/',
    });
    expect(mentions[2]).toMatchObject({
      raw: '@/Users/alice/workspace/AgenTeam',
      path: '/Users/alice/workspace/AgenTeam',
      kind: 'folder',
      label: 'AgenTeam/',
    });
  });

  it('uses explicit knownKinds to disambiguate dot-containing folders selected via folder picker', () => {
    const text = '检查 @C:\\Users\\jielu\\.agenteam\\release-v0.7.10 内容';
    const known = { [normalizePathLookupKey('C:\\Users\\jielu\\.agenteam\\release-v0.7.10')]: 'folder' as const };
    const mentions = parseInputFileMentions(text, known);
    expect(mentions).toHaveLength(1);
    expect(mentions[0].kind).toBe('folder');
    expect(mentions[0].label).toBe('release-v0.7.10/');
  });

  it('does not falsely match emails, plain @mentions, @Session-id, or @agent tokens', () => {
    const text = '联系 alice@example.com 或 @张三 还有 @Session-id:abc-123 和 @agent:worker，别忘看 https://example.com/@foo/bar';
    expect(parseInputFileMentions(text)).toEqual([]);
  });

  it('formats tokens quoting whitespace paths while preserving plain paths and line ranges', () => {
    expect(formatFileReferenceToken('agenteam_files/report.pdf')).toBe('@agenteam_files/report.pdf');
    expect(formatFileReferenceToken('agenteam_files/my report.pdf')).toBe('@"agenteam_files/my report.pdf"');
    expect(formatFileReferenceToken('@src/my file.ts#L10-L20')).toBe('@"src/my file.ts"#L10-L20');
  });

  it('removes a single mention span cleanly without disturbing other mentions or prose', () => {
    const text = '检查 @agenteam_files/a.pdf @"C:\\My Docs\\folder" 说明';
    const mentions = parseInputFileMentions(text);
    const removed = removeFileMentionSpan(text, mentions[0]);
    expect(removed.nextValue).toBe('检查 @"C:\\My Docs\\folder" 说明');
    expect(removed.nextCaret).toBe(3);
  });
});
