#!/usr/bin/env node
/**
 * @setuptrail/cli — thin commander wrapper over @setuptrail/core.
 *
 * Full commands (record, replay, verify, watch, ...) arrive in later
 * steps; for now this is a working entry point that proves the CLI can
 * load the core library.
 */
import { Command } from 'commander';
import { CORE_VERSION, coreBanner } from '@setuptrail/core';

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