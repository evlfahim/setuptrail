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

  it('declares verify and watch commands', () => {
    const program = buildProgram();
    const verifyCmd = program.commands.find((c) => c.name() === 'verify');
    const watchCmd = program.commands.find((c) => c.name() === 'watch');
    expect(verifyCmd).toBeDefined();
    expect(watchCmd).toBeDefined();
    const verifyFlags = (verifyCmd?.options ?? []).map((o) => o.long);
    expect(verifyFlags).toContain('--schedule');
    expect(verifyFlags).toContain('--json');
    const watchFlags = (watchCmd?.options ?? []).map((o) => o.long);
    expect(watchFlags).toContain('--poll');
  });

  it('declares the import/synthesize command with its flags', () => {
    const program = buildProgram();
    const importCmd = program.commands.find((c) => c.name() === 'import');
    expect(importCmd).toBeDefined();
    expect(importCmd?.aliases()).toContain('synthesize');
    const flags = (importCmd?.options ?? []).map((o) => o.long);
    expect(flags).toContain('--repo');
    expect(flags).toContain('--out');
    expect(flags).toContain('--name');
    expect(flags).toContain('--verify-all');
    expect(flags).toContain('--stdout');
  });
});