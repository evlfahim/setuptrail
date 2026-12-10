#!/usr/bin/env node
/**
 * docs:check — verify README.md is complete and not truncated.
 *
 * Checks:
 *  1. Every required section heading is present.
 *  2. Every required CLI command / flag string is present.
 *  3. All fenced code blocks are balanced (no truncated code block).
 *  4. The file ends with a complete sentence/line (no mid-word truncation).
 *  5. No placeholder markers (TODO, FIXME, "…truncated…") appear.
 *
 * Exits 0 when everything passes, 1 with a list of problems otherwise.
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const readmePath = join(repoRoot, 'README.md');

/** Required section headings (exact text after the leading #+). */
const REQUIRED_SECTIONS = [
  'SetupTrail',
  'Quick start',
  'The runbook: trail.yaml',
  'Recording a trail (capture mode)',
  'Importing a recorded trail (import / synthesize)',
  'Replaying the runbook',
  'Scheduling verification',
  'Reading the drift report',
  'Failure classification and fix hints',
  'Wrapping the core: VS Code plugin and other UIs',
  'The core API',
  'Project layout',
  'Development',
  'CI: replaying the trail with GitHub Actions',
];

/** Required command / flag strings that must appear verbatim. */
const REQUIRED_COMMANDS = [
  'npm install',
  'npm test',
  'npm run build',
  'npm run lint',
  'npm run typecheck',
  'npm run compile:vscode',
  'npm run package:vscode',
  'npm run docs:check',
  'trail-record',
  'SETUPTRAIL_REPO',
  'trail import',
  'trail synthesize',
  'synthesizeRunbook',
  'renderRunbookYaml',
  '--verify-all',
  '--stdout',
  'trail replay',
  '--from',
  '--only',
  '--dry-run',
  '--cache',
  '--force',
  'trail verify',
  '--json',
  '--schedule cron',
  '--schedule launchd',
  'trail watch',
  'trail.yaml',
  '.setuptrail/trail.jsonl',
  '.setuptrail/env.json',
  '.setuptrail/env.baseline.json',
  'loadRunbook',
  'replay',
  'fingerprint',
  'detectDrift',
  'verifyRepo',
  'scheduleEntry',
  'watchRepo',
  'renderReport',
  'ReplayEmitter',
  'setuptrail.runStep',
  'setuptrail.replayFromHere',
  'setuptrail.checkDrift',
  'setuptrail.classifyLastFailure',
  '.github/workflows/trail.yml',
  'trail-verify-report',
];

/** Placeholder markers that must never appear. */
const FORBIDDEN_MARKERS = ['TODO', 'FIXME', 'XXX:', 'truncated'];

const text = await readFile(readmePath, 'utf8');
const problems = [];

// 1. Required sections.
for (const section of REQUIRED_SECTIONS) {
  const heading = new RegExp(`^#{1,3} .*\\b${section.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'm');
  if (!heading.test(text)) problems.push(`missing section heading containing "${section}"`);
}

// 2. Required commands.
for (const cmd of REQUIRED_COMMANDS) {
  if (!text.includes(cmd)) problems.push(`missing required string "${cmd}"`);
}

// 3. Balanced code fences.
const fences = text.match(/^```/gm) ?? [];
if (fences.length % 2 !== 0) {
  problems.push(`unbalanced code fences (${fences.length} fence markers — odd count)`);
}

// 4. Not truncated: file must end with a newline after non-empty content,
//    and the last non-empty line must not end mid-word (heuristic: ends with
//    a letter/digit followed by nothing, and is not a heading or list item —
//    simpler: require the final line to end with punctuation or a code span).
const lines = text.split('\n');
while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
if (lines.length === 0) {
  problems.push('README is empty');
} else {
  const last = lines[lines.length - 1];
  if (!/[.!`)\]]$/.test(last.trim())) {
    problems.push(`last line looks truncated: "${last.slice(-60)}"`);
  }
}

// 5. No placeholder markers.
for (const marker of FORBIDDEN_MARKERS) {
  if (text.includes(marker)) problems.push(`forbidden marker "${marker}" present`);
}

if (problems.length > 0) {
  console.error(`docs:check FAILED (${problems.length} problem(s)):`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

console.log(
  `docs:check OK — ${REQUIRED_SECTIONS.length} sections, ` +
    `${REQUIRED_COMMANDS.length} required strings, fences balanced, no truncation.`,
);