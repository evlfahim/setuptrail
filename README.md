# SetupTrail

A local-first, executable setup runbook: it captures every command it took to get a repo building, orders them into a replayable script, and re-verifies on a schedule — telling you the exact step and command that drifted, instead of "it doesn't build, ask Dave".

Zero network calls, zero paid services, zero daemons: everything is files in your repo (`trail.yaml` + `.setuptrail/`).

## Quick start

```bash
npm install          # install all workspaces (Node 20+)
npm run build        # compile core, cli and vscode with tsc

# 1. record the commands that got the repo building:
packages/cli/dist/trail-record --step install -- npm ci
packages/cli/dist/trail-record --step build -- npm run build

# 2. snapshot the environment as the drift baseline:
node -e "import('@setuptrail/core').then(c => c.fingerprint({ repoDir: process.cwd() }))"
node -e "import('@setuptrail/core').then(c => c.recordBaseline(process.cwd()))"

# 3. replay the runbook:
node packages/cli/dist/index.js replay

# 4. verify (replay + drift diff) and schedule it:
node packages/cli/dist/index.js verify
node packages/cli/dist/index.js verify --schedule cron
```

## The runbook: trail.yaml

The runbook lives at the repo root as `trail.yaml`. It is an ordered list of steps; each step has commands, optional verification hooks, required binaries/ports, a timeout, tags, and optional input files for incremental caching:

```yaml
version: 1            # optional, defaults to 1
name: my-project      # optional
steps:                # ordered, at least one, unique ids (enforced by the loader)
  - id: install       # required; [a-zA-Z0-9][a-zA-Z0-9._-]*
    description: Install dependencies   # optional
    commands:         # required, non-empty shell command lines
      - npm ci
    verify:           # optional; step is green only if these exit 0
      - npm ls --depth=0
    requires:         # optional
      binaries: [node]
      ports: [3000]
    timeout: 300      # optional, seconds
    tags: [setup]     # optional
    inputs:           # optional; files whose content hashes feed the cache key
      - package.json
      - package-lock.json
```

SetupTrail is self-hosting: this repo's own `trail.yaml` (install → build → test → lint) is replayed end-to-end inside a clean clone by the e2e test suite.

Validate a runbook programmatically with `parseRunbook(data)` / `safeParseRunbook(data)`, or load one from disk with `loadRunbook(repoDir)` (throws `RunbookLoadError` with codes `NOT_FOUND`, `YAML_PARSE_ERROR`, `SCHEMA_ERROR`, `DUPLICATE_STEP_ID`).

## Recording a trail (capture mode)

Capture mode records every command you run while setting a repo up. The `trail-record` shell wrapper (built to `packages/cli/dist/trail-record`) runs your command transparently — its stdout/stderr and exit code pass through untouched — and appends one JSONL entry to `<repo>/.setuptrail/trail.jsonl` with the command, cwd, exit code, duration, timestamps, and the last N lines of each output stream.

```bash
npm run build   # produces packages/cli/dist/trail-record (executable)

# record commands while setting the repo up:
packages/cli/dist/trail-record --step install --tag setup -- npm ci
packages/cli/dist/trail-record --step build -- npm run build

# or point it at a repo without cd-ing:
SETUPTRAIL_REPO=/path/to/repo packages/cli/dist/trail-record -- npm ci
```

Options: `--repo <dir>` (default `$SETUPTRAIL_REPO` or cwd), `--step <id>`, `--tag <tag>` (repeatable), `--tail <n>` (output lines kept, default 50), `--max-chars <n>` (default 20000), `--quiet`. The wrapper always exits with the recorded command's own exit code.

Each JSONL line looks like:

```json
{"v":1,"startedAt":"...","finishedAt":"...","command":"npm ci","cwd":"/repo","exitCode":0,"durationMs":4210,"stdoutTail":"added 512 packages","stderrTail":"","failed":false,"stepId":"install","tags":["setup"]}
```

The core library exposes the same store for programmatic use:

