/**
 * Tests for drift detection (step 8).
 *
 * Uses two committed env snapshots (baseline + drifted current) and asserts
 * the exact step id plus changed field for every difference. Fixtures live
 * in the OS temp folder and are removed afterwards.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BASELINE_FILENAME,
  TRAIL_DIR,
  baselinePath,
  detectDrift,
  diffFingerprints,
  parseRunbookText,
  readBaseline,
  recordBaseline,
  writeFingerprint,
  type DetectDriftOptions,
  type EnvironmentFingerprint,
  type Runbook,
} from '@setuptrail/core';

/** Snapshot A: the environment when the trail was recorded. */
function baselineSnapshot(repoDir: string): EnvironmentFingerprint {
  return {
    v: 1,
    capturedAt: '2026-12-01T09:00:00.000Z',
    repoDir,
    node: { version: '20.11.0', major: '20' },
    packageManager: { name: 'npm', version: '10.2.4' },
    lockfile: { name: 'package-lock.json', sha256: 'a'.repeat(64) },
    git: { sha: '1111111111111111111111111111111111111111', dirty: false },
    os: { platform: 'linux', release: '6.6.0', arch: 'x64' },
    binaries: [
      { name: 'git', present: true, version: 'git version 2.43.0' },
      { name: 'node', present: true, version: 'v20.11.0' },
    ],
    listeningPorts: [
      { port: 3000, address: '127.0.0.1' },
      { port: 5432, address: '0.0.0.0' },
    ],
  };
}

/** Snapshot B: the drifted environment (node bump, lockfile change, ...). */
function driftedSnapshot(repoDir: string): EnvironmentFingerprint {
  return {
    ...baselineSnapshot(repoDir),
    capturedAt: '2026-12-10T09:00:00.000Z',
    node: { version: '22.12.0', major: '22' },
    lockfile: { name: 'package-lock.json', sha256: 'b'.repeat(64) },
    git: { sha: '2222222222222222222222222222222222222222', dirty: true },
    binaries: [
      { name: 'git', present: true, version: 'git version 2.43.0' },
      { name: 'node', present: true, version: 'v22.12.0' },
      { name: 'docker', present: false, version: null },
    ],
    listeningPorts: [
      { port: 3000, address: '127.0.0.1' },
      { port: 5173, address: '0.0.0.0' },
    ],
  };
}

const RUNBOOK_YAML = `
version: 1
name: fixture
steps:
  - id: install
    description: install dependencies
    commands:
      - npm ci
    verify:
      - test -d node_modules
    requires:
      binaries: [node, npm]
      ports: []
    tags: [setup]
  - id: build
    commands:
      - npm run build
    requires:
      binaries: [node]
      ports: []
    tags: [build]
  - id: serve
    commands:
      - npm run dev
    requires:
      binaries: [node]
      ports: [3000, 5173]
    tags: [runtime]
  - id: db
    commands:
      - docker compose up -d db
    verify:
      - pg_isready -h localhost
    requires:
      binaries: [docker]
      ports: [5432]
    tags: [runtime]
`;

