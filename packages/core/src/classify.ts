/**
 * Failure classifier and fix-hint library (step 9).
 *
 * Given the output of a failed command (stdout/stderr tails, exit code,
 * optional timeout flag), classify the failure into a machine-readable
 * kind and attach a concrete fix hint:
 *
 *  - port-in-use      (EADDRINUSE / "address already in use")
 *  - missing-binary   ("command not found", ENOENT)
 *  - version-mismatch (EBADENGINE, "requires node >=", engine checks)
 *  - lockfile-change  (npm ci out-of-sync, ERR_PNPM_OUTDATED_LOCKFILE, ...)
 *  - network-offline  (ENOTFOUND, ECONNREFUSED to a registry, getaddrinfo)
 *  - timeout          (step timeout killed the process)
 *  - unknown          (nothing matched)
 *
 * Pure library code: pattern matching over strings only; no `vscode`
 * imports, no filesystem access.
 */

import type { CommandResult, ReplayResult, StepResult } from './replay.js';
import type { TrailEntry } from './capture.js';

/** Machine-readable failure categories. */
export type FailureKind =
  | 'port-in-use'
  | 'missing-binary'
  | 'version-mismatch'
  | 'lockfile-change'
  | 'network-offline'
  | 'timeout'
  | 'unknown';

/** A concrete, actionable fix suggestion for a classified failure. */
export interface FixHint {
  /** One-line human summary of what to do. */
  readonly summary: string;
  /** Shell commands the user can run to fix the problem (may be empty). */
  readonly commands: readonly string[];
  /** Optional longer explanation rendered under the summary. */
  readonly detail?: string;
}

/** One classification rule: pattern + how to build a hint from the match. */
interface Rule {
  readonly kind: FailureKind;
  /** Patterns tested against stderr first, then stdout. */
  readonly patterns: readonly RegExp[];
  /** Build a hint from the combined output and the regex match. */
  readonly hint: (match: RegExpMatchArray) => FixHint;
}

// ---------------------------------------------------------------------------
// Output extraction helpers
// ---------------------------------------------------------------------------

/** Extract a TCP port number mentioned alongside an "address in use" error. */
export function extractPort(text: string): number | null {
  const patterns: readonly RegExp[] = [
    /EADDRINUSE[^\n]*?(?:127\.0\.0\.1|0\.0\.0\.0|localhost|::1|\*|\[::\]):(\d{1,5})/i,
    /address already in use[^\n]*?(?:127\.0\.0\.1|0\.0\.0\.0|localhost|::1|\*|\[::\]):(\d{1,5})/i,
    /address already in use[^\n]*?(:::?\d{1,5})/i,
    /port\s+(\d{1,5})\s+is already in use/i,
    /bind[^\n]*[^0-9:](\d{1,5})\s*$/im,
    /listen[^\n]*:(\d{1,5})/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m && m[1] !== undefined) {
      const port = Number(m[1].replace(/^:+/, ''));
      if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
    }
  }
  return null;
}

/** Extract the missing binary name from a "command not found" style error. */
export function extractMissingBinary(text: string): string | null {
  const patterns: readonly RegExp[] = [
    /(?:^|\n)\s*(?:sh|bash|zsh|dash):\s+(?:line\s+\d+:\s+)?([^\s:]+):\s+(?:command not found|not found)/,
    /([^\s/][^\s:]*)\s*:\s+command not found/,
    /'([^\s]+)' is not recognized as an internal or external command/i,
    /The system cannot find the file specified[^\n]*'([^\s]+)'/i,
    /spawn\s+([^\s]+)\s+ENOENT/,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m && m[1] !== undefined) return m[1];
  }
  return null;
}

/** Extract the required (minimum) version from an engine/version error. */
export function extractRequiredVersion(text: string): string | null {
  const patterns: readonly RegExp[] = [
    /requires\s+(?:node|npm|yarn|pnpm)\s*>=?\s*v?(\d+(?:\.\d+)*(?:\.\d+)*)/i,
    /node:\s*">=(\d+(?:\.\d+)*)"/i,
    /node\s*>=?\s*v?(\d+(?:\.\d+)*)/,
    /Unsupported engine[^\n]*node[^\n]*v?(\d+(?:\.\d+)*)/i,
    /wanted\s+v?(\d+(?:\.\d+)*)\s+but has/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m && m[1] !== undefined) return m[1];
  }
  return null;
}

/** Extract the registry/host a connection failed against. */
export function extractHost(text: string): string | null {
  const patterns: readonly RegExp[] = [
    /getaddrinfo\s+ENOTFOUND\s+([^\s]+)/i,
    /getaddrinfo\s+(?:ENOTFOUND\s+)?([^\s]+)/i,
    /ENOTFOUND\s+([^\s]+)/i,
    /request to\s+https?:\/\/([^\s/]+)/i,
    /fetch failed[^\n]*\n[^\n]*https?:\/\/([^\s/]+)/i,
    /ECONNREFUSED\s+[^\n]*\b([^\s:]+):\d+/i,
    /registry\.npmjs\.org|registry\.yarnpkg\.com|npm\.org|github\.com/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m && m[1] !== undefined) return m[1];
  }
  return null;
}

