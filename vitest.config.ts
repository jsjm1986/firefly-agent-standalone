import { defineConfig } from 'vitest/config';

// 测试进程引擎节拍提速——缩短断言等待的抖动窗口；仅测试进程生效，生产路径不读此二变量。
// 注意：queued 卡死竞态族的真根因是跨文件僵尸运行堆积（见 test/helpers/durable-slate.ts 头注），
// 节拍提速只是减抖辅助，净土清扫才是根治。
process.env.DURABLE_POLL_MS = process.env.DURABLE_POLL_MS || '100';
process.env.DURABLE_CONCURRENCY = process.env.DURABLE_CONCURRENCY || '8';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/server/test/**/*.test.ts', 'apps/web/src/**/*.test.ts', 'apps/web/src/**/*.test.tsx'],
    globalSetup: ['apps/server/test/helpers/test-database-guard.ts'],
    setupFiles: ['apps/server/test/helpers/durable-slate.ts'],
    testTimeout: 20000,
    hookTimeout: 20000,
  },
});
