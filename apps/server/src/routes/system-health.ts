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
import { authenticate, requireRole, writeRoles } from '../auth/index.js';
import type { DataSourceHealthStore } from '../workflows/data-source-probes.js';
import type { ModelFallbackEventStore } from '../model/fallback-events.js';
import type { ModelGateway } from '@firefly/domain';
import type { ChatProvider } from '@firefly/harness';
import { readDeepseekBalance, isLowBalance } from '../model/balance.js';

export type SystemHealthDeps = {
  env: ServerEnv;
  repository: Repository;
  workflowRunner?: WorkflowRunner;
  dataSourceHealth?: DataSourceHealthStore;
  modelFallbackEvents?: ModelFallbackEventStore;
  modelGateway?: ModelGateway;
  chatProvider?: ChatProvider;
  fetcher?: (
    url: string,
    init?: { headers?: Record<string, string>; signal?: AbortSignal },
  ) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
};

export type HealthItem = {
  key: string;
  severity: 'CRITICAL' | 'WARNING';
  title: string;
  detail: string;
  actionHint: string;
  deadletters?: { runId: string; workflow: string; error: string; updatedAt: string | null }[];
};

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

    const pendingOrders = (await repository.listWorkspaceRecords(request.user, companyId, 'ORDER_ACTION_SYNC')).filter(
      (r) => r.data.status === 'PENDING',
    );
    if (pendingOrders.length)
      items.push({
        key: 'order-sync',
        severity: 'CRITICAL',
        title: '订单已保存，跟进状态待同步',
        detail: pendingOrders.length + ' 家客户的订单与跟进未同步，已暂停相关自动追单。',
        actionHint: '重新巡检或在订单中核实待办。',
      });
    // 2. 任务队列：死信与失败
    if (deps.workflowRunner?.listRuns) {
      const runs = await deps.workflowRunner.listRuns(request.user.tenantId, { limit: 200 }).catch(() => []);
      // 死信判定与任务清单投影同口径：FAILED 且错误含「重试次数耗尽」（自动重试已放弃）。
      const deadAll = runs.filter((run) => run.status === 'failed' && typeof run.error === 'string' && run.error.includes('重试次数耗尽'));
      const dismissals = new Set(
        (await repository.listWorkspaceRecords(request.user, companyId, 'DISPATCH', 'deadletter-dismiss:').catch(() => [])).map((row) =>
          row.recordKey.slice('deadletter-dismiss:'.length),
        ),
      );
      // 已人工处置的死信不再警示——处置留痕（谁/何时/原因）见 dismiss 端点，运行记录保留可查。
      const dead = deadAll.filter((run) => !dismissals.has(run.runId));
      if (dead.length > 0) {
        items.push({
          key: 'deadletter',
          severity: 'CRITICAL',
          title: `${dead.length} 项任务重试耗尽`,
          detail: `自动重试已放弃，必须人工介入：${dead[0]?.workflow ?? '未知任务'}${dead.length > 1 ? ` 等 ${dead.length} 项` : ''}`,
          actionHint: '到 Monitor 任务清单查看失败详情并处置',
          deadletters: dead.map((run) => ({
            runId: run.runId,
            workflow: run.workflow,
            error: (run.error ?? '').slice(0, 200),
            updatedAt: run.updatedAt ?? null,
          })),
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

    // 4.5 WhatsApp 官方通道异常（BE-07 收口：令牌失效=官方通道「掉线」等价语义）
    {
      const waHealthRows = (await repository
        .listWorkspaceRecords(request.user, companyId, 'DISPATCH', 'wa-health:')
        .catch(() => [])) as Array<{
        recordKey: string;
        data: Record<string, unknown>;
      }>;
      const waBad = waHealthRows.filter((row) => row.data['state'] === 'AUTH_ERROR');
      if (waBad.length > 0) {
        items.push({
          key: 'whatsapp-cloud',
          severity: 'WARNING',
          title: `${waBad.length} 个 WhatsApp 业务号授权失效`,
          detail: String(waBad[0]?.data['lastError'] ?? '官方令牌失效或权限被撤销'),
          actionHint: '到托管与通道 WhatsApp 区「测试连接」核实，并更新 WHATSAPP_CLOUD_CONFIG 令牌后重启',
        });
      }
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
      if (isLowBalance(balance)) {
        items.push({
          key: 'gateway-balance',
          severity: 'WARNING',
          title: 'DeepSeek 网关余额低位',
          detail: `当前余额 ${balance.balance} ${balance.currency}——余额耗尽触客与大脑能力降级`,
          actionHint: '到 DeepSeek 控制台充值后回设置页验证连通',
        });
      }
    }

    // 7. 模型供应商降级中（BE-10：降级不再静默——活跃降级即告警项）
    const laneStates: string[] = [];
    const gw = deps.modelGateway as
      | { getStatus?: () => { lanes?: Record<string, { inFallback: boolean; fallbackUntil: string | null; lastReason: string | null }> } }
      | undefined;
    const gwStatus = gw?.getStatus?.();
    if (gwStatus?.lanes) {
      for (const [lane, state] of Object.entries(gwStatus.lanes)) {
        if (state.inFallback) laneStates.push(`工作流 ${lane === 'openai' ? 'OpenAI' : 'DeepSeek'} 降级中`);
      }
    }
    const chat = deps.chatProvider as
      | {
          getStatus?: () => {
            inFallback: boolean;
            primaryProvider: string;
            fallbackProvider: string;
            fallbackExhausted?: boolean;
            fallbackExhaustedReason?: string | null;
          };
        }
      | undefined;
    const chatStatus = chat?.getStatus?.();
    if (chatStatus?.inFallback) laneStates.push('主对话降级中');
    // 主备双灭=AI 全链瘫痪——CRITICAL 独立呈报，且不再粉饰「备用维持服务」。
    // 基于真实调用结果（备用供应商本身抛额度耗尽），非推断；备用恢复成功即自动清除。
    if (chatStatus?.fallbackExhausted) {
      items.push({
        key: 'model-total-outage',
        severity: 'CRITICAL',
        title: 'AI 主备供应商均不可用，智能链路瘫痪',
        detail: `主供应商额度耗尽后备用供应商同样耗尽：${(chatStatus.fallbackExhaustedReason ?? '余额不足').slice(0, 120)}——对话、拟稿、分析等全部 AI 能力暂停`,
        actionHint: '充值任一供应商（OpenAI/DeepSeek）后系统自动恢复，无需重启；余额状态见设置页数据源矩阵',
      });
    } else if (laneStates.length > 0) {
      items.push({
        key: 'model-fallback',
        severity: 'WARNING',
        title: `模型供应商降级生效中（${laneStates.length} 条链路）`,
        detail: `${laneStates.join('、')}——系统自动切换至备用供应商维持服务，降级事件已落台账`,
        actionHint: '检查主供应商账户状态（余额/密钥/网络）；恢复后自动切回，时间线可在模型与能力面板查看',
      });
    }

    // 角色分层（审查 P1 整改）：死信错误摘录/runId/细节文本属运维信息——
    // VIEWER 只见告警级视图（有无/数量/标题），明细与处置入口留给运营角色。
    const redacted = request.user.role === 'VIEWER';
    return {
      generatedAt: new Date().toISOString(),
      ok: items.length === 0,
      summary: {
        critical: items.filter((row) => row.severity === 'CRITICAL').length,
        warning: items.filter((row) => row.severity === 'WARNING').length,
      },
      items: redacted
        ? items.map((row) => ({
            key: row.key,
            severity: row.severity,
            title: row.title,
            detail: '细节仅运营角色可见',
            actionHint: '请联系运营或管理员处置',
          }))
        : items,
    };
  });

  /**
   * 死信人工处置：忽略不再警示。事故期遗留等历史死信数据已清理、
   * 记录本身无行动价值，但盲目 SQL 删除毁损审计——处置留痕（谁/何时/原因），
   * 死信从警示面排除而运行记录保留可查。
   */
  app.post('/api/v1/companies/:companyId/system-health/deadletter/dismiss', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId } = z.object({ companyId: z.string().uuid() }).parse(request.params);
    const company = await repository.getCompany(request.user, companyId);
    if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    const body = z.object({ runId: z.string().min(1).max(80), note: z.string().trim().min(1).max(300) }).parse(request.body);
    const snapshot = await deps.workflowRunner?.queryRun?.(body.runId).catch(() => null);
    if (!snapshot || snapshot.tenantId !== request.user.tenantId) throw new AppError(404, 'RUN_NOT_FOUND', '任务不存在');
    if (snapshot.status !== 'failed') throw new AppError(409, 'RUN_NOT_DEAD', '仅失败终态的任务可处置');
    // 死信口径与警示面一致：仅「重试次数耗尽」的终态可处置——普通失败任务不在死信面，
    // 为其制造 dismiss 记录是无效数据（直调 API 防御）。
    if (!String(snapshot.error ?? '').includes('重试次数耗尽'))
      throw new AppError(409, 'RUN_NOT_DEAD', '仅自动重试已放弃的任务可处置为死信');
    await repository.updateWorkspaceRecord(request.user, companyId, 'DISPATCH', 'deadletter-dismiss:' + body.runId, {
      runId: body.runId,
      workflow: snapshot.workflow,
      note: body.note,
      dismissedAt: new Date().toISOString(),
    });
    await repository.appendAudit(request.user, {
      action: 'deadletter.dismiss',
      entityType: 'workflow_run',
      entityId: body.runId,
      after: { companyId, workflow: snapshot.workflow, note: body.note },
    });
    return { dismissed: true };
  });
}
