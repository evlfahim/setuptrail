import { describe, expect, it } from 'vitest';
import { buildProgram } from './index.js';

describe('@setuptrail/cli smoke test', () => {
  it('builds a commander program named trail', () => {
    const program = buildProgram();
    expect(program.name()).toBe('trail');
  });

  it('exposes the core version', () => {
    const program = buildProgram();
    expect(program.version()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('declares replay cache flags (--cache, --force)', () => {
    const program = buildProgram();
    const replayCmd = program.commands.find((c) => c.name() === 'replay');
    expect(replayCmd).toBeDefined();
    const flags = (replayCmd?.options ?? []).map((o) => o.long);
    expect(flags).toContain('--cache');
    expect(flags).toContain('--force');
  });
});