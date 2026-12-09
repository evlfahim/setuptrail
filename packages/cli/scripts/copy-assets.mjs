/**
 * Copies runtime assets (the trail-record shell wrapper and its JSONL
 * appender) from src/ into dist/, marking the wrapper executable.
 * Run as part of `npm run build` in this package.
 */
import { copyFile, chmod } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(here); // packages/cli
const src = join(pkgRoot, 'src');
const dist = join(pkgRoot, 'dist');

const assets = [
  { name: 'trail-record', executable: true },
  { name: 'trail-record-append.mjs', executable: false },
];

for (const asset of assets) {
  const from = join(src, asset.name);
  const to = join(dist, asset.name);
  await copyFile(from, to);
  if (asset.executable) {
    await chmod(to, 0o755);
  }
}

console.log(`[copy-assets] copied ${assets.length} asset(s) into dist/`);