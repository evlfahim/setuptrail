/**
 * @setuptrail/vscode — the only package allowed to import `vscode`.
 *
 * Renders a TreeView of trail.yaml steps with pass/fail/drift icons,
 * offers "Run step" / "Replay from here" commands, and pipes step output
 * into a VS Code terminal. All business logic comes from @setuptrail/core
 * (loadRunbook, replay, fingerprint, detectDrift); this file only wires
 * those APIs to the VS Code UI surface.
 */
import * as vscode from 'vscode';
import {
  ReplayEmitter,
  RunbookLoadError,
  classifyStepResult,
  detectDrift,
  fingerprint,
  loadRunbook,
  readBaseline,
  replay,
  type DriftFinding,
  type ReplayResult,
  type Runbook,
  type Step,
  type StepResult,
} from '@setuptrail/core';

// ---------------------------------------------------------------------------
// Tree item model
// ---------------------------------------------------------------------------

/** Tree item kinds: one root per runbook, one child per step. */
export type TrailItemKind = 'root' | 'step';

/** A single tree row: the runbook root or one step. */
export interface TrailItem {
  readonly kind: TrailItemKind;
  /** Step id (steps only); the root uses the runbook name. */
  readonly id: string;
  readonly label: string;
  readonly description: string;
  /** Status icon id (see statusIconId); '' when unknown. */
  readonly iconId: string;
  /** Tooltip shown on hover. */
  readonly tooltip: string;
  /** The step this item represents (steps only). */
  readonly step?: Step;
}

/** Map a step result status to a ThemeIcon id. */
export function statusIconId(status: StepResult['status']): string {
  switch (status) {
    case 'passed':
      return 'pass';
    case 'failed':
      return 'fail';
    case 'dry-run':
      return 'dry';
    case 'skipped':
      return 'skip';
  }
}

/** Build the tooltip for one step result. */
export function stepTooltip(result: StepResult): string {
  const lines = [`Step: ${result.stepId}`, `Status: ${result.status}`];
  if (result.skipReason !== undefined) lines.push(`Skipped: ${result.skipReason}`);
  if (result.error !== undefined) lines.push(`Error: ${result.error}`);
  lines.push(`Duration: ${result.durationMs} ms`);
  return lines.join('\n');
}

/**
 * Build the full tree model: a root item plus one item per step, decorated
 * with the latest known result and any drift findings.
 */
export function buildTreeItems(
  runbook: Runbook,
  results: ReadonlyMap<string, StepResult>,
  drift: ReadonlyMap<string, readonly DriftFinding[]>,
): TrailItem[] {
  const items: TrailItem[] = [
    {
      kind: 'root',
      id: runbook.name ?? 'trail',
      label: runbook.name ?? 'trail.yaml',
      description: `${runbook.steps.length} step(s)`,
      iconId: 'root',
      tooltip: 'SetupTrail runbook — click a step to run it',
    },
  ];
  for (const step of runbook.steps) {
    const result = results.get(step.id);
    const findings = drift.get(step.id) ?? [];
    const iconId =
      findings.length > 0
        ? 'drift'
        : result !== undefined
          ? statusIconId(result.status)
          : 'pending';
    const description =
      findings.length > 0
        ? 'drifted'
        : result !== undefined
          ? result.status
          : 'not run';
    const tooltip =
      result !== undefined
        ? stepTooltip(result)
        : findings.length > 0
          ? `Step: ${step.id}\nDrifted: ${findings.length} finding(s)`
          : `Step: ${step.id}`;
    items.push({
      kind: 'step',
      id: step.id,
      label: step.id,
      description,
      iconId,
      tooltip,
      step,
    });
  }
  return items;
}

// ---------------------------------------------------------------------------
// Tree data provider
// ---------------------------------------------------------------------------

