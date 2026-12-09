/**
 * Capture mode: the append-only JSONL trail log.
 *
 * Responsibilities:
 *  - define the TrailEntry record shape (command, cwd, exit code, duration,
 *    output tail, tags, timestamps)
 *  - append entries to <repo>/.setuptrail/trail.jsonl (one JSON object per
 *    line, never rewritten in place)
 *  - read entries back for the replay engine / reports (later steps)
 *
 * Pure library code: filesystem access is limited to the trail log itself;
 * no `vscode` imports.
 */

import {
  appendFile,
  mkdir,
  open,
  readFile,
  stat,
  unlink,
} from 'node:fs/promises';
import { join } from 'node:path';

/** Directory (relative to the repo root) holding all SetupTrail local state. */
export const TRAIL_DIR = '.setuptrail';

/** Append-only trail log file name inside {@link TRAIL_DIR}. */
export const TRAIL_LOG_FILENAME = 'trail.jsonl';

/** Default number of output lines kept per command. */
export const DEFAULT_TAIL_LINES = 50;

/** Default maximum size (in characters) of a single output tail. */
export const DEFAULT_MAX_TAIL_CHARS = 20_000;

/** One recorded command execution in the trail log. */
export interface TrailEntry {
  /** Schema version of the entry record. */
  readonly v: 1;
  /** ISO-8601 timestamp when the command started. */
  readonly startedAt: string;
  /** ISO-8601 timestamp when the command finished. */
  readonly finishedAt: string;
  /** The command line exactly as it was invoked. */
  readonly command: string;
  /** Working directory the command ran in (absolute). */
  readonly cwd: string;
  /** Process exit code (null when the process could not be spawned). */
  readonly exitCode: number | null;
  /** Wall-clock duration in milliseconds. */
  readonly durationMs: number;
  /** Last N lines of stdout. */
  readonly stdoutTail: string;
  /** Last N lines of stdout. */
  readonly stderrTail: string;
  /** True when the process exited non-zero. */
  readonly failed: boolean;
  /** Optional runbook step id this entry belongs to (set by replay). */
  readonly stepId?: string;
  /** Optional runbook tags copied onto the entry. */
  readonly tags?: string[];
  /**
   * Which phase of the step this entry belongs to: a setup command or a
   * verification hook. Optional so older trail logs stay readable.
   */
  readonly phase?: 'command' | 'verify';
}

/** Options accepted by {@link appendTrailEntry}. */
export interface AppendTrailEntryOptions {
  /** Repo root that contains (or will contain) `.setuptrail/`. */
  repoDir: string;
  /** The entry to append. */
  entry: TrailEntry;
}

/** Error thrown when the trail log cannot be read or parsed. */
export class TrailLogError extends Error {
  /** Machine-readable reason code. */
  readonly code: 'READ_FAILED' | 'PARSE_ERROR';
  /** 1-based line number of the offending JSONL line (PARSE_ERROR only). */
  readonly lineNumber?: number;

  constructor(
    message: string,
    code: TrailLogError['code'],
    options: { lineNumber?: number; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'TrailLogError';
    this.code = code;
    this.lineNumber = options.lineNumber;
  }
}

/** Absolute path of the trail log for a repo directory. */
export function trailLogPath(repoDir: string): string {
  return join(repoDir, TRAIL_DIR, TRAIL_LOG_FILENAME);
}

/**
 * Append one entry to the trail log, creating `.setuptrail/` if needed.
 * The write is a single `O_APPEND` open + write, so concurrent recorders
 * never interleave partial lines.
 */
export async function appendTrailEntry(
  options: AppendTrailEntryOptions,
): Promise<void> {
  const dir = join(options.repoDir, TRAIL_DIR);
  await mkdir(dir, { recursive: true });
  const line = `${JSON.stringify(options.entry)}\n`;
  const handle = await open(trailLogPath(options.repoDir), 'a');
  try {
    await handle.writeFile(line, 'utf8');
  } finally {
    await handle.close();
  }
}

/**
 * Read every entry from the trail log. Returns an empty array when the log
 * does not exist yet. Malformed lines raise {@link TrailLogError} with the
 * 1-based line number so callers can point at the corruption.
 */
export async function readTrailEntries(
  repoDir: string,
): Promise<TrailEntry[]> {
  let text: string;
  try {
    text = await readFile(trailLogPath(repoDir), 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return [];
    throw new TrailLogError(
      `Failed to read trail log: ${String(err)}`,
      'READ_FAILED',
      { cause: err },
    );
  }
  const entries: TrailEntry[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined || line.trim() === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      throw new TrailLogError(
        `Trail log line ${i + 1} is not valid JSON`,
        'PARSE_ERROR',
        { lineNumber: i + 1, cause: err },
      );
    }
    entries.push(parsed as TrailEntry);
  }
  return entries;
}

/**
 * Truncate the trail log to zero bytes (keeps the file, resets the history).
 * No-op when the log does not exist.
 */
export async function clearTrailLog(repoDir: string): Promise<void> {
  try {
    await stat(trailLogPath(repoDir));
  } catch {
    return;
  }
  await unlink(trailLogPath(repoDir));
  await appendFile(trailLogPath(repoDir), '', 'utf8');
}

/**
 * Keep only the last `maxLines` lines of `text`, then cap the result at
 * `maxChars` characters (keeping the tail, since the most recent output is
 * the most useful). Shared by the recorder wrapper and any in-process
 * capture so both produce identical tails.
 */
export function tailOutput(
  text: string,
  maxLines: number = DEFAULT_TAIL_LINES,
  maxChars: number = DEFAULT_MAX_TAIL_CHARS,
): string {
  const lines = text.split('\n');
  // A trailing newline produces a final empty element; drop it so the tail
  // does not end with a blank line.
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const kept = lines.slice(-maxLines).join('\n');
  return kept.length > maxChars ? kept.slice(-maxChars) : kept;
}