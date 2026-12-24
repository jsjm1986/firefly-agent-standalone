/**
 * 调查能力工具集测试（重构计划 1.1 验收：工具级单测+证据强制锚定负例测试）。
 *
 * 核心守卫行为：
 * - register_candidate 三道闸：信息源机械拦截/证据逐字锚定/去重——任一破位候选即不得入池；
 * - qualify 须先有一手材料，无 AI 时维度全未知（诚实缺口非伪造评估）；
 * - 计划死亡假设必须带死因；sufficiency 清单校验。
 */
import { describe, expect, it } from 'vitest';
import { FakeModelGateway, seedAnboDemo } from '@firefly/domain';
import type { ChatProvider } from '@firefly/harness';
import { createServerTools, type ServerToolContext } from '../src/tools/index.js';
import { createInvestigation, INVESTIGATION_KIND } from '../src/tools/investigate.js';
import { createMemoryMeteringStore } from '../src/model/metering.js';
import { testEnv } from '../src/env.js';
import { createTestApp, registerUser } from './helpers/app.js';

function findTool(tools: ReturnType<typeof createServerTools>, name: string) {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`工具未注册：${name}`);
  return tool;
}

const MATERIAL =
  'WeMott GmbH ist ein deutscher Importeur und Grosshaendler fuer elektrische Nutzfahrzeuge. ' +
  'Das Unternehmen vertreibt Lastendreiräder und kleine Lieferwagen an Kommunen und Logistikbetriebe in ganz Deutschland.';

function fakeWebTools() {
  return {
    async searchWeb(opts: { query: string }) {
      return [
        {
          title: 'WeMott GmbH – Elektro-Nutzfahrzeuge Importeur',
          url: 'https://wemott.example.de/',
          snippet: MATERIAL,
          summary: MATERIAL,
          rerankScore: 0.9,
          authority: 5,
        },
        {
          title: 'Beschluss der Sitzung des Gemeinderats',
          url: 'https://ratsinfo.lauchringen.de/session/123',
          snippet: 'Der Gemeinderat beschließt die Beschaffung von Fahrzeugen fuer den Bauhof.',
          summary: 'Gemeinderat Beschluss',
          rerankScore: 0.8,
          authority: 6,
        },
      ];
    },
    async fetchUrl(url: string) {
      if (url.includes('wemott')) return { title: 'WeMott GmbH', content: MATERIAL.repeat(3) };
      if (url.includes('empty')) return { title: 'leer', content: '' };
      return { title: 'Seite', content: 'irrelevant content without useful information but long enough to pass minimum length checks' };
    },
  };
}

/** 非 FakeChatProvider 实例的脚本化 provider——isRealProvider 判定为真，用于走通 AI 路径。 */
function scriptedProvider(content: string): ChatProvider {
  return {
    name: 'scripted-test',
    async chat() {
      return { content };
    },
  } as unknown as ChatProvider;
}

async function fixture(opts?: { webTools?: ReturnType<typeof fakeWebTools>; chatProvider?: ChatProvider }) {
  const app = await createTestApp();
  const user = await registerUser(app.app);
  const principal = { ...user.principal, role: 'OWNER' as const };
  const seeded = await seedAnboDemo(app.repository as never, principal as never);
  const ctx: ServerToolContext = {
    principal,
    companyId: seeded.company.id,
    threadId: 'investigate-test',
    env: testEnv(),
    repository: app.repository,
    metering: createMemoryMeteringStore(),
    workflowRunner: app.workflowRunner,
    modelGateway: new FakeModelGateway(),
    ...(opts?.webTools ? { deepseekWebTools: opts.webTools as never } : {}),
    ...(opts?.chatProvider ? { chatProvider: opts.chatProvider } : {}),
  };
  const tools = createServerTools();
  const inv = await createInvestigation(app.repository, principal, seeded.company.id, {
    goal: '德国市场找电动三轮车买家',
    scope: { countryCode: 'DE', productName: '电动三轮车' },
  });
  return { ...app, principal, seeded, ctx, tools, investigationKey: inv.investigationKey };
}

/** 批次 B 合法流程辅助：先资格研判拿 ID（登记必经闸）。 */
async function qualifyFor(f: Awaited<ReturnType<typeof fixture>>, legalName: string, domain: string, url: string): Promise<string> {
  const q = await findTool(f.tools, 'investigate_qualify').execute(f.ctx, {
    investigationKey: f.investigationKey,
    candidate: { legalName, domain, url },
  });
  const id = (q.output as { qualificationId?: string }).qualificationId;
  if (!id) throw new Error('qualify 未返回 qualificationId');
  return id;
}

