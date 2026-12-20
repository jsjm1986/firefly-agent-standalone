/**
 * BE-06 触达自治分级回归：L0-L3 四级语义、L3 授权门禁、匹配分 84 门槛、
 * 国家/SKU 白名单边界、全租户急停（阻断外发/巡检止步/回执/审计）。
 */
import { describe, expect, it } from 'vitest';
import { AUTO_RELEASE_MATCH_SCORE, autonomyAllowsAutoSend, legacyModeToLevel, resolveAutonomyLevel } from '@firefly/shared';
import { buildServer } from '../src/server.js';
import { testEnv } from '../src/env.js';
import { MemoryRepository } from '../src/db/memory-repository.js';
import { auth, registerUser } from './helpers/app.js';
import { waitForWorkflow } from './helpers/workflows.js';
import type { MemoryWorkflowRunner } from '../src/workflows/runner.js';
import { saveAutopilotPolicy, getAutopilotPolicy, listApprovalItems } from '../src/workflows/autopilot.js';

describe('自治分级词汇与映射', () => {
  it('旧二级模式正确映射：SUPERVISED_BATCH→L1，FULL_AUTOPILOT→L3，缺省回落 L1', () => {
    expect(legacyModeToLevel('SUPERVISED_BATCH')).toBe('L1_DRAFT_REVIEW');
    expect(legacyModeToLevel('FULL_AUTOPILOT')).toBe('L3_FULL_AUTO');
    expect(resolveAutonomyLevel({ mode: 'SUPERVISED_BATCH' })).toBe('L1_DRAFT_REVIEW');
    expect(resolveAutonomyLevel({ mode: 'FULL_AUTOPILOT' })).toBe('L3_FULL_AUTO');
    expect(resolveAutonomyLevel({})).toBe('L1_DRAFT_REVIEW');
    expect(resolveAutonomyLevel({ autonomyLevel: 'L0_ADVISORY' })).toBe('L0_ADVISORY');
    // 新字段优先于旧 mode
    expect(resolveAutonomyLevel({ autonomyLevel: 'L2_WHITELIST_AUTO', mode: 'FULL_AUTOPILOT' })).toBe('L2_WHITELIST_AUTO');
  });

  it('放行判定矩阵：L0/L1 永不免批；L2 国家白名单；空名单安全默认；L3 免批', () => {
    // L0/L1 一律人工
    expect(autonomyAllowsAutoSend({ autonomyLevel: 'L0_ADVISORY' }, { countryCode: 'SA' })).toBe(false);
    expect(autonomyAllowsAutoSend({ autonomyLevel: 'L1_DRAFT_REVIEW' }, { countryCode: 'SA' })).toBe(false);
    // L2 名单内放行、越界拦截
    expect(autonomyAllowsAutoSend({ autonomyLevel: 'L2_WHITELIST_AUTO', whitelistCountries: ['SA'] }, { countryCode: 'SA' })).toBe(true);
    expect(autonomyAllowsAutoSend({ autonomyLevel: 'L2_WHITELIST_AUTO', whitelistCountries: ['SA'] }, { countryCode: 'US' })).toBe(false);
    // 空名单=什么都不自动（安全默认）
    expect(autonomyAllowsAutoSend({ autonomyLevel: 'L2_WHITELIST_AUTO', whitelistCountries: [] }, { countryCode: 'SA' })).toBe(false);
    // 国家缺失不免批
    expect(autonomyAllowsAutoSend({ autonomyLevel: 'L2_WHITELIST_AUTO', whitelistCountries: ['SA'] }, { countryCode: null })).toBe(false);
    // L3 免批
    expect(autonomyAllowsAutoSend({ autonomyLevel: 'L3_FULL_AUTO' }, { countryCode: 'US' })).toBe(true);
  });

  it('SKU 白名单是跨级别硬边界：无交集则 L2/L3 均不免批；留空不设限', () => {
    const base = { autonomyLevel: 'L3_FULL_AUTO' as const, whitelistSkus: ['tempered glass'] };
    expect(autonomyAllowsAutoSend(base, { countryCode: 'US', linkedProducts: ['Tempered Glass'] })).toBe(true);
    expect(autonomyAllowsAutoSend(base, { countryCode: 'US', linkedProducts: ['ceramic tiles'] })).toBe(false);
    expect(autonomyAllowsAutoSend(base, { countryCode: 'US', linkedProducts: [] })).toBe(false);
    // 未配置 SKU 名单则不设限
    expect(autonomyAllowsAutoSend({ autonomyLevel: 'L3_FULL_AUTO' }, { countryCode: 'US', linkedProducts: [] })).toBe(true);
  });

  it('首发匹配分门槛为文档定值 84', () => {
    expect(AUTO_RELEASE_MATCH_SCORE).toBe(84);
  });
});

