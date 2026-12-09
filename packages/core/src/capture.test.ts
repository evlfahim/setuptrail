/**
 * Tests for capture mode: the JSONL trail log store (packages/core) and
 * the `trail-record` shell wrapper end-to-end (packages/cli/dist).
 *
 * All fixtures live in the OS temp folder and are removed afterwards.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_TAIL_LINES,
  TRAIL_DIR,
  TRAIL_LOG_FILENAME,
  TrailLogError,
  appendTrailEntry,
  clearTrailLog,
  readTrailEntries,
  tailOutput,
  trailLogPath,
  type TrailEntry,
} from '@setuptrail/core';

const execFileAsync = promisify(execFile);

/** Path to the built trail-record wrapper (npm run build must have run). */
const TRAIL_RECORD = join(
  process.cwd(),
  'packages',
  'cli',
  'dist',
  'trail-record',
);

function makeEntry(overrides: Partial<TrailEntry> = {}): TrailEntry {
  return {
    v: 1,
    startedAt: '2026-12-10T00:00:00.000Z',
    finishedAt: '2026-12-10T00:00:01.234Z',
    command: 'npm install',
    cwd: '/repo',
    exitCode: 0,
    durationMs: 1234,
    stdoutTail: 'added 42 packages',
    stderrTail: '',
    failed: false,
    ...overrides,
  };
}

describe('trail log store (core)', () => {
  let repoDir: string;

  beforeEach(async () => {
    repoDir = await mkdtemp(join(tmpdir(), 'setuptrail-capture-'));
  });

  afterEach(async () => {
    await rm(repoDir, { recursive: true, force: true });
  });

  it('trailLogPath points inside .setuptrail/', () => {
    expect(trailLogPath('/some/repo')).toBe(
      join('/some/repo', TRAIL_DIR, TRAIL_LOG_FILENAME),
    );
  });

  it('appendTrailEntry creates the log dir and appends one JSON line per entry', async () => {
    await appendTrailEntry({ repoDir, entry: makeEntry({ command: 'a' }) });
    await appendTrailEntry({ repoDir, entry: makeEntry({ command: 'b' }) });

    const raw = await readFile(trailLogPath(repoDir), 'utf8');
    const lines = raw.trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).command).toBe('a');
    expect(JSON.parse(lines[1]!).command).toBe('b');
    // Append-only: each line is a complete JSON object.
    for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
  });

  it('readTrailEntries round-trips entries and returns [] for a missing log', async () => {
    expect(await readTrailEntries(repoDir)).toEqual([]);

    const entries = [
      makeEntry({ command: 'first' }),
      makeEntry({ command: 'second', exitCode: 1, failed: true, stderrTail: 'boom' }),
    ];
    for (const entry of entries) await appendTrailEntry({ repoDir, entry });

    expect(await readTrailEntries(repoDir)).toEqual(entries);
  });

  it('readTrailEntries reports the 1-based line number of malformed JSON', async () => {
    await appendTrailEntry({ repoDir, entry: makeEntry() });
    await appendFileRaw(repoDir, '{not json}\n');

    let caught: unknown;
    try {
      await readTrailEntries(repoDir);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TrailLogError);
    expect((caught as TrailLogError).code).toBe('PARSE_ERROR');
    expect((caught as TrailLogError).lineNumber).toBe(2);
  });

  it('clearTrailLog empties the log but keeps the file', async () => {
    await appendTrailEntry({ repoDir, entry: makeEntry() });
    await clearTrailLog(repoDir);
    expect(await readFile(trailLogPath(repoDir), 'utf8')).toBe('');
    // Still readable as an empty log afterwards.
    expect(await readTrailEntries(repoDir)).toEqual([]);
    // And appendable again.
    await appendTrailEntry({ repoDir, entry: makeEntry({ command: 'after-clear' }) });
    expect(await readTrailEntries(repoDir)).toHaveLength(1);
  });

  it('tailOutput keeps the last N lines and caps characters', () => {
    const text = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n');
    const tail = tailOutput(text, 3);
    expect(tail.split('\n')).toEqual(['line 97', 'line 98', 'line 99']);
    expect(tailOutput(text, 10, 12)).toBe('e 98\nline 99');
    // Trailing newline does not produce a blank last line.
    expect(tailOutput('a\nb\n', 10)).toBe('a\nb');
    expect(DEFAULT_TAIL_LINES).toBe(50);
  });
});

