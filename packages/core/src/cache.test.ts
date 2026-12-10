/**
 * Incremental replay cache tests (step 11).
 *
 * Uses a fixture repo in the OS temp folder and asserts:
 *  - a second replay with `cache: true` skips unchanged steps
 *    (status 'skipped', skipReason 'cached', no side effects),
 *  - changing a declared input file re-runs only that step,
 *  - changing the command text re-runs the step,
 *  - failed steps are never cached,
 *  - `force: true` bypasses the cache and refreshes records,
 *  - the cache file itself round-trips and tolerates corruption.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CACHE_FILENAME,
  TRAIL_DIR,
  checkCache,
  clearCache,
  computeStepKey,
  expandGlob,
  loadRunbook,
  readCache,
  replay,
  type CacheFile,
  type ReplayResult,
} from './index.js';

let repoDir: string;

const FIXTURE_RUNBOOK = `
version: 1
name: cache-fixture
steps:
  - id: install
    description: install dependencies
    commands:
      - node -e "require('fs').appendFileSync('side-effect.txt', 'install')"
    timeout: 60
    inputs:
      - package-lock.json
    tags: [setup]
  - id: build
    commands:
      - node -e "require('fs').appendFileSync('side-effect.txt', 'build')"
    timeout: 60
    inputs:
      - src/**/*.js
    tags: [build]
  - id: seed
    commands:
      - node -e "require('fs').appendFileSync('side-effect.txt', 'seed')"
    timeout: 60
    tags: [build]