/** TreeView data provider backed by the loaded runbook + latest results. */
export class TrailTreeProvider
  implements vscode.TreeDataProvider<TrailItem>
{
  private readonly _onDidChangeTreeData =
    new vscode.EventEmitter<TrailItem | undefined | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private runbook: Runbook | null = null;
  private readonly results = new Map<string, StepResult>();
  private readonly drift = new Map<string, readonly DriftFinding[]>();

  /** Load (or reload) the runbook and clear all step results. */
  setRunbook(runbook: Runbook): void {
    this.runbook = runbook;
    this.results.clear();
    this.drift.clear();
    this.refresh();
  }

  /** Record one step result and refresh the tree. */
  setStepResult(result: StepResult): void {
    this.results.set(result.stepId, result);
    this.refresh();
  }

  /** The latest recorded result for a step (undefined when never run). */
  getLastResult(stepId: string): StepResult | undefined {
    return this.results.get(stepId);
  }

  /** Replace the drift findings map and refresh the tree. */
  setDrift(findings: ReadonlyMap<string, readonly DriftFinding[]>): void {
    this.drift.clear();
    for (const [stepId, list] of findings) this.drift.set(stepId, list);
    this.refresh();
  }

  /** The currently loaded runbook (null when none loaded yet). */
  getRunbook(): Runbook | null {
    return this.runbook;
  }

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element: TrailItem): vscode.TreeItem {
    const item = new vscode.TreeItem(
      element.label,
      element.kind === 'root'
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.None,
    );
    item.id = element.id;
    item.description = element.description;
    item.tooltip = element.tooltip;
    item.iconPath = new vscode.ThemeIcon(element.iconId);
    item.contextValue = element.kind;
    return item;
  }

  getChildren(element?: TrailItem): TrailItem[] {
    if (this.runbook === null) return [];
    const items = buildTreeItems(this.runbook, this.results, this.drift);
    if (element === undefined) return items;
    // Steps are leaves; the root's children are the step items.
    return element.kind === 'root' ? items.slice(1) : [];
  }
}

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------

