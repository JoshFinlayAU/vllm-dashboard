import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, fileURLToPath(new URL('../..', import.meta.url)), '');
  const dashboard = `http://127.0.0.1:${env.DASHBOARD_PORT || 8002}`;
  return {
    plugins: [react()],
    resolve: {
      alias: {
        '@vllm-dashboard/shared': fileURLToPath(
          new URL('../../packages/shared/src/index.ts', import.meta.url),
        ),
      },
    },
    server: {
      proxy: {
        '/api': dashboard,
        '/healthz': dashboard,
      },
    },
    test: {
      name: 'web',
      environment: 'jsdom',
      include: ['src/**/*.test.tsx'],
      setupFiles: ['src/test-setup.ts'],
    },
  };
});
