/**
 * Runbook loader: resolves a repo path to an ordered, validated step list.
 *
 * Responsibilities:
 *  - locate trail.yaml inside a repo directory (or accept an explicit file path)
 *  - parse the YAML document
 *  - validate it against the Runbook schema
 *  - reject duplicate step ids (with the offending id and positions reported)
 *
 * Pure library code: filesystem access is limited to reading the runbook
 * file itself; no `vscode` imports.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { parseRunbook, type Runbook } from './schema.js';

/** Default runbook file name inside a repo. */
export const RUNBOOK_FILENAME = 'trail.yaml';

/** Error thrown when a runbook cannot be loaded or is invalid. */
export class RunbookLoadError extends Error {
  /** Machine-readable reason codes. */
  readonly code:
    | 'NOT_FOUND'
    | 'READ_FAILED'
    | 'YAML_PARSE_ERROR'
    | 'SCHEMA_ERROR'
    | 'DUPLICATE_STEP_ID';

  /** Step ids that appeared more than once (only for DUPLICATE_STEP_ID). */
  readonly duplicateIds: string[];
  /** 1-based positions of each occurrence of each duplicate id. */
  readonly duplicatePositions: Record<string, number[]>;

  constructor(
    message: string,
    code: RunbookLoadError['code'],
    options: {
      duplicateIds?: string[];
      duplicatePositions?: Record<string, number[]>;
      cause?: unknown;
    } = {}
  ) {
    super(message, { cause: options.cause });
    this.name = 'RunbookLoadError';
    this.code = code;
    this.duplicateIds = options.duplicateIds ?? [];
    this.duplicatePositions = options.duplicatePositions ?? {};
  }
}

/**
 * Parse a YAML string into a validated Runbook.
 *
 * Throws RunbookLoadError for YAML syntax errors, schema violations and
 * duplicate step ids.
 */
export function parseRunbookText(text: string): Runbook {
  let data: unknown;
  try {
    data = parseYaml(text);
  } catch (cause) {
    throw new RunbookLoadError(
      `failed to parse YAML: ${(cause as Error).message}`,
      'YAML_PARSE_ERROR',
      { cause }
    );
  }

  if (data === null || data === undefined) {
    throw new RunbookLoadError(
      'runbook is empty: expected a YAML mapping with a steps list',
      'SCHEMA_ERROR'
    );
  }

  let runbook: Runbook;
  try {
    runbook = parseRunbook(data);
  } catch (cause) {
    throw new RunbookLoadError(
      `invalid runbook: ${(cause as Error).message}`,
      'SCHEMA_ERROR',
      { cause }
    );
  }

  assertUniqueStepIds(runbook);
  return runbook;
}

/**
 * Reject duplicate step ids. Step ids are the stable keys used by
 * --from/--only, the cache and the drift report, so duplicates would make
 * those references ambiguous.
 */
function assertUniqueStepIds(runbook: Runbook): void {
  const seen = new Map<string, number[]>();
  runbook.steps.forEach((step, index) => {
    const positions = seen.get(step.id);
    if (positions) {
      positions.push(index + 1);
    } else {
      seen.set(step.id, [index + 1]);
    }
  });

  const duplicates = [...seen.entries()].filter(([, positions]) => positions.length > 1);
  if (duplicates.length > 0) {
    const positions: Record<string, number[]> = {};
    for (const [id, pos] of duplicates) {
      positions[id] = pos;
    }
    const ids = duplicates.map(([id]) => id);
    const detail = duplicates
      .map(([id, pos]) => `"${id}" (steps ${pos.join(', ')})`)
      .join(', ');
    throw new RunbookLoadError(
      `duplicate step id(s): ${detail}`,
      'DUPLICATE_STEP_ID',
      { duplicateIds: ids, duplicatePositions: positions }
    );
  }
}

/**
 * Resolve the runbook file path for a repo directory.
 *
 * If `repoPath` already points at an existing file, it is used as-is;
 * otherwise `RUNBOOK_FILENAME` is resolved inside the directory.
 */
export function resolveRunbookPath(repoPath: string): string {
  return join(repoPath, RUNBOOK_FILENAME);
}

/**
 * Load and validate the runbook for a repo directory (or an explicit file).
 *
 * Throws RunbookLoadError with code NOT_FOUND when the file does not exist.
 */
export async function loadRunbook(repoPath: string): Promise<Runbook> {
  const filePath = resolveRunbookPath(repoPath);
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (cause) {
    const err = cause as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      throw new RunbookLoadError(
        `no runbook found at ${filePath} (expected ${RUNBOOK_FILENAME})`,
        'NOT_FOUND',
        { cause }
      );
    }
    throw new RunbookLoadError(
      `failed to read ${filePath}: ${err.message}`,
      'READ_FAILED',
      { cause }
    );
  }
  return parseRunbookText(text);
}

/**
 * Safe variant of loadRunbook returning a discriminated result instead of
 * throwing.
 */
export async function safeLoadRunbook(
  repoPath: string
): Promise<
  { ok: true; runbook: Runbook } | { ok: false; error: RunbookLoadError }
> {
  try {
    return { ok: true, runbook: await loadRunbook(repoPath) };
  } catch (cause) {
    if (cause instanceof RunbookLoadError) {
      return { ok: false, error: cause };
    }
    throw cause;
  }
}