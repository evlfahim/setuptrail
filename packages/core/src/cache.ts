/**
 * Incremental replay caching.
 *
 * A step is only re-run when something it depends on changed. The cache key
 * for a step is a sha256 digest over:
 *
 *  - the step's command lines (setup commands + verification hooks),
 *  - the repo's lockfile identity (name + sha256, via the fingerprinter),
 *  - the contents of the step's declared input files (glob patterns).
 *
 * Successful steps record their key in `.setuptrail/cache.json`. On the next
 * replay a step whose key still matches is skipped (`status: 'skipped'`,
 * `skipReason: 'cached'`) without spawning anything; a changed key (or a
 * missing record) re-runs the step and refreshes the record. Failed steps are
 * never cached, so they always re-run.
 *
 * Pure library code: filesystem access is limited to the cache file and the
 * declared input files; no `vscode` imports.
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TRAIL_DIR } from './capture.js';
import { detectLockfile } from './fingerprint.js';
import type { Step } from './schema.js';

/** Name of the cache file inside `.setuptrail/`. */
export const CACHE_FILENAME = 'cache.json';

/** Schema version of the cache record. */
export const CACHE_VERSION = 1;

/** One cached step record. */
export interface CacheEntry {
  /** sha256 digest of the step's key material. */
  readonly key: string;
  /** ISO-8601 timestamp when the step last passed. */
  readonly cachedAt: string;
  /** The step's command lines at cache time (for human inspection). */
  readonly commands: readonly string[];
}

/** The on-disk cache document. */
export interface CacheFile {
  readonly v: 1;
  /** Map of step id → cache entry. */
  readonly steps: Record<string, CacheEntry>;
}

/** Why a cached step was (or was not) skipped. */
export type CacheDecision =
  /** Step passed before and nothing it depends on changed: skip it. */
  | 'hit'
  /** Step id was never cached (or has no successful record). */
  | 'miss'
  /** The step's key material changed since it was cached. */
  | 'changed';

/** Options accepted by {@link computeStepKey}. */
export interface StepKeyOptions {
  /** Repo root used to resolve input globs and the lockfile. */
  repoDir: string;
  /** The step whose key is being computed. */
  step: Step;
}

/** Path of the cache file for a repo. */
export function cachePath(repoDir: string): string {
  return join(repoDir, TRAIL_DIR, CACHE_FILENAME);
}

/** Read the cache file; returns an empty cache when absent or corrupt. */
export async function readCache(repoDir: string): Promise<CacheFile> {
  try {
    const text = await readFile(cachePath(repoDir), 'utf8');
    const parsed: unknown = JSON.parse(text);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as CacheFile).v === CACHE_VERSION &&
      typeof (parsed as CacheFile).steps === 'object'
    ) {
      return parsed as CacheFile;
    }
  } catch {
    // Missing or unreadable cache: treat as empty (everything re-runs).
  }
  return { v: CACHE_VERSION, steps: {} };
}

/** Write the cache file atomically-ish (mkdir + full rewrite). */
export async function writeCache(
  repoDir: string,
  cache: CacheFile,
): Promise<void> {
  const path = cachePath(repoDir);
  await mkdir(join(repoDir, TRAIL_DIR), { recursive: true });
  await writeFile(path, `${JSON.stringify(cache, null, 2)}\n`, 'utf8');
}

/** Drop the cache file entirely (used by `--force` bookkeeping/tests). */
export async function clearCache(repoDir: string): Promise<void> {
  const { unlink } = await import('node:fs/promises');
  await unlink(cachePath(repoDir)).catch(() => undefined);
}

/**
 * Expand a glob pattern to matching repo-relative file paths.
 *
 * Supports `*` (within one path segment), `**` (any number of segments) and
 * `?` (one character). Patterns are matched case-sensitively against paths
 * relative to `repoDir`; directories are never returned, only files.
 */
