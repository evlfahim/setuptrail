/**
 * Report renderer (step 10).
 *
 * Turns a {@link ReplayResult} (plus optional runbook and drift report) into
 * two representations of the same data:
 *
 *  - a human-readable **markdown** report (summary, failing step with
 *    command / exit code / log tail / fix hint, per-step table, drift
 *    findings)
 *  - a machine-readable **JSON** report (stable schema, versioned with `v`)
 *
 * Pure library code: no filesystem access, no `vscode` imports. The CLI and
 * the VS Code extension decide where the rendered strings go.
 */

import type { DriftReport } from './drift.js';
import type {
  CommandResult,
  ReplayResult,
  SkipReason,
  StepResult,
  StepStatus,
} from './replay.js';
import type { Runbook } from './schema.js';
import {
  classifyStepResult,
  type ClassifiedFailure,
  type FailureKind,
  type FixHint,
} from './classify.js';

// ---------------------------------------------------------------------------
// Report model
// ---------------------------------------------------------------------------

/** Per-step summary line in the report. */
export interface ReportStepSummary {
  readonly stepId: string;
  readonly status: StepStatus;
  /** Present when status is 'skipped'. */
  readonly skipReason?: SkipReason;
  /** Step description from the runbook, when available. */
  readonly description?: string;
  /** Tags from the runbook, when available. */
  readonly tags?: readonly string[];
  /** Number of setup commands that ran. */
  readonly commandCount: number;
  /** Number of verification commands that ran. */
  readonly verifyCount: number;
  /** Wall-clock duration of the step in milliseconds. */
  readonly durationMs: number;
}

/** The failure point of a replay, fully annotated. */
export interface ReportFailure {
  readonly stepId: string;
  readonly command: string;
  readonly phase: 'command' | 'verify';
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly stdoutTail: string;
  readonly stderrTail: string;
  readonly kind: FailureKind;
  readonly hint: FixHint;
}

/** Drift findings attributed to steps, in report form. */
export interface ReportDrift {
  readonly drifted: boolean;
  readonly findings: readonly {
    readonly stepId: string;
    readonly kind: string;
    readonly field: string;
    readonly detail: string;
  }[];
  readonly baselineCapturedAt: string;
  readonly currentCapturedAt: string;
}

/** The complete machine-readable report. */
export interface TrailReport {
  /** Schema version of this report shape. */
  readonly v: 1;
  /** True when every selected step passed. */
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  /** Id of the first failed step (fail-fast point), or null. */
  readonly failedStepId: string | null;
  /** One summary per runbook step, in runbook order. */
  readonly steps: readonly ReportStepSummary[];
  /** The failing step's command + classification + hint, or null. */
  readonly failure: ReportFailure | null;
  /** Drift findings, or null when drift detection was not run. */
  readonly drift: ReportDrift | null;
}

/** Options accepted by {@link buildReport}. */
export interface BuildReportOptions {
  /** The replay result to render. */
  readonly result: ReplayResult;
  /** Optional runbook: used to enrich step summaries with tags/descriptions. */
  readonly runbook?: Runbook;
  /** Optional drift report: rendered as a dedicated section. */
  readonly drift?: DriftReport | null;
}

// ---------------------------------------------------------------------------
// Building
// ---------------------------------------------------------------------------

/** Escape a string for use inside a markdown table cell. */
function escapeTableCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

/** Build the failure section from the fail-fast step of a replay. */
function buildFailure(result: ReplayResult): ReportFailure | null {
  const failedStep: StepResult | undefined =
    result.steps.find((s) => s.stepId === result.failedStepId) ??
    result.steps.find((s) => s.status === 'failed');
  if (!failedStep) return null;

  const failedCommand: CommandResult | undefined =
    failedStep.commands.find((c) => c.failed) ??
    failedStep.verifyCommands.find((c) => c.failed);
  if (!failedCommand) return null;

  const classified: ClassifiedFailure | null = classifyStepResult(failedStep);

  return {
    stepId: failedStep.stepId,
    command: failedCommand.command,
    phase: failedCommand.phase,
    exitCode: failedCommand.exitCode,
    timedOut: failedCommand.timedOut,
    durationMs: failedCommand.durationMs,
    stdoutTail: failedCommand.stdoutTail,
    stderrTail: failedCommand.stderrTail,
    kind: classified?.kind ?? 'unknown',
    hint: classified?.hint ?? {
      summary: `Command failed with exit code ${failedCommand.exitCode ?? 'null'}.`,
      commands: [],
    },
  };
}

