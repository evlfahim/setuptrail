import { describe, expect, it } from 'vitest';
import { parse as parseYaml, stringify } from 'yaml';
import {
  RunbookSchema,
  parseRunbook,
  safeParseRunbook,
} from './schema.js';

/** A minimal valid runbook fixture (plain object, as YAML would parse). */
function validFixture() {
  return {
    version: 1,
    name: 'demo',
    steps: [
      {
        id: 'install',
        description: 'Install dependencies',
        commands: ['npm ci'],
        verify: ['npm ls --depth=0'],
        requires: { binaries: ['node'], ports: [] },
        timeout: 300,
        tags: ['setup'],
      },
      {
        id: 'build',
        commands: ['npm run build'],
        requires: { binaries: ['node'], ports: [3000] },
        tags: ['build', 'ci'],
      },
    ],
  };
}

describe('RunbookSchema', () => {
  it('parses a valid runbook and applies defaults', () => {
    const runbook = parseRunbook(validFixture());
    expect(runbook.version).toBe(1);
    expect(runbook.name).toBe('demo');
    expect(runbook.steps).toHaveLength(2);

    const [install, build] = runbook.steps;
    expect(install.id).toBe('install');
    expect(install.commands).toEqual(['npm ci']);
    expect(install.verify).toEqual(['npm ls --depth=0']);
    expect(install.requires).toEqual({ binaries: ['node'], ports: [] });
    expect(install.timeout).toBe(300);
    expect(install.tags).toEqual(['setup']);

    // Defaults: verify, requires and tags are optional in YAML but present after parse.
    expect(build.verify).toEqual([]);
    expect(build.requires).toEqual({ binaries: ['node'], ports: [3000] });
    expect(build.tags).toEqual(['build', 'ci']);
    expect(build.timeout).toBeUndefined();
  });

  it('accepts a runbook with only required fields', () => {
    const runbook = parseRunbook({ steps: [{ id: 'a', commands: ['echo hi'] }] });
    expect(runbook.version).toBe(1);
    expect(runbook.name).toBeUndefined();
    expect(runbook.steps[0]).toEqual({
      id: 'a',
      description: undefined,
      commands: ['echo hi'],
      verify: [],
      requires: { binaries: [], ports: [] },
      tags: [],
      inputs: [],
    });
  });

  it('round-trips through YAML: parse -> stringify -> parse is stable', () => {
    const first = parseRunbook(validFixture());
    const yamlText = stringify(first);
    const second = parseRunbook(parseYaml(yamlText));
    expect(second).toEqual(first);

    // And a third pass is byte-stable.
    expect(stringify(second)).toBe(yamlText);
  });

  it('rejects malformed fixtures', () => {
    const cases: Array<[string, unknown]> = [
      ['empty object', {}],
      ['no steps', { version: 1 }],
      ['empty steps array', { steps: [] }],
      ['steps not an array', { steps: 'install' }],
      ['step missing id', { steps: [{ commands: ['npm ci'] }] }],
      ['step missing commands', { steps: [{ id: 'install' }] }],
      ['empty commands array', { steps: [{ id: 'install', commands: [] }] }],
      ['blank command', { steps: [{ id: 'install', commands: ['   '] }] }],
      ['bad step id', { steps: [{ id: 'not an id!', commands: ['x'] }] }],
      ['verify not an array', { steps: [{ id: 'a', commands: ['x'], verify: 'x' }] }],
      ['requires not an object', { steps: [{ id: 'a', commands: ['x'], requires: 'node' }] }],
      ['unknown step field', { steps: [{ id: 'a', commands: ['x'], extra: true }] }],
      ['unknown top-level field', { version: 1, steps: [{ id: 'a', commands: ['x'] }], extra: 1 }],
      ['bad version', { version: 2, steps: [{ id: 'a', commands: ['x'] }] }],
      ['negative timeout', { steps: [{ id: 'a', commands: ['x'], timeout: -5 }] }],
      ['zero timeout', { steps: [{ id: 'a', commands: ['x'], timeout: 0 }] }],
      ['port out of range', { steps: [{ id: 'a', commands: ['x'], requires: { ports: [70000] } }] }],
      ['non-integer port', { steps: [{ id: 'a', commands: ['x'], requires: { ports: [80.5] } }] }],
      ['empty tag', { steps: [{ id: 'a', commands: ['x'], tags: [''] }] }],
    ];

    for (const [label, fixture] of cases) {
      const result = safeParseRunbook(fixture);
      expect(result.ok, `expected fixture "${label}" to be rejected`).toBe(false);
      if (!result.ok) {
        expect(result.issues.length, `fixture "${label}" should produce issues`).toBeGreaterThan(0);
      }
    }
  });

  it('reports the path of the offending field for a bad step', () => {
    const result = safeParseRunbook({
      steps: [
        { id: 'ok', commands: ['x'] },
        { id: 'bad', commands: ['x'], timeout: -1 },
      ],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const paths = result.issues.map((i) => i.path.join('.'));
      expect(paths).toContain('steps.1.timeout');
    }
  });

  it('exposes the zod schema directly', () => {
    expect(RunbookSchema.safeParse(validFixture()).success).toBe(true);
    expect(() => parseRunbook({ steps: [] })).toThrow();
  });
});