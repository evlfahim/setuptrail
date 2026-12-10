/**
 * Tests for trail synthesis: recorded JSONL entries → ordered trail.yaml.
 *
 * The fixture is a realistic recorded session (install, env, build, test,
 * lint, plus a duplicate and a failure), written through the real capture
 * store into a temp folder and read back with readTrailEntries — so the
 * test exercises the exact format trail-record produces.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendTrailEntry,
  parseRunbookText,
  readTrailEntries,
  renderRunbookYaml,
  stepIdFromCommand,
  synthesizeRunbook,
  synthesizeTrailYaml,
  type TrailEntry,
} from '@setuptrail/core';

function makeEntry(overrides: Partial<TrailEntry> = {}): TrailEntry {
  return {
    v: 1,
    startedAt: '2026-12-10T00:00:00.000Z',
    finishedAt: '2026-12-10T00:00:01.000Z',
    command: 'true',
    cwd: '/repo',
    exitCode: 0,
    durationMs: 1000,
    stdoutTail: '',
    stderrTail: '',
    failed: false,
    ...overrides,
  };
}

/** A realistic recorded session, in the order it was run. */
function recordedFixture(): TrailEntry[] {
  return [
    makeEntry({ command: 'npm install', stepId: 'install', tags: ['setup'] }),
    makeEntry({ command: 'cp .env.example .env', stepId: 'env', tags: ['setup'] }),
    makeEntry({ command: 'npm run build', stepId: 'build', tags: ['setup'] }),
    // The same install command recorded twice (retry) — must be deduped.
    makeEntry({ command: 'npm install', stepId: 'install' }),
    makeEntry({ command: 'npm test', stepId: 'test', tags: ['setup', 'check'] }),
    makeEntry({ command: 'npm run lint', stepId: 'lint', tags: ['check'] }),
    // A broken command that never succeeded — skipped, not replayed.
    makeEntry({
      command: 'npm run broken-thing',
      stepId: 'broken',
      exitCode: 1,
      failed: true,
      stderrTail: 'boom',
    }),
  ];
}

describe('stepIdFromCommand', () => {
  it('sanitizes the first word into a valid step id', () => {
    expect(stepIdFromCommand('npm install')).toBe('npm');
    expect(stepIdFromCommand('./scripts/setup.sh --fast')).toBe('scripts-setup.sh');
    expect(stepIdFromCommand('  spaced   cmd  ')).toBe('spaced');
  });
});

