import { AppError, type Principal } from '@firefly/shared';
import { z } from 'zod';
import type { Company, Repository } from '../db/types.js';

export const companySelectionSchema = z.object({
  companyId: z
    .string()
    .uuid('companyId 必须是企业 UUID，企业名称请传 companyName')
    .optional()
    .describe(
      '工具或系统已经返回的企业 UUID。用户说企业名称或简称时使用 companyName。两者均可省略，系统优先使用已绑定企业，否则仅在工作区只有一家企业时自动使用。',
    ),
  companyName: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('用户指明的企业全名、显示名或简称，例如安玻。出现多个匹配时请让用户选择。与 companyId 二选一。'),
});

const normalizedName = (name: string) => name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

export async function soleWorkspaceCompany(repository: Repository, principal: Principal): Promise<Company | undefined> {
  const companies = await repository.listCompanies(principal);
  return companies.length === 1 ? companies[0] : undefined;
}

export function companyOption(company: Company) {
  return { companyId: company.id, legalName: company.legalName, displayName: company.displayName };
}

function needsCompanyChoice(companies: Company[], reason: 'COMPANY_REQUIRED' | 'COMPANY_AMBIGUOUS'): AppError {
  const candidates = companies.map(companyOption);
  const options = candidates
    .slice(0, 6)
    .map(({ legalName }) => `「${legalName}」`)
    .join('、');
  const message = reason === 'COMPANY_AMBIGUOUS' ? '该名称匹配多家企业' : '当前工作区有多家企业';
  return new AppError(409, reason, `${message}，请选择要操作的企业（${options}）。`, { candidates });
}

export async function resolveCompanyScope(
  repository: Repository,
  principal: Principal,
  input: unknown,
  boundCompanyId?: string,
): Promise<string> {
  const parsed = companySelectionSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new AppError(400, 'VALIDATION_ERROR', issue?.message ?? '企业参数不正确');
  }

  const { companyId, companyName } = parsed.data;
  if (companyId && companyName) {
    throw new AppError(422, 'COMPANY_SELECTOR_CONFLICT', '请只填写企业名称或企业 UUID 中的一项');
  }
  if (!companyId && !companyName && boundCompanyId) return boundCompanyId;

  let selected: Company | null | undefined;
  if (companyId) {
    selected = await repository.getCompany(principal, companyId);
  } else {
    const companies = await repository.listCompanies(principal);
    if (!companyName) {
      if (companies.length === 0) throw new AppError(404, 'COMPANY_NOT_FOUND', '当前工作区还没有企业，请先创建企业');
      if (companies.length > 1) throw needsCompanyChoice(companies, 'COMPANY_REQUIRED');
      return companies[0]!.id;
    }
    const searchName = normalizedName(companyName);
    const exact = companies.filter(({ legalName, displayName }) =>
      [legalName, displayName].some((name) => normalizedName(name) === searchName),
    );
    // 显示名是工作区可配置的简称。只有在没有精确匹配时才尝试其前缀。
    const matches =
      exact.length || [...searchName].length < 2
        ? exact
        : companies.filter(({ displayName }) => normalizedName(displayName).startsWith(searchName));
    if (matches.length > 1) throw needsCompanyChoice(matches, 'COMPANY_AMBIGUOUS');
    selected = matches[0];
  }

  if (!selected) throw new AppError(404, 'COMPANY_NOT_FOUND', '当前工作区未找到该企业，请核对企业全名或显示名');
  if (boundCompanyId && selected.id !== boundCompanyId) {
    throw new AppError(409, 'COMPANY_THREAD_MISMATCH', `当前对话已绑定另一家企业，请切换到「${selected.legalName}」的对话后继续`);
  }
  return selected.id;
}
