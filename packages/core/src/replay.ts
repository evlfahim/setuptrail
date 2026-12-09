/**
 * Replay engine: executes a runbook's steps in order, fail-fast, with
 * per-step timeouts, --from/--only filtering and --dry-run support.
 *
 * Responsibilities:
 *  - run each selected step's commands in order inside the repo directory
 *  - stop at the first failing step (fail-fast); later steps are skipped
 *  - enforce a per-step wall-clock timeout (step.timeout, in seconds)
 *  - emit onStepStart / onStepOutput / onStepResult events for UIs
 *  - optionally record every executed command into the trail log (step 4)
 *
 * Pure library code: spawns child processes and touches only the trail log;
 * no `vscode` imports.
 */

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { loadRunbook } from './loader.js';
import { appendTrailEntry, tailOutput, type TrailEntry } from './capture.js';
import {
  checkCache,
  computeStepKey,
  invalidateCacheStep,
  recordCacheHit,
} from './cache.js';
import type { Runbook, Step } from './schema.js';

/** Default cap on buffered output per stream (bytes-ish, in characters). */
const MAX_BUFFERED_OUTPUT_CHARS = 1_000_000;

/** Outcome of a single command execution. */
export interface CommandResult {
  /** The command line exactly as it was run. */
  readonly command: string;
  /** Whether this was a setup command or a verification hook. */
  readonly phase: CommandPhase;
  /** Process exit code (null when killed or unspawnable). */
  readonly exitCode: number | null;
  /** Wall-clock duration in milliseconds. */
  readonly durationMs: number;
  /** Last N lines of stdout. */
  readonly stdoutTail: string;
  /** Last N lines of stderr. */
  readonly stderrTail: string;
  /** True when the process exited non-zero. */
  readonly failed: boolean;
  /** True when the step timeout killed the process. */
  readonly timedOut: boolean;
}

/** Lifecycle status of a step during a replay. */
export type StepStatus =
  | 'passed'
  | 'failed'
  | 'skipped'
  | 'dry-run';

/** Which phase of a step a command belongs to. */
export type CommandPhase = 'command' | 'verify';

/** Why a step did not run. */
export type SkipReason =
  /** Not selected by --from / --only. */
  | 'filtered'
  /** An earlier step failed; fail-fast stopped the replay. */
  | 'fail-fast'
  /** Incremental cache hit: commands + inputs unchanged since last pass. */
  | 'cached';

/** Outcome of a single step. */
export interface StepResult {
  readonly stepId: string;
  readonly status: StepStatus;
  /** Set when status is 'skipped'. */
  readonly skipReason?: SkipReason;
  /** Commands that were executed (empty for filtered/dry-run steps). */
  readonly commands: CommandResult[];
  /** Verification commands that were executed (empty when none defined). */
  readonly verifyCommands: CommandResult[];
  /** Commands that *would* run (populated for dry-run steps). */
  readonly plannedCommands: string[];
  /** Wall-clock duration of the step in milliseconds. */
  readonly durationMs: number;
  /** Human-readable failure summary (failed steps only). */
  readonly error?: string;
}

/** Aggregate outcome of a replay. */
export interface ReplayResult {
  /** True when every selected step passed (or nothing was selected). */
  readonly ok: boolean;
  /** True when the replay was a dry run. */
  readonly dryRun: boolean;
  /** One entry per runbook step, in runbook order. */
  readonly steps: StepResult[];
  /** ISO-8601 timestamp when the replay started. */
  readonly startedAt: string;
  /** ISO-8601 timestamp when the replay finished. */
  readonly finishedAt: string;
  /** Total wall-clock duration in milliseconds. */
  readonly durationMs: number;
  /** Id of the first failed step (fail-fast point), if any. */
  readonly failedStepId?: string;
}

/** Options accepted by {@link replay}. */
export interface ReplayOptions {
  /** Repo root: commands run with this as cwd. */
  repoDir: string;
  /** The runbook to replay. */
  runbook: Runbook;
  /** Start at this step id (inclusive); earlier steps are filtered out. */
  from?: string;
  /** Only run steps carrying at least one of these tags. */
  only?: string[];
  /** Plan without executing: no processes, no trail entries. */
  dryRun?: boolean;
  /** Append executed commands to the trail log (default true). */
  record?: boolean;
  /** Emitter receiving step lifecycle events. */
  emitter?: ReplayEmitter;
  /** Extra environment for spawned commands (merged over process.env). */
  env?: NodeJS.ProcessEnv;
  /** Shell used to run commands (default: /bin/sh via spawn shell). */
  shell?: string;
  /**
   * Bypass the incremental cache: every selected step runs, and passing
   * steps refresh their cache records (default false).
   */
  force?: boolean;
  /**
   * Skip steps whose command hash + input files are unchanged since they
   * last passed (default false). Ignored when `force` is true or the replay
   * is a dry run.
   */
  cache?: boolean;
}

