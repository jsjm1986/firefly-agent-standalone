import type { Principal } from '@firefly/shared';
import type { Repository } from './types.js';

/**
 * 开通工作区。双轨归口后试用语义由余额种子承载（迁移 20261265 起），
 */
export async function openWorkspace(repository: Repository, principal: Principal, name: string) {
  const company = await repository.createCompany(principal, { legalName: name, displayName: name });
  await repository.appendAudit(principal, {
    action: 'COMPANY_PROVISIONED',
    entityId: company.id,
    entityType: 'company',
    after: { name },
  });
  return { company };
}
