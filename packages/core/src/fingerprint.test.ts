/**
 * Tests for the environment fingerprinter (packages/core).
 *
 * The host is stubbed via HostAdapter: no real git, npm or port scans run.
 * Fixtures live in the OS temp folder and are removed afterwards.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ENV_FILENAME,
  TRAIL_DIR,
  detectGit,
  detectLockfile,
  detectPackageManager,
  envPath,
  fingerprint,
  parseLsofListen,
  parseNetstatListen,
  parseProcNetTcp,
  probeBinaries,
  readFingerprint,
  writeFingerprint,
  type EnvironmentFingerprint,
  type HostAdapter,
  type ListeningPort,
} from '@setuptrail/core';

/** A fully stubbed host: every command and port scan is scripted. */
function makeStubHost(overrides: Partial<HostAdapter> = {}): HostAdapter {
  return {
    async run(command, args) {
      const key = `${command} ${args.join(' ')}`;
      switch (key) {
        case 'npm --version':
          return { exitCode: 0, stdout: '10.9.2', stderr: '' };
        case 'git rev-parse HEAD':
          return { exitCode: 0, stdout: 'abc123def456', stderr: '' };
        case 'git --version':
          return { exitCode: 0, stdout: 'git version 2.43.0', stderr: '' };
        case 'git status --porcelain':
          return { exitCode: 0, stdout: '', stderr: '' };
        case 'node --version':
          return { exitCode: 0, stdout: 'v22.12.0', stderr: '' };
        case 'pnpm --version':
          return { exitCode: 0, stdout: '9.15.0', stderr: '' };
        default:
          return { exitCode: 127, stdout: '', stderr: 'command not found' };
      }
    },
    async listeningPorts() {
      return [
        { port: 5173, address: '0.0.0.0' },
        { port: 3000, address: '127.0.0.1' },
      ];
    },
    osInfo() {
      return { platform: 'linux', release: '6.6.0-stub', arch: 'x64' };
    },
    ...overrides,
  };
}

describe('fingerprint (stubbed host)', () => {
  let repoDir: string;

  beforeEach(async () => {
    repoDir = await mkdtemp(join(tmpdir(), 'setuptrail-fp-'));
    await writeFile(join(repoDir, 'package-lock.json'), '{"lockfileVersion":3}\n');
  });

  afterEach(async () => {
    await rm(repoDir, { recursive: true, force: true });
  });

  it('writes a complete snapshot to .setuptrail/env.json', async () => {
    const snapshot = await fingerprint({
      repoDir,
      binaries: ['node', 'git'],
      host: makeStubHost(),
    });

    expect(snapshot.v).toBe(1);
    expect(snapshot.repoDir).toBe(repoDir);
    expect(new Date(snapshot.capturedAt).getTime()).not.toBeNaN();

    // node version comes from the real process
    expect(snapshot.node.version).toBe(process.versions.node);
    expect(snapshot.node.major).toBe(process.versions.node.split('.')[0]);

    // package manager detected via lockfile → npm
    expect(snapshot.packageManager).toEqual({ name: 'npm', version: '10.9.2' });

    // lockfile hashed with sha256
    const expectedHash = createHash('sha256')
      .update('{"lockfileVersion":3}\n')
      .digest('hex');
    expect(snapshot.lockfile).toEqual({
      name: 'package-lock.json',
      sha256: expectedHash,
    });

    expect(snapshot.git).toEqual({ sha: 'abc123def456', dirty: false });
    expect(snapshot.os).toEqual({
      platform: 'linux',
      release: '6.6.0-stub',
      arch: 'x64',
    });

    // binaries probed and sorted
    expect(snapshot.binaries).toEqual([
      { name: 'git', present: true, version: 'git version 2.43.0' },
      { name: 'node', present: true, version: 'v22.12.0' },
    ]);

    // ports sorted ascending
    expect(snapshot.listeningPorts.map((p) => p.port)).toEqual([3000, 5173]);

    // The file exists on disk with the same content.
    const raw = await readFile(envPath(repoDir), 'utf8');
    expect(JSON.parse(raw)).toEqual(snapshot);
    expect(envPath(repoDir)).toBe(join(repoDir, TRAIL_DIR, ENV_FILENAME));
  });

  it('reports missing binaries and a dirty git tree', async () => {
    const host = makeStubHost({
      async run(command, args) {
        const key = `${command} ${args.join(' ')}`;
        if (key === 'git rev-parse HEAD') {
          return { exitCode: 0, stdout: 'deadbeef', stderr: '' };
        }
        if (key === 'git status --porcelain') {
          return { exitCode: 0, stdout: ' M package-lock.json\n', stderr: '' };
        }
        if (key === 'docker --version') {
          return { exitCode: 127, stdout: '', stderr: 'command not found' };
        }
        return makeStubHost().run(command, args, repoDir);
      },
    });

    const snapshot = await fingerprint({
      repoDir,
      binaries: ['docker'],
      host,
    });

    expect(snapshot.binaries).toEqual([
      { name: 'docker', present: false, version: null },
    ]);
    expect(snapshot.git).toEqual({ sha: 'deadbeef', dirty: true });
  });

  it('handles a repo with no lockfile and no git', async () => {
    await rm(join(repoDir, 'package-lock.json'));
    const host = makeStubHost({
      async run(command, args) {
        if (command === 'git') return { exitCode: 128, stdout: '', stderr: 'not a git repo' };
        return makeStubHost().run(command, args, repoDir);
      },
    });

    const snapshot = await fingerprint({ repoDir, host });
    expect(snapshot.lockfile).toEqual({ name: null, sha256: null });
    expect(snapshot.git).toEqual({ sha: null, dirty: false });
  });

  it('detects pnpm from pnpm-lock.yaml', async () => {
    await rm(join(repoDir, 'package-lock.json'));
    await writeFile(join(repoDir, 'pnpm-lock.yaml'), 'lockfileVersion: "9.0"\n');

    const lockfile = await detectLockfile(repoDir);
    expect(lockfile.name).toBe('pnpm-lock.yaml');

    const pm = await detectPackageManager(makeStubHost(), repoDir);
    expect(pm).toEqual({ name: 'pnpm', version: '9.15.0' });
  });

  it('readFingerprint round-trips a written snapshot and returns null when absent', async () => {
    expect(await readFingerprint(repoDir)).toBeNull();

    const snapshot = await fingerprint({ repoDir, host: makeStubHost() });
    const read = await readFingerprint(repoDir);
    expect(read).toEqual(snapshot);
  });

  it('writeFingerprint creates .setuptrail/ and pretty-prints JSON', async () => {
    const snapshot: EnvironmentFingerprint = {
      v: 1,
      capturedAt: '2026-12-10T00:00:00.000Z',
      repoDir,
      node: { version: '22.0.0', major: '22' },
      packageManager: { name: 'npm', version: null },
      lockfile: { name: null, sha256: null },
      git: { sha: null, dirty: false },
      os: { platform: 'linux', release: 'x', arch: 'x64' },
      binaries: [],
      listeningPorts: [],
    };
    await writeFingerprint(repoDir, snapshot);
    const raw = await readFile(envPath(repoDir), 'utf8');
    expect(raw).toContain('\n  "v": 1');
    expect(JSON.parse(raw)).toEqual(snapshot);
  });
});

