/**
 * Drift detection.
 *
 * Diffs the *current* environment fingerprint against the *recorded baseline*
 * snapshot (the one written by `fingerprint()` into `.setuptrail/env.json`)
 * and names the exact step id plus the changed field for every difference.
 *
 * Mapping rules (fingerprint field → runbook step):
 *  - `node.version` / `node.major` / `packageManager.*` → every step that
 *    requires the corresponding binary (or any step when none declares it)
 *  - `lockfile.*` → every step whose commands touch the lockfile (npm/pnpm/
 *    yarn install, ...)
 *  - `binaries[i]` → every step whose `requires.binaries` lists it
 *  - `listeningPorts` → every step whose `requires.ports` includes the port
 *    that appeared or disappeared
 *  - `git.*`, `os.*` → repo-wide changes attributed to every step
 *
 * Pure library code: no `vscode` imports, no host interaction — the caller
 * supplies both snapshots (see `detectDrift` for the file-backed variant).
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TRAIL_DIR } from './capture.js';
import { envPath, type EnvironmentFingerprint } from './fingerprint.js';
import type { Runbook, Step } from './schema.js';

/** Name of the recorded baseline file inside `.setuptrail/`. */
export const BASELINE_FILENAME = 'env.baseline.json';

/** What kind of fingerprint field changed. */
export type DriftKind =
  | 'node-version'
  | 'package-manager'
  | 'lockfile'
  | 'binary'
  | 'port'
  | 'git'
  | 'os';

/** One concrete difference between baseline and current fingerprint. */
export interface DriftChange {
  /** Which fingerprint field changed. */
  readonly kind: DriftKind;
  /** Dotted field path inside the fingerprint, e.g. "node.version". */
  readonly field: string;
  /** Human-readable description of the change. */
  readonly detail: string;
  /** Baseline value (JSON-serialisable), or null when absent. */
  readonly before: unknown;
  /** Current value (JSON-serialisable), or null when absent. */
  readonly after: unknown;
}

/** A drift finding attributed to one runbook step. */
export interface DriftFinding {
  /** The runbook step id affected by the drift. */
  readonly stepId: string;
  /** The concrete change that caused this finding. */
  readonly change: DriftChange;
}

/** The complete drift report. */
export interface DriftReport {
  /** True when at least one finding exists. */
  readonly drifted: boolean;
  /** All findings, grouped by step (steps in runbook order). */
  readonly findings: readonly DriftFinding[];
  /** The distinct changes that produced the findings. */
  readonly changes: readonly DriftChange[];
  /** ISO-8601 timestamp of the baseline snapshot. */
  readonly baselineCapturedAt: string;
  /** ISO-8601 timestamp of the current snapshot. */
  readonly currentCapturedAt: string;
}

/** Error thrown when drift detection cannot read its inputs. */
export class DriftError extends Error {
  /** Machine-readable reason code. */
  readonly code: 'BASELINE_NOT_FOUND' | 'READ_FAILED';

  constructor(
    message: string,
    code: DriftError['code'],
    options: { cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'DriftError';
    this.code = code;
  }
}

/** Absolute path of the recorded baseline for a repo directory. */
export function baselinePath(repoDir: string): string {
  return join(repoDir, TRAIL_DIR, BASELINE_FILENAME);
}

/**
 * Record the current fingerprint as the drift baseline.
 *
 * Copies `.setuptrail/env.json` to `.setuptrail/env.baseline.json`. Throws
 * DriftError when no fingerprint has been captured yet.
 */
export async function recordBaseline(repoDir: string): Promise<string> {
  const source = envPath(repoDir);
  let text: string;
  try {
    text = await readFile(source, 'utf8');
  } catch (cause) {
    const err = cause as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      throw new DriftError(
        `no fingerprint at ${source} — run "trail fingerprint" (or capture a trail) first`,
        'BASELINE_NOT_FOUND',
        { cause },
      );
    }
    throw new DriftError(`failed to read ${source}: ${err.message}`, 'READ_FAILED', {
      cause,
    });
  }
  const target = baselinePath(repoDir);
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(join(repoDir, TRAIL_DIR), { recursive: true });
  await writeFile(target, text, 'utf8');
  return target;
}

