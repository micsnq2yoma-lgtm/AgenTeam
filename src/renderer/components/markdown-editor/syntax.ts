import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { Language, LanguageDescription, LanguageSupport, StreamLanguage, type StreamParser } from '@codemirror/language';
import { GFM, MarkdownParser, type BlockContext, type InlineContext, type MarkdownConfig } from '@lezer/markdown';
import { incrementalTables } from './incrementalTables';

function legacy(parser: StreamParser<unknown>) {
  return new LanguageSupport(StreamLanguage.define(parser));
}

/** Curated CodeMirror fenced-code languages (ISS-043 Wave 1A). Replaces the
 *  140+ language `@codemirror/language-data` barrel while keeping common
 *  programming, research, markup, and config languages lazy-loaded. */
const curatedCodeLanguages: LanguageDescription[] = [
  LanguageDescription.of({ name: 'JavaScript', alias: ['ecmascript', 'js', 'node'], extensions: ['js', 'mjs', 'cjs'], load: () => import('@codemirror/lang-javascript').then(m => m.javascript()) }),
  LanguageDescription.of({ name: 'JSX', extensions: ['jsx'], load: () => import('@codemirror/lang-javascript').then(m => m.javascript({ jsx: true })) }),
  LanguageDescription.of({ name: 'TypeScript', alias: ['ts'], extensions: ['ts', 'mts', 'cts'], load: () => import('@codemirror/lang-javascript').then(m => m.javascript({ typescript: true })) }),
  LanguageDescription.of({ name: 'TSX', extensions: ['tsx'], load: () => import('@codemirror/lang-javascript').then(m => m.javascript({ jsx: true, typescript: true })) }),
  LanguageDescription.of({ name: 'JSON', alias: ['json5'], extensions: ['json', 'map'], load: () => import('@codemirror/lang-json').then(m => m.json()) }),
  LanguageDescription.of({ name: 'HTML', alias: ['xhtml'], extensions: ['html', 'htm'], load: () => import('@codemirror/lang-html').then(m => m.html()) }),
  LanguageDescription.of({ name: 'CSS', extensions: ['css'], load: () => import('@codemirror/lang-css').then(m => m.css()) }),
  LanguageDescription.of({ name: 'SCSS', alias: ['sass'], extensions: ['scss', 'sass'], load: () => import('@codemirror/lang-sass').then(m => m.sass()) }),
  LanguageDescription.of({ name: 'Less', extensions: ['less'], load: () => import('@codemirror/lang-less').then(m => m.less()) }),
  LanguageDescription.of({ name: 'XML', alias: ['svg'], extensions: ['xml', 'svg'], load: () => import('@codemirror/lang-xml').then(m => m.xml()) }),
  LanguageDescription.of({ name: 'YAML', alias: ['yml'], extensions: ['yaml', 'yml'], load: () => import('@codemirror/lang-yaml').then(m => m.yaml()) }),
  LanguageDescription.of({ name: 'Markdown', alias: ['md'], extensions: ['md', 'markdown'], load: () => import('@codemirror/lang-markdown').then(m => m.markdown()) }),
  LanguageDescription.of({ name: 'Python', alias: ['py'], extensions: ['py'], load: () => import('@codemirror/lang-python').then(m => m.python()) }),
  LanguageDescription.of({ name: 'Rust', alias: ['rs'], extensions: ['rs'], load: () => import('@codemirror/lang-rust').then(m => m.rust()) }),
  LanguageDescription.of({ name: 'Go', alias: ['golang'], extensions: ['go'], load: () => import('@codemirror/lang-go').then(m => m.go()) }),
  LanguageDescription.of({ name: 'Java', extensions: ['java'], load: () => import('@codemirror/lang-java').then(m => m.java()) }),
  LanguageDescription.of({ name: 'C', extensions: ['c', 'h'], load: () => import('@codemirror/lang-cpp').then(m => m.cpp()) }),
  LanguageDescription.of({ name: 'C++', alias: ['cpp'], extensions: ['cpp', 'cc', 'cxx', 'hpp'], load: () => import('@codemirror/lang-cpp').then(m => m.cpp()) }),
  LanguageDescription.of({ name: 'PHP', extensions: ['php'], load: () => import('@codemirror/lang-php').then(m => m.php()) }),
  LanguageDescription.of({ name: 'SQL', alias: ['mysql', 'pgsql', 'postgres', 'sqlite'], extensions: ['sql'], load: () => import('@codemirror/lang-sql').then(m => m.sql()) }),
  LanguageDescription.of({ name: 'Shell', alias: ['bash', 'sh', 'zsh'], extensions: ['sh', 'bash', 'zsh'], load: () => import('@codemirror/legacy-modes/mode/shell').then(m => legacy(m.shell)) }),
  LanguageDescription.of({ name: 'PowerShell', alias: ['pwsh', 'ps1'], extensions: ['ps1'], load: () => import('@codemirror/legacy-modes/mode/powershell').then(m => legacy(m.powerShell)) }),
  LanguageDescription.of({ name: 'TOML', extensions: ['toml'], load: () => import('@codemirror/legacy-modes/mode/toml').then(m => legacy(m.toml)) }),
  LanguageDescription.of({ name: 'Dockerfile', alias: ['docker'], extensions: ['dockerfile'], load: () => import('@codemirror/legacy-modes/mode/dockerfile').then(m => legacy(m.dockerFile)) }),
  LanguageDescription.of({ name: 'Diff', alias: ['patch'], extensions: ['diff', 'patch'], load: () => import('@codemirror/legacy-modes/mode/diff').then(m => legacy(m.diff)) }),
  LanguageDescription.of({ name: 'R', extensions: ['r', 'R'], load: () => import('@codemirror/legacy-modes/mode/r').then(m => legacy(m.r)) }),
  LanguageDescription.of({ name: 'LaTeX', alias: ['tex', 'stex'], extensions: ['tex', 'ltx'], load: () => import('@codemirror/legacy-modes/mode/stex').then(m => legacy(m.stex)) }),
  LanguageDescription.of({ name: 'Ruby', alias: ['rb'], extensions: ['rb'], load: () => import('@codemirror/legacy-modes/mode/ruby').then(m => legacy(m.ruby)) }),
  LanguageDescription.of({ name: 'Swift', extensions: ['swift'], load: () => import('@codemirror/legacy-modes/mode/swift').then(m => legacy(m.swift)) }),
  LanguageDescription.of({ name: 'Lua', extensions: ['lua'], load: () => import('@codemirror/legacy-modes/mode/lua').then(m => legacy(m.lua)) }),
];

