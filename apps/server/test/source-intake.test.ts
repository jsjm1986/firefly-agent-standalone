import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { zipSync } from 'fflate';
import { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { testEnv } from '../src/env.js';
import { buildServer, type BuiltServer } from '../src/server.js';
import { auth, legacyOwner, registerUser } from './helpers/app.js';

const databaseUrl = process.env.DATABASE_URL;
const encode = (value: string) => Buffer.from(value, 'utf8');

function multipart(filename: string, data: Uint8Array) {
  const boundary = randomUUID();
  return {
    headers: { 'content-type': 'multipart/form-data; boundary=' + boundary },
    payload: Buffer.concat([
      Buffer.from(
        '--' +
          boundary +
          '\r\nContent-Disposition: form-data; name="file"; filename="' +
          filename +
          '"\r\nContent-Type: application/octet-stream\r\n\r\n',
      ),
      Buffer.from(data),
      Buffer.from('\r\n--' + boundary + '--\r\n'),
    ]),
  };
}

type IntakeView = {
  status: string;
  companyId?: string;
  clarificationRunId?: string;
  question?: { revision: number; question: string };
  outcome?: string;
  error?: string;
  review?: { revision: number; suggestedNames: string[]; entries: Array<{ id: number; state: string; name: string }> };
  sources?: Array<{ id: string; title: string }>;
  summary?: { component: string };
  claims?: { props: { claims: Array<{ claimId: string; source?: string; status: string }> } };
};

async function waitForView(app: BuiltServer, url: string, token: string, status: string, revision?: number): Promise<IntakeView> {
  const deadline = Date.now() + 9_000;
  let current: IntakeView | undefined;
  while (Date.now() < deadline) {
    const response = await app.inject({ method: 'GET', url, headers: auth(token) });
    expect(response.statusCode, response.body).toBe(200);
    const view = response.json<IntakeView>();
    if (view.status === status && (revision === undefined || view.review?.revision === revision)) return view;
    if (view.status === 'failed') throw new Error(view.error ?? '资料任务失败');
    current = view;
    await delay(40);
  }
  throw new Error('尚未进入预期状态：' + JSON.stringify(current));
}

async function exercise(url?: string, multipleCompanies = false) {
  const uploadDir = await mkdtemp(join(tmpdir(), 'firefly-intake-test-'));
  let app: BuiltServer | undefined;
  const open = async (runMigrations: boolean) =>
    buildServer({
      env: testEnv({ UPLOAD_DIR: uploadDir, DATABASE_URL: url }),
      runMigrations,
      seedAnboDemo: false,
    });
  try {
    app = await open(true);
    const user = await legacyOwner(app, 'intake-' + randomUUID() + '@example.com');
    const other = await registerUser(app, 'other-' + randomUUID() + '@example.com');
    const headers = auth(user.token);
    const created = await app.inject({ method: 'POST', url: '/api/v1/threads', headers, payload: {} });
    const threadId = created.json().thread.id as string;
    const threadPath = '/api/v1/threads/' + threadId;
    const base = threadPath + '/materials';
    const catalog = encode('企业名称：示例输变电有限公司\n产品目录：玻璃绝缘子与线路配套设备，企业提供试验资料和出口服务。');
    const archive = zipSync({
      'catalog/main.txt': catalog,
      'copy.txt': catalog,
      'technical-sheet.csv': encode('model,application,qualification\nG1,high voltage distribution,type tested\n'),
      'scan.pdf': encode('This test attachment is an unreadable PDF'),
      ...(multipleCompanies ? { 'other.txt': encode('企业名称：另外一家制造有限公司\n本公司主营新型机床，不属于上面的输变电公司。') } : {}),
    });
    async function upload(current: BuiltServer) {
      const form = multipart('material.zip', archive);
      return current.inject({ method: 'POST', url: base, headers: { ...form.headers, ...headers }, payload: form.payload });
    }
    const accepted = await upload(app);
    expect(accepted.statusCode, accepted.body).toBe(202);
    const { runId } = accepted.json<{ runId: string }>();
    const task = base + '/' + runId;
    const checked = await waitForView(app, task, user.token, 'waiting', 0);
    expect(checked.review?.suggestedNames).toEqual(
      multipleCompanies ? ['示例输变电有限公司', '另外一家制造有限公司'] : ['示例输变电有限公司'],
    );
    expect(checked.review?.entries.map((entry) => entry.state)).toEqual(
      multipleCompanies ? ['ready', 'duplicate', 'ready', 'failed', 'ready'] : ['ready', 'duplicate', 'ready', 'failed'],
    );
    expect(await app.repository.listCompanies(user.principal as never)).toEqual([]);
    expect((await app.inject({ method: 'GET', url: task, headers: auth(other.token) })).statusCode).toBe(404);
    expect((await upload(app)).json().runId).toBe(runId);

    // 重启服务后，用原会话与任务 ID 继续，恢复已读取文件及待复核状态。
    if (url) {
      await app.close();
      app = undefined;
      app = await open(false);
      expect((await waitForView(app, task, user.token, 'waiting', 0)).review).toEqual(checked.review);
    }
    const failedId = checked.review!.entries.find((entry) => entry.state === 'failed')!.id;
    const fix = multipart('test-report.txt', encode('型式试验报告：记录 G1 型号的检验结果，试验报告编号为 T2026。'));
    const replaced = await app.inject({
      method: 'POST',
      url: task + '/review/0/files/' + failedId,
      headers: { ...headers, ...fix.headers },
      payload: fix.payload,
    });
    expect(replaced.statusCode, replaced.body).toBe(202);
    const after = await waitForView(app, task, user.token, 'waiting', 1);
    expect(after.review?.entries.filter((entry) => entry.state === 'ready')).toHaveLength(multipleCompanies ? 4 : 3);
    const title = '示例输变电有限公司';
    const confirmation = { target: { type: 'new', legalName: title } };
    const stale = await app.inject({ method: 'POST', url: task + '/confirm', headers, payload: { ...confirmation, revision: 0 } });
    expect(stale.statusCode).toBe(409);
    const proceed = { ...confirmation, revision: 1 };
    if (multipleCompanies) {
      const unspecified = await app.inject({ method: 'POST', url: task + '/confirm', headers, payload: proceed });
      expect(unspecified.statusCode).toBe(422);
      expect(unspecified.json().error.code).toBe('MATERIALS_SELECTION_REQUIRED');
    }
    const entryIds = after
      .review!.entries.filter((entry) => entry.state === 'ready' && entry.name !== 'other.txt')
      .map((entry) => entry.id);
    const resumed = await app.inject({
      method: 'POST',
      url: task + '/confirm',
      headers,
      payload: multipleCompanies ? { ...proceed, entryIds } : proceed,
    });
    expect(resumed.statusCode, resumed.body).toBe(202);
    const done = await waitForView(app, task, user.token, 'completed');
    expect(done.summary?.component).toBe('CompanyProfileSummary');
    const companyId = done.companyId!;
    expect((await app.runtime.getThread(threadId))?.companyId).toBe(companyId);
    expect(done.sources?.map((source) => source.title)).toEqual(['catalog/main.txt', 'technical-sheet.csv', 'test-report.txt']);
    const events = await app.runtime.listEvents(threadId);
    expect(
      events.filter((event) => event.type === 'ui_block' && (event.payload.block as { id?: string } | undefined)?.id === runId),
    ).toHaveLength(1);

    const sourcedClaim = done.claims!.props.claims.find((claim) => claim.source);
    expect(done.sources?.map((source) => source.title)).toContain(sourcedClaim?.source);
    const evidence = done.sources!.find((source) => source.title === sourcedClaim!.source)!;
    const original = await app.inject({
      method: 'GET',
      url: '/api/v1/companies/' + companyId + '/sources/' + evidence.id + '/original',
      headers,
    });
    expect(original.statusCode).toBe(200);
    expect(original.rawPayload.length).toBeGreaterThan(0);
    const review = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers,
      payload: { action: 'approve-claim', payload: { claimId: sourcedClaim!.claimId } },
    });
    expect(review.statusCode, review.body).toBe(200);
    const reviewed = await waitForView(app, task, user.token, 'completed');
    expect(reviewed.claims?.props.claims.find((claim) => claim.claimId === sourcedClaim!.claimId)?.status).toBe('approved');
    expect(done.clarificationRunId).toBeTruthy();
    const clarification = threadPath + '/profile-clarifications/' + done.clarificationRunId;
    const question = await waitForView(app, clarification, user.token, 'waiting');
    expect(question.question?.question).toMatch(/场景|供货产品/);
    expect((await app.inject({ url: clarification, headers: auth(other.token) })).statusCode).toBe(404);
    if (url) {
      await app.close();
      app = await open(false);
      expect((await waitForView(app, clarification, user.token, 'waiting')).question).toEqual(question.question);
    }
    const revision = question.question!.revision;
    const answerType = multipleCompanies ? 'not_applicable' : url ? 'answer' : 'defer';
    const answer = { type: answerType, revision, text: '优先开发钢化玻璃绝缘子，用在高压架空输电线路。' };
    const response = await app.inject({ method: 'POST', url: clarification + '/reply', headers, payload: answer });
    expect(response.statusCode, response.body).toBe(202);
    const completedClarification = await waitForView(app, clarification, user.token, 'completed');
    const outcome = multipleCompanies ? 'NOT_APPLICABLE' : url ? 'REVIEW_REQUIRED' : 'DEFERRED';
    expect(completedClarification.outcome).toBe(outcome);
    const gaps = await app.repository.listWorkspaceRecords(user.principal as never, companyId, 'PROFILE_GAP');
    expect(gaps).toHaveLength(1);
    expect(gaps[0]?.data).toMatchObject({ status: outcome, runId: done.clarificationRunId });
    expect((await app.inject({ method: 'POST', url: clarification + '/reply', headers, payload: answer })).statusCode).toBe(409);
    if (url) {
      const sourceId = gaps[0]?.data['sourceId'];
      expect(
        (await app.repository.listSources(user.principal as never, companyId)).some(
          (source) => source.id === sourceId && source.extractedText === answer.text,
        ),
      ).toBe(true);
      expect(completedClarification.claims?.props.claims.length).toBeGreaterThan(0);
    }
    if (answerType === 'defer') expect(Date.parse(String(gaps[0]?.data['revisitAt']))).toBeGreaterThan(Date.now());
    if (url) {
      const renewed = await app.inject({
        method: 'POST',
        url: threadPath + '/profile-clarifications',
        headers,
        payload: { previousRunId: done.clarificationRunId, resume: true },
      });
      expect(renewed.statusCode, renewed.body).toBe(202);
      const renewedRunId = renewed.json().runId;
      const resumedQuestion = await waitForView(app, threadPath + '/profile-clarifications/' + renewedRunId, user.token, 'waiting');
      expect(resumedQuestion.question?.question).toBe(question.question?.question);
      await app.close();
      app = await open(false);
      const history = await app.inject({ url: threadPath + '/events', headers });
      expect(history.json().events).toContainEqual(
        expect.objectContaining({
          type: 'ui_block',
          payload: { block: expect.objectContaining({ component: 'ProfileClarification', props: { runId: renewedRunId } }) },
        }),
      );
      expect((await app.inject({ url: clarification, headers })).json().continued).toBe(true);
      const duplicate = await app.inject({
        method: 'POST',
        url: threadPath + '/profile-clarifications',
        headers,
        payload: { previousRunId: done.clarificationRunId, resume: false },
      });
      expect(duplicate.json().runId).toBe(renewedRunId);
    }
    expect(await app.repository.listCompanies(user.principal as never)).toHaveLength(1);
  } finally {
    await app?.close();
    await rm(uploadDir, { recursive: true, force: true });
  }
}

