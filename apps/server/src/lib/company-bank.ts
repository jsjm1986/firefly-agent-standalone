/**
 * 企业收款银行账户档案——PI/INVOICE 收款票据的确定性事实源。
 *
 * 一次登记、全链复用：单证生成漏斗在银行信息缺省时自动注入本档案；
 * 档案缺失且入参未带银行信息时硬拦截（BANK_REQUIRED）——收款票据
 * 没有收款账户对客户是不可付款的废件，宁可不出单也不放行走账风险。
 */
import { z } from 'zod';
import type { Principal, Repository } from '../db/types.js';

export const COMPANY_BANK_KIND = 'COMPANY_BANK';
export const COMPANY_BANK_KEY = 'default';

export const companyBankSchema = z.object({
  beneficiary: z.string().trim().min(1).max(200).describe('受益人名称（须与合同卖方一致）'),
  bankName: z.string().trim().min(1).max(200).describe('开户行全称'),
  swift: z.string().trim().max(20).optional().describe('SWIFT/BIC 代码'),
  account: z.string().trim().min(1).max(60).describe('收款账号'),
  extra: z.string().trim().max(300).optional().describe('补充行（如开户行地址、中间行）'),
});

export type CompanyBank = z.infer<typeof companyBankSchema>;

/** 单证 PDF 渲染用的多行银行信息文本块（确定性拼排，绝不编造缺失字段）。 */
export function renderBankText(bank: CompanyBank): string {
  return [
    `Beneficiary: ${bank.beneficiary}`,
    `Bank: ${bank.bankName}`,
    bank.swift ? `SWIFT/BIC: ${bank.swift}` : '',
    `A/C No.: ${bank.account}`,
    bank.extra ?? '',
  ]
    .filter(Boolean)
    .join('\n');
}

export async function getCompanyBank(repo: Repository, p: Principal, companyId: string): Promise<CompanyBank | null> {
  const rows = await repo.listWorkspaceRecords(p, companyId, COMPANY_BANK_KIND, COMPANY_BANK_KEY);
  const row = rows.find((r) => r.recordKey === COMPANY_BANK_KEY);
  if (!row?.data) return null;
  const parsed = companyBankSchema.safeParse(row.data);
  return parsed.success ? parsed.data : null;
}

export async function saveCompanyBank(repo: Repository, p: Principal, companyId: string, raw: unknown): Promise<CompanyBank> {
  const bank = companyBankSchema.parse(raw);
  await repo.updateWorkspaceRecord(p, companyId, COMPANY_BANK_KIND, COMPANY_BANK_KEY, bank as unknown as Record<string, unknown>);
  await repo.appendAudit(p, {
    action: 'COMPANY_BANK_SAVED',
    entityType: 'company',
    entityId: companyId,
    after: { beneficiary: bank.beneficiary, bankName: bank.bankName, account: bank.account.slice(0, 4) + '****' },
  });
  return bank;
}