describe('调查能力工具集', () => {
  it('十二工具全部注册进 server 工具表', async () => {
    const tools = createServerTools();
    for (const name of [
      'investigate_start',
      'investigate_plan',
      'investigate_web_search',
      'investigate_fetch_page',
      'investigate_classify_source',
      'investigate_company_deepdive',
      'investigate_supply_chain',
      'investigate_procurement',
      'investigate_qualify',
      'investigate_register_candidate',
      'investigate_register_source',
      'investigate_note_gap',
      'investigate_sufficiency',
    ])
      expect(findTool(tools, name).name).toBe(name);
  });

  it('investigate_start 创建调查记录并返回可用键', async () => {
    const f = await fixture({ webTools: fakeWebTools() });
    const tool = findTool(f.tools, 'investigate_start');
    const result = await tool.execute(f.ctx, { goal: '法国市场找叉车经销商', countryCode: 'FR', productName: '叉车' });
    const out = result.output as { investigationKey: string; frontierKey: string };
    expect(out.investigationKey).toMatch(/^inv-/);
    expect(out.frontierKey).toBe('FR::叉车');
    const rows = await f.repository.listWorkspaceRecords(f.principal, f.seeded.company.id, INVESTIGATION_KIND, out.investigationKey);
    expect(rows.length).toBe(1);
    expect((rows[0]!.data as unknown as { status: string }).status).toBe('RUNNING');
  });

  it('方向放弃必须带死因（二次回放实证：schema 无字段致 agent 只能重写 rationale）', async () => {
    const f = await fixture({ webTools: fakeWebTools() });
    const plan = findTool(f.tools, 'investigate_plan');
    // 无死因的放弃方向——拒绝。
    const rejected = await plan
      .execute(f.ctx, {
        investigationKey: f.investigationKey,
        hypotheses: [{ statement: 'h', rationale: 'r', status: 'OPEN' }],
        directions: [{ label: '冷链渠道', rationale: '初始假设', status: 'ABANDONED', priority: 3 }],
      })
      .catch((e: Error) => ({ error: e.message }));
    expect(String((rejected as { error?: string }).error ?? '')).toContain('死因');
    // 带死因——落库且 deathReason 持久化。
    const ok = await plan.execute(f.ctx, {
      investigationKey: f.investigationKey,
      hypotheses: [{ statement: 'h', rationale: 'r', status: 'OPEN' }],
      directions: [
        {
          label: '冷链渠道',
          rationale: '初始假设',
          status: 'ABANDONED',
          priority: 3,
          deathReason: '德国该细分被拖车与厢式车厂商主导，无冷藏电动三轮经销渠道',
        },
      ],
    });
    expect((ok.output as { error?: string }).error).toBeUndefined();
    const rows = await f.repository.listWorkspaceRecords(f.principal, f.seeded.company.id, INVESTIGATION_KIND, f.investigationKey);
    const dirs = (rows[0]!.data as unknown as { plan: { directions: { deathReason?: string }[] } }).plan.directions;
    expect(dirs[0]!.deathReason).toContain('拖车');
  });

  it('investigationKey 省略时自动回填线程 id（生产回放实证：冗余参数即故障源）', async () => {
    const f = await fixture({ webTools: fakeWebTools() });
    // 生产形态：调查记录键 = 线程 id。构造键=ctx.threadId 的调查记录模拟调查线程内执行。
    const threadKey = f.ctx.threadId!;
    const inv = await createInvestigation(f.repository, f.principal, f.seeded.company.id, {
      goal: '德国市场找电动三轮车买家',
      scope: { countryCode: 'DE' },
      investigationKey: threadKey,
    });
    expect(inv.investigationKey).toBe(threadKey);
    const plan = findTool(f.tools, 'investigate_plan');
    // 不传 investigationKey——应自动回填 ctx.threadId 归账成功（非校验失败）。
    const result = await plan.execute(f.ctx, {
      hypotheses: [{ statement: '德国存在电动三轮进口商', rationale: 'D1 验证对象', status: 'OPEN' }],
      directions: [{ label: '经销商方向', rationale: '最短成交路径', status: 'ACTIVE', priority: 1 }],
    });
    expect((result.output as { error?: string }).error).toBeUndefined();
    const rows = await f.repository.listWorkspaceRecords(f.principal, f.seeded.company.id, INVESTIGATION_KIND, threadKey);
    expect((rows[0]!.data as unknown as { plan?: { directions?: unknown[] } }).plan?.directions?.length).toBe(1);
    // 显式传 key 仍优先（跨调查归账兼容路径）。
    const result2 = await plan.execute(f.ctx, {
      investigationKey: f.investigationKey,
      hypotheses: [{ statement: '显式键归账', rationale: '兼容验证', status: 'OPEN' }],
      directions: [{ label: '显式方向', rationale: '兼容验证', status: 'OPEN', priority: 2 }],
    });
    expect((result2.output as { error?: string }).error).toBeUndefined();
    const rows2 = await f.repository.listWorkspaceRecords(f.principal, f.seeded.company.id, INVESTIGATION_KIND, f.investigationKey);
    expect((rows2[0]!.data as unknown as { plan?: { directions?: unknown[] } }).plan?.directions?.length).toBe(1);
  });

  it('web_search 结果入证据缓存且信息源带机械判别提示', async () => {
    const f = await fixture({ webTools: fakeWebTools() });
    const tool = findTool(f.tools, 'investigate_web_search');
    const result = await tool.execute(f.ctx, {
      investigationKey: f.investigationKey,
      query: 'elektrische Lastendreiräder Importeur Deutschland',
      count: 5,
    });
    const out = result.output as { results: { url: string; blockedAsSource: boolean }[] };
    expect(out.results.length).toBe(2);
    const ratsinfo = out.results.find((r) => r.url.includes('ratsinfo'));
    expect(ratsinfo?.blockedAsSource).toBe(true);
    const wemott = out.results.find((r) => r.url.includes('wemott'));
    expect(wemott?.blockedAsSource).toBe(false);
    // 证据缓存落库
    const rows = await f.repository.listWorkspaceRecords(f.principal, f.seeded.company.id, INVESTIGATION_KIND, f.investigationKey);
    const data = rows[0]!.data as unknown as { evidenceCache: { url: string; kind: string }[]; counters: { searches: number } };
    expect(data.evidenceCache.length).toBe(2);
    expect(data.evidenceCache.every((e) => e.kind === 'search_snippet')).toBe(true);
    expect(data.counters.searches).toBe(1);
  });

  it('fetch_page 抓取正文入缓存为 page 类；空页如实不报证据', async () => {
    const f = await fixture({ webTools: fakeWebTools() });
    const tool = findTool(f.tools, 'investigate_fetch_page');
    const ok = await tool.execute(f.ctx, { investigationKey: f.investigationKey, url: 'https://wemott.example.de/' });
    expect((ok.output as { ok: boolean }).ok).toBe(true);
    const empty = await tool.execute(f.ctx, { investigationKey: f.investigationKey, url: 'https://empty.example.de/' });
    expect((empty.output as { ok: boolean }).ok).toBe(false);
    const rows = await f.repository.listWorkspaceRecords(f.principal, f.seeded.company.id, INVESTIGATION_KIND, f.investigationKey);
    const data = rows[0]!.data as unknown as { evidenceCache: { url: string; kind: string }[] };
    expect(data.evidenceCache.filter((e) => e.kind === 'page').length).toBe(1);
    expect(data.evidenceCache.some((e) => e.url.includes('empty'))).toBe(false);
  });

  it('锚定负例一（批次 B 语义升级）：未抓取即无法研判——闸零+材料闸联合封闭凭空登记路径', async () => {
    const f = await fixture({ webTools: fakeWebTools() });
    // 批次 B 后「无抓取直接登记」在逻辑上已不可能：闸零要求研判 ID，而 qualify 自身要求已抓取材料——
    // 原「证据缓存无记录」场景被前移到 qualify 阶段封闭。本测试验证该联合封闭性。
    await expect(
      findTool(f.tools, 'investigate_qualify').execute(f.ctx, {
        investigationKey: f.investigationKey,
        candidate: { legalName: 'WeMott GmbH', domain: 'wemott.example.de', url: 'https://wemott.example.de/' },
      }),
    ).rejects.toThrow(/尚未抓取/);
    // 无研判 ID 直接登记——闸零拒绝
    await expect(
      findTool(f.tools, 'investigate_register_candidate').execute(f.ctx, {
        investigationKey: f.investigationKey,
        candidate: {
          legalName: 'WeMott GmbH',
          countryCode: 'DE',
          domain: 'wemott.example.de',
          summary: '德国电动车进口商',
          sourceName: '官网',
          sourceUrl: 'https://wemott.example.de/',
          evidenceQuote: 'Importeur und Grosshaendler fuer elektrische Nutzfahrzeuge',
          qualificationId: '00000000-0000-0000-0000-000000000000',
        },
      }),
    ).rejects.toThrow(/资格研判/);
  });

  it('锚定负例二：quote 非材料逐字切片（转述/编造/翻译）——拒绝登记', async () => {
    const f = await fixture({ webTools: fakeWebTools() });
    await findTool(f.tools, 'investigate_fetch_page').execute(f.ctx, {
      investigationKey: f.investigationKey,
      url: 'https://wemott.example.de/',
    });
    const tool = findTool(f.tools, 'investigate_register_candidate');
    const qid = await qualifyFor(f, 'WeMott GmbH', 'wemott.example.de', 'https://wemott.example.de/');
    // 编造（材料中不存在的中文转述）
    await expect(
      tool.execute(f.ctx, {
        investigationKey: f.investigationKey,
        candidate: {
          legalName: 'WeMott GmbH',
          countryCode: 'DE',
          domain: 'wemott.example.de',
          summary: '德国电动车进口商',
          sourceName: '官网',
          sourceUrl: 'https://wemott.example.de/',
          evidenceQuote: '该公司是德国最大的电动三轮车进口商',
          qualificationId: qid,
        },
      }),
    ).rejects.toThrow(/逐字切片/);
    // 近真但篡改（材料原词被改写）
    await expect(
      tool.execute(f.ctx, {
        investigationKey: f.investigationKey,
        candidate: {
          legalName: 'WeMott GmbH',
          countryCode: 'DE',
          domain: 'wemott.example.de',
          summary: '德国电动车进口商',
          sourceName: '官网',
          sourceUrl: 'https://wemott.example.de/',
          evidenceQuote: 'Importeur und Grosshaendler fuer elektrische Luxusfahrzeuge',
          qualificationId: qid,
        },
      }),
    ).rejects.toThrow(/逐字切片/);
  });

  it('信息源机械拦截：ratsinfo 议事系统域名拒绝入候选池', async () => {
    const f = await fixture({ webTools: fakeWebTools() });
    await findTool(f.tools, 'investigate_web_search').execute(f.ctx, { investigationKey: f.investigationKey, query: 'test', count: 3 });
    // 批次 B 合法流程：先研判（议事系统亦可被研判——拦截发生在登记闸一非研判环节）
    const qid = await qualifyFor(f, 'Gemeinde Lauchringen', 'ratsinfo.lauchringen.de', 'https://ratsinfo.lauchringen.de/session/123');
    const tool = findTool(f.tools, 'investigate_register_candidate');
    await expect(
      tool.execute(f.ctx, {
        investigationKey: f.investigationKey,
        candidate: {
          legalName: 'Gemeinde Lauchringen',
          countryCode: 'DE',
          domain: 'ratsinfo.lauchringen.de',
          summary: '市政议事记录提到采购车辆',
          sourceName: '议事系统',
          sourceUrl: 'https://ratsinfo.lauchringen.de/session/123',
          evidenceQuote: 'Der Gemeinderat beschließt die Beschaffung',
          qualificationId: qid,
        },
      }),
    ).rejects.toThrow(/MUNICIPAL_SYSTEM|信息源/);
  });

  it('正道全通：抓取→逐字引文→登记入池，stage 按材料性质推导为 WEBSITE_DEEP_AI', async () => {
    const f = await fixture({ webTools: fakeWebTools() });
    await findTool(f.tools, 'investigate_fetch_page').execute(f.ctx, {
      investigationKey: f.investigationKey,
      url: 'https://wemott.example.de/',
    });
    const qid = await qualifyFor(f, 'WeMott GmbH', 'wemott.example.de', 'https://wemott.example.de/');
    const tool = findTool(f.tools, 'investigate_register_candidate');
    const result = await tool.execute(f.ctx, {
      investigationKey: f.investigationKey,
      candidate: {
        legalName: 'WeMott GmbH',
        countryCode: 'DE',
        domain: 'wemott.example.de',
        summary: '德国电动商用车进口商，服务市政与物流',
        sourceName: '官网',
        sourceUrl: 'https://wemott.example.de/',
        evidenceQuote: 'Importeur und Grosshaendler fuer elektrische Nutzfahrzeuge',
        qualificationId: qid,
      },
    });
    const out = result.output as { ok: boolean; stage: string };
    expect(out.ok).toBe(true);
    expect(out.stage).toBe('WEBSITE_DEEP_AI');
    // pool 落库验证
    const pool = await f.repository.listWorkspaceRecords(f.principal, f.seeded.company.id, 'PROSPECT_POOL', 'DE::电动三轮车');
    const items = (pool[0]!.data as { items: { legalName: string; aiEvidenceQuote: string }[] }).items;
    expect(items.length).toBe(1);
    expect(items[0]!.legalName).toBe('WeMott GmbH');
    expect(items[0]!.aiEvidenceQuote).toContain('Importeur und Grosshaendler');
  });

  it('批次 B：未执行资格研判直接登记即拒——verdict/score 禁止自报（方案 4.2 零研判不能产生高分）', async () => {
    const f = await fixture({ webTools: fakeWebTools() });
    await findTool(f.tools, 'investigate_fetch_page').execute(f.ctx, {
      investigationKey: f.investigationKey,
      url: 'https://wemott.example.de/',
    });
    const tool = findTool(f.tools, 'investigate_register_candidate');
    // 内存负例原型：未研判自报 QUALIFIED_BUYER 97 分——必须被拒
    await expect(
      tool.execute(f.ctx, {
        investigationKey: f.investigationKey,
        candidate: {
          legalName: 'WeMott GmbH',
          countryCode: 'DE',
          domain: 'wemott.example.de',
          summary: '德国电动商用车进口商',
          sourceName: '官网',
          sourceUrl: 'https://wemott.example.de/',
          evidenceQuote: 'Importeur und Grosshaendler fuer elektrische Nutzfahrzeuge',
          verdict: 'QUALIFIED_BUYER',
          matchScore: 97,
        },
      }),
    ).rejects.toThrow(/资格研判|qualification/i);
  });

  it('批次 B：研判持久化+登记引用研判 ID——verdict/score 取自研判记录而非自报', async () => {
    const f = await fixture({ webTools: fakeWebTools() });
    await findTool(f.tools, 'investigate_fetch_page').execute(f.ctx, {
      investigationKey: f.investigationKey,
      url: 'https://wemott.example.de/',
    });
    // 先研判（无 AI 路径——UNVERIFIED 亦系合法研判结论）
    const qual = await findTool(f.tools, 'investigate_qualify').execute(f.ctx, {
      investigationKey: f.investigationKey,
      candidate: { legalName: 'WeMott GmbH', domain: 'wemott.example.de', url: 'https://wemott.example.de/' },
    });
    const qualOut = qual.output as { qualificationId?: string; verdict: string };
    expect(qualOut.qualificationId).toBeTruthy();
    // 研判记录持久化可查证
    const invRows = await f.repository.listWorkspaceRecords(f.principal, f.seeded.company.id, INVESTIGATION_KIND, f.investigationKey);
    const quals = (invRows[0]!.data as unknown as { qualifications?: Array<{ id: string; verdict: string }> }).qualifications ?? [];
    expect(quals.length).toBe(1);
    expect(quals[0]!.id).toBe(qualOut.qualificationId);
    // 登记引用研判 ID——即使自报 97 分 QUALIFIED_BUYER，落库须为研判记录值（UNVERIFIED/0）
    const reg = await findTool(f.tools, 'investigate_register_candidate').execute(f.ctx, {
      investigationKey: f.investigationKey,
      candidate: {
        legalName: 'WeMott GmbH',
        countryCode: 'DE',
        domain: 'wemott.example.de',
        summary: '德国电动商用车进口商',
        sourceName: '官网',
        sourceUrl: 'https://wemott.example.de/',
        evidenceQuote: 'Importeur und Grosshaendler fuer elektrische Nutzfahrzeuge',
        qualificationId: qualOut.qualificationId,
        verdict: 'QUALIFIED_BUYER',
        matchScore: 97,
      },
    });
    const regOut = reg.output as { ok: boolean };
    expect(regOut.ok).toBe(true);
    const pool = await f.repository.listWorkspaceRecords(f.principal, f.seeded.company.id, 'PROSPECT_POOL', 'DE::电动三轮车');
    const items = (pool[0]!.data as { items: Array<{ aiVerdict: string; matchScore: number }> }).items;
    expect(items[0]!.aiVerdict).toBe('UNVERIFIED');
    expect(items[0]!.matchScore).not.toBe(97);
  });

  it('批次 B：张冠李戴拦截——研判 A 企业的 ID 不得用于登记 B 企业', async () => {
    const f = await fixture({ webTools: fakeWebTools() });
    await findTool(f.tools, 'investigate_fetch_page').execute(f.ctx, {
      investigationKey: f.investigationKey,
      url: 'https://wemott.example.de/',
    });
    const qual = await findTool(f.tools, 'investigate_qualify').execute(f.ctx, {
      investigationKey: f.investigationKey,
      candidate: { legalName: 'WeMott GmbH', domain: 'wemott.example.de', url: 'https://wemott.example.de/' },
    });
    const qid = (qual.output as { qualificationId?: string }).qualificationId;
    await expect(
      findTool(f.tools, 'investigate_register_candidate').execute(f.ctx, {
        investigationKey: f.investigationKey,
        candidate: {
          legalName: '完全不同的另一家企业',
          countryCode: 'DE',
          summary: '试图借用他人研判登记',
          sourceName: '官网',
          sourceUrl: 'https://wemott.example.de/',
          evidenceQuote: 'Importeur und Grosshaendler fuer elektrische Nutzfahrzeuge',
          qualificationId: qid,
        },
      }),
    ).rejects.toThrow(/主体|不一致| mismatch/i);
  });

  it('去重闸：同域名二次登记返回 duplicate 不入池', async () => {
    const f = await fixture({ webTools: fakeWebTools() });
    await findTool(f.tools, 'investigate_fetch_page').execute(f.ctx, {
      investigationKey: f.investigationKey,
      url: 'https://wemott.example.de/',
    });
    const qid = await qualifyFor(f, 'WeMott GmbH', 'wemott.example.de', 'https://wemott.example.de/');
    const tool = findTool(f.tools, 'investigate_register_candidate');
    const candidate = {
      legalName: 'WeMott GmbH',
      countryCode: 'DE',
      domain: 'wemott.example.de',
      summary: '德国电动商用车进口商',
      sourceName: '官网',
      sourceUrl: 'https://wemott.example.de/',
      evidenceQuote: 'Importeur und Grosshaendler fuer elektrische Nutzfahrzeuge',
      qualificationId: qid,
    };
    await tool.execute(f.ctx, { investigationKey: f.investigationKey, candidate });
    const second = await tool.execute(f.ctx, { investigationKey: f.investigationKey, candidate });
    expect((second.output as { duplicate: boolean }).duplicate).toBe(true);
    const pool = await f.repository.listWorkspaceRecords(f.principal, f.seeded.company.id, 'PROSPECT_POOL', 'DE::电动三轮车');
    expect((pool[0]!.data as { items: unknown[] }).items.length).toBe(1);
  });

  it('批次 A-2：收尾计数以池中唯一企业为准，新增/去重/研判分别展示', async () => {
    const f = await fixture({ webTools: fakeWebTools() });
    await findTool(f.tools, 'investigate_fetch_page').execute(f.ctx, {
      investigationKey: f.investigationKey,
      url: 'https://wemott.example.de/',
    });
    const tool = findTool(f.tools, 'investigate_register_candidate');
    const qid1 = await qualifyFor(f, 'WeMott GmbH', 'wemott.example.de', 'https://wemott.example.de/');
    const qid2 = await qualifyFor(f, 'WeMott Servicepartner GmbH', 'wemott-service.example.de', 'https://wemott.example.de/');
    const wemott = {
      legalName: 'WeMott GmbH',
      countryCode: 'DE',
      domain: 'wemott.example.de',
      summary: '德国电动商用车进口商',
      sourceName: '官网',
      sourceUrl: 'https://wemott.example.de/',
      evidenceQuote: 'Importeur und Grosshaendler fuer elektrische Nutzfahrzeuge',
      qualificationId: qid1,
    };
    const partner = {
      legalName: 'WeMott Servicepartner GmbH',
      countryCode: 'DE',
      domain: 'wemott-service.example.de',
      summary: '配套服务伙伴',
      sourceName: '官网',
      sourceUrl: 'https://wemott.example.de/',
      evidenceQuote: 'Lastendreiräder und kleine Lieferwagen',
      qualificationId: qid2,
    };
    await tool.execute(f.ctx, { investigationKey: f.investigationKey, candidate: wemott });
    await tool.execute(f.ctx, { investigationKey: f.investigationKey, candidate: partner });
    // 重复登记 WeMott——去重拦截（应计入 deduped 而非新增）
    const dup = await tool.execute(f.ctx, { investigationKey: f.investigationKey, candidate: wemott });
    expect((dup.output as { duplicate: boolean }).duplicate).toBe(true);

    const fin = await findTool(f.tools, 'investigate_sufficiency').execute(f.ctx, {
      investigationKey: f.investigationKey,
      checklist: {
        directionsCoverage: '经销商方向完成',
        evidenceQuality: '全部候选逐字锚定',
        gapsDeclared: false,
        deathRecorded: false,
      },
      summary: '计数口径验证收尾',
    });
    const counts = (fin.output as { finalCounts: Record<string, number> }).finalCounts;
    // 方案纪律：以已提交的唯一记录计数——池中 2 家唯一企业（非「登记动作 2 次+报告写 3」式误判）
    expect(counts['poolUnique']).toBe(2);
    // 批次 B 后 verdict 取自研判记录——无 AI 环境全 UNVERIFIED（诚实未知）：
    // buyers/partners 分类计数为零系正确口径，自报 QUALIFIED_BUYER 已不可伪造
    expect(counts['poolBuyers']).toBe(0);
    expect(counts['poolPartners']).toBe(0);
    // 分别展示：本调查新增 2、去重拦截 1
    expect(counts['registered']).toBe(2);
    expect(counts['deduped']).toBe(1);
  });

  it('qualify 须先有一手材料——未抓取直接研判即拒', async () => {
    const f = await fixture({ webTools: fakeWebTools() });
    const tool = findTool(f.tools, 'investigate_qualify');
    await expect(
      tool.execute(f.ctx, { investigationKey: f.investigationKey, candidate: { legalName: 'WeMott GmbH', domain: 'wemott.example.de' } }),
    ).rejects.toThrow(/先 investigate_fetch_page|研判不得凭空/);
  });

  it('qualify 无 AI 时维度全未知（诚实缺口），不伪造评估', async () => {
    const f = await fixture({ webTools: fakeWebTools() });
    await findTool(f.tools, 'investigate_fetch_page').execute(f.ctx, {
      investigationKey: f.investigationKey,
      url: 'https://wemott.example.de/',
    });
    const tool = findTool(f.tools, 'investigate_qualify');
    const result = await tool.execute(f.ctx, {
      investigationKey: f.investigationKey,
      candidate: { legalName: 'WeMott GmbH', domain: 'wemott.example.de' },
    });
    const out = result.output as { usedAi: boolean; verdict: string; dimensions: Record<string, { value: string }> };
    expect(out.usedAi).toBe(false);
    expect(out.verdict).toBe('UNVERIFIED');
    expect(out.dimensions['entityReal']!.value).toBe('未知');
  });

  it('qualify AI 路径：逐字引文保留，编造引文作废依据（诚实空缺）', async () => {
    const goodJson = JSON.stringify({
      verdict: 'QUALIFIED_BUYER',
      dimensions: {},
      matchScore: 85,
      demandReason: '电动商用车进口商直接对口',
      evidenceQuote: 'Importeur und Grosshaendler fuer elektrische Nutzfahrzeuge',
      outreachAngle: '以载货三轮补齐其轻型配送线',
    });
    const badJson = JSON.stringify({
      verdict: 'QUALIFIED_BUYER',
      dimensions: {},
      matchScore: 85,
      demandReason: '编造的依据',
      evidenceQuote: '逐字不存在的虚构引文abcdefgh',
      outreachAngle: '',
    });
    const f = await fixture({ webTools: fakeWebTools(), chatProvider: scriptedProvider(goodJson) });
    await findTool(f.tools, 'investigate_fetch_page').execute(f.ctx, {
      investigationKey: f.investigationKey,
      url: 'https://wemott.example.de/',
    });
    const tool = findTool(f.tools, 'investigate_qualify');
    const good = await tool.execute(f.ctx, {
      investigationKey: f.investigationKey,
      candidate: { legalName: 'WeMott GmbH', domain: 'wemott.example.de' },
    });
    const goodOut = good.output as { anchorVerdict: string; demandReason: string; evidenceQuote: string };
    expect(goodOut.anchorVerdict).toBe('ok');
    expect(goodOut.demandReason).toContain('进口商');

    const f2 = await fixture({ webTools: fakeWebTools(), chatProvider: scriptedProvider(badJson) });
    await findTool(f2.tools, 'investigate_fetch_page').execute(f2.ctx, {
      investigationKey: f2.investigationKey,
      url: 'https://wemott.example.de/',
    });
    const bad = await findTool(f2.tools, 'investigate_qualify').execute(f2.ctx, {
      investigationKey: f2.investigationKey,
      candidate: { legalName: 'WeMott GmbH', domain: 'wemott.example.de' },
    });
    const badOut = bad.output as { anchorVerdict: string; demandReason: string; evidenceQuote: string };
    expect(badOut.anchorVerdict).toContain('作废');
    expect(badOut.demandReason).toBe('');
    expect(badOut.evidenceQuote).toBe('');
  });

  it('plan 死亡假设必须带死因；正常计划落库', async () => {
    const f = await fixture({ webTools: fakeWebTools() });
    const tool = findTool(f.tools, 'investigate_plan');
    await expect(
      tool.execute(f.ctx, {
        investigationKey: f.investigationKey,
        hypotheses: [{ statement: '市政是主要买方', rationale: '三轮适用清扫', status: 'ABANDONED' }],
        directions: [{ label: '经销商方向', rationale: '进口商网络', priority: 1 }],
      }),
    ).rejects.toThrow(/死因/);
    const ok = await tool.execute(f.ctx, {
      investigationKey: f.investigationKey,
      hypotheses: [
        { statement: '市政是主要买方', rationale: '三轮适用清扫', status: 'ABANDONED', deathReason: '市政采购须投标资质，周期超一年' },
      ],
      directions: [{ label: '经销商方向', rationale: '进口商网络', priority: 1 }],
    });
    expect((ok.output as { ok: boolean }).ok).toBe(true);
    const rows = await f.repository.listWorkspaceRecords(f.principal, f.seeded.company.id, INVESTIGATION_KIND, f.investigationKey);
    const data = rows[0]!.data as unknown as { plan: { hypotheses: { deathReason?: string }[] } };
    expect(data.plan.hypotheses[0]!.deathReason).toContain('投标资质');
  });

  it('register_source 登记来源与线索，同 url 去重', async () => {
    const f = await fixture({ webTools: fakeWebTools() });
    const tool = findTool(f.tools, 'investigate_register_source');
    const first = await tool.execute(f.ctx, {
      investigationKey: f.investigationKey,
      url: 'https://ratsinfo.lauchringen.de/session/123',
      title: 'Gemeinderat Beschluss',
      sourceType: 'MUNICIPAL_SYSTEM',
      leads: ['中标供应商是谁', 'Bauhof 车队规模'],
    });
    expect((first.output as { ok: boolean }).ok).toBe(true);
    const dup = await tool.execute(f.ctx, {
      investigationKey: f.investigationKey,
      url: 'https://ratsinfo.lauchringen.de/session/123',
      title: 'Gemeinderat Beschluss',
      sourceType: 'MUNICIPAL_SYSTEM',
      leads: ['x'],
    });
    expect((dup.output as { duplicate: boolean }).duplicate).toBe(true);
  });

  it('note_gap 声明缺口；sufficiency 校验清单并收尾 COMPLETED', async () => {
    const f = await fixture({ webTools: fakeWebTools() });
    await findTool(f.tools, 'investigate_note_gap').execute(f.ctx, {
      investigationKey: f.investigationKey,
      statement: '德国进口商付费海关数据不可访问',
      reason: 'Panjiva 许可未配置',
    });
    const tool = findTool(f.tools, 'investigate_sufficiency');
    const result = await tool.execute(f.ctx, {
      investigationKey: f.investigationKey,
      checklist: {
        directionsCoverage: '经销商方向完成检索与深挖，市政方向经评估放弃',
        evidenceQuality: '全部候选带逐字锚定，两条来源于官网一手',
        gapsDeclared: true,
        deathRecorded: true,
      },
      summary: '德国方向调查充分：2 候选入池 1 来源登记',
    });
    const out = result.output as { ok: boolean; warnings: string[]; finalCounts: { gaps: number } };
    expect(out.ok).toBe(true);
    expect(out.warnings.length).toBe(0);
    expect(out.finalCounts.gaps).toBe(1);
    const rows = await f.repository.listWorkspaceRecords(f.principal, f.seeded.company.id, INVESTIGATION_KIND, f.investigationKey);
    expect((rows[0]!.data as unknown as { status: string }).status).toBe('COMPLETED');
  });

  it('classify_source 机械高置信直出；未命中无 AI 时诚实未知', async () => {
    const f = await fixture();
    const tool = findTool(f.tools, 'investigate_classify_source');
    const rats = await tool.execute(f.ctx, { domain: 'ratsinfo.hellenthal.de' });
    const ratsOut = rats.output as { kind: string; subtype: string; usedAi: boolean };
    expect(ratsOut.kind).toBe('INFO_SOURCE');
    expect(ratsOut.subtype).toBe('MUNICIPAL_SYSTEM');
    const unknown = await tool.execute(f.ctx, { domain: 'wemott.example.de' });
    expect((unknown.output as { kind: string }).kind).toBe('UNKNOWN');
  });

  it('procurement 注入桩阅读器：公告入证据缓存并返回买方信息', async () => {
    const f = await fixture({ webTools: fakeWebTools() });
    f.ctx.publicProcurement = {
      async inspect() {
        return {
          countryCode: 'DE',
          provider: 'TED' as const,
          status: 'FOUND' as const,
          notices: [
            {
              provider: 'TED' as const,
              id: 'n1',
              countryCode: 'DE',
              title: 'Lieferung von Elektrofahrzeugen',
              buyerName: 'Stadtwerke München',
              sourceUrl: 'https://ted.europa.eu/notice/1',
              sourceExcerpt: 'Die Stadtwerke München schreiben die Lieferung von Elektrofahrzeugen aus.',
              publishedAt: '2026-01-01',
              checkedAt: '2026-01-02',
              stage: 'NOTICE' as const,
              relevance: 'PRODUCT' as const,
            },
          ],
        };
      },
    };
    const tool = findTool(f.tools, 'investigate_procurement');
    const result = await tool.execute(f.ctx, { investigationKey: f.investigationKey, countryCode: 'DE', product: '电动三轮车' });
    const out = result.output as { count: number; notices: { buyerName: string }[] };
    expect(out.count).toBe(1);
    expect(out.notices[0]!.buyerName).toContain('Stadtwerke');
    const rows = await f.repository.listWorkspaceRecords(f.principal, f.seeded.company.id, INVESTIGATION_KIND, f.investigationKey);
    const data = rows[0]!.data as unknown as { evidenceCache: { url: string }[] };
    expect(data.evidenceCache.some((e) => e.url.includes('ted.europa.eu'))).toBe(true);
  });

  it('supply_chain 无能力时诚实报错，不编造情报', async () => {
    const f = await fixture({ webTools: fakeWebTools() });
    const tool = findTool(f.tools, 'investigate_supply_chain');
    await expect(
      tool.execute(f.ctx, {
        investigationKey: f.investigationKey,
        product: '电动三轮车',
        project: { country: 'DE', buyer: 'Stadtwerke München', companies: [] },
      }),
    ).rejects.toThrow(/供应链调查能力未配置/);
  });

  it('deepdive 多页抓取入缓存并报告覆盖', async () => {
    const f = await fixture({ webTools: fakeWebTools() });
    const tool = findTool(f.tools, 'investigate_company_deepdive');
    const result = await tool.execute(f.ctx, { investigationKey: f.investigationKey, url: 'https://wemott.example.de/' });
    const out = result.output as { ok: boolean; pagesRead: { url: string }[]; coverage: string };
    expect(out.ok).toBe(true);
    expect(out.pagesRead.length).toBeGreaterThan(0);
    const rows = await f.repository.listWorkspaceRecords(f.principal, f.seeded.company.id, INVESTIGATION_KIND, f.investigationKey);
    const data = rows[0]!.data as unknown as { counters: { deepdives: number } };
    expect(data.counters.deepdives).toBe(1);
  });
});

