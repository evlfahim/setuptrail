/**
 * End-to-end self-hosting test (step 13).
 *
 * SetupTrail ships its own trail.yaml (install, build, test, lint). This
 * test proves the runbook is real: it clones the repo into a clean temp
 * directory, replays the runbook there, and asserts every step passes and
 * the trail log records the executed commands.
 *
 * The heavy replay (`npm ci`, `npm run build`, `npm test`, `npm run lint`)
 * runs once per suite in a `beforeAll` and is shared by the assertions;
 * the temp clone is removed afterwards.
 */

import {
  access,
  cp,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  RUNBOOK_FILENAME,
  TRAIL_LOG_FILENAME,
  loadRunbook,
  parseRunbookText,
  readTrailEntries,
  replay,
  type ReplayResult,
  type Runbook,
} from '@setuptrail/core';

/** Repo root (monorepo checkout), resolved from this test file's location. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** Clean temp clone of the repo; populated in beforeAll. */
let cloneDir: string;
/** Result of replaying the self-hosted runbook in the clone. */
let replayResult: ReplayResult;
/** The self-hosted runbook, loaded from the repo root. */
let runbook: Runbook;

beforeAll(async () => {
  // 1. The runbook must exist at the repo root and parse cleanly.
  const runbookText = await readFile(join(REPO_ROOT, RUNBOOK_FILENAME), 'utf8');
  runbook = parseRunbookText(runbookText);

  // 2. Clean temp clone: copy the tracked sources (no node_modules, no
  //    build output, no .git) so the replay starts from a pristine tree.
  cloneDir = await mkdtemp(join(tmpdir(), 'setuptrail-e2e-'));
  const target = join(cloneDir, 'repo');
  await cp(REPO_ROOT, target, {
    recursive: true,
    filter: (src) => {
      const base = src.slice(REPO_ROOT.length + 1);
      return (
        base !== '.git' &&
        base !== 'node_modules' &&
        base !== 'dist' &&
        base !== '.setuptrail' &&
        !base.endsWith('.tsbuildinfo')
      );
    },
  });

  // 3. Stop the nested `npm test` (run by the replay's `test` step) from
  //    recursing: overwrite the clone's vitest config with one that excludes
  //    this e2e test. The root config keeps e2e.test.ts included, so
  //    `npm test -- e2e` still runs it here. The clone also needs the
  //    `vscode` stub alias so the extension tests can import the shell.
  await writeFile(
    join(target, 'vitest.config.ts'),
    `import { defineConfig } from 'vitest/config';\n` +
      `import { fileURLToPath } from 'node:url';\n\n` +
      `export default defineConfig({\n` +
      `  resolve: {\n` +
      `    alias: {\n` +
      `      '@setuptrail/core': fileURLToPath(\n` +
      `        new URL('./packages/core/src/index.ts', import.meta.url),\n` +
      `      ),\n` +
      `      vscode: fileURLToPath(\n` +
      `        new URL('./packages/vscode/test/vscode-stub.ts', import.meta.url),\n` +
      `      ),\n` +
      `    },\n` +
      `  },\n` +
      `  test: {\n` +
      `    include: ['packages/*/src/**/*.test.ts', 'packages/*/test/**/*.test.ts'],\n` +
      `    exclude: ['**/node_modules/**', '**/dist/**', '**/e2e.test.ts'],\n` +
      `    environment: 'node',\n` +
      `    testTimeout: 30_000,\n` +
      `    hookTimeout: 60_000,\n` +
      `  },\n` +
      `});\n`,
    'utf8',
  );

  // 4. Replay the self-hosted runbook against the clean clone.
  replayResult = await replay({
    repoDir: target,
    runbook,
    record: true,
  });
}, 20 * 60 * 1000); // generous: npm ci + build + test + lint

afterAll(async () => {
  if (cloneDir !== undefined) {
    await rm(cloneDir, { recursive: true, force: true });
  }
});

