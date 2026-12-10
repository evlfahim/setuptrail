/**
 * Trail synthesis: convert a recorded JSONL trail log into an ordered
 * trail.yaml runbook.
 *
 * The recorded log is a flat, append-only stream of command executions.
 * Synthesis turns it into a replayable runbook by:
 *  - grouping entries into steps (by recorded `stepId`, or by the first
 *    command word when no step id was recorded),
 *  - deduplicating repeated commands within a step (keeping first order),
 *  - inferring `verify` hooks from exit codes: a command that exited 0
 *    becomes a verify probe when it looks like a check (test/lint/build/
 *    verify/…), otherwise it stays a setup command,
 *  - carrying recorded tags onto the step,
 *  - emitting valid YAML that round-trips through the runbook schema.
 *
 * Pure library code: no filesystem access, no `vscode` imports.
 */

import { stringify as stringifyYaml } from 'yaml';
import type { TrailEntry } from './capture.js';
import { parseRunbook, type Runbook, type Step } from './schema.js';

/** Options accepted by {@link synthesizeRunbook}. */
export interface SynthesizeOptions {
  /** Name written into the runbook header. */
  name?: string;
  /**
   * When true, every recorded command becomes a verify hook (even ones that
   * do not look like checks). Default: false.
   */
  verifyAll?: boolean;
}

/** Words that mark a command as a verification probe. */
const VERIFY_HINTS = [
  'test',
  'lint',
  'check',
  'verify',
  'typecheck',
  'build',
  'docs:check',
];

/**
 * Decide whether a recorded command should become a verify hook.
 *
 * Rules:
 *  - entries already recorded with `phase: 'verify'` always verify;
 *  - failed commands never verify (a broken step must not be "verified");
 *  - otherwise the command verifies when it looks like a check
 *    (`npm test`, `npm run lint`, `tsc`, `eslint`, …) or when
 *    `verifyAll` is set.
 */
export function inferVerifyCommand(
  entry: TrailEntry,
  verifyAll = false,
): boolean {
  if (entry.phase === 'verify') return true;
  if (entry.failed || entry.exitCode !== 0) return false;
  if (verifyAll) return true;
  const text = entry.command.toLowerCase();
  return VERIFY_HINTS.some((hint) => text.includes(hint));
}

/**
 * Derive a step id from a command line: the first word, sanitized to the
 * runbook step-id charset (letters, digits, dot, dash, underscore).
 * `npm run lint` → `npm`; `./scripts/setup.sh` → `scripts-setup-sh`.
 */
export function stepIdFromCommand(command: string): string {
  const firstWord = command.trim().split(/\s+/)[0] ?? 'step';
  const sanitized = firstWord.replace(/[^a-zA-Z0-9._-]/g, '-');
  // The step-id schema requires the first character to be a letter or digit,
  // so leading separators (e.g. "./scripts/…") are stripped entirely.
  const id = sanitized.replace(/^[^a-zA-Z0-9]+/, '').replace(/-+$/g, '');
  return id.length > 0 ? id : 'step';
}

/**
 * Group entries into ordered steps.
 *
 * Entries with a recorded `stepId` join (or open) that step; entries without
 * one are grouped by the first word of their command. Step order follows the
 * first appearance of each group in the log.
 */
function groupEntries(
  entries: readonly TrailEntry[],
): Array<{ id: string; entries: TrailEntry[] }> {
  const groups: Array<{ id: string; entries: TrailEntry[] }> = [];
  const byId = new Map<string, { id: string; entries: TrailEntry[] }>();

  for (const entry of entries) {
    const id = entry.stepId ?? stepIdFromCommand(entry.command);
    let group = byId.get(id);
    if (!group) {
      group = { id, entries: [] };
      byId.set(id, group);
      groups.push(group);
    }
    group.entries.push(entry);
  }
  return groups;
}

/**
 * Deduplicate commands within a step, keeping first-occurrence order.
 * Returns the unique commands plus how many duplicates were dropped.
 */