// These nodes keep source coordinates. Rendering continues through the shared
// remark/rehype pipeline; no rendered representation is written into the doc.
// Index delimiter runs once per immutable inline parse. A failed opener must
// not scan the rest of a paragraph again for every following dollar sign.
const mathClosers = new WeakMap<InlineContext, Map<number, number>>();
function mathEnd(cx: InlineContext, pos: number): number | undefined {
  let indexed = mathClosers.get(cx);
  if (!indexed) {
    indexed = new Map();
    const runs = [...cx.text.matchAll(/\\[\s\S]|\$+/g)].filter(match => match[0][0] === '$');
    const following = new Map<number, number>();
    for (let index = runs.length - 1; index >= 0; index--) {
      const run = runs[index], end = following.get(run[0].length);
      if (end !== undefined) indexed.set(cx.offset + run.index, end);
      following.set(run[0].length, cx.offset + run.index + run[0].length);
    }
    mathClosers.set(cx, indexed);
  }
  return indexed.get(pos);
}

const mathBlocks = new WeakMap<BlockContext, { start: number; width: number; closed: boolean }>();
const extras: MarkdownConfig = {
  defineNodes: [{ name: 'Frontmatter', block: true }, { name: 'MathBlock', composite(cx) { return !mathBlocks.get(cx)?.closed; } }, { name: 'FootnoteDefinition', block: true }, 'MathMark', 'MathText', 'InlineMath', 'FootnoteReference'],
  parseBlock: [{
    name: 'Frontmatter', before: 'HorizontalRule',
    parse(cx, line) {
      if (cx.lineStart !== 0 || line.text.trim() !== '---') return false;
      const from = cx.lineStart;
      let end = line.text.length;
      while (cx.nextLine()) {
        end = cx.lineStart + line.text.length;
        if (/^(---|\.\.\.)\s*$/.test(line.text)) { cx.nextLine(); break; }
      }
      cx.addElement(cx.elt('Frontmatter', from, end));
      return true;
    },
  }, {
    name: 'MathBlock', before: 'FencedCode',
    parse(cx, line) {
      const text = line.text.slice(line.pos), from = cx.lineStart + line.pos, end = cx.lineStart + line.text.length;
      const fence = /^(\${2,})\s*$/.exec(text);
      if (cx.parentType().name === 'MathBlock') {
        const block = mathBlocks.get(cx)!;
        const opening = cx.lineStart === block.start;
        const closing = !opening && fence && fence[1].length >= block.width;
        cx.addElement(cx.elt(opening || closing ? 'MathMark' : 'MathText', from, end));
        if (closing) block.closed = true;
        cx.nextLine();
        return true;
      }
      if (!fence) return false;
      mathBlocks.set(cx, { start: cx.lineStart, width: fence[1].length, closed: false });
      cx.startComposite('MathBlock', line.pos);
      return null;
    },
  }, {
    name: 'FootnoteDefinition', before: 'LinkReference',
    parse(cx, line) {
      if (!/^\[\^[^\]]+\]:/.test(line.text.slice(line.pos))) return false;
      const from = cx.lineStart + line.pos;
      let end = cx.lineStart + line.text.length;
      while (cx.nextLine()) {
        if (/^( {4}|\t)/.test(line.text.slice(line.basePos)) || !line.text.trim() && /^( {4}|\t)/.test(cx.peekLine())) end = cx.lineStart + line.text.length;
        else break;
      }
      cx.addElement(cx.elt('FootnoteDefinition', from, end));
      return true;
    },
  }],
  parseInline: [{
    name: 'InlineMath', before: 'Escape',
    parse(cx, next, pos) {
      if (next !== 36) return -1;
      const end = mathEnd(cx, pos);
      return end === undefined ? -1 : cx.addElement(cx.elt('InlineMath', pos, end));
    },
  }, {
    name: 'FootnoteReference', before: 'Link',
    parse(cx, next, pos) {
      if (next !== 91) return -1;
      const match = /^\[\^[^\]\s]+\]/.exec(cx.slice(pos, cx.end));
      return match ? cx.addElement(cx.elt('FootnoteReference', pos, pos + match[0].length)) : -1;
    },
  }, {
    // All syntax parsers have already declined this position. Skip ordinary
    // word interiors in one operation instead of calling every parser for
    // each character in a megabyte-long word. Word boundaries still run GFM's
    // autolink/email parser; punctuation always returns to the parser chain.
    name: 'PlainWord',
    parse(cx, next, pos) {
      if (!(next >= 48 && next <= 57 || next >= 65 && next <= 90 || next >= 97 && next <= 122)) return -1;
      const pattern = /[A-Za-z0-9]+/y; pattern.lastIndex = pos - cx.offset;
      const word = pattern.exec(cx.text);
      return word ? pos + word[0].length : -1;
    },
  }],
};

// Configure the base first: markdown() subsequently installs its mixed HTML /
// code wrapper outside the row scheduler. Both share the standard Markdown
// language-data facet, preserving built-in list and formatting commands.
const liveLanguage = new Language(markdownLanguage.data,
  (markdownLanguage.parser as MarkdownParser).configure([GFM, extras, incrementalTables]), [], 'markdown');
export const markdownSyntax = () => markdown({ base: liveLanguage, codeLanguages: curatedCodeLanguages });