```ts
import { appendTrailEntry, readTrailEntries, clearTrailLog } from '@setuptrail/core';

await appendTrailEntry({ repoDir: '/repo', entry }); // appends one line
const entries = await readTrailEntries('/repo');     // [] when no log yet
```

Malformed lines raise `TrailLogError` (`code: 'PARSE_ERROR'`) with the 1-based `lineNumber` so corruption is easy to locate.

## Importing a recorded trail (import / synthesize)

A recorded log is a flat stream; `trail import` (alias `trail synthesize`) turns it into an ordered, replayable `trail.yaml`:

```bash
trail import --repo /path/to/repo            # writes /path/to/repo/trail.yaml
trail import --stdout                        # print the YAML instead
trail import --out runbook.yaml --name "Recorded trail" --verify-all
```

The synthesis rules (implemented in `packages/core/src/synthesize.ts`):

- **Grouping** — entries with a recorded `--step` id join that step; untagged entries are grouped by the first word of their command (`git clone …` → step `git`). Step order follows first appearance in the log.
- **Dedupe** — repeated commands within a step are collapsed, keeping first-occurrence order; the CLI reports how many were dropped.
- **Verify inference** — a command that exited 0 becomes a `verify` hook when it looks like a check (`test`, `lint`, `build`, `check`, `verify`, `typecheck`, …) or when `--verify-all` is set; entries recorded with `phase: "verify"` always verify. Failed commands are skipped rather than replayed.
- **Round-trip** — the emitted YAML is validated against the runbook schema and re-parses through `parseRunbookText`.

The same API is available programmatically:

```ts
import { readTrailEntries, synthesizeRunbook, renderRunbookYaml } from '@setuptrail/core';

const entries = await readTrailEntries('/repo');
const { runbook, duplicatesDropped, skippedFailedEntries } = synthesizeRunbook(entries, { name: 'Recorded trail' });
const yaml = renderRunbookYaml(runbook); // valid trail.yaml text
```

## Replaying the runbook

The replay engine (`packages/core/src/replay.ts`) runs steps in order, fail-fast, with per-step timeouts. A step is only green if its own `verify` commands also exit 0 — no silently broken steps.

```ts
import { replay, replayRepo, ReplayEmitter } from '@setuptrail/core';

const result = await replayRepo({ repoDir: '/repo' });          // loads trail.yaml for you
// or with full control:
const runbook = await loadRunbook('/repo');
const emitter = new ReplayEmitter();
emitter.on('stepStart',  (p) => console.log(`▶ ${p.step.id}`));
emitter.on('stepOutput', (p) => process.stdout.write(p.chunk));
emitter.on('stepResult', (p) => console.log(`${p.stepId}: ${p.result.status}`));
const r = await replay({ repoDir: '/repo', runbook, emitter, cache: true });
```

Options on `replay()`:

| Option | Effect |
| --- | --- |
| `from: '<stepId>'` | start at this step (inclusive); earlier steps are filtered out |
| `only: ['setup']` | only run steps carrying at least one of these tags |
| `dryRun: true` | plan without executing: no processes, no trail entries |
| `cache: true` | skip steps whose command hash + input files are unchanged since they last passed |
| `force: true` | bypass the cache and re-run everything (passing steps refresh their records) |
| `record: false` | do not append executed commands to the trail log |
| `emitter` | `ReplayEmitter` receiving `stepStart` / `stepOutput` / `stepResult` events |

Skipped steps carry a `skipReason`: `'filtered'` (not selected), `'fail-fast'` (an earlier step failed), or `'cached'` (incremental cache hit). The cache lives in `.setuptrail/cache.json`; failed steps are never cached.

The CLI exposes the same surface:

```bash
node packages/cli/dist/index.js replay                 # full replay
node packages/cli/dist/index.js replay --from build    # start at the build step
node packages/cli/dist/index.js replay --only setup    # only steps tagged "setup"
node packages/cli/dist/index.js replay --dry-run       # print the plan, run nothing
node packages/cli/dist/index.js replay --cache         # skip unchanged steps
node packages/cli/dist/index.js replay --cache --force # re-run everything
```

