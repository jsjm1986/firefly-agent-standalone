/**
 * 全自动托管发信风控、买家时区调度、多语意图路由与 RFQ 价目表预填纯逻辑。
 *
 * 全部规则确定性执行，不依赖模型猜测：
 * - 买家当地时间工作时段（周一至周五 09:00-17:00）；
 * - 新邮箱 4 周渐进预热上限（10 → 25 → 50 → 满额）；
 * - 硬退信率自动熔断（样本 >= 10 且退信率 >= 阈值）；
 * - 多语种来信意图路由（退订 / 硬退信 / 休假自动回复+返工日提取 / 转介联系人提取 / 询价RFQ / 要目录）；
 * - 基于基础价目表 + BigInt Trade.evaluate 的确定性报价预填预览。
 */
import type { AutopilotPolicy, PriceCatalogItem } from '@firefly/shared';
import { evaluate, makeQuote, type QuoteInput } from '../trade/quote.js';

/** 主要贸易国标准 UTC 偏移（小时），未命中默认 UTC+0。 */
const COUNTRY_UTC_OFFSET: Record<string, number> = {
  CN: 8,
  HK: 8,
  TW: 8,
  SG: 8,
  MY: 8,
  PH: 8,
  ID: 7,
  VN: 7,
  TH: 7,
  JP: 9,
  KR: 9,
  AU: 10,
  NZ: 12,
  IN: 5.5,
  PK: 5,
  BD: 6,
  AE: 4,
  SA: 3,
  QA: 3,
  KW: 3,
  OM: 4,
  TR: 3,
  EG: 2,
  ZA: 2,
  KE: 3,
  NG: 1,
  MA: 1,
  GB: 0,
  IE: 0,
  PT: 0,
  ES: 1,
  FR: 1,
  DE: 1,
  IT: 1,
  NL: 1,
  BE: 1,
  CH: 1,
  AT: 1,
  PL: 1,
  SE: 1,
  NO: 1,
  DK: 1,
  CZ: 1,
  FI: 2,
  GR: 2,
  RO: 2,
  UA: 2,
  RU: 3,
  BR: -3,
  AR: -3,
  CL: -4,
  CO: -5,
  PE: -5,
  EC: -5,
  MX: -6,
  US: -5,
  CA: -5,
};

export function buyerUtcOffsetHours(countryCode?: string): number {
  if (!countryCode) return 0;
  return COUNTRY_UTC_OFFSET[countryCode.toUpperCase()] ?? 0;
}

/** 判定给定时刻是否处于目标买家当地时间工作日 09:00–17:00。 */
export function isBuyerWorkHours(countryCode?: string, now = new Date()): boolean {
  const offsetMs = buyerUtcOffsetHours(countryCode) * 3_600_000;
  const local = new Date(now.getTime() + offsetMs);
  const day = local.getUTCDay(); // 0=Sun, 6=Sat
  const hour = local.getUTCHours();
  return day >= 1 && day <= 5 && hour >= 9 && hour < 17;
}

/** 计算下一个买家当地工作日 09:30（ISO 字符串），当前已在工作时段内则返回 now。 */
export function nextBuyerWorkSlot(countryCode?: string, now = new Date()): string {
  if (isBuyerWorkHours(countryCode, now)) return now.toISOString();
  const offsetMs = buyerUtcOffsetHours(countryCode) * 3_600_000;
  const local = new Date(now.getTime() + offsetMs);
  const candidate = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), 9, 30, 0));
  if (local.getUTCHours() >= 17 || (local.getUTCHours() >= 9 && (local.getUTCDay() === 0 || local.getUTCDay() === 6))) {
    candidate.setUTCDate(candidate.getUTCDate() + 1);
  }
  while (candidate.getUTCDay() === 0 || candidate.getUTCDay() === 6) {
    candidate.setUTCDate(candidate.getUTCDate() + 1);
  }
  return new Date(candidate.getTime() - offsetMs).toISOString();
}

/**
 * 新邮箱 4 周渐进预热上限计算：
 * 第 1 周 10 封/天，第 2 周 25 封/天，第 3 周 50 封/天，第 4 周起采用用户配置 dailySendCap。
 */
