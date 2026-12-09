/**
 * trail.yaml runbook schema.
 *
 * A runbook is an ordered list of steps. Each step carries the commands
 * that were run, the commands that verify the step succeeded, the
 * binaries/ports it requires, an optional timeout and optional tags.
 *
 * This module is pure: no filesystem, no `vscode` imports. Parsing YAML
 * text into a Runbook happens in the loader (step 3); here we only define
 * the shape and validation.
 */

import { z } from 'zod';

/** A step id: stable, URL- and shell-friendly identifier. */
const stepId = z
  .string()
  .min(1)
  .regex(
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/,
    'step id must start with a letter/digit and contain only letters, digits, dot, dash or underscore'
  );

/** A shell command line (non-empty after trim). */
const command = z.string().trim().min(1, 'command must not be empty');

/** TCP port number. */
const port = z
  .number()
  .int('port must be an integer')
  .min(1, 'port must be >= 1')
  .max(65535, 'port must be <= 65535');

/** Per-step requirements: required binaries and ports the step needs. */
export const RequiresSchema = z
  .object({
    binaries: z.array(z.string().trim().min(1)).default([]),
    ports: z.array(port).default([]),
  })
  .strict();

/** One ordered step of the runbook. */
export const StepSchema = z
  .object({
    id: stepId,
    description: z.string().trim().min(1).optional(),
    commands: z.array(command).min(1, 'a step needs at least one command'),
    verify: z.array(command).default([]),
    requires: RequiresSchema.default({ binaries: [], ports: [] }),
    timeout: z
      .number()
      .positive('timeout must be positive')
      .max(24 * 60 * 60, 'timeout must be <= 24h (in seconds)')
      .optional(),
    tags: z.array(z.string().trim().min(1)).default([]),
    /**
     * Repo-relative glob patterns whose contents feed the incremental cache
     * key (step 11). When any matched file changes, the step re-runs.
     */
    inputs: z.array(z.string().trim().min(1)).default([]),
  })
  .strict();

/** The whole trail.yaml document. */
export const RunbookSchema = z
  .object({
    version: z.literal(1).default(1),
    name: z.string().trim().min(1).optional(),
    steps: z.array(StepSchema).min(1, 'a runbook needs at least one step'),
  })
  .strict();

/** Parsed + validated runbook. */
export type Runbook = z.infer<typeof RunbookSchema>;
/** Parsed + validated step. */
export type Step = z.infer<typeof StepSchema>;
/** Parsed + validated per-step requirements. */
export type Requires = z.infer<typeof RequiresSchema>;

/** Validate an unknown value (e.g. parsed YAML) as a Runbook. */
export function parseRunbook(data: unknown): Runbook {
  return RunbookSchema.parse(data);
}

/** Safe variant returning a discriminated result instead of throwing. */
export function safeParseRunbook(
  data: unknown
): { ok: true; runbook: Runbook } | { ok: false; issues: z.ZodIssue[] } {
  const result = RunbookSchema.safeParse(data);
  if (result.success) {
    return { ok: true, runbook: result.data };
  }
  return { ok: false, issues: result.error.issues };
}