## Scheduling verification

`trail verify` runs one verification pass: it replays the runbook, diffs a fresh environment fingerprint against the recorded baseline (`.setuptrail/env.baseline.json`), and renders the report. Exit code is 0 only when every step passed *and* no drift was found — so it works as a pre-push hook or CI gate.

```bash
node packages/cli/dist/index.js verify            # human markdown report
node packages/cli/dist/index.js verify --json     # machine-readable JSON report
node packages/cli/dist/index.js verify --repo /path/to/repo
```

To re-verify on a schedule, emit a scheduling artifact:

```bash
# cron: prints a crontab line, e.g.
#   0 9 * * * cd /repo && trail verify --json >> /repo/.setuptrail/verify.log 2>&1
node packages/cli/dist/index.js verify --schedule cron
# install it with `crontab -e`

# launchd: prints a StartInterval plist (every 24h)
node packages/cli/dist/index.js verify --schedule launchd
# save as ~/Library/LaunchAgents/com.setuptrail.verify.plist and `launchctl load` it
```

For interactive use, `trail watch` re-runs verification whenever a lockfile or config file changes (`trail.yaml`, `package-lock.json`, `.nvmrc`, `.env`, …) — a polling watcher, no daemon:

```bash
node packages/cli/dist/index.js watch --repo /path/to/repo --poll 1000
```

Programmatic equivalents: `verifyRepo({ repoDir, runbook })` returns `{ ok, result, drift, rendered }`, `scheduleEntry({ scheduler, trailPath, repoDir })` returns the cron/launchd text, and `watchRepo({ repoDir, runbook, pollMs })` returns a handle whose emitter fires `change` and `verify` events (`handle.stop()` to end it).

## Reading the drift report

Drift detection (`packages/core/src/drift.ts`) diffs the *current* environment fingerprint against the *recorded baseline* and names the exact step id plus the changed field. The fingerprint (`fingerprint()` → `.setuptrail/env.json`) records node/package-manager versions, lockfile name + sha256, git SHA + dirty flag, OS/arch, required binaries with versions, and listening TCP ports; `recordBaseline()` copies it to `.setuptrail/env.baseline.json`.

```ts
import { fingerprint, recordBaseline, readBaseline, detectDrift } from '@setuptrail/core';

await fingerprint({ repoDir: '/repo', binaries: ['node', 'git'] }); // snapshot env.json
await recordBaseline('/repo');                                      // freeze as baseline

const baseline = await readBaseline('/repo');
const current = await fingerprint({ repoDir: '/repo' });
const report = detectDrift({ runbook, baseline, current });
// report.drifted: boolean
// report.findings: [{ stepId: 'install', change: { kind: 'lockfile', field: 'lockfile.sha256', ... } }]
```

Each finding maps a fingerprint field to the runbook steps it affects:

- `node.version` / `packageManager.*` → every step requiring that binary (or all steps when none declares it)
- `lockfile.*` → every step whose commands touch the lockfile (`npm/pnpm/yarn install`, …)
- `binaries[i]` → every step whose `requires.binaries` lists it
- `listeningPorts` → every step whose `requires.ports` includes the port that appeared or disappeared
- `git.*` / `os.*` → repo-wide changes attributed to every step

The rendered report (`renderReport({ result, runbook, drift })`) gives you both formats from one call: a markdown report (verdict banner, failing step with command / exit code / log tail / fix hint, per-step table, drift section) and a stable, versioned JSON shape (`v: 1`) for CI gates. `trail verify` prints markdown by default and JSON with `--json`.

## Failure classification and fix hints

When a step fails, the classifier (`packages/core/src/classify.ts`) inspects the recorded output and attaches a fix hint:

