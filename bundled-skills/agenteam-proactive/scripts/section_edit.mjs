import fs from 'node:fs';
import { basename } from 'node:path';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { locked, replace } from './state_io.mjs';

const str = { type: 'string' };
const { values: args } = parseArgs({ options: {
  file: str, edits: str, allow: str, 'base-sha': str, 'max-bytes': str,
  show: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
} });
const sha = data => createHash('sha256').update(data).digest('hex');
if (basename(args.file) !== 'PROACTIVE_RULES.md') throw Error('Expected PROACTIVE_RULES.md');
locked(args.file, () => {
  const bytes = fs.readFileSync(args.file);
  const parts = bytes.toString().split(/(?=^##[ \t]+)/m);
  const heading = s => /^##[ \t]+(.+)/.exec(s)?.[1].trim();
  const sections = parts.map(heading).filter(Boolean);
  if (args.show) return console.log(JSON.stringify({ sha256: sha(bytes), sections }));
  if (args['base-sha'] !== sha(bytes)) throw Error('Stale or missing base SHA');
  const edits = JSON.parse(fs.readFileSync(args.edits, 'utf8'));
  if (!Array.isArray(edits) || !edits.length) throw Error('Expected edit list');
  for (const { op, heading: name, content = '' } of edits) {
    if ((op === 'delete' && content) || typeof name !== 'string' || !name.trim() || /[\r\n]/.test(name) ||
        typeof content !== 'string' || /^ *#{1,2}(?:\s|$)/m.test(content) ||
        (args.allow && !args.allow.split(',').map(s => s.trim()).includes(name))) throw Error('Invalid section');
    const indexes = parts.flatMap((p, i) => heading(p) === name ? [i] : []);
    if (indexes.length !== (op === 'add' ? 0 : 1)) throw Error('Ambiguous or stale section');
    const [i] = indexes;
    switch (op) {
      case 'delete': parts.splice(i, 1); break;
      case 'add': parts.push('## ' + name + '\n\n' + content); break;
      case 'append': parts[i] += '\n' + content; break;
      case 'replace':
        parts[i] = parts[i].match(/^##[^\n]*(?:\s*<!--[\s\S]*?-->)?/)[0] + '\n\n' + content;
        break;
      default: throw Error('Unknown edit');
    }
  }
  const output = parts.map(s => s.trimEnd()).join('\n\n') + '\n';
  if (!(Buffer.byteLength(output) <= Number(args['max-bytes'] ?? 65536))) throw Error('Size limit');
  if (!args['dry-run']) {
    if (sha(fs.readFileSync(args.file)) !== sha(bytes)) throw Error('File changed');
    replace(args.file, output);
  }
  console.log(JSON.stringify({ sha256: sha(output), changed: edits.map(e => e.heading) }));
});
