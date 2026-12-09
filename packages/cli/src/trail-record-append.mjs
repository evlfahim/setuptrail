#!/usr/bin/env node
/**
 * trail-record-append.mjs — JSONL appender used by the `trail-record`
 * shell wrapper. Reads captured stdout/stderr files, trims them to tails,
 * and appends one TrailEntry to <repo>/.setuptrail/trail.jsonl.
 *
 * This file is copied verbatim into dist/ by the build (it is plain JS so
 * the shell wrapper can run it without a TypeScript compile step).
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const DEFAULT_TAIL_LINES = 50;
const DEFAULT_MAX_TAIL_CHARS = 20000;

function parseArgs(argv) {
  const opts = {
    repo: process.cwd(),
    command: '',
    cwd: process.cwd(),
    exitCode: null,
    startMs: Date.now(),
    endMs: Date.now(),
    tailLines: DEFAULT_TAIL_LINES,
    maxChars: DEFAULT_MAX_TAIL_CHARS,
    stdoutFile: null,
    stderrFile: null,
    step: undefined,
    tags: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--repo': opts.repo = argv[++i]; break;
      case '--command': opts.command = argv[++i]; break;
      case '--cwd': opts.cwd = argv[++i]; break;
      case '--exit-code': {
        const raw = argv[++i];
        opts.exitCode = raw === '' || raw === undefined ? null : Number(raw);
        break;
      }
      case '--start-ms': opts.startMs = Number(argv[++i]); break;
      case '--end-ms': opts.endMs = Number(argv[++i]); break;
      case '--tail-lines': opts.tailLines = Number(argv[++i]); break;
      case '--max-chars': opts.maxChars = Number(argv[++i]); break;
      case '--stdout-file': opts.stdoutFile = argv[++i]; break;
      case '--stderr-file': opts.stderrFile = argv[++i]; break;
      case '--step': opts.step = argv[++i]; break;
      case '--tags': opts.tags = JSON.parse(argv[++i] ?? '[]'); break;
      default:
        throw new Error(`trail-record-append: unknown argument ${arg}`);
    }
  }
  return opts;
}

function tailOutput(text, maxLines, maxChars) {
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const kept = lines.slice(-maxLines).join('\n');
  return kept.length > maxChars ? kept.slice(-maxChars) : kept;
}

async function readTailFile(file, tailLines, maxChars) {
  if (!file) return '';
  let text = '';
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return '';
  }
  return tailOutput(text, tailLines, maxChars);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const stdoutTail = await readTailFile(opts.stdoutFile, opts.tailLines, opts.maxChars);
  const stderrTail = await readTailFile(opts.stderrFile, opts.tailLines, opts.maxChars);

  const entry = {
    v: 1,
    startedAt: new Date(opts.startMs).toISOString(),
    finishedAt: new Date(opts.endMs).toISOString(),
    command: opts.command,
    cwd: opts.cwd,
    exitCode: Number.isFinite(opts.exitCode) ? opts.exitCode : null,
    durationMs: Math.max(0, opts.endMs - opts.startMs),
    stdoutTail,
    stderrTail,
    failed: opts.exitCode !== null && opts.exitCode !== 0,
  };
  if (opts.step !== undefined) entry.stepId = opts.step;
  if (Array.isArray(opts.tags) && opts.tags.length > 0) entry.tags = opts.tags;

  const dir = join(opts.repo, '.setuptrail');
  await mkdir(dir, { recursive: true });
  await appendFile(join(dir, 'trail.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8');
}

main().catch((err) => {
  console.error(`trail-record-append: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});