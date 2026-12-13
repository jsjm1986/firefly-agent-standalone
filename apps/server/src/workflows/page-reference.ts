import { AppError, type PageReference, type Principal } from '@firefly/shared';
import type { Repository } from '../db/types.js';
import { reportCountries } from './market-selection.js';
import { enterpriseSource } from './enterprise-brief.js';

/** 只接受页面上的标识和顺序，名称、版本及范围从当前企业重读。 */
export async function pageReference(repo: Repository, p: Principal, companyId: string | undefined, ref: PageReference) {
  const missing = () => new AppError(404, 'PAGE_REFERENCE_MISSING', '在本方企业找不到这项内容，请刷新页面');
  const stale = () => new AppError(409, 'PAGE_REFERENCE_STALE', '页面内容已更新，请刷新后重新选择');
  if (!companyId) throw missing();
  if (ref.page === 'portfolio' || ref.page === 'inbox') {
    const customers = new Map((await repo.listCustomers(p, companyId)).map((c) => [c.id, c]));
    const rows = ref.page === 'portfolio' ? ref.rows : [{ id: ref.customerId, updatedAt: '' }];
    return JSON.stringify({
      page: ref.page,
      customers: rows.map(({ id, updatedAt }, index) => {
        const customer = customers.get(id);
        if (!customer) throw missing();
        if (updatedAt && Date.parse(customer.updatedAt) !== Date.parse(updatedAt)) throw stale();
        return { row: index + 1, customerId: id, name: customer.legalName.slice(0, 120) };
      }),
    });
  }
  if (ref.page === 'market') {
    const report = await repo.getMarketAnalysis(p, companyId, ref.reportId);
    if (!report) throw missing();
    const allowed = reportCountries(report);
    if (
      report.version !== ref.version ||
      ref.rows.some((code) => !allowed.has(code)) ||
      ref.selected.some((code) => !ref.rows.includes(code))
    )
      throw stale();
    return JSON.stringify({ ...ref, rows: ref.rows.map((countryCode, i) => ({ row: i + 1, countryCode })) });
  }
  if (ref.page === 'quotation' && !(await repo.listQuoteVersions(p.tenantId, companyId)).some((q) => q.id === ref.versionId))
    throw missing();
  if (
    ref.page === 'library' &&
    ref.sourceId &&
    !(await repo.listSourceIndex(p, companyId)).some((s) => s.id === ref.sourceId && enterpriseSource(s))
  )
    throw missing();
  return JSON.stringify(ref);
}