export function effectiveDailySendCap(
  policy: Pick<AutopilotPolicy, 'dailySendCap' | 'warmupEnabled' | 'warmupStartDate'>,
  todayIso: string,
): number {
  const configured = Math.max(1, Math.floor(policy.dailySendCap || 30));
  if (!policy.warmupEnabled) return configured;
  const start = policy.warmupStartDate ? Date.parse(policy.warmupStartDate + 'T00:00:00Z') : NaN;
  const today = Date.parse(todayIso.slice(0, 10) + 'T00:00:00Z');
  if (!Number.isFinite(start) || !Number.isFinite(today)) return Math.min(10, configured);
  const days = Math.max(0, Math.floor((today - start) / 86_400_000));
  if (days < 7) return Math.min(10, configured);
  if (days < 14) return Math.min(25, configured);
  if (days < 21) return Math.min(50, configured);
  return configured;
}

/** 硬退信率熔断评估：至少发出 10 封才触发比例判定，防止单封误熔断。 */
export function evaluateBounceCircuit(
  sentCount: number,
  bounceCount: number,
  thresholdPct: number,
): {
  tripped: boolean;
  bounceRatePct: number;
  reason?: string;
} {
  if (sentCount <= 0) return { tripped: false, bounceRatePct: 0 };
  const rate = Math.round((bounceCount / sentCount) * 1000) / 10;
  if (sentCount >= 10 && rate >= thresholdPct) {
    return {
      tripped: true,
      bounceRatePct: rate,
      reason: `近周期发信 ${sentCount} 封中硬退信 ${bounceCount} 封（退信率 ${rate}% ≥ 阈值 ${thresholdPct}%），已自动熔断暂停外发以保护发件域名信誉。`,
    };
  }
  return { tripped: false, bounceRatePct: rate };
}

export type InboundIntentKind =
  | 'OPT_OUT'
  | 'HARD_BOUNCE'
  | 'OOO_AUTO_REPLY'
  | 'REFERRAL'
  | 'RFQ_INQUIRY'
  | 'CATALOG_INQUIRY'
  | 'GENERAL_REPLY';

export type InboundIntentResult = {
  intent: InboundIntentKind;
  reason: string;
  returnDate?: string;
  referralEmail?: string;
  referralName?: string;
  sampleRequested?: boolean;
  rfq?: {
    quantity?: string;
    unit?: string;
    term?: string;
    destination?: string;
  };
};

const HARD_BOUNCE_RE =
  /(?:delivery status notification|undeliverable|mail delivery subsystem|mailer-daemon|550\s+5\.1\.1|user unknown|address not found|mailbox unavailable|permanent error|does not exist|退信|收件人不存在|无法投递)/i;

const OPT_OUT_RE =
  /(?:unsubscribe|remove\s+(?:me|us|my\s+email)|stop\s+(?:emailing|contacting|sending)|do\s+not\s+contact|opt[\s-]*out|no\s+longer\s+interested.*remove|退订|不要再联系|停止联系|请勿再发|取消订阅|dar\s+de\s+baja|descadastrar)/i;

const OOO_RE =
  /(?:out\s+of\s+(?:the\s+)?office|automatic\s+reply|auto[\s-]*reply|on\s+(?:annual\s+)?leave|on\s+vacation|away\s+from\s+(?:the\s+)?office|currently\s+traveling|自动回复|休假中|不在办公室|出差中|ausente\s+da\s+empresa|fuera\s+de\s+la\s+oficina)/i;

const REFERRAL_RE =
  /(?:please\s+contact|reach\s+out\s+to|forward(?:ed|ing)?\s+(?:this|your\s+email)\s+to|in\s+charge\s+of\s+purchasing|right\s+person\s+is|speak\s+with|请联系|负责采购的是|转给|对接人)/i;

const RFQ_RE =
  /(?:quotation|quote\s+us|rfq|proforma|best\s+price|unit\s+price|cif\s+|fob\s+|exw\s+|cfr\s+|cip\s+|dap\s+|please\s+quote|send\s+(?:us\s+)?(?:your\s+)?price|报价|询价|单价|形式发票|采购数量|请报)/i;