/** Error thrown by the replay engine for unrecoverable problems. */
export class ReplayError extends Error {
  /** Machine-readable reason code. */
  readonly code: 'UNKNOWN_STEP' | 'SPAWN_FAILED';

  constructor(
    message: string,
    code: ReplayError['code'],
    options: { cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'ReplayError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/** Payload for the stepStart event. */
export interface StepStartEvent {
  readonly step: Step;
  /** 0-based index of the step within the runbook. */
  readonly index: number;
}

/** Payload for the stepOutput event. */
export interface StepOutputEvent {
  readonly stepId: string;
  readonly stream: 'stdout' | 'stderr';
  readonly chunk: string;
}

/** Payload for the stepResult event. */
export interface StepResultEvent {
  readonly stepId: string;
  readonly result: StepResult;
}

/**
 * Typed event emitter for replay lifecycle. UI packages (CLI, VS Code)
 * subscribe here instead of polling. `onDrift` is reserved for step 8.
 */
export class ReplayEmitter extends EventEmitter {
  override on(event: 'stepStart', listener: (p: StepStartEvent) => void): this;
  override on(
    event: 'stepOutput',
    listener: (p: StepOutputEvent) => void,
  ): this;
  override on(
    event: 'stepResult',
    listener: (p: StepResultEvent) => void,
  ): this;
  override on(event: string, listener: (...args: never[]) => void): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }

  emitStepStart(p: StepStartEvent): boolean {
    return this.emit('stepStart', p);
  }
  emitStepOutput(p: StepOutputEvent): boolean {
    return this.emit('stepOutput', p);
  }
  emitStepResult(p: StepResultEvent): boolean {
    return this.emit('stepResult', p);
  }
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

/**
 * Decide which step ids are selected for execution.
 *
 * - `from` selects the named step and everything after it.
 * - `only` (when non-empty) further restricts to steps carrying at least
 *   one of the given tags.
 *
 * Throws ReplayError(UNKNOWN_STEP) when `from` names an unknown step.
 */
export function selectStepIds(
  runbook: Runbook,
  options: { from?: string; only?: string[] } = {},
): Set<string> {
  let startIndex = 0;
  if (options.from !== undefined) {
    const found = runbook.steps.findIndex((s) => s.id === options.from);
    if (found === -1) {
      throw new ReplayError(
        `unknown step id "${options.from}" (not in runbook)`,
        'UNKNOWN_STEP',
      );
    }
    startIndex = found;
  }

  const only = (options.only ?? []).filter((t) => t !== '');
  const selected = new Set<string>();
  for (const step of runbook.steps.slice(startIndex)) {
    if (only.length > 0 && !step.tags.some((t) => only.includes(t))) continue;
    selected.add(step.id);
  }
  return selected;
}

// ---------------------------------------------------------------------------
// Command execution
// ---------------------------------------------------------------------------

/** Internal result of running one command (full output kept for tails). */
interface RawCommandResult {
  exitCode: number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * Run a single command line in `cwd` through a shell, streaming output to
 * `onOutput` and enforcing a wall-clock deadline.
 */
async function runCommand(
  command: string,
  cwd: string,
  options: {
    timeoutMs: number | null;
    env?: NodeJS.ProcessEnv;
    shell?: string;
    onOutput?: (stream: 'stdout' | 'stderr', chunk: string) => void;
  },
): Promise<RawCommandResult> {
  const startedAt = Date.now();
  return new Promise<RawCommandResult>((resolve, reject) => {
    let child;
    try {
      child = spawn(command, {
        cwd,
        shell: options.shell ?? true,
        env: { ...process.env, ...options.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        // Own process group so timeouts can kill the shell *and* its
        // children (see the SIGKILL logic below).
        detached: true,
      });
    } catch (cause) {
      reject(
        new ReplayError(`failed to spawn command: ${command}`, 'SPAWN_FAILED', {
          cause,
        }),
      );
      return;
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;

    const cap = (text: string): string =>
      text.length > MAX_BUFFERED_OUTPUT_CHARS
        ? text.slice(-MAX_BUFFERED_OUTPUT_CHARS)
        : text;

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout = cap(stdout + chunk);
      options.onOutput?.('stdout', chunk);
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr = cap(stderr + chunk);
      options.onOutput?.('stderr', chunk);
    });

    let timer: NodeJS.Timeout | undefined;
    if (options.timeoutMs !== null && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        // Kill the whole process group (the shell and its children) so no
        // orphan survives; fall back to the direct child if that fails.
        try {
          if (child.pid !== undefined) {
            process.kill(-child.pid, 'SIGKILL');
          } else {
            child.kill('SIGKILL');
          }
        } catch {
          child.kill('SIGKILL');
        }
      }, options.timeoutMs);
    }

    const finish = (finalExitCode: number | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        exitCode: finalExitCode,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr,
        timedOut,
      });
    };

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(
        new ReplayError(`failed to run command: ${command}`, 'SPAWN_FAILED', {
          cause: err,
        }),
      );
    });
    child.on('exit', (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      // On timeout, settle immediately even if a grandchild still holds the
      // pipes open ('close' would wait for it).
      if (timedOut) finish(null);
    });
    child.on('close', () => {
      finish(exitCode ?? (exitSignal ? null : 0));
    });
  });
}

