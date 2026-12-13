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
      const { principal, company } = await registerUser(app, randomUUID() + '@example.com');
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
        const portal = { kind: 'ROLE_EMAIL', role: jobTitle, email, mx: 'FOUND', sourceUrl, sourceExcerpt, checkedAt };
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
      expect((await repo.getCustomer(p, customer.id))?.contacts).toHaveLength(2);
    } finally {
      await app.close();
    }
  },
  15000,
);