/**
 * Read the recorded baseline snapshot, or null when none was recorded.
 */
export async function readBaseline(
  repoDir: string,
): Promise<EnvironmentFingerprint | null> {
  try {
    const text = await readFile(baselinePath(repoDir), 'utf8');
    return JSON.parse(text) as EnvironmentFingerprint;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new DriftError(
      `failed to read ${baselinePath(repoDir)}: ${String(err)}`,
      'READ_FAILED',
      { cause: err },
    );
  }
}

/** Options accepted by {@link detectDrift}. */
export interface DetectDriftOptions {
  /** The runbook whose steps the findings are attributed to. */
  runbook: Runbook;
  /** The recorded baseline snapshot. */
  baseline: EnvironmentFingerprint;
  /** The freshly captured snapshot. */
  current: EnvironmentFingerprint;
}

/**
 * Diff two fingerprints and attribute every change to the exact runbook
 * steps it affects.
 */
export function detectDrift(options: DetectDriftOptions): DriftReport {
  const { runbook, baseline, current } = options;
  const changes = diffFingerprints(baseline, current);
  const findings: DriftFinding[] = [];
  for (const change of changes) {
    for (const stepId of affectedStepIds(runbook, change)) {
      findings.push({ stepId, change });
    }
  }
  return {
    drifted: changes.length > 0,
    findings,
    changes,
    baselineCapturedAt: baseline.capturedAt,
    currentCapturedAt: current.capturedAt,
  };
}

/**
 * Compute the raw field-level differences between two snapshots, ignoring
 * timestamps and repo paths (which always differ between captures).
 */
export function diffFingerprints(
  baseline: EnvironmentFingerprint,
  current: EnvironmentFingerprint,
): DriftChange[] {
  const changes: DriftChange[] = [];

  if (baseline.node.version !== current.node.version) {
    changes.push({
      kind: 'node-version',
      field: 'node.version',
      detail: `node ${baseline.node.version} → ${current.node.version}`,
      before: baseline.node.version,
      after: current.node.version,
    });
  }

  if (
    baseline.packageManager.name !== current.packageManager.name ||
    baseline.packageManager.version !== current.packageManager.version
  ) {
    changes.push({
      kind: 'package-manager',
      field: 'packageManager',
      detail: `package manager ${baseline.packageManager.name}@${baseline.packageManager.version} → ${current.packageManager.name}@${current.packageManager.version}`,
      before: { ...baseline.packageManager },
      after: { ...current.packageManager },
    });
  }

  if (
    baseline.lockfile.name !== current.lockfile.name ||
    baseline.lockfile.sha256 !== current.lockfile.sha256
  ) {
    changes.push({
      kind: 'lockfile',
      field: 'lockfile.sha256',
      detail: `lockfile ${baseline.lockfile.name ?? '(none)'}@${shortHash(baseline.lockfile.sha256)} → ${current.lockfile.name ?? '(none)'}@${shortHash(current.lockfile.sha256)}`,
      before: { ...baseline.lockfile },
      after: { ...current.lockfile },
    });
  }

  // Binaries: compare by name so reordering never counts as drift.
  const baseBins = new Map(baseline.binaries.map((b) => [b.name, b]));
  const curBins = new Map(current.binaries.map((b) => [b.name, b]));
  const binNames = [...new Set([...baseBins.keys(), ...curBins.keys()])].sort();
  for (const name of binNames) {
    const before = baseBins.get(name);
    const after = curBins.get(name);
    if (
      before?.present !== after?.present ||
      before?.version !== after?.version
    ) {
      changes.push({
        kind: 'binary',
        field: `binaries.${name}`,
        detail: describeBinaryChange(name, before, after),
        before: before ? { ...before } : null,
        after: after ? { ...after } : null,
      });
    }
  }

  // Ports: compare by port number.
  const basePorts = new Map(baseline.listeningPorts.map((p) => [p.port, p]));
  const curPorts = new Map(current.listeningPorts.map((p) => [p.port, p]));
  const allPorts = [
    ...new Set([...basePorts.keys(), ...curPorts.keys()]),
  ].sort((a, b) => a - b);
  for (const port of allPorts) {
    const before = basePorts.get(port);
    const after = curPorts.get(port);
    if (before === undefined || after === undefined) {
      changes.push({
        kind: 'port',
        field: `listeningPorts.${port}`,
        detail:
          before === undefined
            ? `port ${port} started listening`
            : `port ${port} no longer listening`,
        before: before ? { ...before } : null,
        after: after ? { ...after } : null,
      });
    }
  }

  if (baseline.git.sha !== current.git.sha || baseline.git.dirty !== current.git.dirty) {
    changes.push({
      kind: 'git',
      field: 'git',
      detail: `git ${baseline.git.sha ?? '(none)'}${baseline.git.dirty ? ' (dirty)' : ''} → ${current.git.sha ?? '(none)'}${current.git.dirty ? ' (dirty)' : ''}`,
      before: { ...baseline.git },
      after: { ...current.git },
    });
  }

  if (
    baseline.os.platform !== current.os.platform ||
    baseline.os.release !== current.os.release ||
    baseline.os.arch !== current.os.arch
  ) {
    changes.push({
      kind: 'os',
      field: 'os',
      detail: `os ${baseline.os.platform}/${baseline.os.arch} ${baseline.os.release} → ${current.os.platform}/${current.os.arch} ${current.os.release}`,
      before: { ...baseline.os },
      after: { ...current.os },
    });
  }

  return changes;
}

