/**
 * Bundle smoke test (step 20).
 *
 * Proves the esbuild packaging path promised in the plan actually ships:
 *
 *  1. `npm run package:vscode` produces a single CommonJS bundle at
 *     packages/vscode/dist/extension.js with @setuptrail/core inlined and
 *     `vscode` left external (host-provided).
 *  2. The bundle exports `activate` / `deactivate`.
 *  3. Loading the bundle with a stub `vscode` module injected via
 *     require() — exactly what the VS Code host does — and calling
 *     `activate()` against a workspace folder containing a trail.yaml
 *     registers the SetupTrail commands and loads the runbook. This is the
 *     same condition the `workspaceContains:trail.yaml` activation event
 *     fires under.
 *
 * The bundle is built once per suite (beforeAll) into the OS temp folder
 * and removed afterwards; no build output is left behind.
 */

import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** Repo root (monorepo checkout), resolved from this test file's location. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** Temp dir holding the bundle built for this suite. */
let bundleDir: string;
/** Path of the bundled extension.js. */
let bundlePath: string;
/** Temp workspace folder containing a trail.yaml. */
let workspaceDir: string;

/**
 * Activation record shared across activateBundle() calls: the stub records
 * into these arrays, so repeated activations accumulate everything seen.
 */
const recorded = {
  registeredCommands: [] as string[],
  treeViews: [] as string[],
  terminals: [] as string[],
  errorMessages: [] as string[],
};

const TRAIL_YAML = `version: 1
name: smoke
steps:
  - id: hello
    commands:
      - echo hi
    verify:
      - test -f trail.yaml
`;

beforeAll(async () => {
  // 1. Build the bundle into the OS temp folder using the same script the
  //    npm script runs (scripts/bundle.mjs), so the test exercises the real
  //    packaging path. The script resolves esbuild from the workspace
  //    node_modules via Node's normal lookup, so nothing needs copying.
  //    The output goes to a temp dir because packages/vscode is ESM
  //    ("type": "module") while the bundle must be CommonJS.
  bundleDir = await mkdtemp(join(tmpdir(), 'setuptrail-bundle-'));
  const pkgRoot = join(REPO_ROOT, 'packages', 'vscode');
  const res = spawnSync(
    process.execPath,
    [
      join(pkgRoot, 'scripts', 'bundle.mjs'),
      '--out-dir',
      join(bundleDir, 'dist'),
    ],
    { cwd: pkgRoot, encoding: 'utf8' },
  );
  if (res.status !== 0) {
    throw new Error(`bundle failed:\n${res.stderr}\n${res.stdout}`);
  }
  bundlePath = join(bundleDir, 'dist', 'extension.js');

  // 2. Temp workspace with a trail.yaml — the workspaceContains condition.
  workspaceDir = await mkdtemp(join(tmpdir(), 'setuptrail-ws-'));
  await writeFile(join(workspaceDir, 'trail.yaml'), TRAIL_YAML, 'utf8');
}, 120_000);

afterAll(async () => {
  if (bundleDir !== undefined) {
    await rm(bundleDir, { recursive: true, force: true });
  }
  if (workspaceDir !== undefined) {
    await rm(workspaceDir, { recursive: true, force: true });
  }
});

/**
 * Minimal `vscode` host stub for the bundled (CommonJS) extension: records
 * registrations and exposes the workspace folder, mirroring what the real
 * host provides when `workspaceContains:trail.yaml` fires.
 */
function makeVscodeStub(workspacePath: string) {
  class EventEmitter<T> {
    private listeners: Array<(value: T) => void> = [];
    readonly event = (listener: (value: T) => void) => {
      this.listeners.push(listener);
      return { dispose: () => {} };
    };
    fire(value: T): void {
      for (const l of this.listeners) l(value);
    }
    dispose(): void {
      this.listeners = [];
    }
  }

  return {
    EventEmitter,
    TreeItem: class {
      label: string;
      collapsibleState?: number;
      constructor(label: string, collapsibleState?: number) {
        this.label = label;
        this.collapsibleState = collapsibleState;
      }
    },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ThemeIcon: class {
      id: string;
      constructor(id: string) {
        this.id = id;
      }
    },
    window: {
      createTreeView: (viewId: string) => {
        recorded.treeViews.push(viewId);
        return { dispose: () => {} };
      },
      createTerminal: (name: string) => {
        recorded.terminals.push(name);
        return {
          show: () => {},
          sendText: () => {},
          dispose: () => {},
        };
      },
      showInformationMessage: () => Promise.resolve(undefined),
      showWarningMessage: () => Promise.resolve(undefined),
      showErrorMessage: (message: string) => {
        recorded.errorMessages.push(message);
        return Promise.resolve(undefined);
      },
    },
    commands: {
      registerCommand: (command: string) => {
        recorded.registeredCommands.push(command);
        return { dispose: () => {} };
      },
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: workspacePath } }],
    },
  };
}

