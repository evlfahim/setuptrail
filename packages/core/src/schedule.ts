/**
 * Scheduled re-verification (step 12).
 *
 * Two surfaces live here:
 *
 *  1. `verifyRepo()` — one scheduled verification pass: replay the runbook,
 *     diff the environment fingerprint against the recorded baseline, and
 *     render a markdown + JSON report. Exit code 0/1 semantics come from
 *     `VerifyOutcome.ok`.
 *
 *  2. Scheduling artifacts — `cronEntry()` / `launchdEntry()` emit the exact
 *     crontab line / launchd plist that re-runs verification on a schedule,
 *     and `watchRepo()` re-runs verification whenever a lockfile or config
 *     file changes (polling watcher, no daemon required).
 *
 * Pure library code: no `vscode` imports.
 */

import { EventEmitter } from 'node:events';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { replay, type ReplayResult } from './replay.js';
import { fingerprint } from './fingerprint.js';
import { readBaseline, detectDrift, type DriftReport } from './drift.js';
import { renderReport, type RenderedReport } from './report.js';
import type { Runbook } from './schema.js';

// ---------------------------------------------------------------------------
// verifyRepo: one scheduled verification pass
// ---------------------------------------------------------------------------

/** Options accepted by {@link verifyRepo}. */
export interface VerifyOptions {
  /** Repo root: commands run with this as cwd. */
  repoDir: string;
  /** The runbook to verify. */
  runbook: Runbook;
  /**
   * Also diff the current fingerprint against the recorded baseline and
   * include drift findings in the report (default true).
   */
  drift?: boolean;
  /** Extra environment for spawned commands (merged over process.env). */
  env?: NodeJS.ProcessEnv;
  /** Shell used to run commands. */
  shell?: string;
}

/** Result of one verification pass. */
export interface VerifyOutcome {
  /** True when the replay passed and (when checked) no drift was found. */
  readonly ok: boolean;
  /** The underlying replay result. */
  readonly result: ReplayResult;
  /** Drift report, or null when drift checking was off / no baseline. */
  readonly drift: DriftReport | null;
  /** Rendered markdown + JSON report. */
  readonly rendered: RenderedReport;
}

/** Collect the deduplicated, sorted binaries the runbook requires. */
export function requiredBinaries(runbook: Runbook): string[] {
  const set = new Set<string>();
  for (const step of runbook.steps) {
    for (const binary of step.requires.binaries) set.add(binary);
  }
  return [...set].sort();
}

/**
 * Run one verification pass: replay + drift diff + dual-format report.
 *
 * `ok` is true only when every selected step passed AND (when drift
 * checking is on and a baseline exists) no drift was detected.
 */
export async function verifyRepo(
  options: VerifyOptions,
): Promise<VerifyOutcome> {
  const result = await replay({
    repoDir: options.repoDir,
    runbook: options.runbook,
    env: options.env,
    shell: options.shell,
  });

  let drift: DriftReport | null = null;
  if (options.drift !== false) {
    const baseline = await readBaseline(options.repoDir);
    if (baseline) {
      const current = await fingerprint({
        repoDir: options.repoDir,
        binaries: requiredBinaries(options.runbook),
      });
      drift = detectDrift({
        runbook: options.runbook,
        baseline,
        current,
      });
    }
  }

  const rendered = renderReport({ result, runbook: options.runbook, drift });
  return {
    ok: result.ok && (drift === null || !drift.drifted),
    result,
    drift,
    rendered,
  };
}

// ---------------------------------------------------------------------------
// Scheduling artifacts: cron + launchd
// ---------------------------------------------------------------------------

/** Which scheduler an entry targets. */
export type Scheduler = 'cron' | 'launchd';

/** Options accepted by {@link scheduleEntry}. */
export interface ScheduleOptions {
  /** Scheduler to emit an entry for. */
  scheduler: Scheduler;
  /** Absolute path to the `trail` executable. */
  trailPath: string;
  /** Absolute repo directory verification runs in. */
  repoDir: string;
  /** Cron minute (0-59). Default 0. */
  minute?: number;
  /** Cron hour (0-23). Default 9. */
  hour?: number;
  /** Cron day of month (1-31). Default *. */
  dayOfMonth?: number | '*';
  /** Cron month (1-12). Default *. */
  month?: number | '*';
  /** Cron day of week (0-6, 0 = Sunday). Default *. */
  dayOfWeek?: number | '*';
  /** launchd label. Default 'com.setuptrail.verify'. */
  label?: string;
}

/** A generated scheduling entry. */
export interface ScheduleEntry {
  /** Which scheduler this entry targets. */
  readonly scheduler: Scheduler;
  /** The crontab line (cron) or plist XML (launchd). */
  readonly text: string;
  /** Human-readable install instructions. */
  readonly instructions: string;
}

/** Validate a cron field value; "*" is always allowed. */
function checkCronField(
  name: string,
  value: number | '*',
  min: number,
  max: number,
): void {
  if (value === '*') return;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`cron ${name} must be an integer in [${min}, ${max}]`);
  }
}

/**
 * Emit the scheduling entry for re-running verification.
 *
 * For cron: a single crontab line. For launchd: a StartInterval plist
 * (every 24h) with StandardOut/StandardError paths under the repo's
 * .setuptrail directory.
 */
