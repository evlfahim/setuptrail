/**
 * Tests for the failure classifier and fix-hint library (step 9).
 *
 * Verifies classification over recorded failure logs (real-world-shaped
 * stderr tails) for every category: port in use, missing binary, version
 * mismatch, lockfile change, network offline, timeout and unknown — plus
 * the extraction helpers and the replay/step/trail adapters.
 */
import { describe, expect, it } from 'vitest';
import {
  classifyCommandResult,
  classifyFailure,
  classifyStepResult,
  classifyTrailEntry,
  extractHost,
  extractMissingBinary,
  extractPort,
  extractRequiredVersion,
  lockfileChangeHint,
  missingBinaryHint,
  networkOfflineHint,
  portInUseHint,
  timeoutHint,
  versionMismatchHint,
  type CommandResult,
  type StepResult,
  type TrailEntry,
} from '@setuptrail/core';

/** Build a failed CommandResult from output tails. */
function failedCommand(
  command: string,
  tails: { stdout?: string; stderrTail?: string; exitCode?: number; timedOut?: boolean },
): CommandResult {
  return {
    command,
    phase: 'command',
    exitCode: tails.exitCode ?? 1,
    durationMs: 120,
    stdoutTail: tails.stdout ?? '',
    stderrTail: tails.stderrTail ?? '',
    failed: true,
    timedOut: tails.timedOut ?? false,
  };
}

