import { z } from 'zod';

const finding = z.object({
  kind: z.enum(['NOTICE', 'PORTAL', 'ROLE_EMAIL', 'PERSON', 'PERSON_EMAIL', 'COMPANY_EMAIL', 'EXTERNAL_EMAIL', 'PUBLIC_INBOX']),
  sourceUrl: z.url({ protocol: /^https?$/ }),
  anchorUrl: z.url({ protocol: /^https?$/ }),
  sourceExcerpt: z.string().min(1),
  countryCode: z.string().length(2),
  checkedAt: z.iso.datetime({ offset: true }),
  name: z.string().optional(),
  role: z.string().optional(),
  email: z.email().optional(),
  authority: z.enum(['PURCHASING_HEAD', 'PROCUREMENT_ROLE', 'PROJECT_CONTACT', 'OTHER']).optional(),
  tenure: z.enum(['CURRENT_DIRECTORY', 'HISTORICAL', 'UNKNOWN']).optional(),
  purpose: z.literal('PROJECT_ONLY').optional(),
  mx: z.enum(['FOUND', 'UNAVAILABLE', 'NONE']).optional(),
  deadline: z.iso.date().optional(),
});
export type ProcurementFinding = z.infer<typeof finding>;

export function readProcurementFindings(raw: unknown) {
  return Array.isArray(raw)
    ? raw.flatMap((item) => {
        const value = finding.safeParse(item);
        return value.success ? [value.data] : [];
      })
    : [];
}

export function describeProcurement(f: ProcurementFinding, today = new Date().toISOString().slice(0, 10)) {
  if (f.kind === 'NOTICE')
    return f.deadline && f.deadline < today
      ? '投标已截止 · ' + f.deadline + '，可研究采购周期'
      : '投标截止 ' + (f.deadline || '待查') + ' · 请核对当地时间与变更';
  if (f.kind === 'PORTAL') return '供应商入口 · 核对境外企业准入要求';
  const grade =
    f.purpose === 'PROJECT_ONLY' || f.authority === 'PROJECT_CONTACT'
      ? '项目经办，决策权待核实'
      : f.tenure === 'HISTORICAL'
        ? '历史任职，不作现任依据'
        : currentPurchasingHead(f, today)
          ? '官网列为采购负责人，项目授权待核实'
          : f.tenure === 'CURRENT_DIRECTORY' && f.authority === 'PROCUREMENT_ROLE'
            ? '采购岗位，决策权待核实'
            : '任职及决策权待确认';
  const person = f.name
    ? [f.name, f.role, grade]
    : [
        f.kind === 'PUBLIC_INBOX'
          ? f.role || '公开邮箱 · 用途待核实'
          : f.kind === 'EXTERNAL_EMAIL'
            ? '官网列出的外部邮箱 · 归属及用途待核实，暂不触达'
            : f.kind === 'COMPANY_EMAIL'
              ? '企业总联络 · 仅作转接'
              : f.role || '公开部门邮箱',
      ];
  return [
    ...person,
    f.email,
    ...(f.purpose === 'PROJECT_ONLY' ? ['仅限本项目咨询'] : []),
    f.email && (f.mx === 'FOUND' ? '域名有收件服务器，邮箱待验证' : f.mx === 'NONE' ? '未找到收件服务器' : '收件服务器待查'),
  ]
    .filter(Boolean)
    .join(' · ');
}

export function currentPurchasingHead(f: ProcurementFinding, today = new Date().toISOString().slice(0, 10)) {
  const age = Date.parse(today) - Date.parse(f.checkedAt.slice(0, 10));
  return (
    (f.kind === 'PERSON_EMAIL' || f.kind === 'PERSON') &&
    !!f.name &&
    !!f.role &&
    f.authority === 'PURCHASING_HEAD' &&
    f.tenure === 'CURRENT_DIRECTORY' &&
    !f.purpose &&
    age >= 0 &&
    age <= 30 * 86400000
  );
}

export const procurementProviders: Record<string, string> = {
  PNCP: '巴西国家采购平台',
  COMPRAS_BR: '巴西联邦采购开放数据',
  TED: '欧盟招标平台',
  WORLD_BANK: '世界银行',
  VIETNAM: '越南公开招标镜像（Đấu Thầu 365）',
  UK: '英国政府招标平台',
};