| Kind | Typical trigger | Hint |
| --- | --- | --- |
| `port-in-use` | `EADDRINUSE` in stderr | free the port / change it |
| `missing-binary` | `ENOENT ... command not found` | install the binary |
| `version-mismatch` | required version not satisfied | pin with nvm/volta |
| `lockfile-change` | lockfile drifted from expectations | re-run install step |
| `network-offline` | offline / DNS failures | check connectivity or use a mirror |
| `timeout` | step timeout killed the process | raise `timeout` or split the step |
| `unknown` | nothing matched | raw error summary |

Use `classifyStepResult(result)`, `classifyReplayResult(result)`, or `classifyTrailEntry(entry)` to get a `ClassifiedFailure` with `kind` and `hint` (summary + suggested commands). The VS Code command `setuptrail.classifyLastFailure` surfaces the same hint for the most recent failed step.

## Wrapping the core: VS Code plugin and other UIs

All business logic lives in `packages/core` (`@setuptrail/core`) as a pure library with zero `vscode` imports. It exposes `loadRunbook()`, `replay()` / `replayRepo()`, `fingerprint()`, `detectDrift()`, `verifyRepo()`, `scheduleEntry()`, `watchRepo()`, `renderReport()` and the `ReplayEmitter` event bus (`stepStart` / `stepOutput` / `stepResult`). Any UI is a thin subscriber:

- **packages/cli** — a thin commander wrapper over that API (`trail replay`, `trail verify`, `trail watch`).
- **packages/vscode** — the only package that imports `vscode`. It subscribes to the core events, renders a TreeView of steps with pass/fail/drift icons (`TrailTreeProvider`), registers `setuptrail.runStep`, `setuptrail.replayFromHere`, `setuptrail.refresh`, `setuptrail.checkDrift` and `setuptrail.classifyLastFailure`, and pipes step output into a VS Code Terminal. It activates on `workspaceContains:trail.yaml`.

To build and run the extension shell:

```bash
npm run compile:vscode    # tsc -b packages/vscode → packages/vscode/dist/extension.js (typecheck + declarations)
npm run package:vscode    # esbuild bundles src/extension.ts + @setuptrail/core into a single CommonJS dist/extension.js
```

`package:vscode` is the shipping path: esbuild inlines `@setuptrail/core` into one file and leaves `vscode` external (the host provides it at runtime), matching the extension manifest's `workspaceContains:trail.yaml` activation event. `packages/vscode/test/bundle.test.ts` smoke-tests the bundle: it builds it, injects a stub `vscode` module the way the VS Code host does, calls `activate()` against a workspace folder containing a `trail.yaml`, and asserts the tree view, terminal and all five commands register.

Then open this repo (or any repo with a `trail.yaml`) in VS Code / VS Code Insiders and use the **SetupTrail** view in the Explorer sidebar.

To wrap the core in another UI — a JetBrains plugin, a web dashboard, a GitHub Action — depend on `@setuptrail/core`, call `loadRunbook()` + `replay()` with your own `ReplayEmitter` listeners, and render `renderReport()` output. No business logic needs to be duplicated.

## Project layout

npm workspaces on Node 20+, TypeScript, vitest, eslint:

- `packages/core` — pure library (`@setuptrail/core`): runbook schema (zod), loader, replay engine, capture store, fingerprinter, drift detection, failure classifier, report renderer, cache, scheduling. Zero `vscode` imports.
- `packages/cli` — thin commander wrapper (`trail`) over the core API, plus the `trail-record` capture wrapper.
- `packages/vscode` — the VS Code extension shell (TreeView, commands, terminal piping).
- `scripts/docs-check.mjs` — the `docs:check` script that validates this README.

## Development

```bash
npm install          # install all workspaces
npm test             # run the vitest suite across all packages (incl. e2e self-hosted replay)
npm run build        # tsc -b across all packages
npm run lint         # eslint (flat config)
npm run typecheck    # tsc -b without emit
npm run compile:vscode  # compile the VS Code extension shell (tsc)
npm run package:vscode  # esbuild-bundle the extension (core inlined, vscode external)
npm run docs:check   # validate this README (sections, commands, no truncation)
```

See `SENTRY-PLAN.md` for the full build plan and `SENTRY-LOG.md` for the build log.