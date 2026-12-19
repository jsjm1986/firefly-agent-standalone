/**
 * 系统自检常驻（BE-13 收尾）——多源异常聚合为待处理项。
 *
 * 检查面全部基于真实状态而非推断：租户急停、死信任务、邮箱连接、社媒账号、
 * 数据源连通实测记录（BE-02）、DeepSeek 网关余额（真实 API，10 分钟缓存）。
 * 每项带严重级与处置指引；聚合是只读视图，不引入新事实源。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '@firefly/shared';
import type { Repository } from '../db/types.js';
import type { WorkflowRunner } from '../workflows/runner.js';
import type { ServerEnv } from '../env.js';
import { authenticate } from '../auth/index.js';
import type { DataSourceHealthStore } from '../workflows/data-source-probes.js';

export type SystemHealthDeps = {
  env: ServerEnv;
  repository: Repository;
  workflowRunner?: WorkflowRunner;
  dataSourceHealth?: DataSourceHealthStore;
  fetcher?: (
    url: string,
    init?: { headers?: Record<string, string> },
  ) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
};

export type HealthItem = {
  key: string;
  severity: 'CRITICAL' | 'WARNING';
  title: string;
  detail: string;
  actionHint: string;
};

/* DeepSeek 余额缓存：系统级单provider，10 分钟 TTL，失败不穿透为用户面错误。 */
let balanceCache: { at: number; value: { available: boolean; balance: string; currency: string } | null } = { at: 0, value: null };

async function readDeepseekBalance(
  env: ServerEnv,
  fetcher: NonNullable<SystemHealthDeps['fetcher']>,
): Promise<{ available: boolean; balance: string; currency: string } | null> {
  if (!env.DEEPSEEK_API_KEY) return null;
  if (Date.now() - balanceCache.at < 10 * 60_000 && balanceCache.value) return balanceCache.value;
  try {
    const base = (env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/$/, '');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    void timer;
    const res = await fetcher(`${base}/user/balance`, { headers: { Authorization: `Bearer ${env.DEEPSEEK_API_KEY}` } });
    if (!res.ok) return balanceCache.value;
    const payload = (await res.json()) as Record<string, unknown>;
    const infos = Array.isArray(payload['balance_infos']) ? (payload['balance_infos'] as Array<Record<string, unknown>>) : [];
    const first = infos[0];
    if (!first) return null;
    const value = {
      available: payload['is_available'] !== false,
      balance: String(first['total_balance'] ?? '0'),
      currency: String(first['currency'] ?? 'CNY'),
    };
    balanceCache = { at: Date.now(), value };
    return value;
  } catch {
    return balanceCache.value;
  }
}

const defaultFetcher: NonNullable<SystemHealthDeps['fetcher']> = async (url, init) => {
  const res = await fetch(url, init as RequestInit);
  return { ok: res.ok, status: res.status, json: () => res.json() as Promise<unknown> };
};

export function registerSystemHealthRoutes(app: FastifyInstance, deps: SystemHealthDeps) {
  const { repository } = deps;
  const fetcher = deps.fetcher ?? defaultFetcher;

  app.get('/api/v1/companies/:companyId/system-health', { preHandler: authenticate }, async (request) => {
    const { companyId } = z.object({ companyId: z.string().uuid() }).parse(request.params);
    const company = await repository.getCompany(request.user, companyId);
    if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    const items: HealthItem[] = [];

    // 1. 租户急停
    const stop = await repository.getTenantEmergencyStop(request.user);
    if (stop) {
      items.push({
        key: 'emergency-stop',
        severity: 'CRITICAL',
        title: '全租户急停生效中',
        detail: `自 ${stop.engagedAt.slice(0, 16).replace('T', ' ')} 起一切自动与外发动作硬阻断${stop.reason ? `：${stop.reason}` : ''}`,
        actionHint: '确认风险解除后到托管设置解除急停（需管理员）',
      });
    }

    // 2. 任务队列：死信与失败
    if (deps.workflowRunner?.listRuns) {
      const runs = await deps.workflowRunner.listRuns(request.user.tenantId, { limit: 200 }).catch(() => []);
      // 死信判定与任务清单投影同口径：FAILED 且错误含「重试次数耗尽」（自动重试已放弃）。
      const dead = runs.filter((run) => run.status === 'failed' && typeof run.error === 'string' && run.error.includes('重试次数耗尽'));
      if (dead.length > 0) {
        items.push({
          key: 'deadletter',
          severity: 'CRITICAL',
          title: `${dead.length} 项任务重试耗尽`,
          detail: `自动重试已放弃，必须人工介入：${dead[0]?.workflow ?? '未知任务'}${dead.length > 1 ? ` 等 ${dead.length} 项` : ''}`,
          actionHint: '到 Monitor 任务清单查看失败详情并处置',
        });
      }
    }

    // 3. 邮箱连接异常
    const email = await repository.getEmailConnection(request.user, companyId).catch(() => null);
    if (email?.status === 'ERROR') {
      items.push({
        key: 'email-connection',
        severity: 'WARNING',
        title: '企业邮箱连接异常',
        detail: '收信同步与自动外发依赖邮箱连接',
        actionHint: '到邮箱设置重新授权或检查 DNS 配置',
      });
    }

    // 4. 社媒账号异常
    const socialAccounts = await repository.listSocialAccounts(request.user, companyId).catch(() => []);
    const socialBad = socialAccounts.filter((row) => row.status !== 'ACTIVE');
    if (socialBad.length > 0) {
      items.push({
        key: 'social-accounts',
        severity: 'WARNING',
        title: `${socialBad.length} 个社媒主页授权异常`,
        detail: socialBad[0]?.lastError || '授权可能已过期',
        actionHint: '到内容工坊社媒发布链重新测试或接入',
      });
    }

    // 5. 数据源连通实测失败（仅已配置密钥/免 key 源的最近失败）
    if (deps.dataSourceHealth) {
      const healthRows = await deps.dataSourceHealth.listAll().catch(() => []);
      const failing = healthRows.filter((row) => row.lastErrorAt && (!row.lastSuccessAt || row.lastErrorAt > row.lastSuccessAt));
      if (failing.length > 0) {
        items.push({
          key: 'data-sources',
          severity: 'WARNING',
          title: `${failing.length} 个数据源最近连通实测失败`,
          detail: `${failing[0]?.sourceKey}：${failing[0]?.lastError ?? '未知原因'}${failing.length > 1 ? `（另有 ${failing.length - 1} 项）` : ''}`,
          actionHint: '到设置页数据源矩阵重新测试连通',
        });
      }
    }

    // 6. DeepSeek 网关余额
    const balance = await readDeepseekBalance(deps.env, fetcher);
    if (balance) {
      const amount = Number(balance.balance);
      if (!balance.available || (Number.isFinite(amount) && amount < 5)) {
        items.push({
          key: 'gateway-balance',
          severity: 'WARNING',
          title: 'DeepSeek 网关余额低位',
          detail: `当前余额 ${balance.balance} ${balance.currency}——余额耗尽触客与大脑能力降级`,
          actionHint: '到 DeepSeek 控制台充值后回设置页验证连通',
        });
      }
    }

    return {
      generatedAt: new Date().toISOString(),
      ok: items.length === 0,
      summary: {
        critical: items.filter((row) => row.severity === 'CRITICAL').length,
        warning: items.filter((row) => row.severity === 'WARNING').length,
      },
      items,
    };
  });
}
