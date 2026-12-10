/**
 * Report renderer tests (step 10).
 *
 * Replays a fixture repo in the OS temp folder (step 3 fails with a
 * "command not found" style error) and asserts the markdown + JSON reports
 * carry the failing step, command, exit code, log tail and fix hint. The
 * markdown output is checked against a committed snapshot.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildReport,
  detectDrift,
  formatDuration,
  loadRunbook,
  replay,
  renderJson,
  renderMarkdown,
  renderReport,
  type DriftReport,
  type EnvironmentFingerprint,
  type ReplayResult,
  type Runbook,
  type TrailReport,
} from '@setuptrail/core';

let repoDir: string;
let runbook: Runbook;
let failedResult: ReplayResult;
let passedResult: ReplayResult;

const FIXTURE_RUNBOOK = `
version: 1
name: report-fixture
steps:
  - id: install
    description: install dependencies
    commands:
      - 'node -e "console.log(''installed ok'')"'
    verify:
      - 'node -e "process.exit(0)"'
    tags: [setup]
  - id: build
    description: compile the project
    commands:
      - 'node -e "console.log(''compiling'')"'
      - 'node -e "console.error(''sh: 1: docker: command not found''); process.exit(127)"'
    tags: [build]
  - id: serve
    commands:
      - 'node -e "console.log(''serving'')"'
    tags: [runtime]
`;

beforeAll(async () => {
  repoDir = await mkdtemp(join(tmpdir(), 'setuptrail-report-'));
  await writeFile(join(repoDir, 'trail.yaml'), FIXTURE_RUNBOOK, 'utf8');
  runbook = await loadRunbook(repoDir);
  failedResult = await replay({ repoDir, runbook, record: false });
  passedResult = await replay({
    repoDir,
    runbook,
    record: false,
    only: ['setup'],
  });
});

afterAll(async () => {
  await rm(repoDir, { recursive: true, force: true });
});

describe('buildReport', () => {
  it('marks a failing replay as not ok with the fail-fast step id', () => {
    const report = buildReport({ result: failedResult, runbook });
    expect(report.v).toBe(1);
    expect(report.ok).toBe(false);
    expect(report.failedStepId).toBe('build');
    expect(report.steps.map((s) => s.stepId)).toEqual([
      'install',
      'build',
      'serve',
    ]);
  });

  it('captures the failing step, command, exit code and log tail', () => {
    const report = buildReport({ result: failedResult, runbook });
    expect(report.failure).not.toBeNull();
    const f = report.failure!;
    expect(f.stepId).toBe('build');
    expect(f.command).toContain('docker');
    expect(f.exitCode).toBe(127);
    expect(f.phase).toBe('command');
    expect(f.timedOut).toBe(false);
    expect(f.stderrTail).toContain('docker: command not found');
  });

  it('classifies the failure and attaches a fix hint', () => {
    const report = buildReport({ result: failedResult, runbook });
    expect(report.failure!.kind).toBe('missing-binary');
    expect(report.failure!.hint.summary).toContain('docker');
    expect(report.failure!.hint.commands.length).toBeGreaterThan(0);
  });

  it('enriches step summaries with runbook descriptions and tags', () => {
    const report = buildReport({ result: failedResult, runbook });
    const install = report.steps.find((s) => s.stepId === 'install')!;
    expect(install.description).toBe('install dependencies');
    expect(install.tags).toEqual(['setup']);
    expect(install.status).toBe('passed');
    expect(install.verifyCount).toBe(1);
    const serve = report.steps.find((s) => s.stepId === 'serve')!;
    expect(serve.status).toBe('skipped');
    expect(serve.skipReason).toBe('fail-fast');
  });

  it('reports no failure for a passing replay', () => {
    const report = buildReport({ result: passedResult, runbook });
    expect(report.ok).toBe(true);
    expect(report.failedStepId).toBeNull();
    expect(report.failure).toBeNull();
    expect(report.drift).toBeNull();
  });

  it('includes a drift section when a drift report is provided', () => {
    const baseline: EnvironmentFingerprint = {
      v: 1,
      capturedAt: '2026-12-01T09:00:00.000Z',
      repoDir,
      node: { version: '20.11.0', major: '20' },
      packageManager: { name: 'npm', version: '10.2.4' },
      lockfile: { name: 'package-lock.json', sha256: 'a'.repeat(64) },
      git: { sha: '1'.repeat(40), dirty: false },
      os: { platform: 'linux', release: '6.6.0', arch: 'x64' },
      binaries: [{ name: 'node', present: true, version: 'v20.11.0' }],
      listeningPorts: [],
    };
    const current: EnvironmentFingerprint = {
      ...baseline,
      capturedAt: '2026-12-10T09:00:00.000Z',
      node: { version: '22.12.0', major: '22' },
    };
    const drift: DriftReport = detectDrift({ runbook, baseline, current });
    const report = buildReport({ result: passedResult, runbook, drift });
    expect(report.drift).not.toBeNull();
    expect(report.drift!.drifted).toBe(true);
    expect(report.drift!.findings.some((f) => f.field === 'node.version')).toBe(
      true,
    );
    expect(report.drift!.baselineCapturedAt).toBe(baseline.capturedAt);
    expect(report.drift!.currentCapturedAt).toBe(current.capturedAt);
  });
});

describe('renderJson', () => {
  it('produces valid JSON matching the structured report', () => {
    const report = buildReport({ result: failedResult, runbook });
    const json = renderJson(report);
    const parsed = JSON.parse(json) as TrailReport;
    expect(parsed).toEqual(report);
    expect(parsed.failure!.kind).toBe('missing-binary');
    expect(json.endsWith('\n')).toBe(true);
  });

  it('serialises nulls (not undefined) for absent failure/drift', () => {
    const report = buildReport({ result: passedResult, runbook });
    const parsed = JSON.parse(renderJson(report)) as Record<string, unknown>;
    expect(parsed.failure).toBeNull();
    expect(parsed.drift).toBeNull();
    expect(parsed.failedStepId).toBeNull();
  });
});

describe('renderMarkdown', () => {
  it('matches the committed snapshot for a failing replay', () => {
    const report = buildReport({ result: failedResult, runbook });
    const markdown = renderMarkdown(report);
    // Committed snapshot: stable parts only (timestamps/durations vary).
    const normalized = markdown
      .replace(/"startedAt"|"finishedAt"/g, '')
      .replace(/^(- \*\*(?:Started|Finished):\*\*).*$/gm, '$1 <timestamp>')
      .replace(/^(- \*\*Duration:\*\*).*$/gm, '$1 <duration>')
      .replace(/\| \d+(?:\.\d+)?(?:ms|s) \|$/gm, '| <duration> |')
      .replace(/\*\*Duration:\*\* \d+(?:\.\d+)?(?:ms|s)/g, '**Duration:** <duration>');
    expect(normalized).toMatchInlineSnapshot(`
      "# SetupTrail report

      > ❌ **Replay failed** at step \`build\`.

      ## Summary

      - **Started:** <timestamp>
      - **Finished:** <timestamp>
      - **Duration:** <duration>
      - **Steps:** 3 total — 1 passed, 1 failed, 1 skipped, 0 dry-run

      ## Failure

      - **Step:** \`build\`
      - **Command:** \`node -e "console.error('sh: 1: docker: command not found'); process.exit(127)"\`
      - **Phase:** setup command
      - **Exit code:** 127
      - **Timed out:** no
      - **Duration:** <duration>
      - **Failure kind:** \`missing-binary\`

      ### Fix hint

      > Required binary "docker" is not installed or not on PATH.

      - \`command -v docker || echo "install docker first"\`
      - \`npm i -g docker\`

      Install the binary (or add it to PATH). For versioned toolchains prefer nvm/volta so the whole team matches.

      ### stderr tail

      \`\`\`text
      sh: 1: docker: command not found
      \`\`\`

      ### stdout tail

      _(no output)_

      ## Steps

      | Step | Status | Commands | Verify | Duration |
      | --- | --- | --- | --- | --- |
      | \`install\` | ✅ passed | 1 | 1 | <duration> |
      | \`build\` | ❌ failed | 2 | 0 | <duration> |
      | \`serve\` | ⏭️ skipped (fail-fast) | 0 | 0 | <duration> |
      "
    `);
  });

  it('renders a passing replay with the green banner and no failure section', () => {
    const report = buildReport({ result: passedResult, runbook });
    const markdown = renderMarkdown(report);
    expect(markdown).toContain('✅ **All steps passed.**');
    expect(markdown).not.toContain('## Failure');
    expect(markdown).toContain('| `install` | ✅ passed |');
  });

  it('renders the dry-run banner for dry-run replays', async () => {
    const dry = await replay({ repoDir, runbook, dryRun: true, record: false });
    const markdown = renderMarkdown(buildReport({ result: dry, runbook }));
    expect(markdown).toContain('🧪 **Dry run**');
    expect(markdown).toContain('🧪 dry-run');
  });

  it('renders a drift section with per-step findings', () => {
    const baseline: EnvironmentFingerprint = {
      v: 1,
      capturedAt: '2026-12-01T09:00:00.000Z',
      repoDir,
      node: { version: '20.11.0', major: '20' },
      packageManager: { name: 'npm', version: '10.2.4' },
      lockfile: { name: 'package-lock.json', sha256: 'a'.repeat(64) },
      git: { sha: '1'.repeat(40), dirty: false },
      os: { platform: 'linux', release: '6.6.0', arch: 'x64' },
      binaries: [{ name: 'node', present: true, version: 'v20.11.0' }],
      listeningPorts: [],
    };
    const current: EnvironmentFingerprint = {
      ...baseline,
      capturedAt: '2026-12-10T09:00:00.000Z',
      node: { version: '22.12.0', major: '22' },
    };
    const drift = detectDrift({ runbook, baseline, current });
    const markdown = renderMarkdown(
      buildReport({ result: passedResult, runbook, drift }),
    );
    expect(markdown).toContain('## Drift');
    expect(markdown).toContain('Environment drifted since the baseline');
    expect(markdown).toContain('`node.version`');
  });

  it('renders "no drift" when the environment matches the baseline', () => {
    const baseline: EnvironmentFingerprint = {
      v: 1,
      capturedAt: '2026-12-01T09:00:00.000Z',
      repoDir,
      node: { version: '20.11.0', major: '20' },
      packageManager: { name: 'npm', version: '10.2.4' },
      lockfile: { name: 'package-lock.json', sha256: 'a'.repeat(64) },
      git: { sha: '1'.repeat(40), dirty: false },
      os: { platform: 'linux', release: '6.6.0', arch: 'x64' },
      binaries: [{ name: 'node', present: true, version: 'v20.11.0' }],
      listeningPorts: [],
    };
    const drift = detectDrift({ runbook, baseline, current: baseline });
    const markdown = renderMarkdown(
      buildReport({ result: passedResult, runbook, drift }),
    );
    expect(markdown).toContain('No drift: the current environment matches the baseline.');
  });
});

describe('renderReport', () => {
  it('produces both representations in one call', () => {
    const rendered = renderReport({ result: failedResult, runbook });
    expect(rendered.report.ok).toBe(false);
    expect(rendered.markdown).toContain('# SetupTrail report');
    expect(JSON.parse(rendered.json).failure.kind).toBe('missing-binary');
  });
});

describe('formatDuration', () => {
  it('formats sub-second and multi-second durations', () => {
    expect(formatDuration(340)).toBe('340ms');
    expect(formatDuration(1234)).toBe('1.2s');
  });
});