export async function expandGlob(
  repoDir: string,
  pattern: string,
): Promise<string[]> {
  const segments = pattern.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.length === 0) return [];

  const matches: string[] = [];
  const walk = async (relDir: string, depth: number): Promise<void> => {
    const absDir = join(repoDir, relDir);
    let entries;
    try {
      const { readdir } = await import('node:fs/promises');
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      return; // Missing directory: no matches from here.
    }
    for (const entry of entries) {
      const rel = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (depth < segments.length) await walk(rel, depth + 1);
      } else if (entry.isFile()) {
        if (matchSegments(segments, rel.split('/'))) matches.push(rel);
      }
    }
  };
  await walk('', 0);
  return matches.sort();
}

/** Match a path's segments against glob segments (recursive backtracking). */
function matchSegments(pattern: string[], path: string[]): boolean {
  if (pattern.length === 0) return path.length === 0;
  const [head, ...rest] = pattern as [string, ...string[]];
  if (head === '**') {
    // `**` consumes zero or more segments.
    for (let i = 0; i <= path.length; i++) {
      if (matchSegments(rest, path.slice(i))) return true;
    }
    return false;
  }
  if (path.length === 0) return false;
  const [seg, ...restPath] = path as [string, ...string[]];
  return segmentMatches(head, seg) && matchSegments(rest, restPath);
}

/** Match one path segment against one glob segment (`*`, `?`, literals). */
function segmentMatches(glob: string, segment: string): boolean {
  let re = '^';
  for (const ch of glob) {
    if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '.';
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  re += '$';
  return new RegExp(re).test(segment);
}

/**
 * Compute the cache key for a step: sha256 over the step's commands, the
 * lockfile identity and the contents of every declared input file.
 *
 * Input files are hashed by content (not mtime) so touching a file without
 * changing it does not invalidate the cache. Missing input files hash to a
 * stable "absent" marker rather than throwing.
 */
export async function computeStepKey(
  options: StepKeyOptions,
): Promise<string> {
  const hash = createHash('sha256');

  // 1. Command material: setup commands then verification hooks.
  hash.update('commands');
  for (const command of options.step.commands) {
    hash.update(`\nc:${command}`);
  }
  for (const command of options.step.verify) {
    hash.update(`\nv:${command}`);
  }

  // 2. Lockfile identity (name + content hash), shared by every step.
  const lockfile = await detectLockfile(options.repoDir);
  hash.update(`\nlockfile:${lockfile.name ?? 'none'}:${lockfile.sha256 ?? ''}`);

  // 3. Declared input files, sorted for determinism.
  const globs = options.step.inputs ?? [];
  const files = new Set<string>();
  for (const glob of globs) {
    for (const file of await expandGlob(options.repoDir, glob)) {
      files.add(file);
    }
  }
  for (const file of [...files].sort()) {
    hash.update(`\nfile:${file}`);
    try {
      const { readFile } = await import('node:fs/promises');
      const content = await readFile(join(options.repoDir, file));
      hash.update(content);
    } catch {
      hash.update('<absent>');
    }
  }

  return hash.digest('hex');
}

/**
 * Decide whether a step can be skipped based on the cache.
 *
 * - `miss`: no record for the step id → run it.
 * - `changed`: record exists but the key differs → run it.
 * - `hit`: record exists and the key matches → skip it.
 */
export async function checkCache(
  repoDir: string,
  step: Step,
): Promise<{ decision: CacheDecision; key: string }> {
  const key = await computeStepKey({ repoDir, step });
  const cache = await readCache(repoDir);
  const entry = cache.steps[step.id];
  if (entry === undefined) return { decision: 'miss', key };
  return { decision: entry.key === key ? 'hit' : 'changed', key };
}

/** Record a step as successfully cached under its current key. */
export async function recordCacheHit(
  repoDir: string,
  step: Step,
  key: string,
): Promise<void> {
  const cache = await readCache(repoDir);
  cache.steps[step.id] = {
    key,
    cachedAt: new Date().toISOString(),
    commands: [...step.commands],
  };
  await writeCache(repoDir, cache);
}

/** Remove a step's cache record (e.g. after it fails). */
export async function invalidateCacheStep(
  repoDir: string,
  stepId: string,
): Promise<void> {
  const cache = await readCache(repoDir);
  if (cache.steps[stepId] === undefined) return;
  delete cache.steps[stepId];
  await writeCache(repoDir, cache);
}