export function scheduleEntry(options: ScheduleOptions): ScheduleEntry {
  const { scheduler, trailPath, repoDir } = options;
  if (scheduler === 'cron') {
    const minute = options.minute ?? 0;
    const hour = options.hour ?? 9;
    const dayOfMonth = options.dayOfMonth ?? '*';
    const month = options.month ?? '*';
    const dayOfWeek = options.dayOfWeek ?? '*';
    checkCronField('minute', minute, 0, 59);
    checkCronField('hour', hour, 0, 23);
    checkCronField('dayOfMonth', dayOfMonth as number, 1, 31);
    checkCronField('month', month as number, 1, 12);
    checkCronField('dayOfWeek', dayOfWeek as number, 0, 6);

    const line =
      `${minute} ${hour} ${dayOfMonth} ${month} ${dayOfWeek} ` +
      `cd ${repoDir} && ${trailPath} verify --json >> ${join(repoDir, '.setuptrail', 'verify.log')} 2>&1`;
    return {
      scheduler,
      text: line,
      instructions:
        'Install with `crontab -e` (append the line) or `crontab -l | cat - <entry> | crontab -`.',
    };
  }

  const label = options.label ?? 'com.setuptrail.verify';
  const logPath = join(repoDir, '.setuptrail', 'verify.log');
  const plist = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${label}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${trailPath}</string>`,
    '    <string>verify</string>',
    '    <string>--json</string>',
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${repoDir}</string>`,
    '  <key>StartInterval</key>',
    '  <integer>86400</integer>',
    '  <key>StandardOutPath</key>',
    `  <string>${logPath}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${logPath}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
  return {
    scheduler,
    text: plist,
    instructions:
      `Save as ~/Library/LaunchAgents/${label}.plist, then run ` +
      `\`launchctl load ~/Library/LaunchAgents/${label}.plist\`.`,
  };
}

// ---------------------------------------------------------------------------
// watchRepo: re-run verification on lockfile/config changes
// ---------------------------------------------------------------------------

/** Default files watched for changes. */
export const DEFAULT_WATCH_FILES: readonly string[] = [
  'trail.yaml',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'Cargo.lock',
  'go.sum',
  'requirements.txt',
  'poetry.lock',
  'Pipfile.lock',
  '.nvmrc',
  '.tool-versions',
  '.env',
];

/** Events emitted by {@link watchRepo}. */
export interface WatchEvents {
  /** A watched file changed; verification is about to re-run. */
  change: (paths: readonly string[]) => void;
  /** A verification pass finished. */
  verify: (outcome: VerifyOutcome) => void;
}

/** Handle returned by {@link watchRepo}. */
export interface WatchHandle {
  /** Emitter with 'change' and 'verify' events. */
  readonly emitter: EventEmitter;
  /** Stop watching and resolve once the in-flight pass (if any) settles. */
  stop(): Promise<void>;
}

/** Options accepted by {@link watchRepo}. */
export interface WatchOptions {
  /** Repo root. */
  repoDir: string;
  /** The runbook to verify on each change. */
  runbook: Runbook;
  /** Repo-relative files to watch (default {@link DEFAULT_WATCH_FILES}). */
  files?: readonly string[];
  /** Poll interval in milliseconds (default 1000). */
  pollMs?: number;
  /** Extra environment for spawned commands. */
  env?: NodeJS.ProcessEnv;
  /** Shell used to run commands. */
  shell?: string;
}

/** Stat one watched file; null when absent or unreadable. */
async function statOrNull(path: string): Promise<{ mtimeMs: number } | null> {
  try {
    const s = await stat(path);
    return { mtimeMs: s.mtimeMs };
  } catch {
    return null;
  }
}

/**
 * Start polling a set of lockfile/config paths; every time any of them
 * changes, re-run verification and emit the outcome.
 *
 * Returns a handle with `stop()`; the watcher never keeps the process alive
 * on its own beyond the poll timer (the timer is unref'd).
 */
export function watchRepo(options: WatchOptions): WatchHandle {
  const files = options.files ?? DEFAULT_WATCH_FILES;
  const pollMs = options.pollMs ?? 1000;
  const emitter = new EventEmitter();

  let stopped = false;
  let running = false;
  let queued = false;

  // Snapshot of mtimes at start; a file appearing counts as a change.
  const snapshots = new Map<string, { mtimeMs: number } | null>();
  let stopTimer: () => void = () => {};

  const runVerification = async (): Promise<void> => {
    if (running) {
      queued = true;
      return;
    }
    running = true;
    try {
      const outcome = await verifyRepo({
        repoDir: options.repoDir,
        runbook: options.runbook,
        env: options.env,
        shell: options.shell,
      });
      if (!stopped) emitter.emit('verify', outcome);
    } finally {
      running = false;
      if (queued && !stopped) {
        queued = false;
        void runVerification();
      }
    }
  };

  const poll = async (): Promise<void> => {
    if (stopped) return;
    const changed: string[] = [];
    for (const file of files) {
      const current = await statOrNull(join(options.repoDir, file));
      const previous = snapshots.get(file) ?? null;
      if (current?.mtimeMs !== previous?.mtimeMs) {
        changed.push(file);
        snapshots.set(file, current);
      }
    }
    if (changed.length > 0) {
      emitter.emit('change', changed);
      void runVerification();
    }
  };

  // Take the initial snapshot synchronously-ish, then start polling.
  void (async () => {
    for (const file of files) {
      snapshots.set(file, await statOrNull(join(options.repoDir, file)));
    }
    const timer = setInterval(() => {
      void poll();
    }, pollMs);
    timer.unref?.();
    stopTimer = () => clearInterval(timer);
  })();

  return {
    emitter,
    stop: async () => {
      stopped = true;
      stopTimer();
      // Let an in-flight verification settle so 'verify' is not lost.
      while (running) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
  };
}