`;

beforeAll(async () => {
  repoDir = await mkdtemp(join(tmpdir(), 'setuptrail-cache-'));
  await writeFile(join(repoDir, 'trail.yaml'), FIXTURE_RUNBOOK, 'utf8');
  await writeFile(join(repoDir, 'package-lock.json'), '{"lockfileVersion":3}\n');
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await writeFile(join(repoDir, 'src', 'app.js'), '');
});

afterAll(async () => {
  await rm(repoDir, { recursive: true, force: true });
});

async function sideEffect(): Promise<string> {
  try {
    return await readFile(join(repoDir, 'side-effect.txt'), 'utf8');
  } catch {
    return '';
  }
}

async function reset(): Promise<void> {
  await rm(join(repoDir, 'side-effect.txt'), { force: true });
  await rm(join(repoDir, TRAIL_DIR), { recursive: true, force: true });
}

/** Recreate the fixture's input files (tests may mutate them). */
async function resetInputs(): Promise<void> {
  await writeFile(join(repoDir, 'package-lock.json'), '{"lockfileVersion":3}\n');
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await writeFile(join(repoDir, 'src', 'app.js'), '');
}

async function runReplay(): Promise<ReplayResult> {
  const runbook = await loadRunbook(repoDir);
  return replay({ repoDir, runbook, cache: true });
}

function stepOf(result: ReplayResult, id: string) {
  const step = result.steps.find((s) => s.stepId === id);
  expect(step).toBeDefined();
  return step!;
}

describe('expandGlob', () => {
  it('matches ** across directories and * within one segment', async () => {
    await writeFile(join(repoDir, 'src', 'a.js'), 'a');
    await mkdir(join(repoDir, 'src', 'nested'), { recursive: true });
    await writeFile(join(repoDir, 'src', 'nested', 'b.js'), 'b');
    await writeFile(join(repoDir, 'src', 'notes.txt'), 'n');
    const matches = await expandGlob(repoDir, 'src/**/*.js');
    expect(matches).toEqual(['src/a.js', 'src/app.js', 'src/nested/b.js']);
    const single = await expandGlob(repoDir, 'src/*.js');
    expect(single).toEqual(['src/a.js', 'src/app.js']);
    await rm(join(repoDir, 'src', 'a.js'));
    await rm(join(repoDir, 'src', 'nested', 'b.js'));
    await rm(join(repoDir, 'src', 'notes.txt'));
    await rm(join(repoDir, 'src', 'nested'), { recursive: true });
  });
});

describe('computeStepKey', () => {
  it('is stable for unchanged commands + inputs', async () => {
    const runbook = await loadRunbook(repoDir);
    const step = runbook.steps[0];
    const k1 = await computeStepKey({ repoDir, step });
    const k2 = await computeStepKey({ repoDir, step });
    expect(k1).toBe(k2);
    expect(k1).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes when a declared input file changes', async () => {
    const runbook = await loadRunbook(repoDir);
    const step = runbook.steps[0];
    const before = await computeStepKey({ repoDir, step });
    await writeFile(join(repoDir, 'package-lock.json'), '{"lockfileVersion":4}\n');
    const after = await computeStepKey({ repoDir, step });
    expect(after).not.toBe(before);
    await writeFile(join(repoDir, 'package-lock.json'), '{"lockfileVersion":3}\n');
  });

  it('changes when the command text changes', async () => {
    await resetInputs();
    const runbook = await loadRunbook(repoDir);
    const step = runbook.steps[0];
    const before = await computeStepKey({ repoDir, step });
    const mutated = { ...step, commands: [...step.commands, 'echo extra'] };
    const after = await computeStepKey({ repoDir, step: mutated });
    expect(after).not.toBe(before);
  });
});

describe('replay with cache', () => {
  it('skips unchanged steps on the second replay', async () => {
    await reset();
    await resetInputs();
    const first = await runReplay();
    expect(first.ok).toBe(true);
    await expect(sideEffect()).resolves.toBe('installbuildseed');

    const second = await runReplay();
    expect(second.ok).toBe(true);
    for (const id of ['install', 'build', 'seed']) {
      const step = stepOf(second, id);
      expect(step.status).toBe('skipped');
      expect(step.skipReason).toBe('cached');
      expect(step.commands).toEqual([]);
    }
    // No new side effects: nothing actually ran.
    expect(await sideEffect()).toBe('installbuildseed');
  });

  it('re-runs only the step whose declared input changed', async () => {
    await reset();
    await resetInputs();
    await runReplay();

    await writeFile(join(repoDir, 'src', 'app.js'), 'console.log("changed")\n');
    const second = await runReplay();
    expect(second.ok).toBe(true);

    expect(stepOf(second, 'install').skipReason).toBe('cached');
    expect(stepOf(second, 'seed').skipReason).toBe('cached');
    const build = stepOf(second, 'build');
    expect(build.status).toBe('passed');
    expect(build.commands).toHaveLength(1);
    expect(await sideEffect()).toBe('installbuildseedbuild');

    await rm(join(repoDir, 'src', 'app.js'), { force: true });
  });

  it('never caches failed steps', async () => {
    await reset();
    await writeFile(
      join(repoDir, 'trail.yaml'),
      `${FIXTURE_RUNBOOK}  - id: broken\n    commands:\n      - node -e "process.exit(1)"\n`,
      'utf8',
    );
    const first = await replay({
      repoDir,
      runbook: await loadRunbook(repoDir),
      cache: true,
    });
    expect(first.ok).toBe(false);
    expect(first.failedStepId).toBe('broken');

    const cache = await readCache(repoDir);
    expect(cache.steps['broken']).toBeUndefined();
    // The passing steps before it are cached.
    expect(cache.steps['install']).toBeDefined();

    await writeFile(join(repoDir, 'trail.yaml'), FIXTURE_RUNBOOK, 'utf8');
  });

  it('force bypasses the cache and refreshes records', async () => {
    await reset();
    await runReplay();

    const forced = await replay({
      repoDir,
      runbook: await loadRunbook(repoDir),
      cache: true,
      force: true,
    });
    expect(forced.ok).toBe(true);
    for (const id of ['install', 'build', 'seed']) {
      expect(stepOf(forced, id).status).toBe('passed');
    }
    expect(await sideEffect()).toBe('installbuildseedinstallbuildseed');

    // And the next cached replay skips again.
    const cached = await runReplay();
    expect(stepOf(cached, 'install').skipReason).toBe('cached');
  });

  it('dry-run never consults or writes the cache', async () => {
    await reset();
    const dry = await replay({
      repoDir,
      runbook: await loadRunbook(repoDir),
      cache: true,
      dryRun: true,
    });
    expect(dry.dryRun).toBe(true);
    const cache = await readCache(repoDir);
    expect(Object.keys(cache.steps)).toEqual([]);
  });
});

describe('cache file', () => {
  it('round-trips through .setuptrail/cache.json', async () => {
    await reset();
    await runReplay();
    const raw = await readFile(join(repoDir, TRAIL_DIR, CACHE_FILENAME), 'utf8');
    const parsed: CacheFile = JSON.parse(raw);
    expect(parsed.v).toBe(1);
    expect(Object.keys(parsed.steps).sort()).toEqual(['build', 'install', 'seed']);
    expect(parsed.steps['install']!.key).toMatch(/^[0-9a-f]{64}$/);
    expect(parsed.steps['install']!.commands.length).toBeGreaterThan(0);
  });

  it('treats a corrupt cache as empty (everything re-runs)', async () => {
    await reset();
    await mkdir(join(repoDir, TRAIL_DIR), { recursive: true });
    await writeFile(
      join(repoDir, TRAIL_DIR, CACHE_FILENAME),
      '{not json',
      'utf8',
    );
    const result = await runReplay();
    expect(result.ok).toBe(true);
    for (const id of ['install', 'build', 'seed']) {
      expect(stepOf(result, id).status).toBe('passed');
    }
  });

  it('checkCache reports hit/miss/changed', async () => {
    await reset();
    const runbook = await loadRunbook(repoDir);
    const step = runbook.steps[0];

    expect((await checkCache(repoDir, step)).decision).toBe('miss');

    const key = await computeStepKey({ repoDir, step });
    const { writeCache } = await import('./index.js');
    await writeCache(repoDir, {
      v: 1,
      steps: { [step.id]: { key, cachedAt: new Date().toISOString(), commands: [] } },
    });
    expect((await checkCache(repoDir, step)).decision).toBe('hit');

    await writeFile(join(repoDir, 'package-lock.json'), '{"changed":true}\n');
    expect((await checkCache(repoDir, step)).decision).toBe('changed');
    await writeFile(join(repoDir, 'package-lock.json'), '{"lockfileVersion":3}\n');

    await clearCache(repoDir);
    expect((await checkCache(repoDir, step)).decision).toBe('miss');
  });
});