describe('L3 授权门禁与策略审计', () => {
  it('未授权直切 L3 被 409 拒绝；未就绪或仅回填时间戳仍被拒绝；旧 mode 输入自动映射', async () => {
    const repository = new MemoryRepository();
    const app = await buildServer({ env: testEnv(), repository, seedAnboDemo: false });
    const user = await registerUser(app, 'l3-owner@anbo.test');
    const company = await repository.createCompany(user.principal as never, { legalName: '测试企业', displayName: '测试' });
    const p = user.principal as never;

    // 未授权直切 L3 → 拒绝
    await expect(saveAutopilotPolicy(repository, p, company.id, { autonomyLevel: 'L3_FULL_AUTO' })).rejects.toMatchObject({
      statusCode: 409,
      code: 'FULL_AUTO_REQUIRES_AUTHORIZATION',
    });

    await expect(
      saveAutopilotPolicy(repository, p, company.id, { autonomyLevel: 'L3_FULL_AUTO', authorizeFullAuto: true }),
    ).rejects.toMatchObject({ code: 'FULL_AUTO_NOT_READY' });
    await expect(
      saveAutopilotPolicy(repository, p, company.id, { autonomyLevel: 'L3_FULL_AUTO', fullAutoAuthorizedAt: new Date().toISOString() }),
    ).rejects.toMatchObject({ code: 'FULL_AUTO_REQUIRES_AUTHORIZATION' });
    // 旧 mode 输入映射为四级（读取兼容）
    const mapped = await saveAutopilotPolicy(repository, p, company.id, { mode: 'SUPERVISED_BATCH' });
    expect(mapped.autonomyLevel).toBe('L1_DRAFT_REVIEW');
    expect((mapped as Record<string, unknown>)['mode']).toBeUndefined();

    // 审计留痕包含级别
    const audits = await repository.listAudit(p, 20);
    const policyAudit = audits.find((a) => a.action === 'AUTOPILOT_POLICY_UPDATED');
    expect(policyAudit).toBeTruthy();
    expect((policyAudit?.after as Record<string, unknown>)?.['autonomyLevel']).toBeTruthy();

    await app.close();
  });
});

describe('全租户急停', () => {
  it('engage/lift 仓储往返 + 巡检入口止步 + 端点回执与审计', async () => {
    const repository = new MemoryRepository();
    const app = await buildServer({
      env: testEnv({ EMAIL_TOKEN_ENCRYPTION_KEY: 'test-encryption-key-for-autopilot-32b' }),
      repository,
      seedAnboDemo: false,
    });
    const user = await registerUser(app, 'estop-owner@anbo.test');
    const company = await repository.createCompany(user.principal as never, { legalName: '安玻电力设备有限公司', displayName: '安玻电力' });
    const p = user.principal as never;

    // 初始未生效
    expect(await repository.getTenantEmergencyStop(p)).toBeNull();

    // 端点触发急停——回执列明在途任务处置
    const engage = await app.inject({
      method: 'POST',
      url: '/api/v1/emergency-stop',
      headers: auth(user.token),
      payload: { reason: '测试急停' },
    });
    expect(engage.statusCode).toBe(200);
    const body = engage.json() as { engaged: boolean; receipt: { cancelledRuns: unknown[]; note: string } };
    expect(body.engaged).toBe(true);
    expect(body.receipt.cancelledRuns).toEqual([]);
    expect(body.receipt.note).toContain('急停已生效');

    // 仓储状态生效
    const stop = await repository.getTenantEmergencyStop(p);
    expect(stop?.reason).toBe('测试急停');

    // 巡检入口止步：run-once 完成但战报如实注明未执行任何动作
    const run = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/autopilot/run-once`,
      headers: auth(user.token),
      payload: {},
    });
    expect(run.statusCode).toBe(200);
    const { runId } = run.json() as { runId: string };
    const snap = await waitForWorkflow(app.workflowRunner as unknown as MemoryWorkflowRunner, runId);
    expect(snap.status).toBe('completed');
    const summary = (snap.output as { summary: { notes: string[]; syncedInbound: number } }).summary;
    expect(summary.syncedInbound).toBe(0);
    expect(summary.notes.some((n) => n.includes('全租户急停生效中'))).toBe(true);

    // 审计留痕
    const audits = await repository.listAudit(p, 20);
    expect(audits.some((a) => a.action === 'TENANT_EMERGENCY_STOP_ENGAGED')).toBe(true);

    // 解除急停
    const lift = await app.inject({ method: 'DELETE', url: '/api/v1/emergency-stop', headers: auth(user.token) });
    expect(lift.statusCode).toBe(200);
    expect(await repository.getTenantEmergencyStop(p)).toBeNull();
    expect((await repository.listAudit(p, 20)).some((a) => a.action === 'TENANT_EMERGENCY_STOP_LIFTED')).toBe(true);

    // 重复解除幂等回报
    const again = await app.inject({ method: 'DELETE', url: '/api/v1/emergency-stop', headers: auth(user.token) });
    expect((again.json() as { wasEngaged: boolean }).wasEngaged).toBe(false);

    await app.close();
  });
});

describe('L0 仅建议行为闸', () => {
  it('L0 级别下巡检不产生审批项，战报如实汇报建议抑制', async () => {
    const repository = new MemoryRepository();
    const app = await buildServer({
      env: testEnv({ EMAIL_TOKEN_ENCRYPTION_KEY: 'test-encryption-key-for-autopilot-32b' }),
      repository,
      seedAnboDemo: false,
    });
    const user = await registerUser(app, 'l0-owner@anbo.test');
    const company = await repository.createCompany(user.principal as never, { legalName: '安玻电力设备有限公司', displayName: '安玻电力' });
    const p = user.principal as never;

    // 启用托管但设为 L0 仅建议
    await saveAutopilotPolicy(repository, p, company.id, { enabled: true, autonomyLevel: 'L0_ADVISORY' });
    const policy = await getAutopilotPolicy(repository, p, company.id);
    expect(resolveAutonomyLevel(policy)).toBe('L0_ADVISORY');

    const run = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/autopilot/run-once`,
      headers: auth(user.token),
      payload: {},
    });
    const { runId } = run.json() as { runId: string };
    const snap = await waitForWorkflow(app.workflowRunner as unknown as MemoryWorkflowRunner, runId);
    expect(snap.status).toBe('completed');

    // L0 下零审批项落库
    const items = await listApprovalItems(repository, p, company.id);
    expect(items.length).toBe(0);

    await app.close();
  });
});
