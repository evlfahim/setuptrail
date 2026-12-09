# SetupTrail

A local-first, executable setup runbook: it captures every command it took to get a repo building, orders them into a replayable script, and re-verifies on a schedule — telling you the exact step and command that drifted.

## Monorepo layout

npm workspaces on Node 20+, TypeScript, vitest, eslint:

- `packages/core` — pure library (`@setuptrail/core`): runbook schema, loader, replay engine, fingerprinter, drift detection, failure classifier, report renderer. Zero `vscode` imports.
- `packages/cli` — thin commander wrapper (`trail`) over the core API.
- `packages/vscode` — the only package that imports `vscode`: TreeView of steps, Run step / Replay from here commands, terminal output piping.

## Getting started

```bash
npm install        # install all workspaces
npm test           # run the vitest suite across all packages
npm run build      # tsc -b across all packages
npm run lint       # eslint (flat config)
npm run typecheck  # tsc -b without emit
```

Run the CLI after building:

```bash
node packages/cli/dist/index.js --banner
```

## Runbook schema (trail.yaml)

`packages/core` defines the runbook shape with zod (`src/schema.ts`):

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
```

Validate with `parseRunbook(data)` / `safeParseRunbook(data)` exported from `@setuptrail/core`.

## Loading a runbook

`packages/core/src/loader.ts` resolves a repo path to an ordered, validated step list:

```ts
import { loadRunbook, safeLoadRunbook, parseRunbookText } from '@setuptrail/core';

const runbook = await loadRunbook('/path/to/repo'); // reads <repo>/trail.yaml
// or, without throwing:
const result = await safeLoadRunbook('/path/to/repo');
// or, from YAML text you already have:
const rb = parseRunbookText(yamlString);
```

Failures throw `RunbookLoadError` with a machine-readable `code`:
`NOT_FOUND` (no trail.yaml), `YAML_PARSE_ERROR`, `SCHEMA_ERROR`, or
`DUPLICATE_STEP_ID` (duplicate ids are rejected; `duplicateIds` and
`duplicatePositions` name the offending ids and their 1-based step positions).

## Capture mode: recording a trail

Capture mode records every command you run while setting a repo up. The
`trail-record` shell wrapper (built into `packages/cli/dist/trail-record`)
runs your command transparently — its stdout/stderr and exit code pass
through untouched — and appends one JSONL entry to
`<repo>/.setuptrail/trail.jsonl` with the command, cwd, exit code, duration,
timestamps, and the last N lines of each output stream.

```bash
npm run build   # produces packages/cli/dist/trail-record (executable)

# record commands while setting the repo up:
packages/cli/dist/trail-record --step install --tag setup -- npm ci
packages/cli/dist/trail-record --step build -- npm run build

# or point it at a repo without cd-ing:
SETUPTRAIL_REPO=/path/to/repo packages/cli/dist/trail-record -- npm ci
```

Options: `--repo <dir>` (default `$SETUPTRAIL_REPO` or cwd), `--step <id>`,
`--tag <tag>` (repeatable), `--tail <n>` (output lines kept, default 50),
`--max-chars <n>` (default 20000), `--quiet`. The wrapper always exits with
the recorded command's own exit code.

Each JSONL line looks like:

```json
{"v":1,"startedAt":"...","finishedAt":"...","command":"npm ci","cwd":"/repo","exitCode":0,"durationMs":4210,"stdoutTail":"added 512 packages","stderrTail":"","failed":false,"stepId":"install","tags":["setup"]}
```

The core library exposes the same store for programmatic use:

```ts
import { appendTrailEntry, readTrailEntries, clearTrailLog, tailOutput } from '@setuptrail/core';

await appendTrailEntry({ repoDir: '/repo', entry }); // appends one line
const entries = await readTrailEntries('/repo');     // [] when no log yet
```

Malformed lines raise `TrailLogError` (`code: 'PARSE_ERROR'`) with the
1-based `lineNumber` so corruption is easy to locate.

## Environment fingerprinting

`packages/core/src/fingerprint.ts` snapshots the build environment into
`<repo>/.setuptrail/env.json` — the baseline that drift detection diffs
against later:

```ts
import { fingerprint, readFingerprint } from '@setuptrail/core';

const snapshot = await fingerprint({
  repoDir: '/path/to/repo',
  binaries: ['node', 'git'],   // required binaries from the runbook
});
// snapshot: node/pm versions, lockfile sha256, git SHA + dirty flag,
// OS/arch, per-binary presence/version, listening TCP ports.

