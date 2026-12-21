import { defineConfig } from 'vitest/config';

// 测试进程引擎节拍提速——串行套件共享 durable 库时默认节拍（500ms 轮询/4 并发）
// 是 queued→waiting 断言负载抖动的根因；仅测试进程生效，生产路径不读此二变量。
process.env.DURABLE_POLL_MS = process.env.DURABLE_POLL_MS || '100';
process.env.DURABLE_CONCURRENCY = process.env.DURABLE_CONCURRENCY || '8';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/server/test/**/*.test.ts', 'apps/web/src/**/*.test.ts', 'apps/web/src/**/*.test.tsx'],
    globalSetup: ['apps/server/test/helpers/test-database-guard.ts'],
    testTimeout: 20000,
    hookTimeout: 20000,
  },
});