describe('synthesizeRunbook', () => {
  it('groups entries by recorded stepId, preserving first-appearance order', () => {
    const { runbook } = synthesizeRunbook(recordedFixture());
    expect(runbook.steps.map((s) => s.id)).toEqual([
      'install',
      'env',
      'build',
      'test',
      'lint',
    ]);
  });

  it('dedupes repeated commands within a step and reports the count', () => {
    const { runbook, duplicatesDropped } = synthesizeRunbook(recordedFixture());
    const install = runbook.steps.find((s) => s.id === 'install');
    expect(install?.commands).toEqual(['npm install']);
    expect(duplicatesDropped).toBe(1);
  });

  it('skips failed entries instead of replaying them', () => {
    const { runbook, skippedFailedEntries } = synthesizeRunbook(recordedFixture());
    expect(runbook.steps.map((s) => s.id)).not.toContain('broken');
    expect(skippedFailedEntries).toBe(1);
  });

  it('infers verify hooks from exit code + command shape', () => {
    const { runbook } = synthesizeRunbook(recordedFixture());
    const byId = new Map(runbook.steps.map((s) => [s.id, s]));
    // `npm test` / `npm run lint` look like checks → verify hooks.
    expect(byId.get('test')?.verify).toEqual(['npm test']);
    expect(byId.get('lint')?.verify).toEqual(['npm run lint']);
    // Plain setup commands stay commands.
    expect(byId.get('install')?.commands).toEqual(['npm install']);
    expect(byId.get('install')?.verify).toEqual([]);
    // A step whose only recorded command is a check keeps it as the command
    // so the step stays replayable, and the probe remains a verify hook.
    expect(byId.get('build')?.commands).toEqual(['npm run build']);
    expect(byId.get('build')?.verify).toEqual(['npm run build']);
  });

  it('honours recorded phase: verify entries', () => {
    const entries = [
      makeEntry({ command: 'make setup', stepId: 'setup' }),
      makeEntry({ command: 'make check', stepId: 'setup', phase: 'verify' }),
    ];
    const { runbook } = synthesizeRunbook(entries);
    expect(runbook.steps[0]?.commands).toEqual(['make setup']);
    expect(runbook.steps[0]?.verify).toEqual(['make check']);
  });

  it('verifyAll turns every successful command into a verify hook', () => {
    const entries = [makeEntry({ command: 'npm install', stepId: 'install' })];
    const { runbook } = synthesizeRunbook(entries, { verifyAll: true });
    expect(runbook.steps[0]?.commands).toEqual(['npm install']);
    expect(runbook.steps[0]?.verify).toEqual(['npm install']);
  });

  it('merges tags from all entries of a step without repeats', () => {
    const { runbook } = synthesizeRunbook(recordedFixture());
    const test = runbook.steps.find((s) => s.id === 'test');
    expect(test?.tags).toEqual(['setup', 'check']);
  });

  it('groups untagged entries by first command word', () => {
    const entries = [
      makeEntry({ command: 'git clone https://example.com/repo.git' }),
      makeEntry({ command: 'git checkout main' }),
      makeEntry({ command: 'node --version' }),
    ];
    const { runbook } = synthesizeRunbook(entries);
    expect(runbook.steps.map((s) => s.id)).toEqual(['git', 'node']);
    // `git checkout` looks like a check → verify hook; `git clone` stays a command.
    expect(runbook.steps[0]?.commands).toEqual([
      'git clone https://example.com/repo.git',
    ]);
    expect(runbook.steps[0]?.verify).toEqual(['git checkout main']);
  });

  it('throws when the log has no successful commands', () => {
    const entries = [
      makeEntry({ command: 'false', exitCode: 1, failed: true }),
    ];
    expect(() => synthesizeRunbook(entries)).toThrow(/no successful commands/);
  });

  it('throws on an empty log', () => {
    expect(() => synthesizeRunbook([])).toThrow(/no successful commands/);
  });
});

describe('synthesizeTrailYaml', () => {
  it('emits YAML that round-trips through the runbook schema', () => {
    const yaml = synthesizeTrailYaml(recordedFixture(), { name: 'Recorded trail' });
    const runbook = parseRunbookText(yaml);
    expect(runbook.name).toBe('Recorded trail');
    expect(runbook.steps.map((s) => s.id)).toEqual([
      'install',
      'env',
      'build',
      'test',
      'lint',
    ]);
    // Every step has at least one command and valid requires defaults.
    for (const step of runbook.steps) {
      expect(step.commands.length).toBeGreaterThanOrEqual(1);
      expect(step.requires).toEqual({ binaries: [], ports: [] });
    }
  });

  it('renderRunbookYaml is deterministic and re-parseable', () => {
    const { runbook } = synthesizeRunbook(recordedFixture());
    const first = renderRunbookYaml(runbook);
    const second = renderRunbookYaml(parseRunbookText(first));
    expect(second).toBe(first);
  });
});

describe('synthesize against a recorded fixture (capture store)', () => {
  let repoDir: string;

  beforeEach(async () => {
    repoDir = await mkdtemp(join(tmpdir(), 'setuptrail-synth-'));
    for (const entry of recordedFixture()) {
      await appendTrailEntry({ repoDir, entry });
    }
  });

  afterEach(async () => {
    await rm(repoDir, { recursive: true, force: true });
  });

  it('reads the recorded log back and synthesizes a valid runbook', async () => {
    const entries = await readTrailEntries(repoDir);
    expect(entries).toHaveLength(7);

    const { runbook, duplicatesDropped, skippedFailedEntries } =
      synthesizeRunbook(entries, { name: 'Fixture repo' });

    expect(runbook.steps.map((s) => s.id)).toEqual([
      'install',
      'env',
      'build',
      'test',
      'lint',
    ]);
    expect(duplicatesDropped).toBe(1);
    expect(skippedFailedEntries).toBe(1);

    const yaml = renderRunbookYaml(runbook);
    expect(yaml).toContain('id: install');
    expect(yaml).toContain('- npm install');
    // The synthesized document loads back through the real loader path.
    expect(parseRunbookText(yaml)).toEqual(runbook);
  });
});