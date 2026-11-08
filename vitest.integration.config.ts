import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@vllm-dashboard/shared': fileURLToPath(
        new URL('./packages/shared/src/index.ts', import.meta.url),
      ),
    },
  },
  test: {
    include: ['apps/server/test/integration/**/*.test.ts'],
    globalSetup: ['apps/server/test/integration/global-setup.ts'],
    testTimeout: 30_000,
    hookTimeout: 90_000,
  },
});
