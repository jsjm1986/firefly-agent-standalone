/**
 * BE-05 发信基础设施参数对齐回归（文档 4.3 定版）：
 * 14 天 5/15/30 预热、45-210s 随机间隔、滚动 50 封双层熔断 3%/5%、
 * 每小时单箱 ≤12 / 同域 ≤2 限量、逐封退信明细回标、SMTP 填入即测。
 */
import { describe, expect, it } from 'vitest';
import {
  BOUNCE_STOP_PCT,
  BOUNCE_WARN_PCT,
  HOURLY_DOMAIN_CAP,
  HOURLY_MAILBOX_CAP,
  effectiveDailySendCap,
  evaluateBounceCircuit,
  hourlyUsage,
  randomSendIntervalSec,
} from '@firefly/domain';
import { buildServer } from '../src/server.js';
import { testEnv } from '../src/env.js';
import { MemoryRepository } from '../src/db/memory-repository.js';
import { auth, registerUser } from './helpers/app.js';

describe('14 天 5/15/30 预热爬坡（文档 4.3）', () => {
  const policy = (startDate: string) => ({ dailySendCap: 100, warmupEnabled: true, warmupStartDate: startDate });

  it('分段正确：1-5 天 5 封、6-10 天 15 封、11-14 天 30 封、15 天起满额', () => {
    const day = (n: number) => new Date(Date.parse('2026-01-01T00:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
    const p = policy('2026-01-01');
    expect(effectiveDailySendCap(p, day(0))).toBe(5);
    expect(effectiveDailySendCap(p, day(4))).toBe(5);
    expect(effectiveDailySendCap(p, day(5))).toBe(15);
    expect(effectiveDailySendCap(p, day(9))).toBe(15);
    expect(effectiveDailySendCap(p, day(10))).toBe(30);
    expect(effectiveDailySendCap(p, day(13))).toBe(30);
    expect(effectiveDailySendCap(p, day(14))).toBe(100);
    expect(effectiveDailySendCap(p, day(30))).toBe(100);
  });

  it('上限封顶：配置上限低于预热段时取较小值；关预热直接满额；起始缺失最保守', () => {
    expect(effectiveDailySendCap({ dailySendCap: 10, warmupEnabled: true, warmupStartDate: '2026-01-01' }, '2026-01-03')).toBe(5);
    expect(effectiveDailySendCap({ dailySendCap: 10, warmupEnabled: true, warmupStartDate: '2026-01-01' }, '2026-01-08')).toBe(10);
    expect(effectiveDailySendCap({ dailySendCap: 100, warmupEnabled: false, warmupStartDate: '2026-01-01' }, '2026-01-02')).toBe(100);
    expect(effectiveDailySendCap({ dailySendCap: 100, warmupEnabled: true }, '2026-01-02')).toBe(5);
  });
});

describe('滚动 50 封双层熔断 3%/5%（文档 4.3）', () => {
  it('3% 预警不停发；5% 停发；样本 <10 不做比例判定', () => {
    // 50 封窗口 2 封退信 = 4% → 预警带
    const warn = evaluateBounceCircuit(50, 2, 8);
    expect(warn.tripped).toBe(false);
    expect(warn.warning).toBe(true);
    expect(warn.warnReason).toContain('预警线');
    expect(warn.bounceRatePct).toBe(4);
    // 50 封窗口 3 封退信 = 6% ≥ 5% → 停发
    const stop = evaluateBounceCircuit(50, 3, 8);
    expect(stop.tripped).toBe(true);
    expect(stop.reason).toContain('停发阈值');
    // 样本不足：9 封 1 退 = 11.1% 也不判
    const small = evaluateBounceCircuit(9, 1, 8);
    expect(small.tripped).toBe(false);
    expect(small.warning).toBe(false);
    // 低水位边界：恰好 10 封 1 退 = 10% → 停发（min(8,5)=5）
    expect(evaluateBounceCircuit(10, 1, 8).tripped).toBe(true);
    // 用户配置更严阈值生效：min(3,5)=3 → 4% 即停
    expect(evaluateBounceCircuit(50, 2, 3).tripped).toBe(true);
  });

  it('定值常量吻合文档', () => {
    expect(BOUNCE_WARN_PCT).toBe(3);
    expect(BOUNCE_STOP_PCT).toBe(5);
    expect(HOURLY_MAILBOX_CAP).toBe(12);
    expect(HOURLY_DOMAIN_CAP).toBe(2);
  });
});

describe('发送间隔 45-210 秒均匀随机', () => {
  it('边界与分布', () => {
    expect(randomSendIntervalSec(0)).toBe(45);
    expect(randomSendIntervalSec(0.99999)).toBeLessThanOrEqual(210);
    expect(randomSendIntervalSec(0.99999)).toBeGreaterThanOrEqual(200);
    const samples = Array.from({ length: 200 }, () => randomSendIntervalSec());
    expect(Math.min(...samples)).toBeGreaterThanOrEqual(45);
    expect(Math.max(...samples)).toBeLessThanOrEqual(210);
  });
});

describe('每小时用量统计（限量数据源）', () => {
  it('滚动一小时窗口计数与分域聚合', () => {
    const now = new Date('2026-01-15T12:00:00Z');
    const sends = [
      { at: '2026-01-15T11:30:00Z', domain: 'acme.de' },
      { at: '2026-01-15T11:45:00Z', domain: 'acme.de' },
      { at: '2026-01-15T11:50:00Z', domain: 'other.com' },
      { at: '2026-01-15T10:30:00Z', domain: 'acme.de' }, // 超出一小时窗口
    ];
    const usage = hourlyUsage(sends, now);
    expect(usage.mailboxCount).toBe(3);
    expect(usage.domainCounts.get('acme.de')).toBe(2);
    expect(usage.domainCounts.get('other.com')).toBe(1);
  });
});

describe('SMTP 填入即测', () => {
  it('未保存配置时 body 携带完整参数直测成功；错误参数如实失败', async () => {
    const repository = new MemoryRepository();
    const verified: Array<{ host: string; user: string }> = [];
    const app = await buildServer({
      env: testEnv({ EMAIL_TOKEN_ENCRYPTION_KEY: 'test-encryption-key-for-smtp-inline-32' }),
      repository,
      seedAnboDemo: false,
      smtpTransport: {
        send: async () => ({ messageId: 'mock' }),
        verify: async (args) => {
          verified.push({ host: args.host, user: args.user });
          if (args.password === 'wrong-password') throw new Error('535 Authentication failed');
        },
      } as never,
    });
    const user = await registerUser(app, 'smtp-inline@anbo.test');
    const company = await repository.createCompany(user.principal as never, { legalName: '测试企业', displayName: '测试' });

    // 未保存任何配置：空 body 应 404
    const empty = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/smtp-mailbox/test`,
      headers: auth(user.token),
      payload: {},
    });
    expect(empty.statusCode).toBe(404);

    // 填入即测：正确参数直测通过，且不落库
    const ok = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/smtp-mailbox/test`,
      headers: auth(user.token),
      payload: { smtpHost: 'smtp.exmail.qq.com', smtpPort: 465, smtpSecure: true, smtpUser: 'sales@example.com', smtpPassword: 'correct' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().inlineTested).toBe(true);
    expect(verified).toEqual([{ host: 'smtp.exmail.qq.com', user: 'sales@example.com' }]);
    const stored = await repository.listWorkspaceRecords(user.principal as never, company.id, 'SMTP_MAILBOX', 'primary');
    expect(stored.length).toBe(0);

    // 错误密码如实 502
    const bad = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/smtp-mailbox/test`,
      headers: auth(user.token),
      payload: { smtpHost: 'smtp.exmail.qq.com', smtpPort: 465, smtpUser: 'sales@example.com', smtpPassword: 'wrong-password' },
    });
    expect(bad.statusCode).toBe(502);
    expect(String(bad.json().error.message)).toContain('535');

    await app.close();
  });
});
