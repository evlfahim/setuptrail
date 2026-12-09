import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  RUNBOOK_FILENAME,
  RunbookLoadError,
  loadRunbook,
  parseRunbookText,
  resolveRunbookPath,
  safeLoadRunbook,
} from './loader.js';

/** A minimal valid trail.yaml fixture. */
const VALID_YAML = `
version: 1
name: demo
steps:
  - id: install
    description: Install dependencies
    commands:
      - npm ci
    verify:
      - npm ls --depth=0
    requires:
      binaries: [node]
    timeout: 300
    tags: [setup]
  - id: build
    commands:
      - npm run build
    requires:
      ports: [3000]
    tags: [build, ci]
`;

/** Temp repo used by the filesystem tests. */
let repoDir: string;

beforeAll(async () => {
  repoDir = await mkdtemp(join(tmpdir(), 'setuptrail-loader-'));
});

afterAll(async () => {
  await rm(repoDir, { recursive: true, force: true });
});

async function writeRunbook(yaml: string, dir = repoDir): Promise<string> {
  await mkdir(dir, { recursive: true });
  const file = join(dir, RUNBOOK_FILENAME);
  await writeFile(file, yaml, 'utf8');
  return file;
}

describe('parseRunbookText', () => {
  it('parses a valid runbook into an ordered step list', () => {
    const runbook = parseRunbookText(VALID_YAML);
    expect(runbook.version).toBe(1);
    expect(runbook.name).toBe('demo');
    expect(runbook.steps.map((s) => s.id)).toEqual(['install', 'build']);
    // Defaults are applied by the schema.
    expect(runbook.steps[1].verify).toEqual([]);
    expect(runbook.steps[1].requires.binaries).toEqual([]);
    expect(runbook.steps[0].timeout).toBe(300);
  });

  it('preserves the document order of steps', () => {
    const yaml = `
steps:
  - id: third
    commands: [echo 3]
  - id: first
    commands: [echo 1]
  - id: second
    commands: [echo 2]
`;
    const runbook = parseRunbookText(yaml);
    expect(runbook.steps.map((s) => s.id)).toEqual(['third', 'first', 'second']);
  });

  it('rejects duplicate step ids and reports them with positions', () => {
    const yaml = `
steps:
  - id: install
    commands: [npm ci]
  - id: build
    commands: [npm run build]
  - id: install
    commands: [npm ci --force]
`;
    expect(() => parseRunbookText(yaml)).toThrow(RunbookLoadError);
    try {
      parseRunbookText(yaml);
      expect.unreachable('should have thrown');
    } catch (err) {
      const e = err as RunbookLoadError;
      expect(e.code).toBe('DUPLICATE_STEP_ID');
      expect(e.duplicateIds).toEqual(['install']);
      expect(e.duplicatePositions).toEqual({ install: [1, 3] });
      expect(e.message).toContain('install');
    }
  });

  it('rejects schema violations with a SCHEMA_ERROR code', () => {
    const yaml = `
steps:
  - id: install
    commands: []
`;
    try {
      parseRunbookText(yaml);
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(RunbookLoadError);
      expect((err as RunbookLoadError).code).toBe('SCHEMA_ERROR');
    }
  });

  it('rejects malformed YAML with a YAML_PARSE_ERROR code', () => {
    expect(() => parseRunbookText('steps: [unterminated')).toThrow(RunbookLoadError);
    try {
      parseRunbookText('steps: [unterminated');
      expect.unreachable('should have thrown');
    } catch (err) {
      expect((err as RunbookLoadError).code).toBe('YAML_PARSE_ERROR');
    }
  });

  it('rejects an empty document', () => {
    try {
      parseRunbookText('');
      expect.unreachable('should have thrown');
    } catch (err) {
      expect((err as RunbookLoadError).code).toBe('SCHEMA_ERROR');
    }
  });
});

describe('resolveRunbookPath', () => {
  it('joins the repo path with trail.yaml', () => {
    expect(resolveRunbookPath('/repos/demo')).toBe(join('/repos/demo', 'trail.yaml'));
  });
});

describe('loadRunbook', () => {
  it('loads a runbook from a repo directory', async () => {
    await writeRunbook(VALID_YAML);
    const runbook = await loadRunbook(repoDir);
    expect(runbook.steps.map((s) => s.id)).toEqual(['install', 'build']);
  });

  it('throws NOT_FOUND when trail.yaml is missing', async () => {
    const emptyDir = await mkdtemp(join(tmpdir(), 'setuptrail-empty-'));
    try {
      const result = await safeLoadRunbook(emptyDir);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('NOT_FOUND');
        expect(result.error.message).toContain(RUNBOOK_FILENAME);
      }
    } finally {
      await rm(emptyDir, { recursive: true, force: true });
    }
  });

  it('rejects duplicate step ids when loading from disk', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'setuptrail-dup-'));
    try {
      await writeRunbook(
        `
steps:
  - id: a
    commands: [echo a]
  - id: b
    commands: [echo b]
  - id: a
    commands: [echo a again]
`,
        dir
      );
      const result = await safeLoadRunbook(dir);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('DUPLICATE_STEP_ID');
        expect(result.error.duplicateIds).toEqual(['a']);
        expect(result.error.duplicatePositions).toEqual({ a: [1, 3] });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('safeLoadRunbook returns the runbook on success', async () => {
    await writeRunbook(VALID_YAML);
    const result = await safeLoadRunbook(repoDir);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.runbook.steps).toHaveLength(2);
    }
  });
});