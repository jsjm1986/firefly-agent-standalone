/** content_generate 工作流测试：项目创建、素材授权拒绝、payload 兼容、本地化版本链。 */
import { describe, expect, it } from 'vitest';
import { createWorkflowFixture, runWorkflow, seedCompanyWithProfile, type WorkflowFixture } from './helpers/workflows.js';
import type { ContentAsset } from '../src/db/types.js';

async function seedAsset(
  fixture: WorkflowFixture,
  companyId: string,
  options: { type?: string; rightsConfirmed?: boolean; publicApproved?: boolean; name?: string } = {},
): Promise<ContentAsset> {
  return fixture.repository.createContentAsset(fixture.principal, {
    companyId,
    type: options.type ?? 'IMAGE',
    originalName: options.name ?? 'factory-photo.jpg',
    mimeType: 'image/jpeg',
    storageKey: `test-${Math.random().toString(36).slice(2)}`,
    sha256: 'a'.repeat(64),
    sizeBytes: 1024,
    description: '工厂素材',
    rightsConfirmed: options.rightsConfirmed ?? true,
    publicApproved: options.publicApproved ?? true,
  } as never);
}

const baseInput = (assetIds: string[]) => ({
  format: 'ARTICLE',
  platform: 'LINKEDIN',
  audience: '海外输电项目采购与技术负责人',
  targetLanguage: 'English',
  assetIds,
});