describe('host probes', () => {
  it('detectGit reports sha and dirty state from stubbed commands', async () => {
    const host = makeStubHost();
    expect(await detectGit(host, '/repo')).toEqual({
      sha: 'abc123def456',
      dirty: false,
    });

    const dirtyHost = makeStubHost({
      async run(command, args) {
        if (command === 'git' && args[0] === 'status') {
          return { exitCode: 0, stdout: '?? new-file\n', stderr: '' };
        }
        return host.run(command, args, '/repo');
      },
    });
    expect(await detectGit(dirtyHost, '/repo')).toEqual({
      sha: 'abc123def456',
      dirty: true,
    });
  });

  it('probeBinaries dedupes, sorts, and takes the first version line', async () => {
    const host = makeStubHost();
    const result = await probeBinaries(host, ['node', 'git', 'node']);
    expect(result.map((b) => b.name)).toEqual(['git', 'node']);
    expect(result[1]).toEqual({ name: 'node', present: true, version: 'v22.12.0' });
  });

  it('parseProcNetTcp keeps only LISTEN (0A) rows and decodes little-endian IPv4', () => {
    const text = [
      '  sl  local_address rem_address   st tx_queue rx_queue',
      '   0: 00000000:0BB8 00000000:0000 0A 00000000:00000000 01:00000000',
      '   1: 0100007F:1F90 00000000:0000 01 00000000:00000000 01:00000000',
    ].join('\n');
    const ports = parseProcNetTcp(text);
    expect(ports).toEqual([{ port: 3000, address: '0.0.0.0' }]);
  });

  it('parseLsofListen extracts port, address and process name', () => {
    const text = [
      'COMMAND   PID   USER   FD   TYPE DEVICE SIZE/OFF NODE NAME',
      'node     1234  dave   23u  IPv4  54321      0t0  TCP *:5173 (LISTEN)',
      'python   4321  dave    8u  IPv4  12345      0t0  TCP 127.0.0.1:8000 (LISTEN)',
    ].join('\n');
    const ports = parseLsofListen(text);
    expect(ports).toEqual([
      { port: 5173, address: '*', process: 'node' },
      { port: 8000, address: '127.0.0.1', process: 'python' },
    ]);
  });

  it('parseNetstatListen keeps only LISTENING tcp rows', () => {
    const text = [
      'Active Internet connections (w/o servers)',
      'Proto Recv-Q Send-Q Local Address           Foreign Address         State',
      'tcp        0      0 0.0.0.0:22              0.0.0.0:*               LISTEN',
      'tcp        0      0 127.0.0.1:3306          0.0.0.0:*               ESTABLISHED',
      'tcp6       0      0 :::9200                 :::*                    LISTEN',
    ].join('\n');
    const ports = parseNetstatListen(text);
    expect(ports).toEqual([
      { port: 22, address: '0.0.0.0' },
      { port: 9200, address: '::' },
    ]);
  });

  it('listeningPorts results are plain data usable by drift diffs', async () => {
    const repoDir = await mkdtemp(join(tmpdir(), 'setuptrail-fp-ports-'));
    try {
      const ports: ListeningPort[] = [{ port: 8080, address: '0.0.0.0' }];
      const host = makeStubHost({ async listeningPorts() { return ports; } });
      const snapshot = await fingerprint({ repoDir, host });
      expect(snapshot.listeningPorts).toEqual(ports);
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });
});