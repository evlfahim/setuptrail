/**
 * Environment fingerprinter.
 *
 * Snapshots the state of a repo's build environment into
 * `<repo>/.setuptrail/env.json`:
 *  - node / package-manager versions
 *  - lockfile hash (sha256)
 *  - git SHA (and dirty flag)
 *  - OS / arch / platform
 *  - required binaries (present? version?)
 *  - listening TCP ports
 *
 * The snapshot is the baseline that drift detection (step 8) diffs against.
 *
 * Pure library code: filesystem access is limited to the trail dir and the
 * repo's lockfiles; no `vscode` imports. Every host interaction (spawning
 * processes, reading /proc, os info) is injectable via {@link HostAdapter}
 * so tests can run against a stubbed host.
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { arch, platform, release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { TRAIL_DIR } from './capture.js';

/** Fingerprint file name inside `.setuptrail/`. */
export const ENV_FILENAME = 'env.json';

/** Lockfile names probed (in priority order) for hashing. */
export const LOCKFILE_CANDIDATES = [
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'Cargo.lock',
  'go.sum',
  'requirements.txt',
  'poetry.lock',
  'Pipfile.lock',
] as const;

/** A listening TCP port as observed on the host. */
export interface ListeningPort {
  /** TCP port number. */
  readonly port: number;
  /** Bound address (e.g. "0.0.0.0", "::", "127.0.0.1"). */
  readonly address: string;
  /** Process name owning the socket, when known. */
  readonly process?: string;
}

/** One required binary and its observed state. */
export interface BinaryStatus {
  /** Binary name as written in the runbook (e.g. "node"). */
  readonly name: string;
  /** True when the binary was found on PATH. */
  readonly present: boolean;
  /** Output of `<binary> --version`, trimmed; null when absent or failed. */
  readonly version: string | null;
}

/** The complete environment snapshot. */
export interface EnvironmentFingerprint {
  /** Schema version of the fingerprint record. */
  readonly v: 1;
  /** ISO-8601 timestamp when the snapshot was taken. */
  readonly capturedAt: string;
  /** Absolute repo directory the snapshot describes. */
  readonly repoDir: string;
  readonly node: {
    /** Full `process.versions.node`. */
    readonly version: string;
    /** Major version, e.g. "22". */
    readonly major: string;
  };
  readonly packageManager: {
    /** Detected package manager name ("npm", "pnpm", "yarn", ...). */
    readonly name: string;
    /** Version string, or null when detection failed. */
    readonly version: string | null;
  };
  readonly lockfile: {
    /** Lockfile name, or null when no known lockfile exists. */
    readonly name: string | null;
    /** sha256 hex digest of the lockfile contents, or null when absent. */
    readonly sha256: string | null;
  };
  readonly git: {
    /** Full commit SHA, or null outside a git repo. */
    readonly sha: string | null;
    /** True when the working tree has uncommitted changes. */
    readonly dirty: boolean;
  };
  readonly os: {
    /** OS platform, e.g. "linux", "darwin", "win32". */
    readonly platform: string;
    /** Kernel release string. */
    readonly release: string;
    /** CPU architecture, e.g. "x64", "arm64". */
    readonly arch: string;
  };
  /** Required binaries and their observed state (sorted by name). */
  readonly binaries: readonly BinaryStatus[];
  /** TCP ports currently listening on the host (sorted by port). */
  readonly listeningPorts: readonly ListeningPort[];
}

/** Options accepted by {@link fingerprint}. */
export interface FingerprintOptions {
  /** Repo root to snapshot. */
  repoDir: string;
  /** Binaries the runbook requires (deduplicated, sorted). */
  binaries?: readonly string[];
  /** Override the host adapter (used by tests to stub the host). */
  host?: HostAdapter;
}

/**
 * The host surface the fingerprinter needs. The default adapter shells out
 * to real commands and reads real /proc data; tests inject stubs.
 */
export interface HostAdapter {
  /** Run a command; resolve with exit code + trimmed stdout/stderr. */
  run(
    command: string,
    args: string[],
    cwd: string,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  /** List listening TCP ports. */
  listeningPorts(): Promise<ListeningPort[]>;
  /** OS info (defaults to node:os when omitted). */
  osInfo?(): { platform: string; release: string; arch: string };
}

/** Error thrown when a fingerprint cannot be captured or written. */
export class FingerprintError extends Error {
  /** Machine-readable reason code. */
  readonly code: 'READ_FAILED' | 'WRITE_FAILED';