const baseline = await readFingerprint('/path/to/repo'); // null when absent
```

The snapshot records:

- `node` — full version + major from the running process
- `packageManager` — detected from the lockfile (`pnpm-lock.yaml` → pnpm,
  `yarn.lock` → yarn, ...), falling back to `$npm_execpath`, then npm
- `lockfile` — name + sha256 of the first known lockfile found
  (package-lock.json, pnpm-lock.yaml, yarn.lock, Cargo.lock, go.sum, ...)
- `git` — commit SHA and dirty flag (null/false outside a git repo)
- `os` — platform, kernel release, CPU architecture
- `binaries` — each required binary with `present` + `--version` output
- `listeningPorts` — TCP ports currently listening (Linux reads
  /proc/net/tcp{,6} directly; elsewhere lsof/netstat are used)

All host interaction goes through an injectable `HostAdapter`
(`run`, `listeningPorts`, `osInfo`), so tests run against a stubbed host
without spawning real processes. A real port scan never throws — failures
yield an empty list rather than breaking fingerprinting.

## Incremental replay caching

`packages/core/src/cache.ts` keys each step on a hash of its commands,
verify commands, tags, and declared `inputs` files (glob-expanded, content
hashed), stored in `.setuptrail/cache.json`. During replay with
`cache: true`, a step whose key is unchanged since it last passed is
reported as `skipped` with `skipReason: 'cached'` instead of re-running;
`force: true` bypasses the lookup (but still refreshes records for steps
that pass). Failed steps are never cached — a stale record is invalidated
so the step re-runs next time.

```ts
import { replay, computeStepKey, readCache, clearCache } from '@setuptrail/core';

const result = await replay({ repoDir, runbook, cache: true });        // skip unchanged
const forced = await replay({ repoDir, runbook, cache: true, force: true }); // re-run all
```

The CLI exposes the same flags: `trail replay --cache` and
`trail replay --cache --force`.

## Scheduled re-verification

`packages/core/src/schedule.ts` adds three surfaces:

- **`verifyRepo()`** — one verification pass: replays the runbook, diffs a
  fresh environment fingerprint against the recorded baseline
  (`.setuptrail/env.baseline.json`), and renders the markdown + JSON report.
  `ok` is true only when every step passed *and* no drift was found.
- **`scheduleEntry()`** — emits the exact scheduling artifact:
  - `trail verify --schedule cron` prints a crontab line, e.g.
    `0 9 * * * cd /repo && trail verify --json >> /repo/.setuptrail/verify.log 2>&1`
    (install with `crontab -e`).
  - `trail verify --schedule launchd` prints a `StartInterval` plist
    (every 24h) to save as `~/Library/LaunchAgents/com.setuptrail.verify.plist`
    and load with `launchctl load`.
- **`watchRepo()`** — a polling watcher (no daemon) that re-runs
  verification whenever a lockfile or config file changes
  (`trail.yaml`, `package-lock.json`, `.nvmrc`, `.env`, …), emitting
  `change` and `verify` events. The CLI exposes it as `trail watch`.

```ts
import { verifyRepo, scheduleEntry, watchRepo, loadRunbook } from '@setuptrail/core';

const runbook = await loadRunbook(repoDir);
const outcome = await verifyRepo({ repoDir, runbook });   // replay + drift + report
console.log(scheduleEntry({ scheduler: 'cron', trailPath: 'trail', repoDir }).text);

const handle = watchRepo({ repoDir, runbook, pollMs: 1000 });
handle.emitter.on('verify', (o) => console.log(o.ok ? 'green' : 'drifted'));
await handle.stop();
```

## Reports

`packages/core/src/report.ts` renders a `ReplayResult` (plus optional
runbook and drift report) into two formats from one call:

```ts
import { renderReport } from '@setuptrail/core';

const { report, markdown, json } = renderReport({ result, runbook, drift });
// markdown: verdict banner, failing step (command, exit code, log tail,
//           classified failure kind + fix hint), per-step table, drift section
// json:     stable, versioned (v: 1) machine-readable shape for CI gates
```

## Roadmap

See `SENTRY-PLAN.md` for the full 15-step build plan (trail.yaml schema, capture mode, replay engine, drift detection, scheduling, VS Code extension, docs).