import type { Principal } from '@firefly/shared';
import type { Repository } from './types.js';

export async function openWorkspace(repository: Repository, principal: Principal, name: string, trialDays: number) {
  const company = await repository.createCompany(principal, { legalName: name, displayName: name });
  const subscription = await repository.ensureTrialSubscription(principal, trialDays);
  await repository.appendAudit(principal, {
    action: 'COMPANY_PROVISIONED',
    entityId: company.id,
    entityType: 'company',
    after: { name, subscriptionId: subscription.id },
  });
  return { company, subscription };
}