// ---------------------------------------------------------------------------
// Fix hints
// ---------------------------------------------------------------------------

/** Build a fix hint for a port already in use. */
export function portInUseHint(port: number | null): FixHint {
  const target = port !== null ? String(port) : '<PORT>';
  return {
    summary: `Port ${target} is already in use — free it or pick another port.`,
    commands: [
      `lsof -ti :${target} | xargs kill`,
      `ss -ltnp 'sport = :${target}'`,
    ],
    detail:
      'Another process is listening on the port. Kill it (first command) or ' +
      'change the port in the step that binds it.',
  };
}

/** Build a fix hint for a missing binary. */
export function missingBinaryHint(binary: string | null): FixHint {
  const name = binary ?? '<BINARY>';
  return {
    summary: `Required binary "${name}" is not installed or not on PATH.`,
    commands: [
      `command -v ${name} || echo "install ${name} first"`,
      `npm i -g ${name}`,
    ],
    detail:
      'Install the binary (or add it to PATH). For versioned toolchains ' +
      'prefer nvm/volta so the whole team matches.',
  };
}

/** Build a fix hint for a version mismatch. */
export function versionMismatchHint(required: string | null): FixHint {
  const target = required ?? '<VERSION>';
  return {
    summary: `Installed toolchain does not match the required version (need >= ${target}).`,
    commands: [
      `nvm install ${target} && nvm use ${target}`,
      `node -v`,
    ],
    detail:
      'Pin the version for the whole repo (nvm: .nvmrc, volta: package.json ' +
      '"volta" field) so replays always run on the recorded toolchain.',
  };
}

/** Build a fix hint for a lockfile change / out-of-sync lockfile. */
export function lockfileChangeHint(): FixHint {
  return {
    summary:
      'The lockfile is out of sync with package.json — regenerate it and re-record the trail.',
    commands: ['npm install', 'npm ls --depth=0'],
    detail:
      'npm ci / frozen lockfile installs fail when package.json and the ' +
      'lockfile disagree. Run the install command to update the lockfile, ' +
      'then refresh the SetupTrail baseline.',
  };
}

/** Build a fix hint for a network/offline failure. */
export function networkOfflineHint(host: string | null): FixHint {
  const target = host ?? '<registry>';
  return {
    summary: `Network request failed (could not reach ${target}).`,
    commands: [
      `ping -c1 ${host ?? 'registry.npmjs.org'}`,
      `npm config get registry`,
    ],
    detail:
      'Check connectivity, VPN/proxy and registry configuration. SetupTrail ' +
      'replays are local-first: consider vendoring dependencies or using an ' +
      'offline cache when the network is unavailable.',
  };
}

/** Build a fix hint for a timed-out step. */
export function timeoutHint(command: string | null): FixHint {
  const cmd = command ?? '<command>';
  return {
    summary: 'The step exceeded its timeout and was killed.',
    commands: [`# raise the timeout for this step in trail.yaml (seconds)`],
    detail: `Increase "timeout" on the step running "${cmd}", or split the ` +
      'step if the command legitimately needs longer.',
  };
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

const RULES: readonly Rule[] = [
  {
    kind: 'port-in-use',
    patterns: [
      /EADDRINUSE/i,
      /address already in use/i,
      /port\s+\d+\s+is already in use/i,
      /bind\(\) failed[^\n]*EADDRINUSE/i,
      /listen EADDRINUSE/i,
    ],
    hint: (m) => portInUseHint(extractPort(m.input ?? '')),
  },
  {
    kind: 'missing-binary',
    patterns: [
      /command not found/i,
      /is not recognized as an internal or external command/i,
      /spawn\s+\S+\s+ENOENT/i,
      /ENOENT[^\n]*(?:no such file or directory)[^\n]*command/i,
      /The system cannot find the file specified/i,
    ],
    hint: (m) => missingBinaryHint(extractMissingBinary(m.input ?? '')),
  },
  {
    kind: 'version-mismatch',
    patterns: [
      /EBADENGINE/i,
      /Unsupported engine/i,
      /requires\s+(?:node|npm|yarn|pnpm)\s*>=/i,
      /engine\s+"[^"]*"\s+requires/i,
      /wanted\s+v?\d[\d.]*\s+but has/i,
      /version mismatch/i,
      /this version of (?:node|npm) is not supported/i,
    ],
    hint: (m) => versionMismatchHint(extractRequiredVersion(m.input ?? '')),
  },
  {
    kind: 'lockfile-change',
    patterns: [
      /ERR_PNPM_OUTDATED_LOCKFILE/i,
      /lock file? (?:is )?out of date/i,
      /npm ci can only install packages when your package\.json and package-lock\.json are in sync/i,
      /package-lock\.json.*in sync/i,
      /yarn\.lock.*(?:changed|out of date|mismatch)/i,
      /lockfile was changed/i,
      /ERR_PNPM_FROZEN_LOCKFILE_EXCEPTION/i,
      /--frozen-lockfile/i,
    ],
    hint: () => lockfileChangeHint(),
  },
  {
    kind: 'network-offline',
    patterns: [
      /ENOTFOUND/i,
      /ECONNREFUSED[^\n]*(?:registry|npm|yarn|pnpm|http)/i,
      /connect ECONNREFUSED/i,
      /ETIMEDOUT[^\n]*(?:registry|npm|yarn|pnpm|http)/i,
      /network (?:request )?(?:failed|timeout|unreachable)/i,
      /EAI_AGAIN/i,
      /offline mode/i,
      /ERR_NETWORK/i,
    ],
    hint: (m) => networkOfflineHint(extractHost(m.input ?? '')),
  },
];

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