describe('1.4 成本刹车（调查级预算确定性强制）', () => {
  async function budgetFixture() {
    const app = await createTestApp();
    const user = await registerUser(app.app);
    const principal = { ...user.principal, role: 'OWNER' as const };
    const seeded = await seedAnboDemo(app.repository as never, principal as never);
    const ctx: ServerToolContext = {
      principal,
      companyId: seeded.company.id,
      threadId: 'budget-test',
      env: testEnv(),
      repository: app.repository,
      metering: createMemoryMeteringStore(),
      workflowRunner: app.workflowRunner,
      modelGateway: new FakeModelGateway(),
      deepseekWebTools: fakeWebTools() as never,
    };
    const inv = await createInvestigation(app.repository, principal, seeded.company.id, {
      goal: '德国市场调查',
      scope: { countryCode: 'DE' },
    });
    return { app, ctx, inv, companyId: seeded.company.id, principal };
  }

  it('查询预算耗尽即硬拒并指引收尾（诚实缺口优于超支）', async () => {
    const { ctx, inv } = await budgetFixture();
    const tools = createServerTools();
    const search = findTool(tools, 'investigate_web_search');
    // testEnv 配额 15——连续搜索至耗尽
    let lastOut: { blocked?: boolean; reason?: string } = {};
    for (let i = 0; i < 15; i++) {
      // 每次搜索前穿插产出动作避免熔断干扰（隔离验证纯预算维度）
      const plan = findTool(tools, 'investigate_plan');
      await plan.execute(ctx, {
        investigationKey: inv.investigationKey,
        hypotheses: [{ statement: '假设', rationale: '理由', status: 'OPEN' }],
        directions: [{ label: '方向', rationale: '理由', priority: 1 }],
      });
      const res = (await search.execute(ctx, { investigationKey: inv.investigationKey, query: `q${i}`, count: 3 })) as {
        output: typeof lastOut;
      };
      lastOut = res.output;
      expect(lastOut.blocked).toBeUndefined();
    }
    const plan = findTool(tools, 'investigate_plan');
    await plan.execute(ctx, {
      investigationKey: inv.investigationKey,
      hypotheses: [{ statement: '假设', rationale: '理由', status: 'OPEN' }],
      directions: [{ label: '方向', rationale: '理由', priority: 1 }],
    });
    const blocked = (await search.execute(ctx, { investigationKey: inv.investigationKey, query: 'q-over', count: 3 })) as {
      output: typeof lastOut;
    };
    expect(blocked.output.blocked).toBe(true);
    expect(blocked.output.reason).toContain('预算已耗尽');
    expect(blocked.output.reason).toContain('investigate_sufficiency');
  });

  it('零产出熔断：连续 5 次消费无产出即硬拒，计划调整（死因）后解禁', async () => {
    const { ctx, inv } = await budgetFixture();
    const tools = createServerTools();
    const search = findTool(tools, 'investigate_web_search');
    // 连续 5 次纯消费
    for (let i = 0; i < 5; i++) {
      await search.execute(ctx, { investigationKey: inv.investigationKey, query: `burn-${i}`, count: 3 });
    }
    const blocked = (await search.execute(ctx, { investigationKey: inv.investigationKey, query: 'burn-6', count: 3 })) as {
      output: { blocked?: boolean; reason?: string };
    };
    expect(blocked.output.blocked).toBe(true);
    expect(blocked.output.reason).toContain('零产出');
    expect(blocked.output.reason).toContain('investigate_plan');
    // 计划调整（带死因）→ 解禁
    const plan = findTool(tools, 'investigate_plan');
    await plan.execute(ctx, {
      investigationKey: inv.investigationKey,
      hypotheses: [
        { statement: '旧方向已死', rationale: '五次检索零企业实体', status: 'ABANDONED', deathReason: '查询词过泛召回全为目录' },
      ],
      directions: [{ label: '转向进口商名录', rationale: '目录虽非客户但含企业名单线索', priority: 1 }],
    });
    const after = (await search.execute(ctx, { investigationKey: inv.investigationKey, query: 'Importeur Verzeichnis', count: 3 })) as {
      output: { blocked?: boolean };
    };
    expect(after.output.blocked).toBeUndefined();
  });

  it('80% 水位收敛提示注入输出；产出动作重置零产出连击', async () => {
    const { ctx, inv, app, principal, companyId } = await budgetFixture();
    const tools = createServerTools();
    const search = findTool(tools, 'investigate_web_search');
    const fetch = findTool(tools, 'investigate_fetch_page');
    // 消费 3 次后验证 warn 提示（ZERO_YIELD_WARN=3 触发于第 4 次消费门的判定）
    for (let i = 0; i < 3; i++) {
      await search.execute(ctx, { investigationKey: inv.investigationKey, query: `w${i}`, count: 3 });
    }
    const warned = (await fetch.execute(ctx, { investigationKey: inv.investigationKey, url: 'https://wemott.example.de/' })) as {
      output: { budgetWarning?: string };
    };
    expect(warned.output.budgetWarning).toContain('零产出');
    // 产出动作（登记来源）重置连击——之后消费不再带零产出警告
    const src = findTool(tools, 'investigate_register_source');
    await src.execute(ctx, {
      investigationKey: inv.investigationKey,
      url: 'https://ratsinfo.lauchringen.de/session/123',
      title: 'Lauchringen 市政议事',
      sourceType: 'NEWS_MEDIA',
      leads: ['Bauhof 采购车辆'],
    });
    const clean = (await fetch.execute(ctx, { investigationKey: inv.investigationKey, url: 'https://wemott.example.de/' })) as {
      output: { budgetWarning?: string };
    };
    expect(clean.output.budgetWarning ?? '').not.toContain('零产出');
    // 水位验证：调查记录计数器累计真实
    const rows = await app.repository.listWorkspaceRecords(principal, companyId, INVESTIGATION_KIND, inv.investigationKey);
    const counters = (rows[0]!.data as { counters: { searches: number; fetches: number; zeroYieldStreak: number } }).counters;
    expect(counters.searches).toBe(3);
    expect(counters.fetches).toBe(2);
    expect(counters.zeroYieldStreak).toBe(1);
  });
});

