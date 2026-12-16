import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { Principal } from '../../src/db/types.js';
import { buildServer } from '../../src/server.js';
import { testEnv } from '../../src/env.js';
import { customerDetailBlocks } from '../../src/tools/ui-blocks.js';
import { collectScopedLeads } from '../../src/workflows/buyer-feedback.js';
import { registerUser } from '../helpers/app.js';

// 显式指定测试库，避免通过默认连接写入业务库。
const databaseUrl = process.env.DATABASE_URL;
it.skipIf(!databaseUrl)(
  '采购依据随指定批次入库，补查岗位保留出处、不重复也不授予发送权限',
  async () => {
    const app = await buildServer({ env: testEnv({ DATABASE_URL: databaseUrl! }) });
    try {
      const { principal, company, token } = await registerUser(app, randomUUID() + '@example.com');
      const p: Principal = { ...principal, role: 'OWNER' };
      const repo = app.repository;
      const companyId = company.id;
      const base = { companyId, modelMode: 'live', modelProvider: 'fixture', modelName: 'fixture' };
      const { profile } = await repo.createProfile(p, { ...base, profile: {}, claims: [] });
      const scope = { product: '文档本地化服务' };
      const { analysis } = await repo.createMarketAnalysis(p, { ...base, profileVersionId: profile.id, scope, analysis: {}, evidence: [] });
      const checkedAt = '2026-12-01T12:00:00.000Z';
      const lead = async (name: string, jobTitle: string, legalName = 'Buyer Software Ltd') => {
        const email = name.toLowerCase() + '@buyer.example';
        const sourceUrl = 'https://buyer.example/' + name;
        const sourceExcerpt = [name, jobTitle, email].join(' · ');
        const portal = {
          kind: 'ROLE_EMAIL',
          role: jobTitle,
          email,
          mx: 'FOUND',
          sourceUrl,
          anchorUrl: sourceUrl,
          countryCode: 'GB',
          sourceExcerpt,
          checkedAt,
        };
        const { job, leads } = await repo.createDiscoveryJob(p, {
          ...base,
          marketAnalysisId: analysis.id,
          mode: 'FOCUS',
          criteria: scope,
          targetCount: 1,
          leads: [
            {
              legalName,
              dedupeKey: 'GB:' + legalName,
              domain: 'buyer.example',
              countryCode: 'GB',
              buyerType: '软件开发商',
              fitScore: 80,
              intentScore: 0,
              reachabilityScore: 10,
              profile: { sourceQuality: { identity: 'SOURCE_CHECKED' }, procurementResearch: [portal] },
              contacts: [
                {
                  fullName: name,
                  jobTitle,
                  email,
                  linkedinUrl: null,
                  facebookUrl: null,
                  whatsapp: null,
                  verificationStatus: 'PUBLIC_SOURCE',
                  sourceUrl,
                  sourceExcerpt,
                },
              ],
              evidence: [
                {
                  evidenceType: 'PURCHASE_SIGNAL',
                  sourceUrl,
                  sourceExcerpt: 'Buyer sought localization via ' + name,
                  claim: '曾征集本地化供应商',
                  sourceTitle: '采购公告',
                  publishedAt: '2026-06-10T12:00:00.000Z',
                  verifiedAt: checkedAt,
                  sourceTier: 'PRIMARY',
                  confidence: 0.8,
                },
              ],
            },
          ],
        });
        return { job, lead: leads[0]!, portal, collect: () => collectScopedLeads(repo, p, companyId, [leads[0]!.id], job.id) };
      };
      const first = await lead('Alex', 'Sourcing');
      const next = await lead('Lee', 'Procurement');
      expect(first.lead.id).toBe(next.lead.id);
      expect(await repo.getLeadEvidence(p, first.lead.id, companyId)).toMatchObject([{ verifiedAt: checkedAt }]);
      expect(await repo.getLeadEvidence(p, first.lead.id, randomUUID())).toEqual([]);
      const initial = (await first.collect()).customers[0]!;
      expect(initial.contacts).toMatchObject([
        {
          email: first.portal.email,
          jobTitle: 'Sourcing',
          sourceUrl: first.portal.sourceUrl,
          sourceExcerpt: first.portal.sourceExcerpt,
          verificationStatus: 'UNVERIFIED',
        },
      ]);
      expect((await next.collect()).createdCount).toBe(0);
      expect((await next.collect()).createdCount).toBe(0);
      const customer = (await repo.getCustomer(p, initial.id))!;
      expect(customer.contacts).toHaveLength(2);
      expect(customer.contacts.find((c) => c.fullName === 'Lee')).toMatchObject({
        verificationStatus: 'UNVERIFIED',
        email: next.portal.email,
        jobTitle: 'Procurement',
        sourceUrl: next.portal.sourceUrl,
        sourceExcerpt: next.portal.sourceExcerpt,
      });
      expect(customer.profile['researchOrigins']).toMatchObject(
        [first, next].map(({ job, portal, lead }) => ({
          jobId: job.id,
          evidence: [{ sourceExcerpt: lead.evidence[0]!.sourceExcerpt, verifiedAt: checkedAt }],
          assessment: {
            procurementResearch: [portal],
            citedContacts: [{ role: portal.role, email: portal.email, excerpt: portal.sourceExcerpt }],
          },
        })),
      );
      const blocks = await customerDetailBlocks(repo, p, customer);
      const evidence = blocks.filter((b) => b.component === 'EvidenceList').flatMap((b) => b.props['evidence'] as unknown[]);
      for (const batch of [first, next]) {
        expect(evidence).toContainEqual(
          expect.objectContaining({
            title: expect.stringContaining(batch.portal.email),
            url: batch.portal.sourceUrl,
            excerpt: batch.portal.sourceExcerpt,
          }),
        );
        expect(evidence).toContainEqual(
          expect.objectContaining({ excerpt: batch.lead.evidence[0]!.sourceExcerpt, sourceType: expect.stringContaining('已对照原文') }),
        );
      }
      expect(await repo.listCustomerChannels(p, customer.id)).toHaveLength(0);
      // 同集团网站不能单独作为归并依据。
      const subsidiary = await lead('Sam', 'Sourcing', 'Buyer Software Europe Ltd');
      expect((await subsidiary.collect()).createdCount).toBe(1);
      const page = (offset: number) => repo.searchDiscoveryLeads(p, companyId, { limit: 1, offset, activeWithTotal: true });
      const firstPage = await page(0);
      expect(firstPage[0]?.total).toBe(2);
      const snap = (
        await app.inject({ url: '/api/v1/companies/' + companyId + '/workbench', headers: { authorization: 'Bearer ' + token } })
      ).json();
      expect(snap.leadTotal).toBe(2);
      expect(snap.customers.find((c: { id: string }) => c.id === customer.id).procurement).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'ROLE_EMAIL', mx: 'FOUND' })]),
      );
      expect(snap.leads[0].procurement[0].sourceUrl).toContain('buyer.example');
      expect((await page(1))[0]?.lead.id).not.toBe(firstPage[0]?.lead.id);
      expect(await page(2)).toEqual([]);
      expect((await repo.getCustomer(p, customer.id))?.contacts).toHaveLength(2);
    } finally {
      await app.close();
    }
  },
  15000,
);

