import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { loadEnv } from '../src/env.js';
import type { Repository } from '../src/db/types.js';
import {
  getGlobalMarketPortfolio,
  isCountryInFocusRegions,
  pickNextCountryForAutopilotExplore,
  resolveCountryInputList,
  resolveCountryOrRegionInput,
  updateGlobalMarketPortfolio,
} from '../src/workflows/global-market-portfolio.js';
import { recommendCrossIndustryMarketsWithAi } from '../src/workflows/ai-demand-discovery.js';
import { enterpriseBrief } from '../src/workflows/enterprise-brief.js';
import { evaluateFullAutoReadiness } from '../src/workflows/autonomy-readiness.js';
import { listMarketAiPlaybooks } from '../src/workflows/market-ai-playbook.js';
import { createServerTools } from '../src/tools/index.js';
import type { Principal } from '@firefly/shared';
import { registerUser } from './helpers/app.js';
import { createDeterministicTestApp } from './helpers/deterministic.js';

describe('全球目标市场组合（249 国开放 + AI 推荐 + 人工调整 + 全球自动滚动拓展）', () => {
  let app: FastifyInstance;
  let repo: Repository;
  let owner: Principal;
  let ownerToken: string;
  let viewerToken: string;
  let companyId: string;

  beforeAll(async () => {
    const built = await createDeterministicTestApp();
    app = built.app;
    repo = built.repository;

    const reg = await registerUser(app, 'owner-gmp@test.local');
    owner = { ...reg.principal, role: reg.principal.role as Principal['role'] };
    ownerToken = reg.token;
    viewerToken = app.jwt.sign({
      tenantId: owner.tenantId,
      userId: randomUUID(),
      email: 'viewer-gmp@test.local',
      role: 'VIEWER',
    });

    const comp = await repo.createCompany(owner, {
      displayName: '测试光伏设备厂',
      legalName: '测试光伏设备有限公司',
      industry: '新能源设备制造',
    });
    companyId = comp.id;
  });

  it('跨产品缓存隔离，软件服务不套用制造业推荐，历史勘探不能授权自动选国', async () => {
    const comp = await repo.createCompany(owner, { legalName: '多业务测试企业', displayName: '多业务测试企业' });
    const sw = await recommendCrossIndustryMarketsWithAi(repo, owner, comp.id, undefined, { productName: '财务软件' });
    expect(sw.offeringMode).toBe('SOFTWARE_SERVICE');
    expect(JSON.stringify(sw.recommendedMarkets)).not.toMatch(/整机|工厂|设备分销/);
    const pv = await recommendCrossIndustryMarketsWithAi(repo, owner, comp.id, undefined, { productName: '光伏组件', cacheOnly: true });
    expect(pv.productName).toBe('光伏组件');
    await repo.updateWorkspaceRecord(owner, comp.id, 'DISCOVERY_FRONTIER', 'previous', { countryCode: 'DE', totalRounds: 1 });
    expect(await pickNextCountryForAutopilotExplore(repo, owner, comp.id)).toBeNull();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('支持全球 249 国代码、中英文名、简称及大洲区域包解析并排除 CN', () => {
    expect(resolveCountryOrRegionInput('CL')).toEqual(['CL']);
    expect(resolveCountryOrRegionInput('智利')).toEqual(['CL']);
    expect(resolveCountryOrRegionInput('Chile')).toEqual(['CL']);
    expect(resolveCountryOrRegionInput('波兰')).toEqual(['PL']);
    expect(resolveCountryOrRegionInput('土耳其')).toEqual(['TR']);
    expect(resolveCountryOrRegionInput('哈萨克斯坦')).toEqual(['KZ']);
    expect(resolveCountryOrRegionInput('阿联酋')).toEqual(['AE']);
    expect(resolveCountryOrRegionInput('CN')).toEqual([]);

    const latam = resolveCountryOrRegionInput('拉美');
    expect(latam).toEqual(expect.arrayContaining(['BR', 'MX', 'CL', 'CO', 'PE']));

    const batch = resolveCountryInputList(['智利', '波兰', '中东', '火星国']);
    expect(batch.codes).toEqual(expect.arrayContaining(['CL', 'PL', 'SA', 'AE', 'OM']));
    expect(batch.unknown).toEqual(['火星国']);

    expect(isCountryInFocusRegions('PL', ['欧洲'])).toBe(true);
    expect(isCountryInFocusRegions('CL', ['欧洲'])).toBe(false);
    expect(isCountryInFocusRegions('CL', ['拉美'])).toBe(true);
    expect(isCountryInFocusRegions('KE', [])).toBe(true);
  });

  it('支持任意国家增删、优先级、暂停/恢复、永久排除，且 AI 推荐与一键采纳严格避开排除名单', async () => {
    // 1. 先添加冷门国家并拉黑 DE
    const res1 = await updateGlobalMarketPortfolio(repo, owner, companyId, {
      addCountries: ['智利', '波兰', '土耳其'],
      addPriority: 'HIGH',
      excludeCountries: ['德国'],
    });
    expect(res1.portfolio.entries.filter((e) => e.status === 'ACTIVE').map((e) => e.countryCode)).toEqual(
      expect.arrayContaining(['CL', 'PL', 'TR']),
    );
    expect(res1.portfolio.entries.find((e) => e.countryCode === 'DE')?.status).toBe('EXCLUDED');

    // 2. AI 推荐（含兜底基线）必须自动剔除被永久排除的 DE
    const rec = await recommendCrossIndustryMarketsWithAi(repo, owner, companyId, undefined, { forceRefresh: true });
    expect(rec.recommendedMarkets.some((m) => m.countryCode === 'DE')).toBe(false);

    // 3. 一键采纳 AI 推荐必须跳过已排除的 DE
    const res2 = await updateGlobalMarketPortfolio(repo, owner, companyId, { adoptAiRecommended: true });
    expect(res2.portfolio.entries.find((e) => e.countryCode === 'DE')?.status).toBe('EXCLUDED');
    expect(res2.portfolio.entries.filter((e) => e.status === 'ACTIVE').length).toBeGreaterThanOrEqual(4);

    // 4. 暂停、调整优先级、联动 enterpriseBrief / autonomy-readiness / 分国打法
    await updateGlobalMarketPortfolio(repo, owner, companyId, {
      pauseCountries: ['TR'],
      setPriorities: [{ country: 'CL', priority: 'HIGH' }],
    });
    const brief = await enterpriseBrief(repo, owner, companyId);
    expect(brief.marketPortfolio?.activeCount).toBeGreaterThanOrEqual(3);
    expect(brief.marketPortfolio?.pausedCount).toBe(1);
    expect(brief.marketPortfolio?.excludedCount).toBe(1);

    const readiness = await evaluateFullAutoReadiness(repo, owner, companyId);
    const marketCheck = readiness.checks.find((c) => c.key === 'target_market_ready');
    expect(marketCheck?.passed).toBe(true);

    const playbooks = await listMarketAiPlaybooks(repo, owner, companyId);
    expect(playbooks.playbooks.some((p) => p.countryCode === 'CL' && p.targetState === 'ACTIVE')).toBe(true);
    expect(playbooks.playbooks.some((p) => p.countryCode === 'DE')).toBe(false);
  });

  it('托管自动选国按优先级推进，且在 GLOBAL_AUTO 模式下饱和后自动按区域范围滚动拓展新国', async () => {
    const comp2 = await repo.createCompany(owner, {
      displayName: '全球滚动测试企业',
      legalName: '全球滚动测试有限公司',
      industry: '精密激光设备',
    });

    await updateGlobalMarketPortfolio(repo, owner, comp2.id, {
      rolloutMode: 'GLOBAL_AUTO',
      focusRegions: ['欧洲'],
      addCountries: ['PL'],
      addPriority: 'HIGH',
      excludeCountries: ['DE'],
    });

    // 1. 尚无勘探图谱时，先选中 ACTIVE 高优国 PL
    const pick1 = await pickNextCountryForAutopilotExplore(repo, owner, comp2.id);
    expect(pick1?.countryCode).toBe('PL');
    expect(pick1?.autoExpanded).toBe(false);

    // 2. 模拟 PL 已探索完毕（无 PENDING 切片）
    await repo.updateWorkspaceRecord(owner, comp2.id, 'DISCOVERY_FRONTIER', 'laser::PL', {
      countryCode: 'PL',
      totalRounds: 3,
      totalUniqueProspects: 40,
      promotedCount: 10,
      slices: [{ id: 's1', status: 'EXHAUSTED' }],
    });

    // 3. 此时 GLOBAL_AUTO 应自动在「欧洲」内拓展下一个新国家，且严格跳过已排除的 DE
    const pick2 = await pickNextCountryForAutopilotExplore(repo, owner, comp2.id);
    expect(pick2).not.toBeNull();
    expect(pick2?.autoExpanded).toBe(true);
    expect(pick2?.countryCode).not.toBe('PL');
    expect(pick2?.countryCode).not.toBe('DE');
    expect(isCountryInFocusRegions(pick2!.countryCode, ['欧洲'])).toBe(true);

    const after = await getGlobalMarketPortfolio(repo, owner, comp2.id);
    const expandedEntry = after.entries.find((e) => e.countryCode === pick2!.countryCode);
    expect(expandedEntry?.source).toBe('GLOBAL_ROLLOUT');
    expect(expandedEntry?.status).toBe('ACTIVE');
  });

  it('HTTP 接口 /market-portfolio 鉴权、读、写与对话工具 global_market_portfolio_manage 全链路可用', async () => {
    const getRes = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${companyId}/market-portfolio`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(getRes.statusCode).toBe(200);
    const getBody = getRes.json();
    expect(Array.isArray(getBody.regionPacks)).toBe(true);
    expect(getBody.portfolio.entries.length).toBeGreaterThan(0);

    // VIEWER 无写权限 -> 403
    const viewerPut = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${companyId}/market-portfolio`,
      headers: { authorization: `Bearer ${viewerToken}` },
      payload: { rolloutMode: 'GLOBAL_AUTO' },
    });
    expect(viewerPut.statusCode).toBe(403);

    // OWNER 切换 GLOBAL_AUTO 并批量加入挪威
    const ownerPut = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${companyId}/market-portfolio`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { rolloutMode: 'GLOBAL_AUTO', addCountries: ['挪威'], focusRegions: [] },
    });
    expect(ownerPut.statusCode).toBe(200);
    expect(ownerPut.json().portfolio.rolloutMode).toBe('GLOBAL_AUTO');
    expect(ownerPut.json().portfolio.entries.some((e: { countryCode: string }) => e.countryCode === 'NO')).toBe(true);

    // 对话工具 global_market_portfolio_manage 正常注册并可执行
    const tools = createServerTools();
    const tool = tools.find((t) => t.name === 'global_market_portfolio_manage');
    expect(tool).toBeDefined();
    const toolRes = await tool!.execute(
      {
        repository: repo,
        principal: owner,
        companyId,
        env: loadEnv({
          ...process.env,
          NODE_ENV: 'test',
          STORAGE_BACKEND: 'memory',
          JWT_SECRET: 'global-market-portfolio-test-secret-32chars',
          REDIS_URL: '',
          POSTGRES_URL: '',
          DATABASE_URL: '',
        }),
        workflowRunner: {} as never,
      },
      {
        action: 'add',
        countries: ['哈萨克斯坦'],
        priority: 'HIGH',
      },
    );
    expect(toolRes.summary).toContain('哈萨克斯坦');
    expect(toolRes.ui?.length).toBeGreaterThanOrEqual(2);
  });
});
