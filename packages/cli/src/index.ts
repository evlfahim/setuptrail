#!/usr/bin/env node
/**
 * @setuptrail/cli — thin commander wrapper over @setuptrail/core.
 *
 * Full commands (record, replay, verify, watch, ...) arrive in later
 * steps; for now this is a working entry point that proves the CLI can
 * load the core library.
 */
import { Command } from 'commander';
import {
  CORE_VERSION,
  coreBanner,
  loadRunbook,
  scheduleEntry,
  verifyRepo,
  watchRepo,
  type Scheduler,
} from '@setuptrail/core';

/** Resolve the repo directory from a --repo option (default: cwd). */
function resolveRepoDir(repo?: string): string {
  return repo ?? process.cwd();
}

/** Print a verification outcome and set the process exit code. */
async function runVerify(repoDir: string, json: boolean): Promise<void> {
  const runbook = await loadRunbook(repoDir);
  const outcome = await verifyRepo({ repoDir, runbook });
  process.stdout.write(json ? `${outcome.rendered.json}\n` : `${outcome.rendered.markdown}\n`);
  if (!outcome.ok) process.exitCode = 1;
}

export function buildProgram(): Command {
  const program = new Command();
  program
    .name('trail')
    .description('SetupTrail: executable setup runbooks')
    .version(CORE_VERSION)
    .option('--banner', 'print the core banner and exit');

  program
    .command('replay')
    .description('replay the runbook steps in order')
    .option('--from <stepId>', 'start at this step (inclusive)')
    .option('--only <tags>', 'comma-separated tags to restrict to')
    .option('--dry-run', 'plan without executing')
    .option('--cache', 'skip steps whose commands + inputs are unchanged')
    .option('--force', 'bypass the cache and re-run everything')
    .action((opts) => {
      // Full replay wiring lands with the CLI commands step; the flags are
      // declared here so `trail replay --help` documents the cache surface.
      void opts;
    });

  program
    .command('verify')
    .description('replay the runbook and diff the environment against the baseline')
    .option('--repo <dir>', 'repo directory (default: cwd)')
    .option('--json', 'emit the machine-readable JSON report')
    .option(
      '--schedule <scheduler>',
      'emit a cron or launchd entry instead of verifying',
    )
    .option('--trail-path <path>', 'path to the trail executable (for --schedule)')
    .action(async (opts) => {
      if (opts.schedule !== undefined) {
        const scheduler = opts.schedule as Scheduler;
        if (scheduler !== 'cron' && scheduler !== 'launchd') {
          throw new Error(`unknown scheduler "${scheduler}" (use cron or launchd)`);
        }
        const repoDir = resolveRepoDir(opts.repo);
        const trailPath = opts.trailPath ?? 'trail';
        const entry = scheduleEntry({ scheduler, trailPath, repoDir });
        process.stdout.write(`${entry.text}\n`);
        process.stderr.write(`# ${entry.instructions}\n`);
        return;
      }
      await runVerify(resolveRepoDir(opts.repo), opts.json === true);
    });

  program
    .command('watch')
    .description('re-run verification whenever a lockfile or config file changes')
    .option('--repo <dir>', 'repo directory (default: cwd)')
    .option('--poll <ms>', 'poll interval in milliseconds', '1000')
    .action(async (opts) => {
      const repoDir = resolveRepoDir(opts.repo);
      const runbook = await loadRunbook(repoDir);
      const handle = watchRepo({
        repoDir,
        runbook,
        pollMs: Number.parseInt(opts.poll, 10),
      });
      handle.emitter.on('change', (paths: readonly string[]) => {
        process.stdout.write(`changed: ${paths.join(', ')} — re-verifying…\n`);
      });
      handle.emitter.on('verify', (outcome) => {
        process.stdout.write(
          `${outcome.ok ? '✅ verify passed' : '❌ verify failed'} ` +
            `(${outcome.result.durationMs} ms)\n`,
        );
        if (!outcome.ok) process.exitCode = 1;
      });
    });

  return program;
}

export function main(argv: string[] = process.argv): void {
  const program = buildProgram();
  program.parse(argv);
  if (program.opts<{ banner?: boolean }>().banner) {
    process.stdout.write(`${coreBanner()}\n`);
  }
}

// Only run when executed directly (tests import buildProgram without side effects).
const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedDirectly) {
  main();
}