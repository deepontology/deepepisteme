#!/usr/bin/env node
/**
 * bin/deepepisteme.js: the `deepepisteme` command.
 *
 * When compiled JS exists under `dist/js/cli.js` (published npm packages or
 * local builds via `npm run build:pkg`), this runs directly in Node when
 * native TypeScript stripping is available (Node >= 22.18) or no `.ts`
 * deployment loader is needed. On Node 20 without native TypeScript support,
 * it re-execs Node with `--import tsx` targeting `dist/js/cli.js` so
 * `deployment.ts` files (including temp-directory copies) load cleanly.
 * In an unbuilt source checkout it falls back to spawning `tsx src/cli.ts`.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const compiledCli = join(root, 'dist', 'js', 'cli.js');
const hasNativeTs = Boolean(process.features && 'typescript' in process.features && process.features.typescript);

if (existsSync(compiledCli)) {
  if (hasNativeTs || process.env.DEEPEPISTEME_TSX_LOADED === '1') {
    await import(pathToFileURL(compiledCli).href);
  } else {
    let tsxEntry = null;
    try {
      const req = createRequire(import.meta.url);
      tsxEntry = pathToFileURL(req.resolve('tsx')).href;
    } catch {
      tsxEntry = null;
    }
    if (tsxEntry) {
      const run = spawnSync(process.execPath, ['--import', tsxEntry, compiledCli, ...process.argv.slice(2)], {
        stdio: 'inherit',
        env: { ...process.env, DEEPEPISTEME_TSX_LOADED: '1' }
      });
      process.exit(run.status ?? 1);
    } else {
      await import(pathToFileURL(compiledCli).href);
    }
  }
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
