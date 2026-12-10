/**
 * Scheduling tests (step 12): verifyRepo passes, watchRepo re-runs on
 * lockfile/config changes, and scheduleEntry cron/launchd text (the cron
 * text lives in schedule.test.ts).
 */

import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  fingerprint,
  loadRunbook,
  recordBaseline,
  requiredBinaries,
  verifyRepo,
  watchRepo,
  writeFingerprint,
  type VerifyOutcome,
} from './index.js';

let repoDir: string;

const FIXTURE_RUNBOOK = `
version: 1
name: fixture
steps:
  - id: install
    commands:
      - node -e "require('fs').writeFileSync('side-effect.txt', 'installed')"
    requires:
      binaries: [node]
    tags: [setup]
  - id: build
    commands:
      - node -e "require('fs').appendFileSync('side-effect.txt', '\\nbuild')"
    tags: [build]
`;

beforeAll(async () => {
  repoDir = await mkdtemp(join(tmpdir(), 'setuptrail-schedule-'));
  await writeFile(join(repoDir, 'trail.yaml'), FIXTURE_RUNBOOK, 'utf8');
});

afterAll(async () => {
  await rm(repoDir, { recursive: true, force: true });
});

describe('requiredBinaries', () => {
  it('collects deduplicated sorted binaries from all steps', async () => {
    const runbook = await loadRunbook(repoDir);
    expect(requiredBinaries(runbook)).toEqual(['node']);
  });
});

describe('verifyRepo', () => {
  it('passes when every step passes and no drift exists', async () => {
    const runbook = await loadRunbook(repoDir);
    const outcome = await verifyRepo({ repoDir, runbook });
    expect(outcome.ok).toBe(true);
    expect(outcome.result.ok).toBe(true);
    expect(outcome.rendered.markdown).toContain('✅');
    expect(() => JSON.parse(outcome.rendered.json)).not.toThrow();
  });

  it('reports drift against the recorded baseline', async () => {
    // Record a baseline with a bogus node version, then verify: the
    // node.version field must show up as drift.
    const snapshot = await fingerprint({ repoDir, binaries: ['node'] });
    await writeFingerprint(repoDir, {
      ...snapshot,
      node: { version: '0.0.0', major: '0' },
    });
    await recordBaseline(repoDir);

    const runbook = await loadRunbook(repoDir);
    const outcome = await verifyRepo({ repoDir, runbook });
    expect(outcome.ok).toBe(false);
    expect(outcome.drift?.drifted).toBe(true);
    expect(outcome.drift?.changes.some((c) => c.field === 'node.version')).toBe(
      true,
    );
    expect(outcome.rendered.markdown).toContain('node.version');

    // Clean up the baseline so later tests are unaffected.
    await rm(join(repoDir, '.setuptrail'), { recursive: true, force: true });
  });
});

describe('watchRepo', () => {
  it('re-runs verification when a watched lockfile changes', async () => {
    const runbook = await loadRunbook(repoDir);
    const handle = watchRepo({ repoDir, runbook, pollMs: 25 });

    const changes: string[][] = [];
    const outcomes: VerifyOutcome[] = [];
    handle.emitter.on('change', (paths) => changes.push([...paths]));
    handle.emitter.on('verify', (outcome) => outcomes.push(outcome));

    // Wait for the initial snapshot to be taken, then touch the lockfile.
    await new Promise((resolve) => setTimeout(resolve, 60));
    await writeFile(join(repoDir, 'package-lock.json'), '{"lockfileVersion": 3}\n');

    // Wait for the poll to notice and verification to finish. Generous
    // deadline: under heavy parallel load a single spawned command can take
    // seconds, and the test must not flake on slow machines.
    const deadline = Date.now() + 25_000;
    while (outcomes.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await handle.stop();

    expect(changes.length).toBeGreaterThan(0);
    expect(changes[0]).toContain('package-lock.json');
    expect(outcomes.length).toBe(1);
    expect(outcomes[0]?.ok).toBe(true);
  });

  it('does not re-run when nothing changes', async () => {
    const runbook = await loadRunbook(repoDir);
    const handle = watchRepo({ repoDir, runbook, pollMs: 25 });

    const changes: string[][] = [];
    handle.emitter.on('change', (paths) => changes.push([...paths]));

    await new Promise((resolve) => setTimeout(resolve, 150));
    await handle.stop();

    expect(changes).toEqual([]);
  });

  it('detects mtime changes on an existing watched file', async () => {
    const runbook = await loadRunbook(repoDir);
    const watched = join(repoDir, '.nvmrc');
    await writeFile(watched, '20\n');

    const handle = watchRepo({ repoDir, runbook, pollMs: 25 });
    const changes: string[][] = [];
    handle.emitter.on('change', (paths) => changes.push([...paths]));

    await new Promise((resolve) => setTimeout(resolve, 60));
    // Backdate then forward-date the mtime to force a detected change.
    const past = new Date(Date.now() - 10_000);
    await utimes(watched, past, past);
    await writeFile(watched, '22\n');

    const deadline = Date.now() + 20_000;
    while (changes.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await handle.stop();

    expect(changes.some((paths) => paths.includes('.nvmrc'))).toBe(true);
    await rm(watched, { force: true });
  }, 60_000);
});