describe('classifyFailure — recorded failure logs', () => {
  it('classifies EADDRINUSE as port-in-use and extracts the port', () => {
    const result = classifyFailure({
      command: 'npm run dev',
      exitCode: 1,
      stderrTail: [
        '> app@0.1.0 dev',
        '> vite',
        'error when starting dev server:',
        'Error: listen EADDRINUSE: address already in use 127.0.0.1:5173',
        '    at Server.setupListenHandle [as _listen2] (node:net:1903:16)',
      ].join('\n'),
    });
    expect(result.kind).toBe('port-in-use');
    expect(result.hint.summary).toContain('5173');
    expect(result.hint.commands.some((c) => c.includes('5173'))).toBe(true);
    expect(result.matchedPattern).not.toBeNull();
  });

  it('classifies "address already in use" without EADDRINUSE code', () => {
    const result = classifyFailure({
      command: 'node server.js',
      exitCode: 1,
      stderrTail: 'Error: bind failed: address already in use :::3000',
    });
    expect(result.kind).toBe('port-in-use');
    expect(result.hint.summary).toContain('3000');
  });

  it('classifies "command not found" as missing-binary and extracts the name', () => {
    const result = classifyFailure({
      command: 'docker compose up -d',
      exitCode: 127,
      stderrTail: 'bash: line 1: docker: command not found',
    });
    expect(result.kind).toBe('missing-binary');
    expect(result.hint.summary).toContain('docker');
    expect(result.hint.commands.some((c) => c.includes('docker'))).toBe(true);
  });

  it('classifies Windows-style not-recognized errors as missing-binary', () => {
    const result = classifyFailure({
      command: 'pnpm build',
      exitCode: 1,
      stderrTail:
        "'pnpm' is not recognized as an internal or external command, operable program or batch file.",
    });
    expect(result.kind).toBe('missing-binary');
    expect(result.hint.summary).toContain('pnpm');
  });

  it('classifies EBADENGINE as version-mismatch and extracts required version', () => {
    const result = classifyFailure({
      command: 'npm ci',
      exitCode: 1,
      stderrTail: [
        'npm WARN EBADENGINE Unsupported engine {',
        'npm WARN EBADENGINE   package: "app@1.0.0",',
        'npm WARN EBADENGINE   required: { node: ">=20.11.0" },',
        'npm WARN EBADENGINE   current: { node: "v18.19.0" }',
        'npm WARN EBADENGINE }',
      ].join('\n'),
    });
    expect(result.kind).toBe('version-mismatch');
    expect(result.hint.summary).toContain('20.11.0');
    expect(result.hint.commands.some((c) => c.includes('nvm'))).toBe(true);
  });

  it('classifies "requires node >=" errors as version-mismatch', () => {
    const result = classifyFailure({
      command: 'npm run build',
      exitCode: 1,
      stderrTail: 'error: this package requires node >= 22.0.0, you are on v20.11.0',
    });
    expect(result.kind).toBe('version-mismatch');
    expect(result.hint.summary).toContain('22.0.0');
  });

  it('classifies npm ci out-of-sync as lockfile-change', () => {
    const result = classifyFailure({
      command: 'npm ci',
      exitCode: 1,
      stderrTail: [
        'npm error code EUSAGE',
        'npm error',
        'npm error `npm ci` can only install packages when your package.json and package-lock.json are in sync.',
        'npm error Missing: lodash@4.17.21 from lock file',
      ].join('\n'),
    });
    expect(result.kind).toBe('lockfile-change');
    expect(result.hint.commands).toContain('npm install');
  });

  it('classifies pnpm outdated lockfile as lockfile-change', () => {
    const result = classifyFailure({
      command: 'pnpm install --frozen-lockfile',
      exitCode: 1,
      stderrTail:
        'ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with "frozen-lockfile" because pnpm-lock.yaml is not up to date with package.json',
    });
    expect(result.kind).toBe('lockfile-change');
  });

  it('classifies ENOTFOUND registry errors as network-offline and extracts host', () => {
    const result = classifyFailure({
      command: 'npm ci',
      exitCode: 1,
      stderrTail: [
        'npm error code ENOTFOUND',
        'npm error syscall getaddrinfo',
        'npm error network An error was trying to fetch from registry.npmjs.org',
        'npm error network getaddrinfo ENOTFOUND registry.npmjs.org',
      ].join('\n'),
    });
    expect(result.kind).toBe('network-offline');
    expect(result.hint.summary).toContain('registry.npmjs.org');
  });

  it('classifies ECONNREFUSED to a registry as network-offline', () => {
    const result = classifyFailure({
      command: 'npm install',
      exitCode: 1,
      stderrTail:
        'FetchError: request to https://registry.npmjs.org/left-pad failed, reason: connect ECONNREFUSED 104.16.0.1:443',
    });
    expect(result.kind).toBe('network-offline');
  });

  it('classifies timed-out commands as timeout regardless of output', () => {
    const result = classifyFailure({
      command: 'npm run build',
      exitCode: null,
      timedOut: true,
      stderrTail: 'building...',
    });
    expect(result.kind).toBe('timeout');
    expect(result.timedOut).toBe(true);
    expect(result.hint.summary).toContain('timeout');
  });

  it('classifies unrecognized failures as unknown with the exit code', () => {
    const result = classifyFailure({
      command: 'make test',
      exitCode: 2,
      stderrTail: 'make: *** [test] Error 2',
    });
    expect(result.kind).toBe('unknown');
    expect(result.hint.summary).toContain('2');
    expect(result.matchedPattern).toBeNull();
  });

  it('prefers stderr over stdout when both contain patterns', () => {
    const result = classifyFailure({
      command: 'npm run dev',
      exitCode: 1,
      stdout: 'command not found (mentioned in docs)',
      stderrTail: 'Error: listen EADDRINUSE: address already in use 0.0.0.0:8080',
    });
    expect(result.kind).toBe('port-in-use');
    expect(result.hint.summary).toContain('8080');
  });
});