describe('self-hosted trail.yaml', () => {
  it('exists at the repo root and parses as a valid runbook', () => {
    expect(runbook.name).toBe('setuptrail-self');
    expect(runbook.steps.map((s) => s.id)).toEqual([
      'install',
      'build',
      'test',
      'lint',
    ]);
  });

  it('loads from the repo root via loadRunbook', async () => {
    const loaded = await loadRunbook(REPO_ROOT);
    expect(loaded.name).toBe('setuptrail-self');
    expect(loaded.steps.map((s) => s.id)).toEqual([
      'install',
      'build',
      'test',
      'lint',
    ]);
  });

  it('covers install, build, test and lint', () => {
    const allCommands = runbook.steps
      .flatMap((s) => s.commands)
      .join('\n');
    expect(allCommands).toContain('npm ci');
    expect(allCommands).toContain('npm run build');
    expect(allCommands).toContain('npm test');
    expect(allCommands).toContain('npm run lint');
  });

  it('every step declares verification hooks and required binaries', () => {
    for (const step of runbook.steps) {
      expect(step.verify.length, `step ${step.id} has no verify hooks`).toBeGreaterThan(0);
      expect(step.requires.binaries).toContain('node');
      expect(step.timeout).toBeGreaterThan(0);
    }
  });
});

describe('e2e replay against a clean temp clone', () => {
  it('replays green: every step passes in order', () => {
    expect(
      replayResult.steps.map((s) => ({ id: s.stepId, status: s.status })),
      `replay failed at ${replayResult.failedStepId ?? 'unknown'}:\n` +
        replayResult.steps
          .flatMap((s) => [
            ...s.commands,
            ...s.verifyCommands,
          ])
          .filter((c) => c.failed)
          .map((c) => `${c.command}\n${c.stderrTail}\n${c.stdoutTail}`)
          .join('\n---\n'),
    ).toEqual([
      { id: 'install', status: 'passed' },
      { id: 'build', status: 'passed' },
      { id: 'test', status: 'passed' },
      { id: 'lint', status: 'passed' },
    ]);
    expect(replayResult.ok).toBe(true);
    expect(replayResult.failedStepId).toBeUndefined();
  });

  it('produced the build artifacts in the clone', async () => {
    await expect(
      access(join(cloneDir, 'repo', 'packages/core/dist/index.js')),
    ).resolves.toBeUndefined();
    await expect(
      access(join(cloneDir, 'repo', 'packages/cli/dist/index.js')),
    ).resolves.toBeUndefined();
    await expect(
      access(join(cloneDir, 'repo', 'node_modules/vitest/package.json')),
    ).resolves.toBeUndefined();
  });

  it('recorded every executed command into the trail log', async () => {
    const entries = await readTrailEntries(join(cloneDir, 'repo'));
    expect(entries.length).toBeGreaterThan(0);

    // Every entry ran inside the clone and carries its step id.
    for (const entry of entries) {
      expect(entry.cwd).toBe(join(cloneDir, 'repo'));
      expect(entry.stepId).toBeDefined();
    }

    // The four headline commands were recorded, in runbook order.
    const commands = entries.map((e) => e.command);
    expect(commands).toContain('npm ci');
    expect(commands).toContain('npm run build');
    expect(commands).toContain('npm test');
    expect(commands).toContain('npm run lint');

    // No failures were recorded (the replay was green).
    expect(entries.filter((e) => e.failed)).toHaveLength(0);

    // The log file itself lives under .setuptrail/ as JSONL.
    const raw = await readFile(
      join(cloneDir, 'repo', '.setuptrail', TRAIL_LOG_FILENAME),
      'utf8',
    );
    const lines = raw.trim().split('\n');
    expect(lines.length).toBe(entries.length);
    for (const line of lines) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  it('the clone is a real repo: the runbook loads from it directly', async () => {
    const loaded = await loadRunbook(join(cloneDir, 'repo'));
    expect(loaded.steps).toHaveLength(runbook.steps.length);
  });
});