describe('升级通道拼图 1：联系方式回写裁判闸', () => {
  const CONTACT_PAGE = MATERIAL + ' Kontakt: einkauf@wemott.example.de oder Tel +49 3012345678. Anfragen bitte an den Einkauf richten.';

  function contactWebTools() {
    const base = fakeWebTools();
    return {
      ...base,
      async fetchUrl(url: string) {
        if (url.includes('wemott')) return { title: 'WeMott GmbH', content: CONTACT_PAGE };
        return base.fetchUrl(url);
      },
    };
  }

  async function registerBase(
    f: Awaited<ReturnType<typeof fixture>>,
    contacts?: Array<{ type: string; value: string; evidenceQuote: string; role?: string }>,
  ) {
    await findTool(f.tools, 'investigate_fetch_page').execute(f.ctx, {
      investigationKey: f.investigationKey,
      url: 'https://wemott.example.de/',
    });
    const qid = await qualifyFor(f, 'WeMott GmbH', 'wemott.example.de', 'https://wemott.example.de/');
    const tool = findTool(f.tools, 'investigate_register_candidate');
    return tool.execute(f.ctx, {
      investigationKey: f.investigationKey,
      candidate: {
        legalName: 'WeMott GmbH',
        countryCode: 'DE',
        domain: 'wemott.example.de',
        summary: '德国电动商用车进口商',
        sourceName: '官网',
        sourceUrl: 'https://wemott.example.de/',
        evidenceQuote: 'Importeur und Grosshaendler fuer elektrische Nutzfahrzeuge',
        qualificationId: qid,
        ...(contacts ? { contacts } : {}),
      },
    });
  }

  async function poolItem(f: Awaited<ReturnType<typeof fixture>>) {
    const pool = await f.repository.listWorkspaceRecords(f.principal, f.seeded.company.id, 'PROSPECT_POOL', 'DE::电动三轮车');
    const items = (pool[0]!.data as { items: Array<Record<string, unknown>> }).items;
    return items.find((it) => it['legalName'] === 'WeMott GmbH');
  }

  it('正道：登记附联系方式——邮箱电话过闸入池条目', async () => {
    const f = await fixture({ webTools: contactWebTools() });
    const res = await registerBase(f, [
      { type: 'EMAIL', value: 'einkauf@wemott.example.de', evidenceQuote: 'Kontakt: einkauf@wemott.example.de oder Tel', role: '采购部' },
      { type: 'PHONE', value: '+49 3012345678', evidenceQuote: 'Tel +49 3012345678.', role: '总机' },
    ]);
    expect((res.output as { ok: boolean }).ok).toBe(true);
    const item = await poolItem(f);
    expect(item).toBeTruthy();
    expect((item!['discoveredEmails'] as string[]).includes('einkauf@wemott.example.de')).toBe(true);
    expect((item!['discoveredPhones'] as string[]).length).toBe(1);
  });

  it('裁判闸一：evidenceQuote 非抓取材料逐字切片——联系方式拒收但登记不受累', async () => {
    const f = await fixture({ webTools: contactWebTools() });
    const res = await registerBase(f, [
      { type: 'EMAIL', value: 'einkauf@wemott.example.de', evidenceQuote: '这段引文是编造的根本不在材料里' },
    ]);
    expect((res.output as { ok: boolean }).ok).toBe(true);
    const item = await poolItem(f);
    expect(item!['discoveredEmails']).toBeUndefined();
  });

  it('裁判闸二：张冠李戴——引文真但值本体不在引文中即拒', async () => {
    const f = await fixture({ webTools: contactWebTools() });
    const res = await registerBase(f, [
      // 引文是真实切片但不含所报邮箱值——防「引 A 段报 B 值」
      { type: 'EMAIL', value: 'sales@wemott.example.de', evidenceQuote: 'Kontakt: einkauf@wemott.example.de oder Tel' },
    ]);
    expect((res.output as { ok: boolean }).ok).toBe(true);
    const item = await poolItem(f);
    expect(item!['discoveredEmails']).toBeUndefined();
  });

  it('裁判闸三：电话位数不足（3 位）硬拒', async () => {
    const f = await fixture({ webTools: contactWebTools() });
    await registerBase(f, [{ type: 'PHONE', value: '123', evidenceQuote: 'Kontakt: einkauf@wemott.example.de oder Tel' }]);
    const item = await poolItem(f);
    expect(item!['discoveredPhones']).toBeUndefined();
  });

  it('合并回写正道：企业已在池——contacts 走 dup 合并路径免资格闸回写', async () => {
    const f = await fixture({ webTools: contactWebTools() });
    await registerBase(f);
    // 二次登记同企业（无 qualificationId——合并路径豁免资格闸）带联系方式
    const tool = findTool(f.tools, 'investigate_register_candidate');
    const res = await tool.execute(f.ctx, {
      investigationKey: f.investigationKey,
      candidate: {
        legalName: 'WeMott GmbH',
        countryCode: 'DE',
        domain: 'wemott.example.de',
        summary: '德国电动商用车进口商',
        sourceName: '官网',
        sourceUrl: 'https://wemott.example.de/',
        evidenceQuote: 'Importeur und Grosshaendler fuer elektrische Nutzfahrzeuge',
        contacts: [{ type: 'EMAIL', value: 'einkauf@wemott.example.de', evidenceQuote: 'Kontakt: einkauf@wemott.example.de oder Tel' }],
      },
    });
    const out = res.output as { ok: boolean; merged?: boolean; emails?: string[] };
    expect(out.ok).toBe(true);
    expect(out.merged).toBe(true);
    const item = await poolItem(f);
    expect((item!['discoveredEmails'] as string[]).includes('einkauf@wemott.example.de')).toBe(true);
    expect(item!['contactEnrichedBy']).toBeTruthy();
  });

  it('合并回写裁判闸：dup 路径联系方式全部未过闸——诚实拒绝零产出', async () => {
    const f = await fixture({ webTools: contactWebTools() });
    await registerBase(f);
    const tool = findTool(f.tools, 'investigate_register_candidate');
    const res = await tool.execute(f.ctx, {
      investigationKey: f.investigationKey,
      candidate: {
        legalName: 'WeMott GmbH',
        countryCode: 'DE',
        domain: 'wemott.example.de',
        summary: '德国电动商用车进口商',
        sourceName: '官网',
        sourceUrl: 'https://wemott.example.de/',
        evidenceQuote: 'Importeur und Grosshaendler fuer elektrische Nutzfahrzeuge',
        contacts: [{ type: 'EMAIL', value: 'fake@nowhere.com', evidenceQuote: '这引文不存在于材料' }],
      },
    });
    const out = res.output as { ok: boolean; rejectedContacts?: unknown[] };
    expect(out.ok).toBe(false);
    expect(out.rejectedContacts).toBeTruthy();
    const item = await poolItem(f);
    expect(item!['discoveredEmails']).toBeUndefined();
  });

  it('裁判闸三加固：引文零星数字（页码 35）不得借壳放行编造电话', async () => {
    const f = await fixture({ webTools: contactWebTools() });
    await registerBase(f);
    const tool = findTool(f.tools, 'investigate_register_candidate');
    // 引文是材料真实切片但数字仅零星——「fuer Anfragen」等无完整号码
    const res = await tool.execute(f.ctx, {
      investigationKey: f.investigationKey,
      candidate: {
        legalName: 'WeMott GmbH',
        countryCode: 'DE',
        domain: 'wemott.example.de',
        summary: '德国电动商用车进口商',
        sourceName: '官网',
        sourceUrl: 'https://wemott.example.de/',
        evidenceQuote: 'Importeur und Grosshaendler fuer elektrische Nutzfahrzeuge',
        contacts: [
          // 编造号码包含引文零星数字子串（fuer→无数字，此处用含在真实引文中的片段构造）
          // 材料中 "Tel +49 3012345678" 是完整锚——改用不含号码的真实切片试验借壳
          { type: 'PHONE', value: '+49 30 99999999', evidenceQuote: 'Anfragen bitte an den Einkauf richten.' },
        ],
      },
    });
    const out = res.output as { ok: boolean; rejectedContacts?: unknown[] };
    expect(out.ok).toBe(false);
    expect(out.rejectedContacts).toBeTruthy();
  });

  it('裁判闸三正道：值数字序列逐字出现在引文中即过闸（正向锚定）', async () => {
    const f = await fixture({ webTools: contactWebTools() });
    const res = await registerBase(f, [{ type: 'PHONE', value: '+49 3012345678', evidenceQuote: 'Tel +49 3012345678.', role: '总机' }]);
    expect((res.output as { ok: boolean }).ok).toBe(true);
    const item = await poolItem(f);
    expect((item!['discoveredPhones'] as string[]).length).toBe(1);
  });

  it('合并加固一：完整法人名含池内简写——名称包含匹配命中合并不误创新条目', async () => {
    const f = await fixture({ webTools: contactWebTools() });
    await registerBase(f);
    const tool = findTool(f.tools, 'investigate_register_candidate');
    const res = await tool.execute(f.ctx, {
      investigationKey: f.investigationKey,
      candidate: {
        legalName: 'WeMott GmbH & Co. KG',
        countryCode: 'DE',
        domain: 'wemott.example.de',
        summary: '德国电动商用车进口商',
        sourceName: '官网',
        sourceUrl: 'https://wemott.example.de/',
        evidenceQuote: 'Importeur und Grosshaendler fuer elektrische Nutzfahrzeuge',
        contacts: [{ type: 'EMAIL', value: 'einkauf@wemott.example.de', evidenceQuote: 'Kontakt: einkauf@wemott.example.de oder Tel' }],
      },
    });
    const out = res.output as { ok: boolean; merged?: boolean };
    expect(out.ok).toBe(true);
    expect(out.merged).toBe(true);
    const pool = await f.repository.listWorkspaceRecords(f.principal, f.seeded.company.id, 'PROSPECT_POOL', 'DE::电动三轮车');
    expect((pool[0]!.data as { items: unknown[] }).items.length).toBe(1);
  });

  it('合并加固二：同品牌异国别域形态（wemott.de vs wemott.example.de）命中合并', async () => {
    const f = await fixture({ webTools: contactWebTools() });
    await registerBase(f);
    const tool = findTool(f.tools, 'investigate_register_candidate');
    const res = await tool.execute(f.ctx, {
      investigationKey: f.investigationKey,
      candidate: {
        legalName: 'WeMott GmbH',
        countryCode: 'DE',
        domain: 'wemott.de',
        summary: '德国电动商用车进口商',
        sourceName: '官网',
        sourceUrl: 'https://wemott.example.de/',
        evidenceQuote: 'Importeur und Grosshaendler fuer elektrische Nutzfahrzeuge',
        contacts: [{ type: 'EMAIL', value: 'einkauf@wemott.example.de', evidenceQuote: 'Kontakt: einkauf@wemott.example.de oder Tel' }],
      },
    });
    const out = res.output as { ok: boolean; merged?: boolean };
    expect(out.ok).toBe(true);
    expect(out.merged).toBe(true);
    const pool = await f.repository.listWorkspaceRecords(f.principal, f.seeded.company.id, 'PROSPECT_POOL', 'DE::电动三轮车');
    expect((pool[0]!.data as { items: unknown[] }).items.length).toBe(1);
  });

  it('去重边界：完全不同主体不误并——短品牌词与不相包含名称保护', async () => {
    const f = await fixture({ webTools: contactWebTools() });
    await registerBase(f);
    // 注册一个完全不同企业需先抓取其材料+研判——用第二家材料
    await findTool(f.tools, 'investigate_fetch_page').execute(f.ctx, {
      investigationKey: f.investigationKey,
      url: 'https://wemott.example.de/second',
    });
    const qid2 = await qualifyFor(f, 'Berger Logistik AG', 'berger-logistik.de', 'https://wemott.example.de/second');
    const tool = findTool(f.tools, 'investigate_register_candidate');
    const res = await tool.execute(f.ctx, {
      investigationKey: f.investigationKey,
      candidate: {
        legalName: 'Berger Logistik AG',
        countryCode: 'DE',
        domain: 'berger-logistik.de',
        summary: '瑞士物流集团',
        sourceName: '官网',
        sourceUrl: 'https://wemott.example.de/second',
        evidenceQuote: 'Importeur und Grosshaendler fuer elektrische Nutzfahrzeuge',
        qualificationId: qid2,
      },
    });
    expect((res.output as { ok: boolean }).ok).toBe(true);
    const pool = await f.repository.listWorkspaceRecords(f.principal, f.seeded.company.id, 'PROSPECT_POOL', 'DE::电动三轮车');
    // 两家独立入池——强化去重不得误并不同主体
    expect((pool[0]!.data as { items: unknown[] }).items.length).toBe(2);
  });

  it('合并回写电话等价去重：国际/本地同号异写不并存（E2E 病灶锁定）', async () => {
    // 页面同时载有国际与本地两种书写（真实站点常见：页眉国际格式/页脚本地格式）——
    // 两条均能独立过逐字锚定，等价类判定须在合并层去重
    const dualPage =
      MATERIAL + ' Kontakt: einkauf@wemott.example.de. Tel +49 3012345678. Oder erreichen Sie uns unter 030 12345678 werktags.';
    const dualTools = () => ({
      ...fakeWebTools(),
      async fetchUrl(url: string) {
        if (url.includes('wemott')) return { title: 'WeMott GmbH', content: dualPage };
        return { title: 'Seite', content: 'irrelevant content without useful information but long enough to pass minimum length checks' };
      },
    });
    const f = await fixture({ webTools: dualTools() });
    await registerBase(f, [{ type: 'PHONE', value: '+49 3012345678', evidenceQuote: 'Tel +49 3012345678.', role: '总机' }]);
    const tool = findTool(f.tools, 'investigate_register_candidate');
    const res = await tool.execute(f.ctx, {
      investigationKey: f.investigationKey,
      candidate: {
        legalName: 'WeMott GmbH',
        countryCode: 'DE',
        domain: 'wemott.example.de',
        summary: '德国电动商用车进口商',
        sourceName: '官网',
        sourceUrl: 'https://wemott.example.de/',
        evidenceQuote: 'Importeur und Grosshaendler fuer elektrische Nutzfahrzeuge',
        contacts: [{ type: 'PHONE', value: '030 12345678', evidenceQuote: 'unter 030 12345678 werktags', role: '本地座机' }],
      },
    });
    // 本地格式独立过闸（其数字序列逐字在引文中）但合并层等价去重——不得并存两条
    expect((res.output as { ok: boolean }).ok).toBe(true);
    const item = await poolItem(f);
    expect((item!['discoveredPhones'] as string[]).length).toBe(1);
  });

  it('dup 无 contacts 仍走经典去重拦截——不误伤原纪律', async () => {
    const f = await fixture({ webTools: contactWebTools() });
    await registerBase(f);
    const tool = findTool(f.tools, 'investigate_register_candidate');
    const res = await tool.execute(f.ctx, {
      investigationKey: f.investigationKey,
      candidate: {
        legalName: 'WeMott GmbH',
        countryCode: 'DE',
        domain: 'wemott.example.de',
        summary: '德国电动商用车进口商',
        sourceName: '官网',
        sourceUrl: 'https://wemott.example.de/',
        evidenceQuote: 'Importeur und Grosshaendler fuer elektrische Nutzfahrzeuge',
      },
    });
    const out = res.output as { duplicate?: boolean };
    expect(out.duplicate).toBe(true);
  });

  it('决策人摆渡正道：姓名逐字在引文中→结构化联系人随登记入池', async () => {
    // 姓名版材料：页面实载「人名+职位+邮箱」同切片
    const PERSON_PAGE = MATERIAL + ' Kontakt: Thomas Weber, Einkaufsleiter, thomas.weber@wemott.example.de oder Tel +49 3012345678.';
    const personWebTools = () => {
      const base = fakeWebTools();
      return {
        ...base,
        async fetchUrl(url: string) {
          if (url.includes('wemott')) return { title: 'WeMott GmbH', content: PERSON_PAGE };
          return base.fetchUrl(url);
        },
      };
    };
    const f = await fixture({ webTools: personWebTools() });
    const res = await registerBase(f, [
      {
        type: 'EMAIL',
        value: 'thomas.weber@wemott.example.de',
        evidenceQuote: 'Thomas Weber, Einkaufsleiter, thomas.weber@wemott.example.de',
        name: 'Thomas Weber',
        role: 'Einkaufsleiter',
      },
    ]);
    expect((res.output as { ok: boolean }).ok).toBe(true);
    const item = await poolItem(f);
    const structured = item!['discoveredContacts'] as Array<{ value: string; name?: string; role?: string }>;
    expect(structured).toBeTruthy();
    expect(structured[0]!.value).toBe('thomas.weber@wemott.example.de');
    expect(structured[0]!.name).toBe('Thomas Weber');
    expect(structured[0]!.role).toBe('Einkaufsleiter');
  });

  it('决策人裁判闸：姓名不在引文中→整条拒收（防「通道真、人名编」变体）', async () => {
    const f = await fixture({ webTools: contactWebTools() });
    const res = await registerBase(f, [
      // 引文真实但不含所声称的姓名——姓名与通道必须同源同文
      {
        type: 'EMAIL',
        value: 'einkauf@wemott.example.de',
        evidenceQuote: 'Kontakt: einkauf@wemott.example.de oder Tel',
        name: 'Hans Mueller',
      },
    ]);
    expect((res.output as { ok: boolean }).ok).toBe(true);
    const item = await poolItem(f);
    // 姓名锚定失败整条拒收——邮箱也不落（宁缺毋滥：半真半假的记录比没有更危险）
    expect(item!['discoveredEmails']).toBeUndefined();
    expect(item!['discoveredContacts']).toBeUndefined();
  });

  it('合并回写摆渡：dup 路径带姓名联系人→结构化并入池条目', async () => {
    const PERSON_PAGE = MATERIAL + ' Kontakt: Thomas Weber, Einkaufsleiter, thomas.weber@wemott.example.de oder Tel +49 3012345678.';
    const personWebTools = () => {
      const base = fakeWebTools();
      return {
        ...base,
        async fetchUrl(url: string) {
          if (url.includes('wemott')) return { title: 'WeMott GmbH', content: PERSON_PAGE };
          return base.fetchUrl(url);
        },
      };
    };
    const f = await fixture({ webTools: personWebTools() });
    await registerBase(f);
    const tool = findTool(f.tools, 'investigate_register_candidate');
    const res = await tool.execute(f.ctx, {
      investigationKey: f.investigationKey,
      candidate: {
        legalName: 'WeMott GmbH',
        countryCode: 'DE',
        domain: 'wemott.example.de',
        summary: '德国电动商用车进口商',
        sourceName: '官网',
        sourceUrl: 'https://wemott.example.de/',
        evidenceQuote: 'Importeur und Grosshaendler fuer elektrische Nutzfahrzeuge',
        contacts: [
          {
            type: 'EMAIL',
            value: 'thomas.weber@wemott.example.de',
            evidenceQuote: 'Thomas Weber, Einkaufsleiter, thomas.weber@wemott.example.de',
            name: 'Thomas Weber',
            role: 'Einkaufsleiter',
          },
        ],
      },
    });
    expect((res.output as { ok: boolean; merged?: boolean }).ok).toBe(true);
    const item = await poolItem(f);
    const structured = item!['discoveredContacts'] as Array<{ value: string; name?: string }>;
    expect(structured).toBeTruthy();
    expect(structured.some((c) => c.name === 'Thomas Weber')).toBe(true);
  });
});