describe('extraction helpers', () => {
  it('extractPort handles several shapes', () => {
    expect(extractPort('EADDRINUSE: address already in use 127.0.0.1:5173')).toBe(5173);
    expect(extractPort('Port 3000 is already in use')).toBe(3000);
    expect(extractPort('nothing here')).toBeNull();
  });

  it('extractMissingBinary handles sh/bash and windows shapes', () => {
    expect(extractMissingBinary('bash: docker: command not found')).toBe('docker');
    expect(extractMissingBinary("zsh: psql: command not found")).toBe('psql');
    expect(extractMissingBinary('all good')).toBeNull();
  });

  it('extractRequiredVersion handles engine blocks and prose', () => {
    expect(extractRequiredVersion('requires node >= 20.11.0')).toBe('20.11.0');
    expect(extractRequiredVersion('wanted v22.12.0 but has v20.11.0')).toBe('22.12.0');
    expect(extractRequiredVersion('no version info')).toBeNull();
  });

  it('extractHost finds registry hosts', () => {
    expect(extractHost('getaddrinfo ENOTFOUND registry.npmjs.org')).toBe(
      'registry.npmjs.org',
    );
    expect(extractHost('request to https://registry.yarnpkg.com/foo failed')).toBe(
      'registry.yarnpkg.com',
    );
    expect(extractHost('no host')).toBeNull();
  });
});

describe('hint builders', () => {
  it('each builder produces a summary and commands', () => {
    for (const hint of [
      portInUseHint(5173),
      missingBinaryHint('docker'),
      versionMismatchHint('20.11.0'),
      lockfileChangeHint(),
      networkOfflineHint('registry.npmjs.org'),
      timeoutHint('npm run build'),
    ]) {
      expect(hint.summary.length).toBeGreaterThan(0);
      expect(Array.isArray(hint.commands)).toBe(true);
    }
    expect(portInUseHint(null).summary).toContain('<PORT>');
    expect(missingBinaryHint(null).summary).toContain('<BINARY>');
    expect(versionMismatchHint(null).summary).toContain('<VERSION>');
  });
});

describe('adapters over replay/step/trail records', () => {
  it('classifyCommandResult maps a CommandResult', () => {
    const result = classifyCommandResult(
      failedCommand('npm run dev', {
        stderrTail: 'Error: listen EADDRINUSE: address already in use 127.0.0.1:5173',
      }),
    );
    expect(result.kind).toBe('port-in-use');
    expect(result.command).toBe('npm run dev');
    expect(result.exitCode).toBe(1);
  });

  it('classifyStepResult returns null for passing steps and the failure for failed ones', () => {
    const passing: StepResult = {
      stepId: 'install',
      status: 'passed',
      commands: [],
      verifyCommands: [],
      plannedCommands: [],
      durationMs: 10,
    };
    expect(classifyStepResult(passing)).toBeNull();

    const failing: StepResult = {
      stepId: 'serve',
      status: 'failed',
      commands: [
        failedCommand('npm run dev', {
          stderrTail: 'bash: line 1: docker: command not found',
        }),
      ],
      verifyCommands: [],
      plannedCommands: [],
      durationMs: 10,
      error: 'command exited with code 127: npm run dev',
    };
    const classified = classifyStepResult(failing);
    expect(classified?.kind).toBe('missing-binary');
    expect(classified?.hint.summary).toContain('docker');
  });

  it('classifyTrailEntry classifies failed trail entries only', () => {
    const ok: TrailEntry = {
      v: 1,
      startedAt: '2026-12-10T00:00:00.000Z',
      finishedAt: '2026-12-10T00:00:01.000Z',
      command: 'npm ci',
      cwd: '/repo',
      exitCode: 0,
      durationMs: 1000,
      stdoutTail: 'added 100 packages',
      stderrTail: '',
      failed: false,
    };
    expect(classifyTrailEntry(ok)).toBeNull();

    const bad: TrailEntry = {
      ...ok,
      exitCode: 1,
      stderrTail:
        'npm error `npm ci` can only install packages when your package.json and package-lock.json are in sync.',
      failed: true,
    };
    expect(classifyTrailEntry(bad)?.kind).toBe('lockfile-change');
  });
});