describe('content_generate 工作流', () => {
  it('全流程创建 DRAFT 内容项目并审计', async () => {
    const fixture = createWorkflowFixture();
    const { company, claims } = await seedCompanyWithProfile(fixture);
    const asset = await seedAsset(fixture, company.id);

    const run = await runWorkflow(fixture, 'content_generate', { companyId: company.id, ...baseInput([asset.id]) });
    expect(run.status).toBe('completed');
    expect(run.completedSteps).toEqual(['load-context', 'check-approved-claims', 'consume-quota', 'call-model', 'validate-persist']);

    const output = run.output as {
      project: {
        id: string;
        status: string;
        version: number;
        chineseTitle: string;
        evidenceClaimIds: string[];
        assetIds: string[];
        modelProvider: string;
      };
      relocalized: boolean;
    };
    expect(output.relocalized).toBe(false);
    expect(output.project.status).toBe('DRAFT');
    expect(output.project.version).toBe(1);
    expect(output.project.chineseTitle.length).toBeGreaterThan(0);
    expect(output.project.assetIds).toEqual([asset.id]);
    expect(output.project.evidenceClaimIds).toContain(claims[0]!.id);
    expect(output.project.modelProvider).toBe('firefly');

    const audits = await fixture.repository.listAudit(fixture.principal, 20);
    const audit = audits.find((row) => row.action === 'WORKFLOW_CONTENT_GENERATE');
    expect(audit).toBeTruthy();
    expect(audit?.entityId).toBe(output.project.id);
    expect(String(audit?.requestId)).toContain(':validate-persist:');
  });

  it('未确认使用权的素材不得纳入生成', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    const asset = await seedAsset(fixture, company.id, { rightsConfirmed: false });

    const run = await runWorkflow(fixture, 'content_generate', { companyId: company.id, ...baseInput([asset.id]) });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('素材尚未确认版权或可公开范围');
    expect(run.completedSteps).not.toContain('call-model');

    const projects = await fixture.repository.listContentProjects(fixture.principal, company.id);
    expect(projects.length).toBe(0);
  });

  it('素材未确认可公开范围同样被拒绝', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    const asset = await seedAsset(fixture, company.id, { publicApproved: false });
    const run = await runWorkflow(fixture, 'content_generate', { companyId: company.id, ...baseInput([asset.id]) });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('素材尚未确认版权或可公开范围');
  });

  it('IMAGE 格式缺少图片素材时失败', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    const document = await seedAsset(fixture, company.id, { type: 'DOCUMENT', name: 'catalog.pdf' });
    const run = await runWorkflow(fixture, 'content_generate', {
      companyId: company.id,
      format: 'IMAGE',
      platform: 'LINKEDIN',
      audience: '海外采购负责人',
      targetLanguage: 'English',
      assetIds: [document.id],
    });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('生成图片内容至少需要一张已授权图片');
  });

  it('无已批准事实主张时触发门槛失败', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture, { approveClaims: false });
    const asset = await seedAsset(fixture, company.id);
    const run = await runWorkflow(fixture, 'content_generate', { companyId: company.id, ...baseInput([asset.id]) });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('至少需要一条已批准企业事实');
  });

  it('业务参数可经 payload 透传（工具层兼容）', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    const asset = await seedAsset(fixture, company.id);
    const run = await runWorkflow(fixture, 'content_generate', {
      companyId: company.id,
      payload: baseInput([asset.id]),
    });
    expect(run.status).toBe('completed');
    const projects = await fixture.repository.listContentProjects(fixture.principal, company.id);
    expect(projects.length).toBe(1);
  });

  it('缺失业务参数时以中文校验错误失败', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    const run = await runWorkflow(fixture, 'content_generate', { companyId: company.id, format: 'ARTICLE' });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('内容生成参数不完整或格式不正确');
  });

  it('携带 relocalize 中文改写时追加本地化版本链', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    const asset = await seedAsset(fixture, company.id);
    const run = await runWorkflow(fixture, 'content_generate', {
      companyId: company.id,
      ...baseInput([asset.id]),
      relocalize: { chineseTitle: '改写后的中文标题', chineseBody: '改写后的中文正文，保留事实含义并补充项目适配说明。' },
    });
    expect(run.status).toBe('completed');
    expect(run.completedSteps).toContain('localize');
    const output = run.output as {
      project: { id: string; version: number; parentProjectId: string | null; chineseTitle: string; status: string };
      draft: { id: string };
      relocalized: boolean;
    };
    expect(output.relocalized).toBe(true);
    expect(output.project.version).toBe(2);
    expect(output.project.parentProjectId).toBe(output.draft.id);
    expect(output.project.chineseTitle).toBe('改写后的中文标题');

    const projects = await fixture.repository.listContentProjects(fixture.principal, company.id);
    expect(projects.length).toBe(2);
    const parent = projects.find((item) => item.id === output.draft.id);
    expect(parent?.status).toBe('SUPERSEDED');
    const current = projects.find((item) => item.id === output.project.id);
    expect(current?.status).toBe('DRAFT');
  });

  it('不携带 relocalize 时不执行本地化步骤', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    const asset = await seedAsset(fixture, company.id);
    const run = await runWorkflow(fixture, 'content_generate', { companyId: company.id, ...baseInput([asset.id]) });
    expect(run.status).toBe('completed');
    expect(run.completedSteps).not.toContain('localize');
  });

  it('relocalize 可经 payload 透传并形成版本链', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    const asset = await seedAsset(fixture, company.id);
    const run = await runWorkflow(fixture, 'content_generate', {
      companyId: company.id,
      payload: {
        ...baseInput([asset.id]),
        relocalize: { chineseTitle: 'payload 改写标题', chineseBody: 'payload 改写后的中文正文，保留事实含义。' },
      },
    });
    expect(run.status).toBe('completed');
    expect(run.completedSteps).toContain('localize');
    expect((run.output as { project: { chineseTitle: string } }).project.chineseTitle).toBe('payload 改写标题');
  });

  it('relocalize 显式传入但结构非法时不得静默忽略', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    const asset = await seedAsset(fixture, company.id);
    const run = await runWorkflow(fixture, 'content_generate', {
      companyId: company.id,
      ...baseInput([asset.id]),
      // 顶层 relocalize 本身已是严格 schema；payload 是工具兼容透传通道，
      // 因此非法嵌套对象必须穿过 inputSchema，在 load-context 中被显式拒绝。
      payload: { relocalize: { chineseTitle: '只有标题没有正文' } },
    });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('内容本地化参数不完整或格式不正确');
    expect(await fixture.repository.listContentProjects(fixture.principal, company.id)).toHaveLength(0);
  });
});