/**
 * Attribute a change to the runbook steps it affects.
 *
 * Binary/port changes are attributed to the steps that declare the binary or
 * port in `requires`; lockfile changes to steps whose commands install
 * dependencies; node/package-manager changes to steps requiring the matching
 * binary (falling back to all steps); git/os changes are repo-wide.
 */
export function affectedStepIds(
  runbook: Runbook,
  change: DriftChange,
): string[] {
  const all = runbook.steps.map((s) => s.id);
  switch (change.kind) {
    case 'binary': {
      const name = change.field.slice('binaries.'.length);
      const steps = runbook.steps
        .filter((s) => s.requires.binaries.includes(name))
        .map((s) => s.id);
      return steps.length > 0 ? steps : all;
    }
    case 'port': {
      const port = Number(change.field.slice('listeningPorts.'.length));
      const steps = runbook.steps
        .filter((s) => s.requires.ports.includes(port))
        .map((s) => s.id);
      return steps.length > 0 ? steps : all;
    }
    case 'lockfile': {
      const steps = runbook.steps
        .filter((s) => stepInstallsDependencies(s))
        .map((s) => s.id);
      return steps.length > 0 ? steps : all;
    }
    case 'node-version': {
      const steps = runbook.steps
        .filter((s) => s.requires.binaries.includes('node'))
        .map((s) => s.id);
      return steps.length > 0 ? steps : all;
    }
    case 'package-manager': {
      const name = String(change.after instanceof Object
        ? (change.after as { name?: string }).name
        : '');
      const steps = runbook.steps
        .filter((s) => name !== '' && s.requires.binaries.includes(name))
        .map((s) => s.id);
      return steps.length > 0 ? steps : all;
    }
    case 'git':
    case 'os':
      return all;
  }
}

/** True when any of a step's commands installs dependencies. */
function stepInstallsDependencies(step: Step): boolean {
  const installPattern =
    /\b(?:npm|pnpm|yarn|bun|pip|pip3|poetry|cargo|go)\s+(?:ci\b|install\b|i\b|add\b|update\b|upgrade\b)/;
  return step.commands.some((cmd) => installPattern.test(cmd));
}

function describeBinaryChange(
  name: string,
  before: { present: boolean; version: string | null } | undefined,
  after: { present: boolean; version: string | null } | undefined,
): string {
  if (before === undefined) return `binary ${name} appeared (${after?.version ?? 'unknown version'})`;
  if (after === undefined) return `binary ${name} disappeared (was ${before.version ?? 'unknown version'})`;
  if (before.present && !after.present) {
    return `binary ${name} missing (was ${before.version ?? 'unknown version'})`;
  }
  if (!before.present && after.present) {
    return `binary ${name} installed (${after.version ?? 'unknown version'})`;
  }
  return `binary ${name} version ${before.version ?? 'unknown'} → ${after.version ?? 'unknown'}`;
}

function shortHash(hash: string | null): string {
  return hash === null ? '(none)' : `${hash.slice(0, 8)}…`;
}