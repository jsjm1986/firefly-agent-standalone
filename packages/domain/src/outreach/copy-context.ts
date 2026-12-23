import { classifyInboundIntent } from './delivery-policy.js';
import type { OutreachInput, MessageRef, FollowUpInput } from '../gateways/model-gateway.js';

export const copyRules = [
  '公司名只使用原文，不翻译、不音译、不编造简称。首封如需写我方名称，在两种正文相同位置使用 {{SELLER}}，收件企业名用 {{BUYER}}，系统将按语言代入注册名（中文稿代中文注册名，目标语言稿代外贸注册名）。不要在正文重复主题。',
  '严格区分客户采购的整体交付物与本方能独立交付的部件、服务或模块。两种语言保持相同单位、型号、范围与第三方配套责任。不能把零部件写成整套、分包写成总包，不能把内部核验规则写给客户。',
  '资料缺失只说明尚需核对。没有获准公开的否定事实，不得断言企业没有报告、资质、能力或无法供货。仅说明将核查具体适用性和可提供文件。询盘回复省略公司背景与内部流程，优先用三小段说明已知条件、待核事项和下一步。',
  '已知参数只复述不反问，不得再让客户确认已有的具体型号、数量、地点或明确分工。最多问两个能推进业务的问题，优先询问下一次采购窗口、备选准入或缺失的技术验收文件。',
].join('\n');
export function inquiryContext(messages: MessageRef[]) {
  const latest = [...messages].reverse().find((m) => m.direction === 'INBOUND')?.originalText ?? '';
  const models = [...new Set(latest.match(/\b(?=[A-Z\d-]*\d)[A-Z][A-Z\d-]{1,24}(?: [A-Z]{1,3}\b)?/g) ?? [])].slice(0, 8);
  return { alreadyProvided: classifyInboundIntent(latest).rfq, verbatimIdentifiers: models, scope: '仅限客户陈述，不构成卖方承诺。' };
}
// A first-touch prospecting objective expires when the buyer sends an RFQ. Keep all customer instructions and restrictions.
export function responseContext(input: { profile: unknown; messages: MessageRef[] }) {
  const inquiry = inquiryContext(input.messages);
  if (!inquiry.alreadyProvided) return { ...input, inquiry };
  const clean = (p: unknown, nested = true): unknown => {
    if (!p || typeof p !== 'object' || Array.isArray(p)) return p;
    const record = { ...(p as Record<string, unknown>) };
    delete record['outreachContext'];
    if (nested && record['profile']) record['profile'] = clean(record['profile'], false);
    return record;
  };
  return {
    ...input,
    profile: clean(input.profile),
    inquiry: { ...inquiry, goal: '只推进当前询价和文件核验，不再问有无采购、未来项目、转介部门或已说明的要求。' },
  };
}
const foreignTradeNameOf = (profile: unknown): string | null => {
  const identity = (profile as { profile?: { companyIdentity?: { foreignTradeName?: unknown } } } | null | undefined)?.profile
    ?.companyIdentity;
  const name = identity?.foreignTradeName;
  return typeof name === 'string' && name.trim().length >= 2 ? name.trim() : null;
};

export function renderCopy<T extends { subject: string | null; chineseText: string; localizedText: string; warnings: string[] }>(
  draft: T,
  input: OutreachInput,
) {
  const sellerZh = input.company.legalName?.trim() || input.company.displayName?.trim() || '';
  // 目标语言稿的卖方署名：画像 companyIdentity.foreignTradeName 是外贸注册事实（逐字使用）；
  // 缺失时退回中文注册名原文——宁可买家看到中文，绝不音译编造。
  // 署名事实源优先级：企业主体记录 foreignTradeName（注册孪生，人录入）>
  // 画像槽位（AI 提取、画像审批）> 中文注册名兜底。
  const companyForeign = (input.company as { foreignTradeName?: unknown }).foreignTradeName;
  const sellerLocalized =
    (typeof companyForeign === 'string' && companyForeign.trim().length >= 2 ? companyForeign.trim() : null) ??
    foreignTradeNameOf(input.profile) ??
    sellerZh;
  const buyer = input.customer.legalName;
  const replaceZh = (s: string) => s.replace(/\{\{(SELLER|BUYER)\}\}/g, (_, key) => (key === 'SELLER' ? sellerZh : buyer));
  const replaceLocalized = (s: string) => s.replace(/\{\{(SELLER|BUYER)\}\}/g, (_, key) => (key === 'SELLER' ? sellerLocalized : buyer));
  const chineseText = replaceZh(draft.chineseText);
  let localizedText = replaceLocalized(draft.localizedText);
  // 纵深防御：模型未走占位符、把中文注册名直写进目标语言稿时，确定性替换为外贸注册名。
  // 目标语言为中文（港澳台/华人买家场景）时中文名本就正确，绝不替换。
  const targetIsChinese =
    (input.targetLanguage ?? '').toLowerCase().startsWith('zh') || /中文|汉语|chinese/i.test(input.targetLanguage ?? '');
  if (sellerZh && sellerLocalized !== sellerZh && !targetIsChinese && localizedText.includes(sellerZh)) {
    localizedText = localizedText.split(sellerZh).join(sellerLocalized);
  }
  const warnings = [...draft.warnings];
  const localizedHasSeller = localizedText.includes(sellerZh) || (sellerLocalized !== sellerZh && localizedText.includes(sellerLocalized));
  if (sellerZh && chineseText.includes(sellerZh) && !localizedHasSeller)
    warnings.unshift('请核对本地化稿的公司名称，未经批准不要翻译或音译。');
  return {
    ...draft,
    subject: draft.subject && replaceLocalized(draft.subject),
    chineseText,
    localizedText,
    warnings: warnings.slice(0, 8),
  };
}
export function calendar(input: FollowUpInput) {
  const c = input.deterministicContext;
  const day = (s?: string | null) => (s && /^\d{4}-\d{2}-\d{2}/.test(s) && Number.isFinite(Date.parse(s)) ? s.slice(0, 10) : null);
  return { currentDate: day(c?.now) ?? new Date().toISOString().slice(0, 10), dueDate: day(c?.dueAt) };
}
export function scheduledAction(input: FollowUpInput, action: string) {
  const { dueDate, currentDate } = calendar(input);
  if (!dueDate) return action;
  const prefix = '计划日期 ' + dueDate + '。';
  const step = action.replace(/^(?:今天|今日|明天|明日|当天)(?:[（(][^）)]{0,32}[）)])?[，,：: ]*/u, '').trim();
  if (/今天|今日|明天|明日/.test(step) && dueDate !== currentDate) return prefix + '按系统日程复核客户最新来信及待补事项，再决定联系时间。';
  return (prefix + step).slice(0, 1000);
}