describe('trail-record wrapper (end-to-end)', () => {
  let repoDir: string;

  beforeEach(async () => {
    repoDir = await mkdtemp(join(tmpdir(), 'setuptrail-record-'));
  });

  afterEach(async () => {
    await rm(repoDir, { recursive: true, force: true });
  });

  async function runRecord(args: string[]): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
  }> {
    try {
      const { stdout, stderr } = await execFileAsync(TRAIL_RECORD, args, {
        cwd: repoDir,
        env: { ...process.env, SETUPTRAIL_REPO: repoDir },
      });
      return { exitCode: 0, stdout, stderr };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return { exitCode: e.code ?? -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
    }
  }

  it('records cwd, exit code, duration and output tails for a successful command', async () => {
    const result = await runRecord([
      '--step', 'install',
      '--tag', 'setup',
      '--', 'node', '-e', 'console.log("hello from fixture")',
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('hello from fixture');

    const entries = await readTrailEntries(repoDir);
    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    expect(entry.v).toBe(1);
    expect(entry.command).toBe('node -e console.log("hello from fixture")');
    expect(entry.cwd).toBe(repoDir);
    expect(entry.exitCode).toBe(0);
    expect(entry.failed).toBe(false);
    expect(entry.durationMs).toBeGreaterThanOrEqual(0);
    expect(entry.stdoutTail).toContain('hello from fixture');
    expect(entry.stderrTail).toBe('');
    expect(entry.stepId).toBe('install');
    expect(entry.tags).toEqual(['setup']);
    expect(new Date(entry.startedAt).getTime()).not.toBeNaN();
    expect(new Date(entry.finishedAt).getTime()).toBeGreaterThanOrEqual(
      new Date(entry.startedAt).getTime(),
    );
  });

  it('records a failing command with non-zero exit code and stderr tail, and propagates the exit code', async () => {
    const result = await runRecord([
      '--', 'node', '-e', 'console.error("fixture failure"); process.exit(3)',
    ]);
    expect(result.exitCode).toBe(3);

    const entries = await readTrailEntries(repoDir);
    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    expect(entry.exitCode).toBe(3);
    expect(entry.failed).toBe(true);
    expect(entry.stderrTail).toContain('fixture failure');
  });

  it('appends entries in order across multiple invocations (append-only)', async () => {
    await runRecord(['--', 'node', '-e', 'process.exit(0)']);
    await runRecord(['--', 'node', '-e', 'process.exit(0)']);
    await runRecord(['--', 'node', '-e', 'process.exit(1)']);

    const entries = await readTrailEntries(repoDir);
    expect(entries).toHaveLength(3);
    expect(entries.map((e) => e.exitCode)).toEqual([0, 0, 1]);
    expect(entries.map((e) => e.failed)).toEqual([false, false, true]);
  });

  it('honours --tail by keeping only the last N output lines', async () => {
    const script = 'for (let i = 0; i < 20; i++) console.log(i)';
    const result = await runRecord(['--tail', '3', '--', 'node', '-e', script]);
    expect(result.exitCode).toBe(0);

    const entries = await readTrailEntries(repoDir);
    expect(entries[0]!.stdoutTail.split('\n')).toEqual(['17', '18', '19']);
  });

  it('writes the log into the --repo directory, not the invocation cwd', async () => {
    const otherDir = await mkdtemp(join(tmpdir(), 'setuptrail-other-'));
    try {
      const result = await runRecord(['--repo', otherDir, '--', 'true']);
      expect(result.exitCode).toBe(0);
      expect(await readTrailEntries(otherDir)).toHaveLength(1);
      expect(await readTrailEntries(repoDir)).toEqual([]);
    } finally {
      await rm(otherDir, { recursive: true, force: true });
    }
  });

  it('errors with exit code 2 when no command is given', async () => {
    const result = await runRecord([]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('no command given');
  });

  it('passes the command exit code through untouched', async () => {
    const result = await runRecord(['--', 'bash', '-c', 'exit 7']);
    expect(result.exitCode).toBe(7);
  });
});

/** Test helper: append a raw line to the trail log without going through the store. */
async function appendFileRaw(repoDir: string, line: string): Promise<void> {
  const { appendFile } = await import('node:fs/promises');
  await appendFile(trailLogPath(repoDir), line, 'utf8');
}