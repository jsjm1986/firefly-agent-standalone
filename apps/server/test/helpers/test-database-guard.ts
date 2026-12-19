/**
 * 测试数据库安全闸门（vitest globalSetup）。
 *
 * 事故背景：生产库曾发现大量自动化测试产物（「跨租户样例」「实测_NNNN」等
 * 数百家企业/租户）——db 测试优先消费 process.env.DATABASE_URL，在生产
 * 检出目录（.env 指向生产库 firefly）下跑 npm test 即直接污染生产。
 *
 * 硬保护：测试进程启动时校验 DATABASE_URL（若设置）的目标库名必须带有
 * test / workbench 标记，否则拒绝启动整个测试进程。各测试文件的默认值
 * （firefly_test）本身安全；本闸门兜住「环境变量指向非测试库」的唯一危险路径。
 */
const SAFE_MARK = /(?:^|[_-])(test|workbench)(?:[_-]|$)/i;

export function assertSafeTestDatabase(url: string | undefined, source: string): void {
  if (!url) return;
  let pathname = '';
  try {
    pathname = new URL(url).pathname.replace(/^\/+/, '');
  } catch {
    // 非标准 URL（如 socket 形式）——无法判定即拒绝，宁可误挡不可放过
    throw new Error(`[测试数据库闸门] ${source} 不是可解析的 URL，为防污染生产库已拒绝启动测试：${url.slice(0, 40)}…`);
  }
  const dbName = decodeURIComponent(pathname.split('/')[0] ?? '');
  if (!SAFE_MARK.test(dbName)) {
    throw new Error(
      `[测试数据库闸门] ${source} 指向库「${dbName}」——不带 test/workbench 标记，疑似生产或共享库。\n` +
        `测试会向目标库写入大量验收数据，为防污染已拒绝启动。如需集成测试，请指向 firefly_test 或显式包含 test 标记的库。`,
    );
  }
}

export default function guard(): void {
  assertSafeTestDatabase(process.env.DATABASE_URL, 'DATABASE_URL');
  assertSafeTestDatabase(process.env.FIREFOX_TEST_DATABASE_URL, 'FIREFOX_TEST_DATABASE_URL');
  assertSafeTestDatabase(process.env.FIREFLY_TEST_DATABASE_URL, 'FIREFLY_TEST_DATABASE_URL');
}