  constructor(
    message: string,
    code: FingerprintError['code'],
    options: { cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'FingerprintError';
    this.code = code;
  }
}

/** Absolute path of the fingerprint file for a repo directory. */
export function envPath(repoDir: string): string {
  return join(repoDir, TRAIL_DIR, ENV_FILENAME);
}

/**
 * Default host adapter: real process spawning, real /proc (or lsof/netstat
 * fallback) port scan, real node:os info.
 */
export function defaultHostAdapter(): HostAdapter {
  return {
    async run(command, args, cwd) {
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      try {
        const { stdout, stderr } = await promisify(execFile)(command, args, {
          cwd,
          timeout: 10_000,
        });
        return {
          exitCode: 0,
          stdout: stdout.trim(),
          stderr: stderr.trim(),
        };
      } catch (err) {
        const e = err as {
          code?: number | string;
          stdout?: string;
          stderr?: string;
        };
        return {
          exitCode: typeof e.code === 'number' ? e.code : -1,
          stdout: (e.stdout ?? '').trim(),
          stderr: (e.stderr ?? '').trim(),
        };
      }
    },
    async listeningPorts() {
      return scanListeningPorts();
    },
    osInfo() {
      return { platform: platform(), release: release(), arch: arch() };
    },
  };
}

/**
 * Capture the environment fingerprint for a repo and write it to
 * `<repo>/.setuptrail/env.json`. Returns the snapshot that was written.
 */
export async function fingerprint(
  options: FingerprintOptions,
): Promise<EnvironmentFingerprint> {
  const host = options.host ?? defaultHostAdapter();
  const repoDir = options.repoDir;

  const [nodeVersion, pm, lockfile, git, binaries, ports] = await Promise.all([
    Promise.resolve(process.versions.node),
    detectPackageManager(host, repoDir),
    detectLockfile(repoDir),
    detectGit(host, repoDir),
    probeBinaries(host, options.binaries ?? []),
    host.listeningPorts(),
  ]);

  const osInfo = host.osInfo?.() ?? {
    platform: platform(),
    release: release(),
    arch: arch(),
  };

  const snapshot: EnvironmentFingerprint = {
    v: 1,
    capturedAt: new Date().toISOString(),
    repoDir,
    node: {
      version: nodeVersion,
      major: nodeVersion.split('.')[0] ?? nodeVersion,
    },
    packageManager: pm,
    lockfile,
    git,
    os: osInfo,
    binaries,
    listeningPorts: [...ports].sort((a, b) => a.port - b.port),
  };

  await writeFingerprint(repoDir, snapshot);
  return snapshot;
}

/** Write a fingerprint snapshot to `<repo>/.setuptrail/env.json`. */
export async function writeFingerprint(
  repoDir: string,
  snapshot: EnvironmentFingerprint,
): Promise<void> {
  const dir = join(repoDir, TRAIL_DIR);
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(envPath(repoDir), `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
  } catch (cause) {
    throw new FingerprintError(
      `failed to write ${envPath(repoDir)}: ${String(cause)}`,
      'WRITE_FAILED',
      { cause },
    );
  }
}

/** Read a previously written fingerprint snapshot, or null when absent. */
export async function readFingerprint(
  repoDir: string,
): Promise<EnvironmentFingerprint | null> {
  try {
    const text = await readFile(envPath(repoDir), 'utf8');
    return JSON.parse(text) as EnvironmentFingerprint;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new FingerprintError(
      `failed to read ${envPath(repoDir)}: ${String(err)}`,
      'READ_FAILED',
      { cause: err },
    );
  }
}

/**
 * Detect the package manager driving this repo. Prefers the lockfile name
 * (pnpm-lock.yaml → pnpm, yarn.lock → yarn, ...), falls back to the
 * `npm_execpath` environment variable, then to npm itself.
 */
export async function detectPackageManager(
  host: HostAdapter,
  repoDir: string,
): Promise<{ name: string; version: string | null }> {
  const lockfileToPm: Record<string, string> = {
    'pnpm-lock.yaml': 'pnpm',
    'yarn.lock': 'yarn',
    'bun.lockb': 'bun',
  };
  for (const [file, name] of Object.entries(lockfileToPm)) {
    try {
      await readFile(join(repoDir, file));
      const res = await host.run(name, ['--version'], repoDir);
      return { name, version: res.exitCode === 0 ? res.stdout : null };
    } catch {
      // lockfile absent — try the next candidate
    }
  }

  const execPath = process.env['npm_execpath'];
  if (execPath && execPath.includes('pnpm')) {
    const res = await host.run('pnpm', ['--version'], repoDir);
    return { name: 'pnpm', version: res.exitCode === 0 ? res.stdout : null };
  }
  if (execPath && execPath.includes('yarn')) {
    const res = await host.run('yarn', ['--version'], repoDir);
    return { name: 'yarn', version: res.exitCode === 0 ? res.stdout : null };
  }

  const res = await host.run('npm', ['--version'], repoDir);
  return { name: 'npm', version: res.exitCode === 0 ? res.stdout : null };
}

/** Hash the first known lockfile found in the repo (sha256, hex). */
export async function detectLockfile(repoDir: string): Promise<{
  name: string | null;
  sha256: string | null;
}> {
  for (const name of LOCKFILE_CANDIDATES) {
    try {
      const content = await readFile(join(repoDir, name));
      return { name, sha256: createHash('sha256').update(content).digest('hex') };
    } catch {
      // not present — try the next candidate
    }
  }
  return { name: null, sha256: null };
}

/** Read the current git commit SHA and dirty state (null outside a repo). */
export async function detectGit(
  host: HostAdapter,
  repoDir: string,
): Promise<{ sha: string | null; dirty: boolean }> {
  const rev = await host.run('git', ['rev-parse', 'HEAD'], repoDir);
  if (rev.exitCode !== 0) return { sha: null, dirty: false };
  const status = await host.run('git', ['status', '--porcelain'], repoDir);
  return {
    sha: rev.stdout.trim() || null,
    dirty: status.exitCode === 0 && status.stdout.trim() !== '',
  };
}

/** Probe each required binary for presence and version (sorted by name). */
export async function probeBinaries(
  host: HostAdapter,
  binaries: readonly string[],
): Promise<BinaryStatus[]> {
  const unique = [...new Set(binaries)].sort();
  const results: BinaryStatus[] = [];
  for (const name of unique) {
    const res = await host.run(name, ['--version'], tmpdir());
    const present = res.exitCode === 0;
    results.push({
      name,
      present,
      version: present && res.stdout !== '' ? res.stdout.split('\n')[0]! : null,
    });
  }
  return results;
}

/**
 * Scan listening TCP ports. On Linux this reads /proc/net/tcp{,6} directly;
 * elsewhere it falls back to lsof, then netstat. Failures yield an empty
 * list rather than throwing — a port scan must never break fingerprinting.
 */
export async function scanListeningPorts(): Promise<ListeningPort[]> {
  try {
    const linux = await scanProcNetTcp();
    if (linux !== null) return linux;
  } catch {
    // fall through to lsof/netstat
  }
  try {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);
    try {
      const { stdout } = await run('lsof', ['-iTCP', '-sTCP:LISTEN', '-P', '-n']);
      return parseLsofListen(stdout);
    } catch {
      const { stdout } = await run('netstat', ['-an']);
      return parseNetstatListen(stdout);
    }
  } catch {
    return [];
  }
}

async function scanProcNetTcp(): Promise<ListeningPort[] | null> {
  const { readFile } = await import('node:fs/promises');
  let text: string;
  try {
    text = await readFile('/proc/net/tcp', 'utf8');
  } catch {
    return null; // not Linux (or no /proc) — caller falls back
  }
  const ports = parseProcNetTcp(text);
  try {
    const tcp6 = await readFile('/proc/net/tcp6', 'utf8');
    ports.push(...parseProcNetTcp(tcp6));
  } catch {
    // no IPv6 table — fine
  }
  return ports;
}

/** Parse /proc/net/tcp (or tcp6) content into listening ports. */
export function parseProcNetTcp(text: string): ListeningPort[] {
  const ports: ListeningPort[] = [];
  const lines = text.split('\n');
  for (const line of lines) {
    const cols = line.trim().split(/\s+/);
    // Columns: sl local_address rem_address st ... (state 0A = LISTEN)
    if (cols.length < 4 || cols[3] !== '0A') continue;
    const local = cols[1];
    if (local === undefined) continue;
    const [hexAddr, hexPort] = local.split(':');
    if (hexPort === undefined) continue;
    ports.push({
      port: parseInt(hexPort, 16),
      address: decodeProcNetAddress(hexAddr ?? ''),
    });
  }
  return ports;
}

/** Decode a little-endian hex IPv4 address from /proc/net/tcp. */
function decodeProcNetAddress(hex: string): string {
  if (hex.length !== 8) return hex;
  const bytes = [0, 1, 2, 3].map((i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));
  return bytes.join('.');
}

/** Parse `lsof -iTCP -sTCP:LISTEN -P -n` output into listening ports. */
export function parseLsofListen(text: string): ListeningPort[] {
  const ports: ListeningPort[] = [];
  for (const line of text.split('\n').slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 9) continue;
    const name = cols[0];
    const addressCol = cols[8];
    if (addressCol === undefined) continue;
    const match = /(?:\*|[\d.]+|\[[^\]]+\]):(\d+)$/.exec(addressCol);
    if (!match?.[1]) continue;
    ports.push({
      port: parseInt(match[1], 10),
      address: addressCol.slice(0, addressCol.lastIndexOf(':')),
      ...(name ? { process: name } : {}),
    });
  }
  return ports;
}

/** Parse `netstat -an` output into listening TCP ports. */
export function parseNetstatListen(text: string): ListeningPort[] {
  const ports: ListeningPort[] = [];
  for (const line of text.split('\n')) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4) continue;
    if (!/^tcp\d*$/i.test(cols[0] ?? '')) continue;
    // State is the last column ("LISTEN" / "LISTENING" / "ESTABLISHED" ...).
    const state = cols[cols.length - 1] ?? '';
    if (!/listen/i.test(state)) continue;
    // Local address is the 4th column (Recv-Q/Send-Q may be empty and
    // collapse under whitespace splitting, so anchor from the end instead:
    // proto, [recvq], [sendq], local, foreign, state).
    const local = cols[cols.length - 3];
    if (local === undefined) continue;
    const idx = local.lastIndexOf(':');
    if (idx === -1) continue;
    const port = parseInt(local.slice(idx + 1), 10);
    if (Number.isNaN(port)) continue;
    ports.push({ port, address: local.slice(0, idx) });
  }
  return ports;
}