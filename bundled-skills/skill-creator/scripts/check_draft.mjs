// Dependency-free preflight for a draft, not a general YAML parser.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const text = readFileSync(join(process.argv[2], 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
const front = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text)?.[1];
if (!front) throw Error('Missing front matter');
function field(key) {
  const matches = [...front.matchAll(new RegExp('^' + key + ':[ \\t]*(.*(?:\\n[ \\t]+.*)*)', 'gm'))];
  if (matches.length !== 1) throw Error('Expected one ' + key);
  return matches[0][1].trim().replace(/^["'](.*)["']$/, '$1');
}
const name = field('name');
const description = field('description').replace(/^[>|][-+]?\s*/, '');
if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64) throw Error('Invalid name');
if (!description || description.length > 1024 || /[<>]/.test(description)) throw Error('Invalid description');
console.log(JSON.stringify({ name, draftChecked: true }));