it.skipIf(!databaseUrl)(
  'PostgreSQL 工作台导入与联系人状态升级保留渠道、来源和停联记录',
  async () => {
    const app = await buildServer({ env: testEnv({ DATABASE_URL: databaseUrl! }) });
    try {
      const { principal, company, token } = await registerUser(app, randomUUID() + '@example.com');
      const p: Principal = { ...principal, role: 'OWNER' };
      const repo = app.repository;
      const base = '/api/v1/companies/' + company.id;
      const headers = { authorization: 'Bearer ' + token };
      const imported = await app.inject({
        method: 'POST',
        url: base + '/customers/import',
        headers,
        payload: { preview: false, rows: [{ legalName: 'International Services', countryCode: 'DE', note: '已报价，停止联系' }] },
      });
      expect(imported.statusCode, imported.body).toBe(200);
      const customerId = imported.json().items[0].customerId;
      const input = {
        companyId: company.id,
        customerId,
        contactId: null,
        type: 'EMAIL',
        scope: 'CONTACT',
        address: 'person@example.com',
        displayName: '联系人',
        verificationStatus: 'UNVERIFIED',
        sourceUrl: 'https://example.com/team',
      };
      const channel = await repo.createCustomerChannel(p, input);
      const confirmed = await repo.createCustomerChannel(p, { ...input, verificationStatus: 'OPERATOR_CONFIRMED', sourceUrl: null });
      expect(confirmed).toMatchObject({ id: channel.id, verificationStatus: 'OPERATOR_CONFIRMED', sourceUrl: input.sourceUrl });
      await repo.createCustomerChannel(p, input);
      const result = await app.inject({ url: base + '/workbench', headers });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json().channels).toMatchObject([{ verificationStatus: 'OPERATOR_CONFIRMED' }]);
      expect(result.json().customers[0]).toMatchObject({ importStage: '高意向/报价中', restriction: expect.stringContaining('停止联系') });
    } finally {
      await app.close();
    }
  },
  15000,
);