// ---------------------------------------------------------------------------
// Step execution
// ---------------------------------------------------------------------------

/** Run one step's commands sequentially; stop at the first failure. */
async function runStep(
  step: Step,
  options: ReplayOptions,
): Promise<StepResult> {
  const stepStart = Date.now();
  const deadline =
    step.timeout !== undefined ? stepStart + step.timeout * 1000 : null;

  const commands: CommandResult[] = [];
  const verifyCommands: CommandResult[] = [];

  /** Run one command line, record it, and return the typed result. */
  const execute = async (
    command: string,
    phase: CommandPhase,
  ): Promise<CommandResult> => {
    const raw = await runCommand(command, options.repoDir, {
      timeoutMs:
        deadline === null ? null : Math.max(0, deadline - Date.now()),
      env: options.env,
      shell: options.shell,
      onOutput: (stream, chunk) => {
        options.emitter?.emitStepOutput({ stepId: step.id, stream, chunk });
      },
    });

    const result: CommandResult = {
      command,
      phase,
      exitCode: raw.exitCode,
      durationMs: raw.durationMs,
      stdoutTail: tailOutput(raw.stdout),
      stderrTail: tailOutput(raw.stderr),
      failed: raw.exitCode !== 0 || raw.timedOut,
      timedOut: raw.timedOut,
    };

    if (options.record !== false) {
      const entry: TrailEntry = {
        v: 1,
        startedAt: new Date(stepStart).toISOString(),
        finishedAt: new Date().toISOString(),
        command,
        cwd: options.repoDir,
        exitCode: raw.exitCode,
        durationMs: raw.durationMs,
        stdoutTail: result.stdoutTail,
        stderrTail: result.stderrTail,
        failed: result.failed,
        stepId: step.id,
        tags: step.tags,
        phase,
      };
      await appendTrailEntry({ repoDir: options.repoDir, entry });
    }

    return result;
  };

  // Phase 1: setup commands, fail-fast within the step.
  for (const command of step.commands) {
    if (deadline !== null && Date.now() >= deadline) {
      commands.push({
        command,
        phase: 'command',
        exitCode: null,
        durationMs: 0,
        stdoutTail: '',
        stderrTail: '',
        failed: true,
        timedOut: true,
      });
      break;
    }
    const result = await execute(command, 'command');
    commands.push(result);
    if (result.failed) break;
  }

  // Phase 2: verification hooks. Only reached when every setup command
  // succeeded; a step is green only if every verify command exits 0.
  const commandsOk = commands.every((c) => !c.failed);
  if (commandsOk && step.verify.length > 0) {
    for (const command of step.verify) {
      if (deadline !== null && Date.now() >= deadline) {
        verifyCommands.push({
          command,
          phase: 'verify',
          exitCode: null,
          durationMs: 0,
          stdoutTail: '',
          stderrTail: '',
          failed: true,
          timedOut: true,
        });
        break;
      }
      const result = await execute(command, 'verify');
      verifyCommands.push(result);
      if (result.failed) break;
    }
  }

  const failedCommand =
    commands.find((c) => c.failed) ?? verifyCommands.find((c) => c.failed);
  const status: StepStatus = failedCommand ? 'failed' : 'passed';
  const error = failedCommand
    ? failedCommand.timedOut
      ? `step timed out running: ${failedCommand.command}`
      : failedCommand.phase === 'verify'
        ? `verification failed (exit code ${failedCommand.exitCode}): ${failedCommand.command}`
        : `command exited with code ${failedCommand.exitCode}: ${failedCommand.command}`
    : undefined;

  return {
    stepId: step.id,
    status,
    commands,
    verifyCommands,
    plannedCommands: [],
    durationMs: Date.now() - stepStart,
    ...(error !== undefined ? { error } : {}),
  };
}

