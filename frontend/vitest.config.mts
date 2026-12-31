import { defineConfig } from 'vitest/config';

// LibreGrid publishes ESM with extensionless relative imports. Node cannot load
// them directly, so Vitest transforms these packages instead of externalizing them.
export default defineConfig({
  test: {
    // The limit ends a test that hangs. It does not check the speed of the app.
    testTimeout: 20_000,
    server: { deps: { inline: [/@libregrid\//] } },
  },
});
