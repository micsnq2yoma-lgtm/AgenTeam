// Read-only replay. Does not download, write, unpack, execute or repair anything.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyPublication } from './contract.mjs';
const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
if (args.length > 2) throw new Error('Usage: node verify-local.mjs [publication-root] [inventory.json]');
try {
  console.log(JSON.stringify(await verifyPublication(args[0] ?? path.join(here, 'publication-root'), args[1] ?? path.join(here, 'inventory.json'))));
} catch (error) {
  console.error(`FAIL: ${error.name}; local publication verification did not pass`);
  process.exitCode = 1;
}
