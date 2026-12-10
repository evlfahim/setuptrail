/**
 * Replay engine tests.
 *
 * Uses a fixture repo in the OS temp folder whose step 3 fails, and asserts
 * ordered execution, fail-fast, --from/--only/--dry-run, per-step timeouts,
 * event emission and trail-log recording.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ReplayError,
  ReplayEmitter,
  loadRunbook,
  readTrailEntries,
  replay,
  replayRepo,
  selectStepIds,
  type ReplayResult,
  type StepResultEvent,
} from './index.js';

let repoDir: string;

const FIXTURE_RUNBOOK = `
version: 1
name: fixture
steps:
  - id: install
    description: install dependencies
    commands:
      - node -e "console.log('installing'); require('fs').writeFileSync('side-effect.txt', 'installed')"
    timeout: 60
    tags: [setup]
  - id: env
    commands:
      - node -e "require('fs').appendFileSync('side-effect.txt', '\\nenv')"
    timeout: 60
    tags: [setup]
  - id: build
    commands:
      - node -e "require('fs').appendFileSync('side-effect.txt', '\\nbuild')"
      - node -e "process.exit(3)"
    timeout: 60
    tags: [build]
  - id: seed
    commands:
      - node -e "require('fs').appendFileSync('side-effect.txt', '\\nseed')"
    timeout: 60
    tags: [build]
  - id: serve
    commands:
      - node -e "require('fs').appendFileSync('side-effect.txt', '\\nserve')"
    timeout: 60
    tags: [runtime]
`;

beforeAll(async () => {
  repoDir = await mkdtemp(join(tmpdir(), 'setuptrail-replay-'));
  await writeFile(join(repoDir, 'trail.yaml'), FIXTURE_RUNBOOK, 'utf8');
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

async function resetSideEffect(): Promise<void> {
  await rm(join(repoDir, 'side-effect.txt'), { force: true });
  await rm(join(repoDir, '.setuptrail'), { recursive: true, force: true });
}

describe('selectStepIds', () => {
  it('selects all steps by default', async () => {
    const runbook = await loadRunbook(repoDir);
    expect(selectStepIds(runbook)).toEqual(
      new Set(['install', 'env', 'build', 'seed', 'serve']),
    );
  });

  it('selects from the named step onward', async () => {
    const runbook = await loadRunbook(repoDir);
    expect(selectStepIds(runbook, { from: 'build' })).toEqual(
      new Set(['build', 'seed', 'serve']),
    );
  });

  it('restricts to tagged steps with --only', async () => {
    const runbook = await loadRunbook(repoDir);
    expect(selectStepIds(runbook, { only: ['build'] })).toEqual(
      new Set(['build', 'seed']),
    );
  });

  it('combines --from and --only', async () => {
    const runbook = await loadRunbook(repoDir);
    expect(selectStepIds(runbook, { from: 'env', only: ['build'] })).toEqual(
      new Set(['build', 'seed']),
    );
  });

  it('throws UNKNOWN_STEP for an unknown --from id', async () => {
    const runbook = await loadRunbook(repoDir);
    expect(() => selectStepIds(runbook, { from: 'nope' })).toThrowError(
      ReplayError,
    );
    try {
      selectStepIds(runbook, { from: 'nope' });
    } catch (err) {
      expect((err as ReplayError).code).toBe('UNKNOWN_STEP');
    }
  });
});

describe('replay: ordered execution and fail-fast', () => {
  it('runs steps in order and stops at the first failure (step 3)', async () => {
    await resetSideEffect();
    const runbook = await loadRunbook(repoDir);
    const result: ReplayResult = await replay({ repoDir, runbook });

    expect(result.ok).toBe(false);
    expect(result.failedStepId).toBe('build');

    const byId = Object.fromEntries(result.steps.map((s) => [s.stepId, s]));
    expect(byId.install.status).toBe('passed');
    expect(byId.env.status).toBe('passed');
    expect(byId.build.status).toBe('failed');
    expect(byId.seed.status).toBe('skipped');
    expect(byId.seed.skipReason).toBe('fail-fast');
    expect(byId.serve.status).toBe('skipped');

    // The failing step ran its first command (which succeeded) and stopped
    // after the second one failed.
    expect(byId.build.commands).toHaveLength(2);
    expect(byId.build.commands[0].exitCode).toBe(0);
    expect(byId.build.commands[1].exitCode).toBe(3);
    expect(byId.build.commands[1].failed).toBe(true);
    expect(byId.build.error).toContain('exited with code 3');

    // Steps after the failure never touched the filesystem.
    const effects = await sideEffect();
    expect(effects).toContain('installed');
    expect(effects).not.toContain('seed');
    expect(effects).not.toContain('serve');
  });

  it('records every executed command into the trail log', async () => {
    await resetSideEffect();
    const runbook = await loadRunbook(repoDir);
    await replay({ repoDir, runbook });

    const entries = await readTrailEntries(repoDir);
    expect(entries.map((e) => e.stepId)).toEqual([
      'install',
      'env',
      'build',
      'build',
    ]);
    const buildEntry = entries[3];
    expect(buildEntry.failed).toBe(true);
    expect(buildEntry.exitCode).toBe(3);
    expect(buildEntry.cwd).toBe(repoDir);
    expect(buildEntry.tags).toEqual(['build']);
    expect(buildEntry.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('skips recording when record: false', async () => {
    await resetSideEffect();
    const runbook = await loadRunbook(repoDir);
    await replay({ repoDir, runbook, record: false });
    expect(await readTrailEntries(repoDir)).toEqual([]);
  });
});

describe('replay: --from', () => {
  it('skips earlier steps and starts at the named one', async () => {
    await resetSideEffect();
    const runbook = await loadRunbook(repoDir);
    const result = await replay({ repoDir, runbook, from: 'seed' });

    const byId = Object.fromEntries(result.steps.map((s) => [s.stepId, s]));
    expect(byId.install.skipReason).toBe('filtered');
    expect(byId.env.skipReason).toBe('filtered');
    expect(byId.build.skipReason).toBe('filtered');
    expect(byId.seed.status).toBe('passed');
    expect(byId.serve.status).toBe('passed');
    expect(result.ok).toBe(true);

    const effects = await sideEffect();
    expect(effects).toContain('seed');
    expect(effects).not.toContain('installed');
  });

  it('still fails fast when the resumed range contains a failure', async () => {
    await resetSideEffect();
    const runbook = await loadRunbook(repoDir);
    const result = await replay({ repoDir, runbook, from: 'env' });

    expect(result.failedStepId).toBe('build');
    const byId = Object.fromEntries(result.steps.map((s) => [s.stepId, s]));
    expect(byId.env.status).toBe('passed');
    expect(byId.seed.skipReason).toBe('fail-fast');
  });
});

describe('replay: --only', () => {
  it('runs only steps carrying the requested tag', async () => {
    await resetSideEffect();
    const runbook = await loadRunbook(repoDir);
    const result = await replay({ repoDir, runbook, only: ['runtime'] });

    const byId = Object.fromEntries(result.steps.map((s) => [s.stepId, s]));
    expect(byId.install.skipReason).toBe('filtered');
    expect(byId.serve.status).toBe('passed');
    expect(result.ok).toBe(true);
    expect(await sideEffect()).toContain('serve');
  });
});

describe('replay: --dry-run', () => {
  it('plans without executing anything', async () => {
    await resetSideEffect();
    const runbook = await loadRunbook(repoDir);
    const result = await replay({ repoDir, runbook, dryRun: true });

    expect(result.ok).toBe(true);
    expect(result.dryRun).toBe(true);
    for (const step of result.steps) {
      expect(step.status).toBe('dry-run');
      expect(step.commands).toEqual([]);
      expect(step.plannedCommands.length).toBeGreaterThan(0);
    }
    // Nothing ran: no side effects, no trail entries.
    expect(await sideEffect()).toBe('');
    expect(await readTrailEntries(repoDir)).toEqual([]);
  });
});

describe('replay: per-step timeout', () => {
  it('kills a step that exceeds its timeout and fails it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'setuptrail-timeout-'));
    try {
      await writeFile(
        join(dir, 'trail.yaml'),
        `
version: 1
steps:
  - id: slow
    timeout: 1
    commands:
      - node -e "setTimeout(() => process.exit(0), 30000)"
  - id: after
    commands:
      - node -e "process.exit(0)"
`,
        'utf8',
      );
      const runbook = await loadRunbook(dir);
      const started = Date.now();
      const result = await replay({ repoDir: dir, runbook });
      const elapsed = Date.now() - started;

      expect(result.ok).toBe(false);
      expect(result.failedStepId).toBe('slow');
      const slow = result.steps.find((s) => s.stepId === 'slow');
      expect(slow.status).toBe('failed');
      expect(slow.commands[0].timedOut).toBe(true);
      expect(slow.error).toContain('timed out');
      // The timeout fired (1s) well before the command would finish (30s).
      expect(elapsed).toBeLessThan(10_000);
      // Fail-fast: the later step never ran.
      expect(result.steps.find((s) => s.stepId === 'after').skipReason).toBe(
        'fail-fast',
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('applies the timeout across multiple commands in one step', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'setuptrail-timeout2-'));
    try {
      await writeFile(
        join(dir, 'trail.yaml'),
        `
version: 1
steps:
  - id: two-sleeps
    timeout: 2
    commands:
      - node -e "setTimeout(() => {}, 5000)"
      - node -e "setTimeout(() => {}, 5000)"
`,
        'utf8',
      );
      const runbook = await loadRunbook(dir);
      const result = await replay({ repoDir: dir, runbook });
      const step = result.steps.find((s) => s.stepId === 'two-sleeps');
      expect(step.status).toBe('failed');
      // The first command was killed by the timeout; the second never ran.
      expect(step.commands).toHaveLength(1);
      expect(step.commands[0].timedOut).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('replay: events', () => {
  it('emits stepStart, stepOutput and stepResult in order', async () => {
    await resetSideEffect();
    const runbook = await loadRunbook(repoDir);
    const emitter = new ReplayEmitter();
    const events: string[] = [];
    let outputSeen = false;

    emitter.on('stepStart', (p) => events.push(`start:${p.step.id}`));
    emitter.on('stepOutput', (p) => {
      if (!outputSeen) {
        outputSeen = true;
        events.push(`output:${p.stepId}:${p.stream}`);
      }
    });
    emitter.on('stepResult', (p: StepResultEvent) =>
      events.push(`result:${p.stepId}:${p.result.status}`),
    );

    await replay({ repoDir, runbook, emitter, record: false });

    expect(events).toEqual([
      'start:install',
      expect.stringMatching(/^output:install:/) as unknown as string,
      'result:install:passed',
      'start:env',
      'result:env:passed',
      'start:build',
      'result:build:failed',
    ]);
  });
});

describe('replayRepo', () => {
  it('loads the runbook from disk and replays it', async () => {
    await resetSideEffect();
    const result = await replayRepo({ repoDir, from: 'serve' });
    expect(result.ok).toBe(true);
    expect(result.steps.find((s) => s.stepId === 'serve').status).toBe(
      'passed',
    );
  });

  it('propagates RunbookLoadError for a missing runbook', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'setuptrail-empty-'));
    try {
      await expect(replayRepo({ repoDir: dir })).rejects.toThrowError(
        /no runbook found/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});