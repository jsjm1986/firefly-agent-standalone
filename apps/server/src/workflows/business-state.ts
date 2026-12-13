import type { Principal } from '@firefly/shared';
import type { Claim, ProfileVersion, Repository, WorkspaceRecord } from '../db/types.js';
import { applicableClaims, effectiveClaims, factsFingerprint, loadBusinessClaims, normalizedFactText } from '../db/profile-facts.js';
import { profileProducts, profileReadiness } from './profile-readiness.js';
import { marketMatchBlocker, reportCountries, reportIsCurrent, scopeText } from './market-selection.js';
import type { WorkflowRunner } from './runner.js';

export async function researchState(repo: Repository, p: Principal, companyId: string) {
  const [profile, history, reports, targets] = await Promise.all([
    repo.getLatestProfile(p, companyId),
    repo.listCompanyClaims(p, companyId),
    repo.listMarketAnalyses(p, companyId),
    repo.listWorkspaceRecords(p, companyId, 'TARGET_MARKET'),
  ]);
  const facts = effectiveClaims(history);
  const products = profileProducts(facts, profile ?? undefined).filter((name) => {
    const ready = profileReadiness(facts, name);
    return ready.hasProduct && ready.hasUse;
  });
  const markets = reports
    .sort((a, b) => b.version - a.version)
    .map((report) => {
      const product = scopeText(report.scope['product']);
      const fingerprint = factsFingerprint(applicableClaims(facts, product));
      const current =
        report.status === 'COMPLETED' &&
        products.some((name) => normalizedFactText(name) === normalizedFactText(product)) &&
        reportIsCurrent(report, fingerprint);
      const countries = [...reportCountries(report)].map((code) => ({
        code,
        reason: !current ? '产品或用途依据已变化，请更新研究' : marketMatchBlocker(report, code)?.message,
      }));
      const eligible = countries.filter((row) => !row.reason).map((row) => row.code);
      const selected = targets.filter(
        ({ data }) =>
          data['reportId'] === report.id &&
          data['reportVersion'] === report.version &&
          data['state'] === 'ACTIVE' &&
          (!data['factFingerprint'] || data['factFingerprint'] === fingerprint) &&
          eligible.includes(scopeText(data['countryCode'])),
      );
      return { reportId: report.id, product, current, countries, eligible, active: selected.map((t) => scopeText(t.data['countryCode'])) };
    });
  return {
    reports,
    targets,
    history,
    profile,
    facts,
    progress: { products, markets, profileReady: products.length > 0, marketReady: markets.some((m) => m.active.length > 0) },
  };
}

export async function researchProgress(repo: Repository, p: Principal, companyId: string) {
  return (await researchState(repo, p, companyId)).progress;
}

export async function profileGaps(repo: Repository, p: Principal, companyId: string) {
  const [facts, profile, records] = await Promise.all([
    loadBusinessClaims(repo, p, companyId),
    repo.getLatestProfile(p, companyId),
    repo.listWorkspaceRecords(p, companyId, 'PROFILE_GAP'),
  ]);
  return unresolvedGaps(facts, profile, records);
}

export function unresolvedGaps(facts: Claim[], profile: ProfileVersion | null, records: WorkspaceRecord[]) {
  const products = profileProducts(facts, profile ?? undefined);
  const resolved = (record: WorkspaceRecord) => {
    const field = record.data['field'];
    const name = scopeText(record.data['product']);
    return (name ? [name] : products).some((product) => {
      const state = profileReadiness(facts, product);
      return field === 'application'
        ? state.hasUse
        : field === 'certificate'
          ? state.hasScopedCertificate
          : field === 'product' && state.hasProduct;
    });
  };
  const pending = records.filter((r) => ['OPEN', 'DEFERRED', 'REVIEW_REQUIRED'].includes(String(r.data['status'])));
  return { remaining: pending.filter((r) => !resolved(r)), completed: pending.filter(resolved) };
}

export async function reconcileQuestions(repo: Repository, p: Principal, companyId: string, runner?: WorkflowRunner, archived?: string) {
  const { remaining, completed } = await profileGaps(repo, p, companyId);
  const released = archived ? remaining.filter((r) => r.data['threadId'] === archived && r.data['status'] === 'OPEN') : [];
  for (const row of [...completed, ...released]) {
    const state = released.includes(row) ? 'RELEASED' : 'RESOLVED';
    const saved = await repo.writeWorkspaceRevision(p, companyId, 'PROFILE_GAP', row.recordKey, Number(row.data['revision']), {
      ...row.data,
      status: state,
    });
    if (!saved) continue;
    await repo.appendAudit(p, { action: 'PROFILE_GAP_' + state, entityType: 'workspace_record', entityId: row.id });
    const runId = scopeText(row.data['runId']);
    if (runner && runId && row.data['status'] === 'OPEN') {
      const run = await runner.queryRun(runId).catch(() => null);
      if (run?.tenantId === p.tenantId && run.status === 'waiting') await runner.cancelRun(runId);
    }
  }
}

export async function dueOpportunities(repo: Repository, p: Principal, companyId: string) {
  return (await repo.listOpportunities(p, companyId))
    .filter((o) => ['ACTIVE', 'ON_HOLD'].includes(o.status) && o.nextStepAt && Date.parse(o.nextStepAt) <= Date.now())
    .sort((a, b) => a.nextStepAt!.localeCompare(b.nextStepAt!));
}
