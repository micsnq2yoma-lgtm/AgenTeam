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

  it('formats tokens quoting whitespace and bracket/punctuation paths while preserving plain paths and line ranges', () => {
    expect(formatFileReferenceToken('agenteam_files/report.pdf')).toBe('@agenteam_files/report.pdf');
    expect(formatFileReferenceToken('agenteam_files/my report.pdf')).toBe('@"agenteam_files/my report.pdf"');
    expect(formatFileReferenceToken('@src/my file.ts#L10-L20')).toBe('@"src/my file.ts"#L10-L20');
    expect(formatFileReferenceToken('agenteam_files/课题四结项科技报告大纲（新分工稿）.docx')).toBe(
      '@"agenteam_files/课题四结项科技报告大纲（新分工稿）.docx"',
    );
    expect(formatFileReferenceToken('agenteam_files/report(v2).pdf')).toBe('@"agenteam_files/report(v2).pdf"');
    expect(formatFileReferenceToken('agenteam_files/spec[final].md')).toBe('@"agenteam_files/spec[final].md"');
    expect(formatFileReferenceToken('agenteam_files/结论！补充：1.md')).toBe('@"agenteam_files/结论！补充：1.md"');
  });

  it('parses unquoted and quoted filenames containing Chinese/ASCII parentheses and brackets as a single file mention', () => {
    const unquotedCn = '查看最新的 @agenteam_files/课题四结项科技报告大纲（新分工稿）.docx';
    const m1 = parseInputFileMentions(unquotedCn);
    expect(m1).toHaveLength(1);
    expect(m1[0]).toMatchObject({
      raw: '@agenteam_files/课题四结项科技报告大纲（新分工稿）.docx',
      path: 'agenteam_files/课题四结项科技报告大纲（新分工稿）.docx',
      kind: 'file',
      label: '课题四结项科技报告大纲（新分工稿）.docx',
    });

    const mixed = '检查 @report(v2).pdf 和 @spec[final].md 以及 @"agenteam_files/课题四 （新分工稿）.docx"';
    const m2 = parseInputFileMentions(mixed);
    expect(m2.map(m => ({ raw: m.raw, kind: m.kind, label: m.label }))).toEqual([
      { raw: '@report(v2).pdf', kind: 'file', label: 'report(v2).pdf' },
      { raw: '@spec[final].md', kind: 'file', label: 'spec[final].md' },
      { raw: '@"agenteam_files/课题四 （新分工稿）.docx"', kind: 'file', label: '课题四 （新分工稿）.docx' },
    ]);
  });

  it('keeps trailing sentence punctuation and outer wrapping parentheses outside the mention', () => {
    expect(parseInputFileMentions('请看 @foo.md。').map(m => m.raw)).toEqual(['@foo.md']);
    expect(parseInputFileMentions('对比 @a.md，@b.md').map(m => m.raw)).toEqual(['@a.md', '@b.md']);
    expect(parseInputFileMentions('(见 @foo.md)').map(m => m.raw)).toEqual(['@foo.md']);
    expect(
      parseInputFileMentions('（见 @agenteam_files/课题四（新分工稿）.docx）').map(m => ({ raw: m.raw, kind: m.kind })),
    ).toEqual([
      { raw: '@agenteam_files/课题四（新分工稿）.docx', kind: 'file' },
    ]);
  });

  it('stops unquoted scanning immediately at unmatched outer closing brackets even when followed by prose', () => {
    const cases: Array<[string, Array<{ raw: string; kind: 'file' | 'folder' }>]> = [
      ['（见 @foo.md）请查看', [{ raw: '@foo.md', kind: 'file' }]],
      ['(见 @foo.md)后续', [{ raw: '@foo.md', kind: 'file' }]],
      ['@foo.md)后续', [{ raw: '@foo.md', kind: 'file' }]],
      ['【见 @foo.md】请查看', [{ raw: '@foo.md', kind: 'file' }]],
      ['「见 @foo.md」请查看', [{ raw: '@foo.md', kind: 'file' }]],
      [
        '（@a.md）和（@b.md）',
        [
          { raw: '@a.md', kind: 'file' },
          { raw: '@b.md', kind: 'file' },
        ],
      ],
      [
        '（见 @foo.md）和（见 @bar.md）',
        [
          { raw: '@foo.md', kind: 'file' },
          { raw: '@bar.md', kind: 'file' },
        ],
      ],
      [
        '（见 @agenteam_files/课题四（新分工稿）.docx）请查看',
        [{ raw: '@agenteam_files/课题四（新分工稿）.docx', kind: 'file' }],
      ],
      ['(见 @foo(1).md)', [{ raw: '@foo(1).md', kind: 'file' }]],
      ['@report(v2).pdf', [{ raw: '@report(v2).pdf', kind: 'file' }]],
    ];

    for (const [input, expected] of cases) {
      expect(
        parseInputFileMentions(input).map(m => ({ raw: m.raw, kind: m.kind })),
        input,
      ).toEqual(expected);
    }
  });

  it('removes a single mention span cleanly without disturbing other mentions or prose', () => {
    const text = '检查 @agenteam_files/a.pdf @"C:\\My Docs\\folder" 说明';
    const mentions = parseInputFileMentions(text);
    const removed = removeFileMentionSpan(text, mentions[0]);
    expect(removed.nextValue).toBe('检查 @"C:\\My Docs\\folder" 说明');
    expect(removed.nextCaret).toBe(3);
  });
});