const CATALOG_RE =
  /(?:catalog(?:ue)?|brochure|datasheet|spec(?:ification)?\s*sheet|certificate|iso\s*9001|test\s+report|moq|minimum\s+order|company\s+profile|sample|产品目录|样本|规格书|资质证书|检测报告|最小起订量|公司介绍)/i;

const SAMPLE_RE = /(?:sample|test\s+piece|evaluation\s+unit|寄样|样品|打样|试样|muestra|amostra|muster|échantillon)/i;

const EMAIL_RE = /\b([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,12})\b/i;

function extractReturnDate(text: string, now = new Date()): string | undefined {
  const iso = text.match(/\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/);
  if (iso) {
    const d = `${iso[1]}-${iso[2]!.padStart(2, '0')}-${iso[3]!.padStart(2, '0')}`;
    if (!Number.isNaN(Date.parse(d + 'T00:00:00Z'))) return d;
  }
  const monthNames = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const en = text.match(
    /\b(?:until|back(?:\s+on)?|return(?:ing)?(?:\s+on)?)\s+(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(20\d{2}))?|(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?(?:,?\s*(20\d{2}))?)/i,
  );
  if (en) {
    const mStr = (en[1] ?? en[5] ?? '').toLowerCase().slice(0, 3);
    const dayStr = en[2] ?? en[4];
    const yearStr = en[3] ?? en[6] ?? String(now.getUTCFullYear());
    const mIdx = monthNames.indexOf(mStr);
    if (mIdx >= 0 && dayStr) {
      const candidate = `${yearStr}-${String(mIdx + 1).padStart(2, '0')}-${dayStr.padStart(2, '0')}`;
      if (!Number.isNaN(Date.parse(candidate + 'T00:00:00Z'))) return candidate;
    }
  }
  return undefined;
}

function stripQuotedLines(text: string): string {
  const cut = text.split(/\r?\n(?:On .{10,120} wrote:|-----Original Message-----|From:\s|发件人：)/i)[0] ?? text;
  return cut.trim();
}

