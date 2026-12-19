/**
 * 入池质量闸回归（BE-04 / BE-00 合并）：
 * 1. 12-18 生产事故真实垃圾样本（域名字符串/品类描述短语）必须拦截；
 * 2. 同批次真实合法企业名称必须放行（宁漏勿冤——冤拦比漏拦更恶劣）；
 * 3. 占位域名/邮箱黑名单按真实生成器模式（.invalid/.example）生效；
 * 4. 演练来源按用户决策豁免；
 * 5. run-once enabled 闸：未启用托管的企业手动巡检不得自动入池。
 */
import { describe, expect, it } from 'vitest';
import { assessIntakeQuality, isPlaceholderDomain, isPlaceholderEmail } from '../src/workflows/intake-quality.js';
import type { MemoryWorkflowRunner } from '../src/workflows/runner.js';

describe('入池主体质量闸', () => {
  it('12-18 生产事故垃圾样本全部拦截', () => {
    const garbage = [
      'mtcp.com.sa', // 域名字符串
      'Tempered/Toughed Glass', // 斜杠并列产品描述
      'Chiller & AC Spare Parts Saudi Arabia', // 连词并列品类短语
    ];
    for (const legalName of garbage) {
      const verdict = assessIntakeQuality({ legalName });
      expect(verdict.ok, `应拦截：${legalName}`).toBe(false);
      if (!verdict.ok) expect(verdict.reason).toBeTruthy();
    }
  });

  it('同批次真实合法企业名称全部放行（冤拦比漏拦更恶劣）', () => {
    const legitimate = [
      'Riyadh Contracting', // 无后缀但含 contracting 指称
      'Kegoc', // 单词专名（哈萨克斯坦国家电网）
      'Astrec', // 单词专名
      'Mansour Al Mosaid Group', // Group
      'AKEL TRADING AND INDUSTRIAL CO.', // AND 并列但含实体指称
      'ГК Электрокомплект', // 俄语缩写+专名，无噪声结构
      'АО «СЕВКАЗЭНЕРГО', // 俄式法人前缀
      'الشركة السعودية للكهرباء', // 阿拉伯语（沙特电力公司）
      'جلف أوربت', // 阿拉伯语专名
      'آفاق للتكييف', // 阿拉伯语（无噪声结构即放行）
      'Göteborgs Energy Systems Aktiebolag', // 瑞典语后缀
      'INSAGE (MSC) Sdn Bhd', // 马来后缀
      'MN Holdings Bhd', // Holdings + Bhd
      'EPS (EPS Company / eps-ltd.kz)', // 有斜杠但含 Company 指称—— messy 但确实是实体引用，放行由人工复核
    ];
    for (const legalName of legitimate) {
      const verdict = assessIntakeQuality({ legalName });
      expect(verdict.ok, `应放行：${legalName}`).toBe(true);
    }
  });

  it('占位域名/邮箱按真实生成器模式拦截', () => {
    expect(isPlaceholderDomain('volterra-grid.example')).toBe(true); // FakeModelGateway 实际输出
    expect(isPlaceholderDomain('foo.invalid')).toBe(true); // 补全管线既有模式
    expect(isPlaceholderDomain('example.com')).toBe(true);
    expect(isPlaceholderDomain('real-company.de')).toBe(false);
    expect(isPlaceholderEmail('info@volterra-grid.example')).toBe(true);
    expect(isPlaceholderEmail('procurement@thermologistik.de')).toBe(false);
    expect(assessIntakeQuality({ legalName: 'Volterra Grid', domain: 'volterra-grid.example' }).ok).toBe(false);
  });

  it('演练（EXERCISE）来源按用户决策豁免占位黑名单', () => {
    const verdict = assessIntakeQuality({ legalName: 'mtcp.com.sa', domain: 'x.example', sourceType: 'EXERCISE' });
    expect(verdict.ok).toBe(true);
  });
});

describe('run-once enabled 闸（BE-00 事故直接根因）', () => {
  it('未启用托管的企业手动巡检：闸门生效如实注明，已启用则不触发', async () => {
    const { buildServer } = await import('../src/server.js');
    const { testEnv } = await import('../src/env.js');
    const { MemoryRepository } = await import('../src/db/memory-repository.js');
    const { auth, registerUser } = await import('./helpers/app.js');
    const { waitForWorkflow } = await import('./helpers/workflows.js');
    const { saveAutopilotPolicy } = await import('../src/workflows/autopilot.js');

    const repository = new MemoryRepository();
    const app = await buildServer({
      env: testEnv({ EMAIL_TOKEN_ENCRYPTION_KEY: 'test-encryption-key-for-autopilot-32b' }),
      repository,
      seedAnboDemo: false,
    });
    try {
      const user = await registerUser(app, 'gate-owner@anbo.test');
      const company = await repository.createCompany(user.principal as never, { legalName: '闸门测试有限公司', displayName: '闸门测试' });

      // 1) 从未配置托管：手动巡检必须以闸门受限执行并如实注明
      const res1 = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${company.id}/autopilot/run-once`,
        headers: auth(user.token),
        payload: {},
      });
      expect(res1.statusCode).toBe(200);
      const { runId: runId1 } = res1.json() as { runId: string };
      const snap1 = await waitForWorkflow(app.workflowRunner as unknown as MemoryWorkflowRunner, runId1);
      expect(snap1.status).toBe('completed');
      const summary1 = (snap1.output as { summary: { notes: string[]; autoImported: number } }).summary;
      expect(summary1.autoImported).toBe(0);
      expect(summary1.notes.some((n) => n.includes('托管未启用') && n.includes('未执行自动入池'))).toBe(true);

      // 2) 启用托管后：闸门不再触发（注记消失）
      await saveAutopilotPolicy(repository, user.principal as never, company.id, { enabled: true });
      const res2 = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${company.id}/autopilot/run-once`,
        headers: auth(user.token),
        payload: {},
      });
      const { runId: runId2 } = res2.json() as { runId: string };
      const snap2 = await waitForWorkflow(app.workflowRunner as unknown as MemoryWorkflowRunner, runId2);
      const summary2 = (snap2.output as { summary: { notes: string[] } }).summary;
      expect(summary2.notes.some((n) => n.includes('托管未启用'))).toBe(false);
    } finally {
      await app.close();
    }
  });
});
