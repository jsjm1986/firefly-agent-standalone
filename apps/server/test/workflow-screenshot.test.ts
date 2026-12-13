/** screenshot_parse 工作流测试：结构化输出、两阶段语义（不落库）、解析器优先级与校验失败。 */
import { describe, expect, it } from 'vitest';
import { createWorkflowFixture, runWorkflow, type WorkflowFixture } from './helpers/workflows.js';
import type { Customer } from '../src/db/types.js';

const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString('base64');

async function seedCustomer(fixture: WorkflowFixture): Promise<Customer> {
  const { repository, principal } = fixture;
  const company = await repository.createCompany(principal, {
    legalName: '截图测试制造有限公司',
    displayName: '截图测试',
    countryCode: 'CN',
  });
  await repository.createCustomerIntake(
    principal,
    company.id,
    [{ legalName: '海外采购商', countryCode: 'ES', email: 'buyer@buyer.example.com' }],
    false,
  );
  const customer = (await repository.listCustomers(principal, company.id))[0];
  if (!customer) throw new Error('测试客户创建失败');
  return customer;
}

describe('screenshot_parse 工作流', () => {
  it('输出结构化消息列表，不落库，等待人工确认导入', async () => {
    const fixture = createWorkflowFixture();
    const customer = await seedCustomer(fixture);

    const run = await runWorkflow(fixture, 'screenshot_parse', {
      companyId: customer.companyId,
      customerId: customer.id,
      mimeType: 'image/png',
      imageBase64: pngBase64,
    });
    expect(run.status).toBe('completed');
    expect(run.completedSteps).toEqual(['load-context', 'consume-quota', 'parse-visual', 'validate', 'audit']);

    const output = run.output as {
      parsed: {
        detectedLanguage: string;
        confidence: number;
        messages: Array<{ direction: string; originalText: string; chineseText: string }>;
        warnings: string[];
      };
      requiresOperatorConfirmation: boolean;
      savedToConversation: boolean;
    };
    expect(output.requiresOperatorConfirmation).toBe(true);
    expect(output.savedToConversation).toBe(false);
    expect(output.parsed.messages.length).toBe(2);
    expect(output.parsed.messages.map((m) => m.direction)).toEqual(['OUTBOUND', 'INBOUND']);
    expect(output.parsed.confidence).toBeGreaterThan(0);
    expect(output.parsed.confidence).toBeLessThanOrEqual(1);
    expect(output.parsed.warnings.some((w) => w.includes('模拟截图识别'))).toBe(true);

    // 两阶段语义：会话与消息均未落库。
    const conversation = await fixture.repository.getCustomerConversation(fixture.principal, customer.id);
    expect(conversation).toBeNull();

    // 审计写入了 sha256 与 savedToConversation=false。
    const audits = await fixture.repository.listAudit(fixture.principal, 20);
    const audit = audits.find((row) => row.action === 'WORKFLOW_SCREENSHOT_PARSE');
    expect(audit).toBeTruthy();
    expect(String(audit?.requestId)).toContain(':audit:');
    const after = audit?.after as { sha256?: string; savedToConversation?: boolean; messageCount?: number };
    expect(after?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(after?.savedToConversation).toBe(false);
    expect(after?.messageCount).toBe(2);
  });

  it('缺少图片时以中文错误失败', async () => {
    const fixture = createWorkflowFixture();
    const customer = await seedCustomer(fixture);
    const run = await runWorkflow(fixture, 'screenshot_parse', {
      companyId: customer.companyId,
      customerId: customer.id,
      mimeType: 'image/png',
    });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('请选择一张客户会话截图');
  });

  it('不支持的图片类型被拒绝', async () => {
    const fixture = createWorkflowFixture();
    const customer = await seedCustomer(fixture);
    const run = await runWorkflow(fixture, 'screenshot_parse', {
      companyId: customer.companyId,
      customerId: customer.id,
      mimeType: 'image/tiff',
      imageBase64: pngBase64,
    });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('会话截图仅支持 JPG、PNG、WebP 或 GIF');
  });

  it('专用截图解析器优先于网关能力', async () => {
    const custom = {
      detectedLanguage: 'Portuguese',
      originalText: 'custom parse',
      chineseText: '定制解析结果',
      confidence: 0.9,
      warnings: [],
      messages: [{ direction: 'INBOUND' as const, originalText: 'Oi', chineseText: '你好', visibleTime: '10:01' }],
    };
    let parserCalled = 0;
    const fixture = createWorkflowFixture({
      screenshotParser: {
        parse: async () => {
          parserCalled += 1;
          return custom;
        },
      },
    });
    const customer = await seedCustomer(fixture);
    const run = await runWorkflow(fixture, 'screenshot_parse', {
      companyId: customer.companyId,
      customerId: customer.id,
      mimeType: 'image/png',
      imageBase64: pngBase64,
    });
    expect(run.status).toBe('completed');
    expect(parserCalled).toBe(1);
    expect((run.output as { parsed: { chineseText: string } }).parsed.chineseText).toBe('定制解析结果');
  });

  it('解析结果为空时按旧语义拒绝并要求更换截图', async () => {
    const fixture = createWorkflowFixture({
      screenshotParser: {
        parse: async () => ({ detectedLanguage: '', originalText: '', chineseText: '', confidence: 0.1, warnings: [], messages: [] }),
      },
    });
    const customer = await seedCustomer(fixture);
    const run = await runWorkflow(fixture, 'screenshot_parse', {
      companyId: customer.companyId,
      customerId: customer.id,
      mimeType: 'image/png',
      imageBase64: pngBase64,
    });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('截图中没有识别出可确认的客户消息');
  });

  it('imageRef 经注入存储读取图片', async () => {
    const data = Buffer.from([1, 2, 3, 4, 5]);
    const fixture = createWorkflowFixture({
      uploadStorage: { get: async (key: string) => (key === 'shot-key' ? data : Promise.reject(new Error('missing'))) },
    });
    const customer = await seedCustomer(fixture);
    const run = await runWorkflow(fixture, 'screenshot_parse', {
      companyId: customer.companyId,
      customerId: customer.id,
      mimeType: 'image/png',
      imageRef: 'shot-key',
    });
    expect(run.status).toBe('completed');
    expect((run.output as { externalReference?: string }).externalReference).toBe('shot-key');
  });
});