/** 确定性多语种来信意图分类，驱动全自动托管路由。 */
export function classifyInboundIntent(rawText: string, now = new Date()): InboundIntentResult {
  const text = stripQuotedLines(rawText);
  if (HARD_BOUNCE_RE.test(rawText)) {
    return { intent: 'HARD_BOUNCE', reason: '检测到邮件系统退信通知（DSN/用户不存在）' };
  }
  if (OPT_OUT_RE.test(text)) {
    return { intent: 'OPT_OUT', reason: '客户明确要求退订或停止联系' };
  }
  if (OOO_RE.test(text)) {
    const returnDate = extractReturnDate(text, now);
    return {
      intent: 'OOO_AUTO_REPLY',
      reason: returnDate ? `检测到休假自动回复，预计 ${returnDate} 返工` : '检测到休假/外出自动回复',
      ...(returnDate ? { returnDate } : {}),
    };
  }
  if (REFERRAL_RE.test(text)) {
    const emailMatch = text.match(EMAIL_RE);
    if (emailMatch) {
      const referralEmail = emailMatch[1]!.toLowerCase();
      const nameMatch = text.match(
        /(?:contact|reach out to|to|请联系|对接人[:：]?\s*)([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?|[\u4e00-\u9fa5]{2,4})/,
      );
      return {
        intent: 'REFERRAL',
        reason: `客户提供了新的对接联系人 ${referralEmail}`,
        referralEmail,
        ...(nameMatch?.[1] ? { referralName: nameMatch[1].trim() } : {}),
      };
    }
  }
  if (RFQ_RE.test(text)) {
    const qtyMatch = text.match(/\b(\d{1,3}(?:,\d{3})+|\d{2,7})\s*(pcs|pieces|sets|units|discs|tons?|mt|kg|件|片|套|台)\b/i);
    const termMatch = text.match(/\b(EXW|FCA|FOB|CFR|CIF|CPT|CIP)\b(?:\s+([A-Za-z][A-Za-z\s-]{2,30}))?/i);
    const sampleRequested = SAMPLE_RE.test(text);
    return {
      intent: 'RFQ_INQUIRY',
      reason: sampleRequested
        ? '检测到明确询盘/报价及寄样需求，建议核实报价与寄样地址后优先回复'
        : '检测到明确询盘/报价需求，需升级商机并优先响应',
      ...(sampleRequested ? { sampleRequested: true } : {}),
      rfq: {
        ...(qtyMatch ? { quantity: qtyMatch[1]!.replace(/,/g, ''), unit: qtyMatch[2]!.toLowerCase() } : {}),
        ...(termMatch ? { term: termMatch[1]!.toUpperCase(), ...(termMatch[2] ? { destination: termMatch[2].trim() } : {}) } : {}),
      },
    };
  }
  if (CATALOG_RE.test(text)) {
    const sampleRequested = SAMPLE_RE.test(text);
    return {
      intent: 'CATALOG_INQUIRY',
      reason: sampleRequested ? '客户索要产品样品或目录规格书，建议确认收样地址与快递方式' : '客户索要产品目录、规格书、认证或起订量信息',
      ...(sampleRequested ? { sampleRequested: true } : {}),
    };
  }
  return { intent: 'GENERAL_REPLY', reason: '客户一般回复，需结合上下文起草回应' };
}

const COMPLIANCE_FOOTER_BY_LANG: Record<string, string> = {
  en: 'P.S. If this is not relevant to your current sourcing needs, just reply "stop" and I will not follow up again.',
  zh: '附：如目前暂无相关采购计划，直接回复「退订」即可，后续不再打扰。',
  es: 'PD: Si esto no corresponde a sus necesidades actuales de compra, responda "baja" y no volveremos a escribirle.',
  pt: 'PS: Caso não seja relevante para suas compras atuais, basta responder "descadastrar" e não enviaremos novas mensagens.',
  de: 'PS: Falls dieses Thema derzeit nicht relevant ist, antworten Sie bitte kurz mit „abmelden“ und wir schreiben Ihnen nicht mehr.',
  fr: 'PS : Si ce sujet ne concerne pas vos besoins actuels, répondez simplement « stop » et nous ne vous relancerons plus.',
  ja: '追伸：現在ご予定がない場合は「停止」とご返信いただければ、以降のご連絡は差し控えます。',
  vi: 'Tái bút: Nếu hiện chưa có nhu cầu thu mua, quý vị chỉ cần trả lời "hủy đăng ký" và chúng tôi sẽ không làm phiền thêm.',
};

const HAS_OPTOUT_FOOTER_RE =
  /(?:reply\s+["'“”]?stop|unsubscribe|not\s+follow\s+up|do\s+not\s+contact|descadastrar|dar\s+de\s+baja|responda\s+["'“”]?baja|abmelden|répondez\s+simplement\s+«\s*stop|hủy\s+đăng\s+ký|「停止」|回复[「"“]?退订|不再打扰)/i;

/** 为冷开发信与多步跟进自动附带目标语言礼貌退订底栏（幂等去重，大幅降低被举报垃圾邮件率）。 */
export function appendComplianceFooter(body: string, targetLanguage = 'en'): string {
  const trimmed = body.trimEnd();
  if (!trimmed || HAS_OPTOUT_FOOTER_RE.test(trimmed)) return body;
  const lang = targetLanguage.trim().toLowerCase().slice(0, 2);
  const footer = COMPLIANCE_FOOTER_BY_LANG[lang] ?? COMPLIANCE_FOOTER_BY_LANG.en!;
  return `${trimmed}\n\n---\n${footer}`;
}

/**
 * 当 RFQ 命中企业基础价目表时，用 BigInt 确定性报价引擎预填一份试算草稿（不落不可变版本，供老板审批时一键导入报价器）。
 */
export function prefillQuoteFromRfq(
  catalog: PriceCatalogItem[],
  rfqText: string,
  customerId: string,
  today: string,
  extracted?: InboundIntentResult['rfq'],
): {
  product: string;
  quantity: string;
  unit: string;
  currency: string;
  estimatedTotal: string | null;
  term: string;
  destination?: string;
  note: string;
  input: QuoteInput;
} | null {
  if (!catalog.length) return null;
  const lower = rfqText.toLowerCase();
  const matched =
    catalog.find((item) => lower.includes(item.productName.toLowerCase()) || (item.hsCode && lower.includes(item.hsCode.toLowerCase()))) ??
    (catalog.length === 1 ? catalog[0]! : null);
  if (!matched) return null;

  const qtyNum = Math.max(matched.moq, Number(extracted?.quantity) || matched.moq);
  const qty = String(Math.round(qtyNum));
  const packages = String(Math.max(1, Math.ceil(qtyNum / Math.max(1, matched.unitsPerPackage))));
  const pkgCount = Number(packages);
  const grossKg = (pkgCount * Number(matched.packageGrossKg || 20)).toFixed(2);
  const cbm = (pkgCount * Number(matched.packageCbm || 0.06)).toFixed(3);
  const term = extracted?.term && ['EXW', 'FCA', 'FOB', 'CFR', 'CIF', 'CPT', 'CIP'].includes(extracted.term) ? extracted.term : 'EXW';

  const validUntilDate = new Date(Date.parse(today + 'T00:00:00Z') + 15 * 86_400_000).toISOString().slice(0, 10);
  const template = makeQuote({
    today,
    description: matched.productName + (matched.hsCode ? ` (HS ${matched.hsCode})` : ''),
    quantity: qty,
  });
  const base: QuoteInput = {
    ...template,
    customerId,
    term: 'EXW',
    currency: matched.currency,
    date: today,
    validUntil: validUntilDate,
    pricing: { mode: 'margin', rate: matched.defaultMarginPct || '18', scope: 'goods' },
    route: {
      mode: 'sea',
      origin: matched.loadingPort || 'Factory EXW',
      loadingPort: matched.loadingPort || 'Shanghai',
      destinationPort: extracted?.destination || '',
      handover: matched.loadingPort || 'Factory',
      destinationPlace: extracted?.destination || '',
      handoverType: 'onboard',
      fcaAtSeller: true,
      packingMode: 'LCL',
      destinationCharges: 'separate',
    },
    goods: [
      {
        id: 'item-1',
        description: matched.productName + (matched.hsCode ? ` (HS ${matched.hsCode})` : ''),
        quantity: qty,
        unit: matched.unit || 'pcs',
        unitCost: matched.exwUnitPrice,
        currency: matched.currency,
        source: '企业基础价目表（待老板复核确认）',
        validUntil: validUntilDate,
        status: 'confirmed',
      },
    ],
    cargo: {
      packages,
      grossKg,
      chargeableKg: grossKg,
      cbm,
      containers: '0',
      containerType: '',
    },
    conditions: {
      packingIncluded: true,
      payment: matched.paymentTerms,
      leadTime: matched.leadTime,
      exclusions: '运费、保险及目的港清关费用按最终确认贸易条款核定',
    },
    notes: `由询盘自动按企业价目表预填 EXW 基准试算（客户提及条款：${term}${extracted?.destination ? ' ' + extracted.destination : ''}）。`,
  };

  const evalResult = evaluate(base, { today });
  return {
    product: matched.productName,
    quantity: qty,
    unit: matched.unit || 'pcs',
    currency: matched.currency,
    estimatedTotal: evalResult.computedTotal,
    term: 'EXW',
    ...(extracted?.destination ? { destination: extracted.destination } : {}),
    note:
      term !== 'EXW'
        ? `客户询及 ${term}，已先按企业价目表完成 EXW 确定性试算（${matched.currency} ${evalResult.computedTotal ?? '待补全'}），点击进入报价构建器补填海运/保险后即可生成正式版本与 PDF。`
        : `已按企业价目表完成 EXW 确定性试算（${matched.currency} ${evalResult.computedTotal ?? '待补全'}），点击进入报价构建器确认即可生成正式版本与 PDF。`,
    input: base,
  };
}
