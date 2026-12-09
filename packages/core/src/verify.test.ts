/**
 * Per-step verification hook tests.
 *
 * A step is only green when every one of its verify commands exits 0.
 * The headline case: a step whose setup commands all succeed but whose
 * verify command fails must be reported as failed (and must stop the
 * replay via fail-fast).
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  loadRunbook,
  readTrailEntries,
  replay,
  type ReplayResult,
} from './index.js';

let repoDir: string;

const FIXTURE_RUNBOOK = `
version: 1
name: verify-fixture
steps:
  - id: install
    commands:
      - node -e "require('fs').writeFileSync('marker.txt', 'installed')"
    verify:
      - node -e "if (!require('fs').existsSync('marker.txt')) process.exit(1)"
  - id: build
    commands:
      - node -e "require('fs').appendFileSync('marker.txt', '\\nbuild')"
    verify:
      - node -e "process.exit(1)"
  - id: seed
    commands:
      - node -e "require('fs').appendFileSync('marker.txt', '\\nseed')"
`;

beforeAll(async () => {
  repoDir = await mkdtemp(join(tmpdir(), 'setuptrail-verify-'));
  await writeFile(join(repoDir, 'trail.yaml'), FIXTURE_RUNBOOK, 'utf8');
});

afterAll(async () => {
  await rm(repoDir, { recursive: true, force: true });
});

async function reset(): Promise<void> {
  await rm(join(repoDir, 'marker.txt'), { force: true });
  await rm(join(repoDir, '.setuptrail'), { recursive: true, force: true });
}

async function marker(): Promise<string> {
  try {
    return await readFile(join(repoDir, 'marker.txt'), 'utf8');
  } catch {
    return '';
  }
}

describe('verify hooks', () => {
  it('fails a step whose commands succeed but whose verify fails', async () => {
    await reset();
    const runbook = await loadRunbook(repoDir);
    const result: ReplayResult = await replay({ repoDir, runbook });

    expect(result.ok).toBe(false);
    expect(result.failedStepId).toBe('build');

    const byId = Object.fromEntries(result.steps.map((s) => [s.stepId, s]));
    expect(byId.install.status).toBe('passed');
    expect(byId.build.status).toBe('failed');
    expect(byId.seed.skipReason).toBe('fail-fast');

    // The setup command itself succeeded...
    expect(byId.build.commands).toHaveLength(1);
    expect(byId.build.commands[0].failed).toBe(false);
    expect(byId.build.commands[0].phase).toBe('command');

    // ...but the verify hook ran and failed.
    expect(byId.build.verifyCommands).toHaveLength(1);
    expect(byId.build.verifyCommands[0].phase).toBe('verify');
    expect(byId.build.verifyCommands[0].exitCode).toBe(1);
    expect(byId.build.verifyCommands[0].failed).toBe(true);
    expect(byId.build.error).toContain('verification failed');
    expect(byId.build.error).toContain('exit code 1');

    // Fail-fast: the step after the verify failure never ran.
    expect(await marker()).not.toContain('seed');
  });

  it('passes a step whose commands and verify hooks all exit 0', async () => {
    await reset();
    const runbook = await loadRunbook(repoDir);
    const result = await replay({ repoDir, runbook, from: 'install' });

    const install = result.steps.find((s) => s.stepId === 'install');
    expect(install.status).toBe('passed');
    expect(install.verifyCommands).toHaveLength(1);
    expect(install.verifyCommands[0].exitCode).toBe(0);
    expect(install.verifyCommands[0].failed).toBe(false);
  });

  it('skips verify commands when a setup command already failed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'setuptrail-verify2-'));
    try {
      await writeFile(
        join(dir, 'trail.yaml'),
        `
version: 1
steps:
  - id: broken
    commands:
      - node -e "process.exit(2)"
    verify:
      - node -e "require('fs').writeFileSync('verify-ran.txt', 'yes')"
`,
        'utf8',
      );
      const runbook = await loadRunbook(dir);
      const result = await replay({ repoDir: dir, runbook });

      const step = result.steps.find((s) => s.stepId === 'broken');
      expect(step.status).toBe('failed');
      expect(step.verifyCommands).toEqual([]);
      expect(step.error).toContain('exited with code 2');
      // The verify command must never have executed.
      await expect(
        readFile(join(dir, 'verify-ran.txt'), 'utf8'),
      ).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('runs multiple verify hooks in order and stops at the first failure', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'setuptrail-verify3-'));
    try {
      await writeFile(
        join(dir, 'trail.yaml'),
        `
version: 1
steps:
  - id: multi
    commands:
      - node -e "process.exit(0)"
    verify:
      - node -e "require('fs').writeFileSync('v1.txt', 'ok')"
      - node -e "process.exit(5)"
      - node -e "require('fs').writeFileSync('v3.txt', 'ok')"
`,
        'utf8',
      );
      const runbook = await loadRunbook(dir);
      const result = await replay({ repoDir: dir, runbook });

      const step = result.steps.find((s) => s.stepId === 'multi');
      expect(step.status).toBe('failed');
      expect(step.verifyCommands).toHaveLength(2);
      expect(step.verifyCommands[0].exitCode).toBe(0);
      expect(step.verifyCommands[1].exitCode).toBe(5);
      expect(step.error).toContain('verification failed');
      // Third verify hook never ran.
      await expect(
        readFile(join(dir, 'v3.txt'), 'utf8'),
      ).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('records verify commands into the trail log with phase: verify', async () => {
    await reset();
    const runbook = await loadRunbook(repoDir);
    await replay({ repoDir, runbook });

    const entries = await readTrailEntries(repoDir);
    expect(entries.map((e) => [e.stepId, e.phase])).toEqual([
      ['install', 'command'],
      ['install', 'verify'],
      ['build', 'command'],
      ['build', 'verify'],
    ]);
    expect(entries[1].exitCode).toBe(0);
    expect(entries[3].exitCode).toBe(1);
    expect(entries[3].failed).toBe(true);
  });

  it('treats a step with no verify hooks as before (green on exit 0)', async () => {
    await reset();
    const runbook = await loadRunbook(repoDir);
    const result = await replay({ repoDir, runbook, only: ['none'] });

    // Nothing selected: everything passes trivially.
    expect(result.ok).toBe(true);
    const seed = result.steps.find((s) => s.stepId === 'seed');
    expect(seed.skipReason).toBe('filtered');
    expect(seed.verifyCommands).toEqual([]);
  });

  it('enforces the step timeout across verify commands too', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'setuptrail-verify4-'));
    try {
      await writeFile(
        join(dir, 'trail.yaml'),
        `
version: 1
steps:
  - id: tight
    timeout: 1
    commands:
      - node -e "setTimeout(() => {}, 600)"
    verify:
      - node -e "setTimeout(() => {}, 30000)"
`,
        'utf8',
      );
      const runbook = await loadRunbook(dir);
      const result = await replay({ repoDir: dir, runbook });

      const step = result.steps.find((s) => s.stepId === 'tight');
      expect(step.status).toBe('failed');
      expect(step.verifyCommands).toHaveLength(1);
      expect(step.verifyCommands[0].timedOut).toBe(true);
      expect(step.error).toContain('timed out');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});