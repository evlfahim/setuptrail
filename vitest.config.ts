import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  resolve: {
    alias: {
      // Tests run against core sources, so no build step is required.
      '@setuptrail/core': fileURLToPath(
        new URL('./packages/core/src/index.ts', import.meta.url),
      ),
      // The `vscode` module only exists inside a VS Code host; stub it so
      // extension tests can import the pure parts of the extension.
      vscode: fileURLToPath(
        new URL('./packages/vscode/test/vscode-stub.ts', import.meta.url),
      ),
    },
  },
  test: {
    include: ['packages/*/src/**/*.test.ts', 'packages/*/test/**/*.test.ts'],
    environment: 'node',
    // The e2e self-hosting test spawns a full nested `npm test` inside a
    // temp clone; under load the default 5s per-test timeout is too tight
    // for timing-sensitive tests there, so give every test generous headroom.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});