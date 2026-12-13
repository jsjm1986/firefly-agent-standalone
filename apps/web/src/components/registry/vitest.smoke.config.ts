/**
 * 冒烟测试专用 vitest 配置（渲染冒烟见 smoke.test.tsx）。
 * 独立存放于注册表目录：不污染应用构建与其他工程配置。
 * 用法：npx vitest run --config apps/web/src/components/registry/vitest.smoke.config.ts
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');

export default defineConfig({
  root: repoRoot,
  esbuild: { jsx: 'automatic' },
  test: {
    include: ['apps/web/src/components/registry/*.test.tsx'],
    environment: 'jsdom',
    testTimeout: 30000,
  },
});