/** Convert one step result into its report summary. */
function summarizeStep(step: StepResult, runbook?: Runbook): ReportStepSummary {
  const spec = runbook?.steps.find((s) => s.id === step.stepId);
  return {
    stepId: step.stepId,
    status: step.status,
    ...(step.skipReason !== undefined ? { skipReason: step.skipReason } : {}),
    ...(spec?.description !== undefined ? { description: spec.description } : {}),
    ...(spec !== undefined ? { tags: spec.tags } : {}),
    commandCount: step.commands.length,
    verifyCount: step.verifyCommands.length,
    durationMs: step.durationMs,
  };
}

/** Convert a drift report into its report form. */
function summarizeDrift(drift: DriftReport): ReportDrift {
  return {
    drifted: drift.drifted,
    findings: drift.findings.map((f) => ({
      stepId: f.stepId,
      kind: f.change.kind,
      field: f.change.field,
      detail: f.change.detail,
    })),
    baselineCapturedAt: drift.baselineCapturedAt,
    currentCapturedAt: drift.currentCapturedAt,
  };
}

/**
 * Build the structured {@link TrailReport} from a replay result (plus
 * optional runbook and drift report).
 */
export function buildReport(options: BuildReportOptions): TrailReport {
  const { result, runbook, drift } = options;
  return {
    v: 1,
    ok: result.ok,
    dryRun: result.dryRun,
    startedAt: result.startedAt,
    finishedAt: result.finishedAt,
    durationMs: result.durationMs,
    failedStepId: result.failedStepId ?? null,
    steps: result.steps.map((s) => summarizeStep(s, runbook)),
    failure: buildFailure(result),
    drift: drift !== undefined && drift !== null ? summarizeDrift(drift) : null,
  };
}

// ---------------------------------------------------------------------------
// Markdown rendering
// ---------------------------------------------------------------------------

const STATUS_ICON: Record<StepStatus, string> = {
  passed: '✅',
  failed: '❌',
  skipped: '⏭️',
  'dry-run': '🧪',
};

/** Format milliseconds as a short human duration ("1.2s", "340ms"). */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Render a fenced code block containing the given log text. */
function fencedLog(text: string): string {
  const body = text.trimEnd();
  if (body === '') return '_(no output)_';
  return '```text\n' + body + '\n```';
}

/**
 * Render the report as human-readable markdown: verdict banner, failing
 * step (command, exit code, kind, fix hint, log tails), per-step table and
 * an optional drift section.
 */