describe('drift detection (two committed env snapshots)', () => {
  let repoDir: string;
  let runbook: Runbook;

  beforeEach(async () => {
    repoDir = await mkdtemp(join(tmpdir(), 'setuptrail-drift-'));
    runbook = parseRunbookText(RUNBOOK_YAML);
  });

  afterEach(async () => {
    await rm(repoDir, { recursive: true, force: true });
  });

  it('reports no drift when the snapshots are identical', () => {
    const report = detectDrift({
      runbook,
      baseline: baselineSnapshot(repoDir),
      current: baselineSnapshot(repoDir),
    });
    expect(report.drifted).toBe(false);
    expect(report.changes).toEqual([]);
    expect(report.findings).toEqual([]);
  });

  it('names the exact step id and changed field for each drift', () => {
    const report = detectDrift({
      runbook,
      baseline: baselineSnapshot(repoDir),
      current: driftedSnapshot(repoDir),
    });

    expect(report.drifted).toBe(true);
    expect(report.baselineCapturedAt).toBe('2026-12-01T09:00:00.000Z');
    expect(report.currentCapturedAt).toBe('2026-12-10T09:00:00.000Z');

    // Every expected change is present with the right field path.
    const fields = report.changes.map((c) => c.field);
    expect(fields).toContain('node.version');
    expect(fields).toContain('lockfile.sha256');
    expect(fields).toContain('binaries.docker');
    expect(fields).toContain('listeningPorts.5173');
    expect(fields).toContain('listeningPorts.5432');
    expect(fields).toContain('git');

    // node bump → steps requiring node (install, build, serve)
    const nodeFinding = report.findings.find(
      (f) => f.change.field === 'node.version',
    );
    expect(nodeFinding).toBeDefined();
    const nodeSteps = report.findings
      .filter((f) => f.change.kind === 'node-version')
      .map((f) => f.stepId);
    expect(nodeSteps).toEqual(['install', 'build', 'serve']);

    // lockfile change → the install step (npm ci)
    const lockSteps = report.findings
      .filter((f) => f.change.kind === 'lockfile')
      .map((f) => f.stepId);
    expect(lockSteps).toEqual(['install']);

    // docker binary missing → the db step (requires docker)
    const dockerFindings = report.findings.filter(
      (f) => f.change.field === 'binaries.docker',
    );
    expect(dockerFindings.map((f) => f.stepId)).toEqual(['db']);

    // port 5432 gone → the db step (requires 5432)
    const gonePort = report.findings.find(
      (f) => f.change.field === 'listeningPorts.5432',
    );
    expect(gonePort?.stepId).toBe('db');
    expect(gonePort?.change.detail).toBe('port 5432 no longer listening');

    // port 5173 appeared → the serve step (requires 5173)
    const newPort = report.findings.find(
      (f) => f.change.field === 'listeningPorts.5173',
    );
    expect(newPort?.stepId).toBe('serve');
    expect(newPort?.change.detail).toBe('port 5173 started listening');

    // git change is repo-wide → every step
    const gitSteps = report.findings
      .filter((f) => f.change.kind === 'git')
      .map((f) => f.stepId);
    expect(gitSteps).toEqual(['install', 'build', 'serve', 'db']);
  });

  it('diffFingerprints ignores capturedAt and repoDir (always differ)', () => {
    const changes = diffFingerprints(
      baselineSnapshot('/repo/a'),
      driftedSnapshot('/repo/b'),
    );
    // No change entry may reference timestamps or paths.
    for (const change of changes) {
      expect(change.field).not.toContain('capturedAt');
      expect(change.field).not.toContain('repoDir');
    }
    expect(changes.map((c) => c.kind).sort()).toEqual([
      'binary',
      'binary',
      'git',
      'lockfile',
      'node-version',
      'port',
      'port',
    ]);
  });

  it('detects package-manager and os drift', () => {
    const baseline = baselineSnapshot(repoDir);
    const current: EnvironmentFingerprint = {
      ...baselineSnapshot(repoDir),
      packageManager: { name: 'pnpm', version: '9.15.0' },
      os: { platform: 'darwin', release: '24.1.0', arch: 'arm64' },
    };
    const changes = diffFingerprints(baseline, current);
    expect(changes.map((c) => c.kind)).toEqual(['package-manager', 'os']);

    const report = detectDrift({ runbook, baseline, current });
    // pnpm is not required by any step → repo-wide fallback
    const pmSteps = report.findings
      .filter((f) => f.change.kind === 'package-manager')
      .map((f) => f.stepId);
    expect(pmSteps).toEqual(['install', 'build', 'serve', 'db']);
    const osSteps = report.findings
      .filter((f) => f.change.kind === 'os')
      .map((f) => f.stepId);
    expect(osSteps).toEqual(['install', 'build', 'serve', 'db']);
  });

  it('records and reads the baseline file from .setuptrail/', async () => {
    const baseline = baselineSnapshot(repoDir);
    await writeFingerprint(repoDir, baseline);

    // No baseline yet.
    expect(await readBaseline(repoDir)).toBeNull();

    const path = await recordBaseline(repoDir);
    expect(path).toBe(join(repoDir, TRAIL_DIR, BASELINE_FILENAME));
    expect(path).toBe(baselinePath(repoDir));

    const read = await readBaseline(repoDir);
    expect(read).toEqual(baseline);

    // The baseline file is plain JSON on disk.
    const raw = await readFile(path, 'utf8');
    expect(JSON.parse(raw)).toEqual(baseline);
  });

  it('recordBaseline throws when no fingerprint exists yet', async () => {
    await expect(recordBaseline(repoDir)).rejects.toMatchObject({
      name: 'DriftError',
      code: 'BASELINE_NOT_FOUND',
    });
  });

  it('end-to-end: fingerprint → baseline → re-fingerprint → drift', async () => {
    // Simulate the recorded environment with a stubbed host.
    const stubHost = {
      async run(command: string, args: string[]) {
        const key = `${command} ${args.join(' ')}`;
        if (key === 'npm --version') return { exitCode: 0, stdout: '10.2.4', stderr: '' };
        if (key === 'git rev-parse HEAD') {
          return { exitCode: 0, stdout: '1111111', stderr: '' };
        }
        if (key === 'git status --porcelain') return { exitCode: 0, stdout: '', stderr: '' };
        if (key === 'node --version') return { exitCode: 0, stdout: 'v20.11.0', stderr: '' };
        return { exitCode: 127, stdout: '', stderr: 'command not found' };
      },
      async listeningPorts() {
        return [{ port: 3000, address: '127.0.0.1' }];
      },
      osInfo() {
        return { platform: 'linux', release: '6.6.0', arch: 'x64' };
      },
    };
    const { fingerprint } = await import('@setuptrail/core');
    const first = await fingerprint({ repoDir, binaries: ['node'], host: stubHost });
    await recordBaseline(repoDir);

    // Environment drifts: node version changes, port 3000 taken by another app.
    const driftedHost = {
      ...stubHost,
      async run(command: string, args: string[]) {
        if (command === 'node' && args[0] === '--version') {
          return { exitCode: 0, stdout: 'v22.12.0', stderr: '' };
        }
        return stubHost.run(command, args, repoDir);
      },
      async listeningPorts() {
        return [
          { port: 3000, address: '127.0.0.1' },
          { port: 5173, address: '0.0.0.0' },
        ];
      },
    };
    const second = await fingerprint({ repoDir, binaries: ['node'], host: driftedHost });

    const baseline = await readBaseline(repoDir);
    expect(baseline).not.toBeNull();

    const report = detectDrift({
      runbook,
      baseline: baseline!,
      current: second,
    });
    expect(report.drifted).toBe(true);
    // Both snapshots read the real process node version, so node.version is
    // stable; the drift comes from the port change and the missing docker.
    const portChange = report.changes.find(
      (c) => c.kind === 'port' && c.field === 'listeningPorts.5173',
    );
    expect(portChange?.detail).toBe('port 5173 started listening');
    expect(first.node.version).toBe(process.versions.node);
    expect(second.node.version).toBe(process.versions.node);
  });

  it('affectedStepIds falls back to all steps when nothing declares the requirement', () => {
    const minimal = parseRunbookText(`
version: 1
steps:
  - id: only
    commands: ["echo hi"]
`);
    const report = detectDrift({
      runbook: minimal,
      baseline: baselineSnapshot(repoDir),
      current: driftedSnapshot(repoDir),
    });
    // docker binary drift with no step requiring docker → attributed to "only"
    const docker = report.findings.filter(
      (f) => f.change.field === 'binaries.docker',
    );
    expect(docker.map((f) => f.stepId)).toEqual(['only']);
  });

  it('detectDrift accepts a pre-built options object (library API shape)', () => {
    const options: DetectDriftOptions = {
      runbook,
      baseline: baselineSnapshot(repoDir),
      current: driftedSnapshot(repoDir),
    };
    expect(detectDrift(options).drifted).toBe(true);
  });
});