// ---------------------------------------------------------------------------
// Replay
// ---------------------------------------------------------------------------

/**
 * Replay a runbook: run the selected steps in order, fail-fast, with
 * per-step timeouts. Every runbook step appears in the result (filtered and
 * fail-fast-skipped steps carry status 'skipped').
 */
export async function replay(options: ReplayOptions): Promise<ReplayResult> {
  const startedAt = new Date();
  const selected = selectStepIds(options.runbook, {
    from: options.from,
    only: options.only,
  });

  let failedStepId: string | undefined;

  // One result per runbook step, in runbook order. Unselected steps are
  // pre-filled as 'skipped/filtered'; steps after a failure are filled in
  // as 'skipped/fail-fast' during the loop.
  const results: StepResult[] = options.runbook.steps.map((step) =>
    selected.has(step.id)
      ? {
          stepId: step.id,
          status: 'skipped',
          skipReason: 'fail-fast',
          commands: [],
          verifyCommands: [],
          plannedCommands: [],
          durationMs: 0,
        }
      : {
          stepId: step.id,
          status: 'skipped',
          skipReason: 'filtered',
          commands: [],
          verifyCommands: [],
          plannedCommands: [],
          durationMs: 0,
        },
  );

  for (const [index, step] of options.runbook.steps.entries()) {
    if (!selected.has(step.id)) continue;
    if (failedStepId !== undefined) continue; // stays 'skipped/fail-fast'

    options.emitter?.emitStepStart({ step, index });

    if (options.dryRun) {
      results[index] = {
        stepId: step.id,
        status: 'dry-run',
        commands: [],
        verifyCommands: [],
        plannedCommands: [...step.commands],
        durationMs: 0,
      };
      options.emitter?.emitStepResult({
        stepId: step.id,
        result: results[index],
      });
      continue;
    }

    // Incremental caching: skip steps whose command hash + input files are
    // unchanged since they last passed. --force bypasses the lookup but
    // still refreshes records for steps that pass.
    if (options.cache === true && options.force !== true) {
      const { decision, key } = await checkCache(options.repoDir, step);
      if (decision === 'hit') {
        results[index] = {
          stepId: step.id,
          status: 'skipped',
          skipReason: 'cached',
          commands: [],
          verifyCommands: [],
          plannedCommands: [],
          durationMs: 0,
        };
        options.emitter?.emitStepResult({
          stepId: step.id,
          result: results[index],
        });
        continue;
      }
    }

    const result = await runStep(step, options);
    results[index] = result;
    if (result.status === 'failed') {
      failedStepId = step.id;
      // Never cache failures: drop any stale record so the step re-runs.
      if (options.cache === true) {
        await invalidateCacheStep(options.repoDir, step.id);
      }
    } else if (options.cache === true) {
      const key = await computeStepKey({ repoDir: options.repoDir, step });
      await recordCacheHit(options.repoDir, step, key);
    }
    options.emitter?.emitStepResult({ stepId: step.id, result });
  }

  const finishedAt = new Date();
  return {
    ok: failedStepId === undefined,
    dryRun: options.dryRun === true,
    steps: results,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    ...(failedStepId !== undefined ? { failedStepId } : {}),
  };
}

/**
 * Convenience wrapper: load the runbook from `repoDir` and replay it.
 * Throws RunbookLoadError when the runbook is missing or invalid.
 */
export async function replayRepo(
  options: Omit<ReplayOptions, 'runbook'>,
): Promise<ReplayResult> {
  const runbook = await loadRunbook(options.repoDir);
  return replay({ ...options, runbook });
}