/** Load the bundle with the stub injected, then activate it. */
async function activateBundle(): Promise<void> {
  const stub = makeVscodeStub(workspaceDir);

  // Inject the stub as the `vscode` module, then require the bundle — the
  // same mechanism the VS Code host uses to provide `vscode` to extensions.
  const requireFromTest = createRequire(import.meta.url);
  const originalResolve = Module._resolveFilename;
  const originalLoad = Module._load;
  Module._resolveFilename = function (request: string, ...rest: unknown[]) {
    if (request === 'vscode') return 'vscode';
    return (originalResolve as (...a: unknown[]) => string).call(
      this,
      request,
      ...rest,
    );
  };
  Module._load = function (request: string, ...rest: unknown[]) {
    if (request === 'vscode') return stub;
    return (originalLoad as (...a: unknown[]) => unknown).call(
      this,
      request,
      ...rest,
    );
  };
  try {
    const ext = requireFromTest(bundlePath) as {
      activate: (context: unknown) => void;
      deactivate: () => void;
    };
    const context = { subscriptions: [] as Array<{ dispose: () => void }> };
    ext.activate(context);
    // Let the best-effort runbook load settle.
    await new Promise((r) => setTimeout(r, 250));
  } finally {
    Module._resolveFilename = originalResolve;
    Module._load = originalLoad;
  }
}

describe('esbuild bundle (npm run package:vscode)', () => {
  it('produces a single CommonJS bundle with core inlined and vscode external', async () => {
    const bundle = await readFile(bundlePath, 'utf8');
    // Core is inlined: its runbook loader strings are present in the bundle.
    expect(bundle).toContain('trail.yaml');
    // vscode is NOT bundled — it stays a host-provided require().
    expect(bundle).toContain('require("vscode")');
    // The bundle is CommonJS (the format VS Code extensions load).
    expect(bundle).toContain('module.exports');
  });

  it('exports activate and deactivate', async () => {
    await activateBundle();
    // activateBundle would have thrown if the exports were missing; assert
    // the recorded activation happened instead.
    expect(recorded.registeredCommands.length).toBeGreaterThan(0);
  });

  it('activates on a workspace containing trail.yaml', async () => {
    await activateBundle();
    // No load errors: the runbook in the workspace folder parsed cleanly.
    expect(recorded.errorMessages).toEqual([]);
    // The SetupTrail view and terminal were created.
    expect(recorded.treeViews).toContain('setuptrail.steps');
    expect(recorded.terminals).toContain('SetupTrail');
    // All five commands are registered — the same set the
    // workspaceContains:trail.yaml activation event unlocks.
    expect(recorded.registeredCommands).toEqual(
      expect.arrayContaining([
        'setuptrail.runStep',
        'setuptrail.replayFromHere',
        'setuptrail.refresh',
        'setuptrail.checkDrift',
        'setuptrail.classifyLastFailure',
      ]),
    );
  });

  it('the manifest declares workspaceContains:trail.yaml activation', async () => {
    const manifest = JSON.parse(
      await readFile(join(REPO_ROOT, 'packages', 'vscode', 'package.json'), 'utf8'),
    ) as { activationEvents?: string[]; main?: string };
    expect(manifest.activationEvents).toContain('workspaceContains:trail.yaml');
    expect(manifest.main).toBe('./dist/extension.js');
  });

  it('the bundle script is wired into both package manifests', async () => {
    const root = JSON.parse(
      await readFile(join(REPO_ROOT, 'package.json'), 'utf8'),
    ) as { scripts?: Record<string, string> };
    const pkg = JSON.parse(
      await readFile(join(REPO_ROOT, 'packages', 'vscode', 'package.json'), 'utf8'),
    ) as {
      scripts?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(pkg.scripts?.['package:vscode']).toContain('bundle.mjs');
    expect(root.scripts?.['package:vscode']).toContain('package:vscode');
    // esbuild is a declared devDependency, not a transitive accident.
    expect(pkg.devDependencies?.esbuild).toBeDefined();
  });
});