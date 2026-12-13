import { randomUUID } from 'node:crypto';
import type { Principal } from '@firefly/shared';
import type { Repository } from '../src/db/types.js';

export async function verifyFixture(repository: Repository, principal: Principal, customerId: string) {
  for (const task of await repository.listCustomerTasks(principal, customerId))
    await repository.decideCustomerTask(principal, task.id, 'DONE');
  return repository.updateCustomer(principal, customerId, { status: 'READY_FOR_OUTREACH' });
}

export async function approvedMarketFixture(repo: Repository, p: Principal, companyId: string) {
  const product = '玻璃绝缘子';
  const text = '本企业供应玻璃绝缘子，主要用于架空输电线路。';
  const source = await repo.createSource(
    p,
    {
      companyId,
      kind: 'catalog',
      title: '产品手册',
      mimeType: 'text/plain',
      extractedText: text,
      sha256: randomUUID().replaceAll('-', '').repeat(2),
    },
    [text],
  );
  const created = await repo.createProfile(p, {
    companyId,
    modelProvider: 'fixture',
    modelName: 'fixture',
    modelMode: 'live',
    profile: {},
    claims: ['CORE_PRODUCT', 'APPLICATION'].map((category) => ({
      category,
      product,
      claimText: text,
      confidence: 0.95,
      sensitive: false,
      evidenceSourceId: source.id,
      evidenceOrdinal: 0,
      evidenceExcerpt: text,
    })),
  });
  for (const claim of created.claims) await repo.decideClaim(p, claim.id, 'APPROVED');
  return created.profile;
}
