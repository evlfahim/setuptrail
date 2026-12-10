import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  ReplayEmitter,
  parseRunbookText,
  type StepResult,
} from '@setuptrail/core';
import {
  buildTreeItems,
  statusIconId,
  stepTooltip,
} from './extension.ts';

/**
 * Core-event unit tests for the VS Code extension shell. The real `vscode`
 * module cannot be imported outside a VS Code host, so we test the pure
 * pieces (tree model, icon mapping, tooltips) and the core event surface
 * the extension subscribes to (ReplayEmitter stepStart/stepOutput/stepResult).
 */

const RUNBOOK_YAML = `
version: 1
name: demo
steps:
  - id: install
    commands:
      - npm ci
    verify:
      - test -d node_modules
    tags: [setup]
  - id: build
    commands:
      - npm run build
    verify:
      - test -f dist/index.js
    tags: [setup, build]
`;

const runbook = parseRunbookText(RUNBOOK_YAML);

function stepResult(
  stepId: string,
  status: StepResult['status'],
  extra: Partial<StepResult> = {},
): StepResult {
  return {
    stepId,
    status,
    commands: [],
    verifyCommands: [],
    plannedCommands: [],
    durationMs: 42,
    ...extra,
  };
}

describe('@setuptrail/vscode extension shell', () => {
  it('extension.ts imports only vscode and @setuptrail/core', () => {
    const source = readFileSync(
      fileURLToPath(new URL('./extension.ts', import.meta.url)),
      'utf8',
    );
    const imports = [...source.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(0);
    for (const imp of imports) {
      expect(['vscode', '@setuptrail/core']).toContain(imp);
    }
  });

  it('exports activate and deactivate', () => {
    const source = readFileSync(
      fileURLToPath(new URL('./extension.ts', import.meta.url)),
      'utf8',
    );
    expect(source).toContain('export function activate');
    expect(source).toContain('export function deactivate');
  });

  it('registers the Run step / Replay from here / drift commands', () => {
    const source = readFileSync(
      fileURLToPath(new URL('./extension.ts', import.meta.url)),
      'utf8',
    );
    expect(source).toContain("registerCommand('setuptrail.runStep'");
    expect(source).toContain("registerCommand('setuptrail.replayFromHere'");
    expect(source).toContain("registerCommand('setuptrail.refresh'");
    expect(source).toContain("registerCommand('setuptrail.checkDrift'");
    expect(source).toContain("registerCommand('setuptrail.classifyLastFailure'");
  });

  it('maps step statuses to icons', () => {
    expect(statusIconId('passed')).toBe('pass');
    expect(statusIconId('failed')).toBe('fail');
    expect(statusIconId('skipped')).toBe('skip');
    expect(statusIconId('dry-run')).toBe('dry');
  });

  it('builds a root item plus one item per step', () => {
    const items = buildTreeItems(runbook, new Map(), new Map());
    expect(items).toHaveLength(3);
    expect(items[0]?.kind).toBe('root');
    expect(items[0]?.label).toBe('demo');
    expect(items[1]?.kind).toBe('step');
    expect(items[1]?.id).toBe('install');
    expect(items[1]?.iconId).toBe('pending');
    expect(items[2]?.id).toBe('build');
  });

  it('decorates steps with pass/fail icons from results', () => {
    const results = new Map([
      ['install', stepResult('install', 'passed')],
      ['build', stepResult('build', 'failed', { error: 'exit 1' })],
    ]);
    const items = buildTreeItems(runbook, results, new Map());
    expect(items[1]?.iconId).toBe('pass');
    expect(items[1]?.description).toBe('passed');
    expect(items[2]?.iconId).toBe('fail');
    expect(items[2]?.description).toBe('failed');
    expect(items[2]?.tooltip).toContain('exit 1');
  });

  it('marks drifted steps with the drift icon', () => {
    const results = new Map([['install', stepResult('install', 'passed')]]);
    const drift = new Map([
      ['install', [{ stepId: 'install', change: { kind: 'lockfile', field: 'lockfile.hash', detail: 'changed', before: 'a', after: 'b' } }]],
    ]);
    const items = buildTreeItems(runbook, results, drift);
    expect(items[1]?.iconId).toBe('drift');
    expect(items[1]?.description).toBe('drifted');
    expect(items[2]?.iconId).toBe('pending');
  });

  it('renders tooltips with status and duration', () => {
    const tip = stepTooltip(stepResult('install', 'skipped', { skipReason: 'fail-fast' }));
    expect(tip).toContain('Step: install');
    expect(tip).toContain('Status: skipped');
    expect(tip).toContain('Skipped: fail-fast');
    expect(tip).toContain('Duration: 42 ms');
  });

  it('core ReplayEmitter delivers stepStart/stepOutput/stepResult events', async () => {
    // The extension subscribes to exactly these events; prove the core
    // emitter contract the shell relies on.
    const emitter = new ReplayEmitter();
    const starts: string[] = [];
    const outputs: string[] = [];
    const results: string[] = [];
    emitter.on('stepStart', (p) => starts.push(p.step.id));
    emitter.on('stepOutput', (p) => outputs.push(`${p.stepId}:${p.stream}`));
    emitter.on('stepResult', (p) => results.push(p.result.stepId));

    emitter.emitStepStart({ step: runbook.steps[0]!, index: 0 });
    emitter.emitStepOutput({ stepId: 'install', stream: 'stdout', chunk: 'hi\n' });
    emitter.emitStepResult({ stepId: 'install', result: stepResult('install', 'passed') });

    expect(starts).toEqual(['install']);
    expect(outputs).toEqual(['install:stdout']);
    expect(results).toEqual(['install']);
  });
});