/** Input describing one failed command. */
export interface ClassifyInput {
  /** The command line that failed. */
  readonly command: string;
  /** Process exit code (null when killed/unspawnable). */
  readonly exitCode: number | null;
  /** Last lines of stdout. */
  readonly stdoutTail?: string;
  /** Last lines of stderr. */
  readonly stderrTail?: string;
  /** True when the step timeout killed the process. */
  readonly timedOut?: boolean;
}

/** Result of classifying one failed command. */
export interface ClassifiedFailure {
  /** Machine-readable failure category. */
  readonly kind: FailureKind;
  /** The command that failed. */
  readonly command: string;
  /** Exit code of the failed command (null when killed). */
  readonly exitCode: number | null;
  /** True when the process was killed by the step timeout. */
  readonly timedOut: boolean;
  /** Concrete fix suggestion. */
  readonly hint: FixHint;
  /** The rule pattern that matched (for debugging/tests); null when unknown. */
  readonly matchedPattern: string | null;
}

/**
 * Classify a failed command's output into a {@link FailureKind} and attach a
 * fix hint. Timeout takes precedence over output patterns (a killed process
 * rarely has useful output); otherwise stderr is scanned before stdout.
 */
export function classifyFailure(input: ClassifyInput): ClassifiedFailure {
  const stderr = input.stderrTail ?? '';
  const stdout = input.stdoutTail ?? '';

  if (input.timedOut) {
    return {
      kind: 'timeout',
      command: input.command,
      exitCode: input.exitCode,
      timedOut: true,
      hint: timeoutHint(input.command),
      matchedPattern: null,
    };
  }

  for (const stream of [stderr, stdout]) {
    for (const rule of RULES) {
      for (const pattern of rule.patterns) {
        const match = stream.match(pattern);
        if (match) {
          return {
            kind: rule.kind,
            command: input.command,
            exitCode: input.exitCode,
            timedOut: false,
            hint: rule.hint(match),
            matchedPattern: pattern.source,
          };
        }
      }
    }
  }

  return {
    kind: 'unknown',
    command: input.command,
    exitCode: input.exitCode,
    timedOut: false,
    hint: {
      summary: `Command failed with exit code ${input.exitCode ?? 'null'}.`,
      commands: [],
      detail: 'No known failure pattern matched; inspect the log tail above.',
    },
    matchedPattern: null,
  };
}

/** Classify a replay {@link CommandResult}. */
export function classifyCommandResult(result: CommandResult): ClassifiedFailure {
  return classifyFailure({
    command: result.command,
    exitCode: result.exitCode,
    stdoutTail: result.stdoutTail,
    stderrTail: result.stderrTail,
    timedOut: result.timedOut,
  });
}

/**
 * Classify a failed step: the first failed command (setup or verify phase)
 * is the failure point. Returns null for steps that did not fail.
 */
export function classifyStepResult(step: StepResult): ClassifiedFailure | null {
  if (step.status !== 'failed') return null;
  const failed =
    step.commands.find((c) => c.failed) ??
    step.verifyCommands.find((c) => c.failed);
  if (!failed) return null;
  return classifyCommandResult(failed);
}

/**
 * Classify the fail-fast failure of a whole replay. Returns null when the
 * replay passed.
 */
export function classifyReplayResult(result: ReplayResult): ClassifiedFailure | null {
  if (result.ok) return null;
  const failedStep =
    result.steps.find((s) => s.stepId === result.failedStepId) ??
    result.steps.find((s) => s.status === 'failed');
  return failedStep ? classifyStepResult(failedStep) : null;
}

/** Classify a failed trail-log entry. */
export function classifyTrailEntry(entry: TrailEntry): ClassifiedFailure | null {
  if (!entry.failed) return null;
  return classifyFailure({
    command: entry.command,
    exitCode: entry.exitCode,
    stdoutTail: entry.stdoutTail,
    stderrTail: entry.stderrTail,
  });
}