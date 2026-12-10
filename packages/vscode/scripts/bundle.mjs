/**
 * esbuild packaging path for @setuptrail/vscode (step 20).
 *
 * Bundles src/extension.ts into a single CommonJS file at dist/extension.js
 * with @setuptrail/core inlined (the plan's "esbuild bundles core into the
 * extension"). The `vscode` module is provided by the host at runtime, so it
 * is marked external and never bundled.
 *
 * Run via `npm run package:vscode` (root) or `npm run package:vscode`
 * (inside packages/vscode).
 */
import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(here); // packages/vscode

// Default output is the package's dist/; --out-dir overrides it (used by the
// bundle smoke test, which builds into the OS temp folder).
const flagIndex = process.argv.indexOf('--out-dir');
const outDir =
  flagIndex !== -1 && process.argv[flagIndex + 1] !== undefined
    ? resolve(process.argv[flagIndex + 1])
    : join(pkgRoot, 'dist');

await mkdir(outDir, { recursive: true });

const result = await build({
  entryPoints: [join(pkgRoot, 'src', 'extension.ts')],
  outfile: join(outDir, 'extension.js'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  // The VS Code host injects the `vscode` module at runtime; everything
  // else (including @setuptrail/core) is bundled into the single file.
  external: ['vscode'],
  sourcemap: true,
  logLevel: 'info',
});

if (result.errors.length > 0) {
  console.error(`[bundle:vscode] failed with ${result.errors.length} error(s)`);
  process.exit(1);
}

console.log('[bundle:vscode] wrote dist/extension.js (esbuild, core inlined)');