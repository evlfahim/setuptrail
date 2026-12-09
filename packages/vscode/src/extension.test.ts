import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Smoke test for the VS Code extension shell. We cannot import the real
 * `vscode` module outside a VS Code host, so we assert the source only
 * imports allowed modules and wires up the expected command.
 */
const source = readFileSync(fileURLToPath(new URL('./extension.ts', import.meta.url)), 'utf8');

describe('@setuptrail/vscode smoke test', () => {
  it('imports only vscode and @setuptrail/core', () => {
    const imports = [...source.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(0);
    for (const imp of imports) {
      expect(['vscode', '@setuptrail/core']).toContain(imp);
    }
  });

  it('registers the setuptrail.banner command', () => {
    expect(source).toContain("registerCommand('setuptrail.banner'");
  });

  it('exports activate and deactivate', () => {
    expect(source).toContain('export function activate');
    expect(source).toContain('export function deactivate');
  });
});