describe('企业资料任务 · 正常对话入口', () => {
  it('空账号上传 ZIP，去重，补交失败文件并生成可复核画像', async () => exercise());
  it('资料包包含多个企业时按确认的文件范围入库', async () => exercise(undefined, true));
  it('新用户先传单个文件，再录入官网，复用资料确认、画像和企业归属', async () => {
    const uploadDir = await mkdtemp(join(tmpdir(), 'firefly-intake-single-'));
    const org = '单文件验收制造有限公司';
    const website = 'https://factory.example/';
    const app = await buildServer({
      env: testEnv({ UPLOAD_DIR: uploadDir }),
      websiteSourceFetcherOverride: {
        async fetch() {
          return {
            canonicalUrl: website,
            title: '工厂产品与服务',
            text: '企业名称：' + org + '\n可提供高电压输电线路设备与售后工程支持。',
            warnings: [],
          };
        },
      },
    });
    try {
      const user = await registerUser(app, 'single-intake-' + randomUUID() + '@example.com', org);
      const headers = auth(user.token);
      const thread = (await app.inject({ method: 'POST', url: '/api/v1/threads', headers, payload: {} })).json().thread;
      const url = '/api/v1/threads/' + thread.id + '/materials';
      const form = multipart(
        'catalog.txt',
        encode('企业名称：' + org + '\n产品目录：高电压输电线路用玻璃制绝缘子，提供对应型号的试验资料。'),
      );
      const uploaded = await app.inject({ method: 'POST', url, headers: { ...headers, ...form.headers }, payload: form.payload });
      expect(uploaded.statusCode, uploaded.body).toBe(202);
      const fileTask = url + '/' + uploaded.json().runId;
      const review = await waitForView(app, fileTask, user.token, 'waiting');
      expect(review.review?.suggestedNames).toEqual([org]);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: fileTask + '/confirm',
            headers,
            payload: { revision: 0, target: { type: 'existing', companyId: user.company.id } },
          })
        ).statusCode,
      ).toBe(202);
      const { companyId } = await waitForView(app, fileTask, user.token, 'completed');
      const fetched = await app.inject({ method: 'POST', url: url + '/url', headers, payload: { url: website } });
      expect(fetched.statusCode, fetched.body).toBe(202);
      const webTask = url + '/' + fetched.json().runId;
      expect((await waitForView(app, webTask, user.token, 'waiting')).review?.entries).toEqual([
        expect.objectContaining({ name: '工厂产品与服务', state: 'ready' }),
      ]);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: webTask + '/confirm',
            headers,
            payload: { revision: 0, target: { type: 'existing', companyId } },
          })
        ).statusCode,
      ).toBe(202);
      expect((await waitForView(app, webTask, user.token, 'completed')).companyId).toBe(companyId);
      const sources = await app.repository.listSources(user.principal as never, companyId!);
      expect(sources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ title: 'catalog.txt', kind: 'other' }),
          expect.objectContaining({ title: '工厂产品与服务', kind: 'website', sourceUrl: website }),
        ]),
      );
    } finally {
      await app.close();
      await rm(uploadDir, { recursive: true, force: true });
    }
  });
  it.skipIf(!databaseUrl)(
    'PostgreSQL 重启后恢复原任务，写入企业原件与画像',
    async () => {
      const pool = new Pool({ connectionString: databaseUrl });
      try {
        await pool.query('SELECT 1');
      } finally {
        await pool.end();
      }
      await exercise(databaseUrl);
    },
    25_000,
  );

  it.skipIf(!databaseUrl)(
    '已延期的画像缺项到期后，在原会话显示提醒和继续入口',
    async () => {
      const app = await buildServer({ env: testEnv({ DATABASE_URL: databaseUrl }), seedAnboDemo: false });
      try {
        const user = await registerUser(app, 'reminder-' + randomUUID() + '@example.com');
        const principal = { ...user.principal, role: 'OWNER' as const };
        const headers = auth(user.token);
        const company = user.company;
        const { profile } = await app.repository.createProfile(principal, {
          companyId: company.id,
          modelProvider: 'fake',
          modelName: 'fake',
          modelMode: 'simulated',
          profile: {},
          claims: [],
        });
        const { thread } = (await app.inject({ method: 'POST', url: '/api/v1/threads', headers, payload: {} })).json();
        const scope = { threadId: thread.id, companyId: company.id, userId: principal.userId };
        const { runId } = await app.workflowRunner.startWorkflow(
          'profile_clarification',
          { ...scope, profileId: profile.id },
          { tenantId: principal.tenantId },
        );
        const task = '/api/v1/threads/' + thread.id + '/profile-clarifications/' + runId;
        const waiting = await waitForView(app, task, user.token, 'waiting');
        const deferred = await app.inject({
          method: 'POST',
          url: task + '/reply',
          headers,
          payload: { type: 'defer', revision: waiting.question!.revision, revisitDays: 1 },
        });
        expect(deferred.statusCode).toBe(202);
        expect((await waitForView(app, task, user.token, 'completed')).outcome).toBe('DEFERRED');
        const [gap] = await app.repository.listWorkspaceRecords(principal, company.id, 'PROFILE_GAP');
        expect(gap?.data).toMatchObject({ runId, status: 'DEFERRED' });
        expect(Date.parse(String(gap!.data['revisitAt']))).toBeGreaterThan(Date.now());
        const dueAt = new Date(Date.now() + 120).toISOString();
        await app.repository.updateWorkspaceRecord(principal, company.id, 'PROFILE_GAP', gap!.recordKey, { revisitAt: dueAt });
        await app.workflowRunner.startWorkflow(
          'profile_gap_reminder',
          { ...scope, previousRunId: runId, gapKey: gap!.recordKey, dueAt },
          { tenantId: principal.tenantId },
        );
        await vi.waitFor(
          async () => {
            const events = await app.runtime.listEvents(thread.id);
            expect(events.filter((event) => event.type === 'ui_block').map((event) => event.payload.block)).toEqual(
              expect.arrayContaining([
                expect.objectContaining({ component: 'Notice', props: expect.objectContaining({ title: '画像补资料已到期' }) }),
                expect.objectContaining({ component: 'ProfileClarification', props: { runId } }),
              ]),
            );
          },
          { timeout: 6000, interval: 80 },
        );
      } finally {
        await app.close();
      }
    },
    15_000,
  );
});