export function renderMarkdown(report: TrailReport): string {
  const lines: string[] = [];

  // --- Verdict banner ------------------------------------------------------
  lines.push('# SetupTrail report');
  lines.push('');
  if (report.dryRun) {
    lines.push('> 🧪 **Dry run** — no commands were executed.');
  } else if (report.ok) {
    lines.push('> ✅ **All steps passed.**');
  } else {
    lines.push(
      `> ❌ **Replay failed** at step \`${report.failedStepId ?? 'unknown'}\`.`,
    );
  }
  lines.push('');

  // --- Summary -------------------------------------------------------------
  lines.push('## Summary');
  lines.push('');
  lines.push(`- **Started:** ${report.startedAt}`);
  lines.push(`- **Finished:** ${report.finishedAt}`);
  lines.push(`- **Duration:** ${formatDuration(report.durationMs)}`);
  const passed = report.steps.filter((s) => s.status === 'passed').length;
  const failed = report.steps.filter((s) => s.status === 'failed').length;
  const skipped = report.steps.filter((s) => s.status === 'skipped').length;
  const dryRun = report.steps.filter((s) => s.status === 'dry-run').length;
  lines.push(
    `- **Steps:** ${report.steps.length} total — ${passed} passed, ${failed} failed, ${skipped} skipped, ${dryRun} dry-run`,
  );
  lines.push('');

  // --- Failure -------------------------------------------------------------
  if (report.failure !== null) {
    const f = report.failure;
    lines.push('## Failure');
    lines.push('');
    lines.push(`- **Step:** \`${f.stepId}\``);
    lines.push(`- **Command:** \`${f.command}\``);
    lines.push(
      `- **Phase:** ${f.phase === 'verify' ? 'verification hook' : 'setup command'}`,
    );
    lines.push(
      `- **Exit code:** ${f.exitCode === null ? 'null (killed)' : String(f.exitCode)}`,
    );
    lines.push(`- **Timed out:** ${f.timedOut ? 'yes' : 'no'}`);
    lines.push(`- **Duration:** ${formatDuration(f.durationMs)}`);
    lines.push(`- **Failure kind:** \`${f.kind}\``);
    lines.push('');
    lines.push('### Fix hint');
    lines.push('');
    lines.push(`> ${f.hint.summary}`);
    if (f.hint.commands.length > 0) {
      lines.push('');
      for (const cmd of f.hint.commands) {
        lines.push(`- \`${cmd}\``);
      }
    }
    if (f.hint.detail !== undefined && f.hint.detail !== '') {
      lines.push('');
      lines.push(f.hint.detail);
    }
    lines.push('');
    lines.push('### stderr tail');
    lines.push('');
    lines.push(fencedLog(f.stderrTail));
    lines.push('');
    lines.push('### stdout tail');
    lines.push('');
    lines.push(fencedLog(f.stdoutTail));
    lines.push('');
  }

  // --- Steps table ---------------------------------------------------------
  lines.push('## Steps');
  lines.push('');
  lines.push('| Step | Status | Commands | Verify | Duration |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const s of report.steps) {
    const note =
      s.status === 'skipped' && s.skipReason !== undefined
        ? ` (${s.skipReason})`
        : '';
    lines.push(
      `| \`${escapeTableCell(s.stepId)}\` | ${STATUS_ICON[s.status]} ${s.status}${note} | ${s.commandCount} | ${s.verifyCount} | ${formatDuration(s.durationMs)} |`,
    );
  }
  lines.push('');

  // --- Drift ---------------------------------------------------------------
  if (report.drift !== null) {
    lines.push('## Drift');
    lines.push('');
    if (!report.drift.drifted) {
      lines.push('No drift: the current environment matches the baseline.');
    } else {
      lines.push(
        `Environment drifted since the baseline (${report.drift.baselineCapturedAt} → ${report.drift.currentCapturedAt}):`,
      );
      lines.push('');
      lines.push('| Step | Field | Change |');
      lines.push('| --- | --- | --- |');
      for (const finding of report.drift.findings) {
        lines.push(
          `| \`${escapeTableCell(finding.stepId)}\` | \`${escapeTableCell(finding.field)}\` | ${escapeTableCell(finding.detail)} |`,
        );
      }
    }
    lines.push('');
  }

  return lines.join('\n').replace(/\n+$/, '') + '\n';
}

// ---------------------------------------------------------------------------
// JSON rendering
// ---------------------------------------------------------------------------

/**
 * Render the report as machine-readable JSON (pretty-printed, stable key
 * order from {@link TrailReport}). Suitable for CI gates and pre-push hooks.
 */
export function renderJson(report: TrailReport): string {
  return JSON.stringify(report, null, 2) + '\n';
}

// ---------------------------------------------------------------------------
// Convenience
// ---------------------------------------------------------------------------

/** Both rendered representations of a report, produced in one call. */
export interface RenderedReport {
  readonly report: TrailReport;
  readonly markdown: string;
  readonly json: string;
}

/** Build + render a report in both formats. */
export function renderReport(options: BuildReportOptions): RenderedReport {
  const report = buildReport(options);
  return {
    report,
    markdown: renderMarkdown(report),
    json: renderJson(report),
  };
}