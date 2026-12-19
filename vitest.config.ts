import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/server/test/**/*.test.ts', 'apps/web/src/**/*.test.ts', 'apps/web/src/**/*.test.tsx'],
    globalSetup: ['apps/server/test/helpers/test-database-guard.ts'],
    testTimeout: 20000,
    hookTimeout: 20000,
  },
});
