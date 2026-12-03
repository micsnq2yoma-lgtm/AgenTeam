// Read-only replay. Does not download, write, unpack, execute or repair anything.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyPublication } from './contract.mjs';
const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
if (!args[0] || args.length > 2) {
  console.error('Usage: node verify-local.mjs <publication-root> [inventory.json]');
  console.error('The six-file publication directory is prepared locally and is not included in Git.');
  process.exitCode = 2;
} else {
  const inventory = args[1] ?? path.resolve(here, '../../cuse/v0.4.8/publication-inventory.json');
  try {
    console.log(JSON.stringify(await verifyPublication(args[0], inventory)));
  } catch (error) {
    let reason = 'Could not read or validate the local publication.';
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      reason = 'The publication directory, an expected file, or the inventory is missing.';
    } else if (error instanceof SyntaxError) {
      reason = 'The inventory is not valid JSON.';
    } else if (error.code === 'ERR_ASSERTION') {
      reason = 'The directory layout, file bytes, or inventory differs from the pinned publication.';
    }
    console.error(`FAIL: ${reason}`);
    process.exitCode = 1;
  }
}
