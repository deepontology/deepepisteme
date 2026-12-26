#!/usr/bin/env node
/**
 * bin/deepepisteme.js: the `deepepisteme` command.
 *
 * When compiled JS exists under `dist/js/cli.js` (published npm packages or
 * local builds via `npm run build:pkg`), this runs directly in Node with zero
 * `tsx` dependency. In an unbuilt source checkout it falls back to spawning
 * `tsx src/cli.ts`.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const compiledCli = join(root, 'dist', 'js', 'cli.js');

if (existsSync(compiledCli)) {
  await import(pathToFileURL(compiledCli).href);
} else {
  const cli = join(root, 'src', 'cli.ts');
  const exe = process.platform === 'win32' ? 'tsx.cmd' : 'tsx';
  const tsx =
    [join(root, 'node_modules', '.bin', exe), join(process.cwd(), 'node_modules', '.bin', exe)].find(existsSync) ?? exe;

  const run = spawnSync(tsx, [cli, ...process.argv.slice(2)], {
    stdio: 'inherit',
    shell: process.platform === 'win32'
  });

  if (run.error) {
    console.error(
      `deepepisteme: cannot launch tsx (${run.error.message}); run "npm run build:pkg" or install tsx`
    );
    process.exit(2);
  }
  process.exit(run.status ?? 1);
}