/** Locate the first workspace folder (the repo root). */
function workspaceRoot(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

/** Load the runbook for the workspace; show an error and return null on failure. */
async function loadWorkspaceRunbook(): Promise<Runbook | null> {
  const root = workspaceRoot();
  if (root === undefined) {
    void vscode.window.showErrorMessage('SetupTrail: no workspace folder open');
    return null;
  }
  try {
    return await loadRunbook(root);
  } catch (err) {
    const detail =
      err instanceof RunbookLoadError ? `${err.code}: ${err.message}` : `${err}`;
    void vscode.window.showErrorMessage(`SetupTrail: failed to load trail.yaml — ${detail}`);
    return null;
  }
}

/**
 * Activate the extension: register the TreeView, the commands, and the
 * core-event wiring (stepStart/stepOutput/stepResult → tree + terminal).
 */
export function activate(context: vscode.ExtensionContext): void {
  const provider = new TrailTreeProvider();

  const treeView = vscode.window.createTreeView('setuptrail.steps', {
    treeDataProvider: provider,
  });
  context.subscriptions.push(treeView);

  // One shared terminal for step output piping.
  const terminal = vscode.window.createTerminal('SetupTrail');

  /** Replay one step (or from a step onward) and pipe output to the terminal. */
  const runReplay = async (fromStepId?: string): Promise<void> => {
    const root = workspaceRoot();
    if (root === undefined) return;
    const runbook = provider.getRunbook() ?? (await loadWorkspaceRunbook());
    if (runbook === null) return;
    provider.setRunbook(runbook);

    terminal.show(true);
    terminal.sendText(
      `# SetupTrail: replaying${fromStepId !== undefined ? ` from "${fromStepId}"` : ''}`,
      true,
    );

    const emitter = new ReplayEmitter();
    emitter.on('stepOutput', (p) => {
      // Pipe live step output into the terminal as it streams.
      terminal.sendText(p.chunk.replace(/\n$/, ''), false);
    });
    emitter.on('stepResult', (p) => {
      provider.setStepResult(p.result);
    });

    try {
      const result: ReplayResult = await replay({
        repoDir: root,
        runbook,
        ...(fromStepId !== undefined ? { from: fromStepId } : {}),
        emitter,
      });
      if (result.ok) {
        void vscode.window.showInformationMessage(
          `SetupTrail: replay ${result.dryRun ? 'plan' : 'complete'} — all steps green`,
        );
      } else {
        void vscode.window.showErrorMessage(
          `SetupTrail: replay failed at step "${result.failedStepId}"`,
        );
      }
    } catch (err) {
      void vscode.window.showErrorMessage(
        `SetupTrail: replay error — ${err instanceof Error ? err.message : `${err}`}`,
      );
    }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('setuptrail.runStep', async (item?: TrailItem) => {
      const stepId = item?.kind === 'step' ? item.id : undefined;
      if (stepId === undefined) {
        void vscode.window.showInformationMessage(
          'SetupTrail: select a step in the tree first',
        );
        return;
      }
      await runReplay(stepId);
    }),

    vscode.commands.registerCommand('setuptrail.replayFromHere', async (item?: TrailItem) => {
      const stepId = item?.kind === 'step' ? item.id : undefined;
      if (stepId === undefined) {
        void vscode.window.showInformationMessage(
          'SetupTrail: select a step in the tree first',
        );
        return;
      }
      await runReplay(stepId);
    }),

    vscode.commands.registerCommand('setuptrail.refresh', async () => {
      const runbook = await loadWorkspaceRunbook();
      if (runbook !== null) provider.setRunbook(runbook);
    }),

    vscode.commands.registerCommand('setuptrail.checkDrift', async () => {
      const root = workspaceRoot();
      const runbook = provider.getRunbook();
      if (root === undefined || runbook === null) return;
      try {
        const baseline = await readBaseline(root);
        if (baseline === null) {
          void vscode.window.showWarningMessage(
            'SetupTrail: no drift baseline recorded yet (run `trail fingerprint` first)',
          );
          return;
        }
        const current = await fingerprint({ repoDir: root });
        const report = detectDrift({ runbook, baseline, current });
        const byStep = new Map<string, DriftFinding[]>();
        for (const finding of report.findings) {
          const list = byStep.get(finding.stepId) ?? [];
          list.push(finding);
          byStep.set(finding.stepId, list);
        }
        provider.setDrift(byStep);
        if (report.drifted) {
          void vscode.window.showWarningMessage(
            `SetupTrail: drift detected — ${report.findings.length} finding(s) across ${byStep.size} step(s)`,
          );
        } else {
          void vscode.window.showInformationMessage('SetupTrail: no drift detected');
        }
      } catch (err) {
        void vscode.window.showErrorMessage(
          `SetupTrail: drift check failed — ${err instanceof Error ? err.message : `${err}`}`,
        );
      }
    }),
  );

  // Load the runbook on activation (best effort; refresh command retries).
  void loadWorkspaceRunbook().then((runbook) => {
    if (runbook !== null) provider.setRunbook(runbook);
  });

  // Expose the failure classifier: show fix hints for the most recent
  // failed step result (if any).
  context.subscriptions.push(
    vscode.commands.registerCommand('setuptrail.classifyLastFailure', () => {
      const runbook = provider.getRunbook();
      if (runbook === null) return;
      const lastFailed = [...runbook.steps]
        .reverse()
        .find((step) => provider.getLastResult(step.id)?.status === 'failed');
      if (lastFailed === undefined) {
        void vscode.window.showInformationMessage(
          'SetupTrail: no failed step to classify',
        );
        return;
      }
      const result = provider.getLastResult(lastFailed.id);
      if (result === undefined) return;
      const classified = classifyStepResult(result);
      const hint = classified?.hint.summary ?? 'no hint available';
      void vscode.window.showWarningMessage(
        `SetupTrail: step "${lastFailed.id}" failed — ${hint}`,
      );
    }),
  );
}

export function deactivate(): void {
  // no-op: subscriptions are disposed by VS Code
}