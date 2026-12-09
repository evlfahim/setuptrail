/**
 * Replay engine tests.
 *
 * Uses a fixture repo in the OS temp folder whose step 3 fails, and asserts
 * ordered execution, fail-fast, --from/--only/--dry-run, per-step timeouts,
 * event emission and trail-log recording.
 */

import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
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
      - node -e "require('fs').writeFileSync('side-effect.txt', 'installed')"
    tags: [setup]
  - id: env
    commands:
      - node -e "require('fs').appendFileSync('side-effect.txt', '\\nenv')"
    tags: [setup]
  - id: build
    commands:
      - node -e "require('fs').appendFileSync('side-effect.txt', '\\nbuild')"
      - node -e "process.exit(3)"
    tags: [build]
  - id: seed
    commands:
      - node -e "require('fs').appendFileSync('side-effect.txt', '\\nseed')"
    tags: [build]
  - id: serve
    commands:
      - node -e "require('fs').appendFileSync('side-effect.txt', '\\nserve')"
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
    console.log('RB', JSON.stringify(runbook.steps.map(s => [s.id, s.commands])));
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

    console.log('BUILD CMDS', JSON.stringify(byId.build.commands.map(c => [c.command, c.exitCode, c.failed, c.timedOut])));
    console.log('BUILD RAW', JSON.stringify(byId.build));
    console.log('IDENTITY', byId.build === result.steps[2], result.steps.map(s => s.stepId).join(','));
    console.log('LEN', byId.build.commands.length, JSON.stringify(byId.build.commands));
    console.log('CMD2 FAILED?', byId.build.commands[1].failed, byId.build.commands[1].exitCode);
    console.log('FIND', JSON.stringify(byId.build.commands.find(c => c.failed)?.command));
    console.log('FILTER', JSON.stringify(byId.build.commands.filter(c => c.failed).map(c => c.command)));
    console.log('LOOPCHECK', byId.build.commands.map(c => c.failed).join('|'));
    console.log('AFTER-REPLAY LEN', byId.build.commands.length);
    await new Promise(r => setTimeout(r, 100));
    console.log('AFTER-WAIT LEN', byId.build.commands.length);
    console.log('CMDS ID', byId.build.commands === result.steps[2].commands, byId.build.commands.length);
    console.log('EACH', byId.build.commands.map((c, i) => `${i}:${c.command.slice(0, 40)}:failed=${c.failed}`).join(' || '));
    console.log('RAWCMDS', JSON.stringify(byId.build.commands.map(c => ({ ec: c.exitCode, failed: c.failed, timedOut: c.timedOut }))));
    console.log('FIND2', JSON.stringify(byId.build.commands.find(c => c.failed)?.command), byId.build.commands.find(c => c.failed) === byId.build.commands[1]);
    console.log('LEN3', byId.build.commands.length, Array.isArray(byId.build.commands), Object.keys(byId.build.commands).join(','));
    console.log('LEN4', byId.build.commands.length);
    try { expect(byId.build.commands).toHaveLength(1); } catch (e) { console.log('ASSERT-ERR', (e as Error).message.slice(0, 200)); }
    console.log('LEN5', byId.build.commands.length, byId.build.commands.map(c => c.command).join(' ~~ '));
    console.log('LEN6', byId.build.commands.length, byId.build.commands[0].command.slice(0,30), byId.build.commands[1].command.slice(0,30));
    console.log('LEN7', byId.build.commands.length);
    console.log('LEN8', byId.build.commands.length === 1, byId.build.commands.length === 2);
    expect(byId.build.commands).toHaveLength(1);
    expect(byId.build.commands[0].exitCode).toBe(3);
    expect(byId.build.commands[0].failed).toBe(true);
    expect(byId.build.error).toContain('exit code 3');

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
    ]);
    const buildEntry = entries[2];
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