function dedupeCommands(
  commands: readonly string[],
): { commands: string[]; dropped: number } {
  const seen = new Set<string>();
  const unique: string[] = [];
  let dropped = 0;
  for (const command of commands) {
    if (seen.has(command)) {
      dropped += 1;
    } else {
      seen.add(command);
      unique.push(command);
    }
  }
  return { commands: unique, dropped };
}

/** Merge the tags of every entry in a group, preserving order, no repeats. */
function mergeTags(entries: readonly TrailEntry[]): string[] {
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    for (const tag of entry.tags ?? []) {
      if (!seen.has(tag)) {
        seen.add(tag);
        tags.push(tag);
      }
    }
  }
  return tags;
}

/** What {@link synthesizeRunbook} produced, for reporting and tests. */
export interface SynthesizeResult {
  /** The synthesized, schema-valid runbook. */
  runbook: Runbook;
  /** Number of duplicate commands dropped during dedupe. */
  duplicatesDropped: number;
  /** Number of entries that could not become commands (all failed). */
  skippedFailedEntries: number;
}

/**
 * Synthesize an ordered runbook from recorded trail entries.
 *
 * Throws when the log is empty or when a step ends up with no commands
 * (which the runbook schema rejects).
 */
export function synthesizeRunbook(
  entries: readonly TrailEntry[],
  options: SynthesizeOptions = {},
): SynthesizeResult {
  const groups = groupEntries(entries);
  const steps: Step[] = [];
  let duplicatesDropped = 0;
  let skippedFailedEntries = 0;

  for (const group of groups) {
    const setupCommands: string[] = [];
    const verifyCommands: string[] = [];
    for (const entry of group.entries) {
      if (entry.failed || entry.exitCode !== 0) {
        // A command that never succeeded cannot seed a replayable step.
        skippedFailedEntries += 1;
        continue;
      }
      if (inferVerifyCommand(entry, options.verifyAll === true)) {
        verifyCommands.push(entry.command);
      } else {
        setupCommands.push(entry.command);
      }
    }

    const dedupedSetup = dedupeCommands(setupCommands);
    const dedupedVerify = dedupeCommands(verifyCommands);
    duplicatesDropped += dedupedSetup.dropped + dedupedVerify.dropped;

    // A step needs at least one command; when everything was a verify probe,
    // keep the first probe as the step command so the step stays replayable.
    // The remaining probes stay verify hooks — a check is valid as both.
    let commands = dedupedSetup.commands;
    const verify = dedupedVerify.commands;
    if (commands.length === 0 && verify.length > 0) {
      commands = [verify[0]!];
    }
    if (commands.length === 0) continue;

    steps.push({
      id: group.id,
      commands,
      verify,
      requires: { binaries: [], ports: [] },
      tags: mergeTags(group.entries),
      inputs: [],
    });
  }

  if (steps.length === 0) {
    throw new Error(
      'cannot synthesize a runbook: the trail log contains no successful commands',
    );
  }

  const runbook = parseRunbook({
    version: 1,
    ...(options.name !== undefined ? { name: options.name } : {}),
    steps,
  });

  return { runbook, duplicatesDropped, skippedFailedEntries };
}

/**
 * Render a runbook as trail.yaml text (deterministic, schema-valid).
 * The output round-trips through `parseRunbookText` / `loadRunbook`.
 */
export function renderRunbookYaml(runbook: Runbook): string {
  return stringifyYaml(runbook, {
    indent: 2,
    lineWidth: 0,
    defaultStringType: 'PLAIN',
    defaultKeyType: 'PLAIN',
  });
}

/**
 * Convenience: entries → trail.yaml text in one call.
 * See {@link synthesizeRunbook} for the grouping/dedupe/verify rules.
 */
export function synthesizeTrailYaml(
  entries: readonly TrailEntry[],
  options: SynthesizeOptions = {},
): string {
  const { runbook } = synthesizeRunbook(entries, options);
  return renderRunbookYaml(runbook);
}