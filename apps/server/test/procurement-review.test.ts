import { expect, it } from 'vitest';
import {
  procurementBuyers,
  attachProcurementContacts,
  reuseProcurementEvidence,
  mergeProcurementBuyers,
} from '../src/workflows/procurement-evidence.js';
import { workflowResultForAgent } from '../src/tools/deferred.js';
import type { WorkflowRunSnapshot } from '../src/workflows/runner.js';
import type { ProcurementNotice } from '@firefly/domain';

it('官方采购联系人跨批次保留出处，已标错邮箱不复活，不能计为已验证收件人', () => {
  const address = 'procurement@buyer.example';
  const notice: ProcurementNotice = {
    id: '5-2026',
    provider: 'TED',
    title: 'Tender',
    buyerName: 'Buyer GmbH',
    countryCode: 'DE',
    sourceUrl: 'https://ted.europa.eu/en/notice/-/detail/5-2026',
    sourceExcerpt: 'Software localisation services',
    publishedAt: '2026-01-10',
    checkedAt: '2026-01-20T12:00:00Z',
    stage: 'CLOSED',
    relevance: 'PRODUCT',
    contact: { email: address, role: 'Procurement Office', excerpt: 'Procurement Office: ' + address },
  };
  const stored = reuseProcurementEvidence([notice], [], 'DE');
  const [supplement] = procurementBuyers(stored, '软件本地化');
  expect(supplement).toBeDefined();
  const present = { ...supplement!, profile: {}, contacts: [] };
  const merged = mergeProcurementBuyers([present], [supplement!], () => false).existing[0]!;
  const ready = attachProcurementContacts(merged);
  expect(ready.contacts[0]).toMatchObject({ email: address, verificationStatus: 'PUBLIC_SOURCE', sourceExcerpt: notice.contact!.excerpt });
  expect(attachProcurementContacts(merged, [address]).contacts).toEqual([]);
  const pending = attachProcurementContacts({
    ...ready,
    profile: {
      procurementResearch: [
        {
          kind: 'EXTERNAL_EMAIL',
          countryCode: 'DE',
          email: address,
          sourceUrl: notice.sourceUrl,
          anchorUrl: notice.sourceUrl,
          sourceExcerpt: notice.contact!.excerpt,
          checkedAt: notice.checkedAt,
          mx: 'FOUND',
        },
      ],
    },
  });
  expect(pending.contacts).toEqual([]);
  const view = workflowResultForAgent({
    workflow: 'buyer_enrichment',
    status: 'completed',
    output: { leads: [ready] },
  } as WorkflowRunSnapshot);
  expect(view['leads']).toMatchObject([
    { verifiedContacts: 0, publicContactsPendingVerification: 1, procurementResearch: [{ email: address }] },
  ]);
  const changed = reuseProcurementEvidence([{ ...notice, contact: { ...notice.contact, email: 'other@buyer.example' } }], [], 'DE');
  expect(changed[0]?.contact).toBeUndefined();
});
