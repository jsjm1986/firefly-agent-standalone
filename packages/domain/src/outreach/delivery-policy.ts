/**
 * 全自动托管发信风控、买家时区调度、多语意图路由与 RFQ 价目表预填纯逻辑。
 *
 * 全部规则确定性执行，不依赖模型猜测：
 * - 买家当地时间工作时段（周一至周五 09:00-17:00）；
 * - 新邮箱 14 天渐进预热上限（5 → 15 → 30 → 满额，文档 4.3 定版）；
 * - 硬退信率滚动 50 封双层熔断（3% 预警、5% 停发该箱，样本 >=10）；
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

const SUN_THU_WORKWEEK_COUNTRIES = new Set(['SA', 'QA', 'KW', 'OM', 'BH', 'EG', 'JO']);

function isBuyerWorkday(day: number, countryCode?: string): boolean {
  const code = countryCode?.trim().toUpperCase();
  if (code && SUN_THU_WORKWEEK_COUNTRIES.has(code)) {
    return day >= 0 && day <= 4; // 周日至周四
  }
  return day >= 1 && day <= 5; // 周一至周五
}

/** 判定给定时刻是否处于目标买家当地时间工作日 09:00–17:00（中东国家按周日至周四）。 */
export function isBuyerWorkHours(countryCode?: string, now = new Date()): boolean {
  const offsetMs = buyerUtcOffsetHours(countryCode) * 3_600_000;
  const local = new Date(now.getTime() + offsetMs);
  const day = local.getUTCDay(); // 0=Sun, 6=Sat
  const hour = local.getUTCHours();
  return isBuyerWorkday(day, countryCode) && hour >= 9 && hour < 17;
}

/** 计算下一个买家当地工作日 09:30（ISO 字符串），当前已在工作时段内则返回 now。 */
export function nextBuyerWorkSlot(countryCode?: string, now = new Date()): string {
  if (isBuyerWorkHours(countryCode, now)) return now.toISOString();
  const offsetMs = buyerUtcOffsetHours(countryCode) * 3_600_000;
  const local = new Date(now.getTime() + offsetMs);
  const candidate = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), 9, 30, 0));
  if (local.getUTCHours() >= 17 || (local.getUTCHours() >= 9 && !isBuyerWorkday(local.getUTCDay(), countryCode))) {
    candidate.setUTCDate(candidate.getUTCDate() + 1);
  }
  while (!isBuyerWorkday(candidate.getUTCDay(), countryCode)) {
    candidate.setUTCDate(candidate.getUTCDate() + 1);
  }
  return new Date(candidate.getTime() - offsetMs).toISOString();
}

/**
 * 新邮箱 14 天渐进预热上限（文档 4.3 定版：5 → 15 → 30 → 全额）：
 * 第 1-5 天 5 封/天，第 6-10 天 15 封/天，第 11-14 天 30 封/天，第 15 天起采用用户配置 dailySendCap。
 * 分段按 14 天三等分取整（5/5/4），起始日期缺失或异常按最保守 5 封处理。
 */
export function effectiveDailySendCap(
  policy: Pick<AutopilotPolicy, 'dailySendCap' | 'warmupEnabled' | 'warmupStartDate'>,
  todayIso: string,
): number {
  const configured = Math.max(1, Math.floor(policy.dailySendCap || 30));
  if (!policy.warmupEnabled) return configured;
  const start = policy.warmupStartDate ? Date.parse(policy.warmupStartDate + 'T00:00:00Z') : NaN;
  const today = Date.parse(todayIso.slice(0, 10) + 'T00:00:00Z');
  if (!Number.isFinite(start) || !Number.isFinite(today)) return Math.min(5, configured);
  const days = Math.max(0, Math.floor((today - start) / 86_400_000));
  if (days < 5) return Math.min(5, configured);
  if (days < 10) return Math.min(15, configured);
  if (days < 14) return Math.min(30, configured);
  return configured;
}

/**
 * 滚动窗口硬退信熔断评估（文档 4.3 定版：滚动 50 封，3% 预警、5% 停发该箱）。
 * 入参为滚动窗口内的发信/退信计数（调用方维护逐封明细环形缓冲，容量 50）。
 * 样本 <10 不做比例判定（防单封误熔断）；3%≤rate<5% 仅预警不停发。
 * thresholdPct 参数保留兼容但不再主导——双层阈值为文档定值。
 */
export const BOUNCE_ROLLING_WINDOW = 50;
export const BOUNCE_WARN_PCT = 3;
export const BOUNCE_STOP_PCT = 5;

export function evaluateBounceCircuit(
  sentCount: number,
  bounceCount: number,
  thresholdPct: number,
): {
  tripped: boolean;
  warning: boolean;
  bounceRatePct: number;
  reason?: string;
  warnReason?: string;
} {
  if (sentCount <= 0) return { tripped: false, warning: false, bounceRatePct: 0 };
  const rate = Math.round((bounceCount / sentCount) * 1000) / 10;
  if (sentCount < 10) return { tripped: false, warning: false, bounceRatePct: rate };
  const stopPct = Math.min(thresholdPct, BOUNCE_STOP_PCT);
  if (rate >= stopPct) {
    return {
      tripped: true,
      warning: true,
      bounceRatePct: rate,
      reason: `滚动窗口发信 ${sentCount} 封中硬退信 ${bounceCount} 封（退信率 ${rate}% ≥ 停发阈值 ${stopPct}%），已自动熔断暂停该箱外发以保护发件域名信誉。`,
    };
  }
  if (rate >= BOUNCE_WARN_PCT) {
    return {
      tripped: false,
      warning: true,
      bounceRatePct: rate,
      warnReason: `滚动窗口发信 ${sentCount} 封中硬退信 ${bounceCount} 封（退信率 ${rate}% ≥ 预警线 ${BOUNCE_WARN_PCT}%），请检查收件人名单质量——达 ${stopPct}% 将自动停发该箱。`,
    };
  }
  return { tripped: false, warning: false, bounceRatePct: rate };
}

/** 发送间隔随机化（文档 4.3 定版：45–210 秒均匀随机，防邮局判定群发封号）。 */
export function randomSendIntervalSec(rand: number = Math.random()): number {
  return 45 + Math.floor(rand * 166);
}

/** 每小时单箱限量与同域每小时限量（文档 4.3 定版：单箱每小时 ≤12 封；同域每小时 ≤2 封）。 */
export const HOURLY_MAILBOX_CAP = 12;
export const HOURLY_DOMAIN_CAP = 2;

/** 滚动一小时内计数辅助：输入逐封时间戳/域明细，输出当前小时窗口用量。 */
export function hourlyUsage(
  sends: Array<{ at: string; domain: string }>,
  now: Date,
): { mailboxCount: number; domainCounts: Map<string, number> } {
  const cutoff = now.getTime() - 3_600_000;
  const domainCounts = new Map<string, number>();
  let mailboxCount = 0;
  for (const send of sends) {
    if (Date.parse(send.at) < cutoff) continue;
    mailboxCount += 1;
    domainCounts.set(send.domain, (domainCounts.get(send.domain) ?? 0) + 1);
  }
  return { mailboxCount, domainCounts };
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

export function requestsNoContact(text: string) {
  const own = stripQuotedLines(text).normalize('NFC');
  if (
    /(?:không\s+(?:muốn\s+nhận\s+(?:thư|email)|liên\s+hệ|gửi\s+(?:thư|email))|đừng\s+(?:liên hệ|gửi)|ngừng gửi|لا\s+(?:تراسلني|تراسلونا|تتواصلوا معي|ترسلوا|ترسل لي)|(?:إلغاء الاشتراك|توقف عن مراسلتي)|no\s+(?:me |nos )?(?:envíe[n]?|mande[n]?)\s+(?:más )?(?:correos?|e-?mails?)|não (?:me |nos )?enviem? mais|ne (?:me |nous )?contactez plus|keine weiteren e-?mails|remove (?:me|us) from (?:this|the) (?:mailing |email )?list|^(?:please )?(?:stop sending|unsubscribe (?:me|us) from .{0,30}list)[.!\s]*$|stop sending (?:me |us )?(?:e?mails?|messages)|^do not contact[.! ]*$|请勿再发|取消订阅|停止联系)/imu.test(
      own,
    )
  )
    return true;
  return (
    /^(?:subject:\s*)?(?:(?:please\s+)?unsubscribe(?:\s+(?:me|us))?|(?:请)?退订)\s*[,，。;；.!！]/imu.test(own) ||
    /^(?:请)?[「"'“”«]?(?:退订|停止|unsubscribe(?: me)?|stop|cancelar|descadastrar|dar de baja|baja|abmelden|hủy đăng ký)[」"'“”».。!！\s]*$/iu.test(
      own,
    ) ||
    /(?:请勿|请不要|不要|别|停止)(?:再|继续)?(?:联系(?:我|我们)?|给(?:我|我们)?发(?:送)?邮件|发送邮件|来信)|(?:请帮我|我要|请)退订/u.test(
      own,
    ) ||
    /\b(?:please (?:unsubscribe me|remove (?:me|us) from (?:your|the) (?:mailing |email )?list)|(?:do not|don['’]t|never) contact (?:me|us)|stop (?:contacting|emailing) (?:me|us)|remove (?:me|us) from your (?:mailing |email )?list|não (?:me |nos )?(?:contacte|contate|envie mais)|no (?:me |nos )?contacte(?:n)?|bitte nicht mehr schreiben|merci de me désabonner)\b/iu.test(
      own,
    )
  );
}

const OOO_RE =
  /(?:out\s+of\s+(?:the\s+)?office|automatic\s+reply|auto[\s-]*reply|on\s+(?:annual\s+)?leave|on\s+vacation|away\s+from\s+(?:the\s+)?office|currently\s+traveling|自动回复|休假中|不在办公室|出差中|ausente\s+da\s+empresa|fuera\s+de\s+la\s+oficina)/i;

const REFERRAL_RE =
  /(?:please\s+contact|reach\s+out\s+to|forward(?:ed|ing)?\s+(?:this|your\s+email)\s+to|in\s+charge\s+of\s+purchasing|right\s+person\s+is|speak\s+with|请联系|负责采购的是|转给|对接人)/i;

const RFQ_RE =
  /(?:báo\s*giá|cotação|orçamento|عرض\s*(?:ال)?سعر|عرض أسعار|cotización|presupuesto|طلب تسعير|devis|angebot für|見積|견적|quotation|quote\s+us|rfq|proforma|best\s+price|unit\s+price|cif\s+|fob\s+|exw\s+|cfr\s+|cip\s+|dap\s+|please\s+quote|send\s+(?:us\s+)?(?:your\s+)?price|报价|询价|单价|形式发票|采购数量|请报)/i;

const CATALOG_RE =
  /(?:catálogo|كتالوج|danh mục sản phẩm|catalog(?:ue)?|brochure|datasheet|spec(?:ification)?\s*sheet|certificate|iso\s*9001|test\s+report|moq|minimum\s+order|company\s+profile|sample|产品目录|样本|规格书|资质证书|检测报告|最小起订量|公司介绍)/i;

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
    const explicitYear = en[3] ?? en[6];
    let yearNum = explicitYear ? Number(explicitYear) : now.getUTCFullYear();
    const mIdx = monthNames.indexOf(mStr);
    if (mIdx >= 0 && dayStr) {
      let candidate = `${yearNum}-${String(mIdx + 1).padStart(2, '0')}-${dayStr.padStart(2, '0')}`;
      const parsedMs = Date.parse(candidate + 'T00:00:00Z');
      if (!Number.isNaN(parsedMs)) {
        // 跨年休假修正：例如 12 月收到 "back on Jan 5" 未标年份时自动推进至次年
        if (!explicitYear && parsedMs < now.getTime() - 14 * 86_400_000) {
          yearNum += 1;
          candidate = `${yearNum}-${String(mIdx + 1).padStart(2, '0')}-${dayStr.padStart(2, '0')}`;
        }
        return candidate;
      }
    }
  }
  return undefined;
}

export function stripQuotedLines(text: string): string {
  const cut =
    text.split(
      /\r?\n(?:On .{10,160} wrote:|Em .{5,160} escreveu:|Am .{5,160} schrieb:|Le .{5,160} a écrit\s*:|-{3,}\s*Original Message\s*-{3,}|-{3,}\s*原始邮件\s*-{3,}|From:\s|De:\s|发件人[:：]|原始邮件[:：]?|---+\s*$|___+\s*$|—+\s*$|--\s*$)/im,
    )[0] ?? text;
  return cut
    .split(/\r?\n/)
    .filter((line) => !/^\s*>/.test(line))
    .join('\n')
    .trim();
}

const closingSalutationPattern =
  /^(?:trân\s+trọng(?:\s+nhất)?|kính\s+thư|best\s+regards?|kind\s+regards?|warm\s+regards?|sincerely(?:\s+yours)?|yours\s+(?:sincerely|faithfully)|mit\s+(?:freundlichen\s+)?gr[üu][ßs]en?|cordialement|atenciosamente|atentamente|saludos(?:\s+cordiales)?|此致|敬礼|祝(?:好|商祺|顺祝)?)/iu;

/**
 * 剥离签名区：闭幕敬语行起及其后全部内容。
 * 签名区常含企业缩写（PTC1/ABB 等字母+数字组合），不是询价型号——
 * SKU 扫描若含签名区会把署名误判为未知型号，阻断正当预填。
 */
export function stripSignatureBlock(text: string): string {
  const lines = text.split(/\r?\n/);
  const cut = lines.findIndex((line) => closingSalutationPattern.test(line.trim()));
  return (cut >= 0 ? lines.slice(0, cut) : lines).join('\n');
}

/**
 * 千分位归一：英语区逗号「5,000」与越南/葡/德语区点号「5.000」同义剥除。
 * 仅在严格 \\d{1,3}(sep\\d{3})+ 整组形态时剥——真小数（如 2.5）不进此函数。
 */
export function normalizeThousands(raw: string): string {
  if (/^\d{1,3}(,\d{3})+$/.test(raw)) return raw.replace(/,/g, '');
  if (/^\d{1,3}(\.\d{3})+$/.test(raw)) return raw.replace(/\./g, '');
  return raw;
}

/** 确定性多语种来信意图分类，驱动全自动托管路由。 */
export function classifyInboundIntent(rawText: string, now = new Date()): InboundIntentResult {
  const text = stripQuotedLines(rawText);
  if (HARD_BOUNCE_RE.test(text) && !requestsNoContact(text)) {
    return { intent: 'HARD_BOUNCE', reason: '检测到邮件系统退信通知（DSN/用户不存在）' };
  }
  if (requestsNoContact(text)) {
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
    const qtyMatch = text.match(
      /(?<![A-Za-z0-9.])(\d{1,3}(?:,\d{3})+|\d{1,3}(?:\.\d{3})+|\d{1,7})\s*(pcs?|pieces?|sets?|units?|discs?|tons?|mt|kg|chiếc|unidades?|peças?|وحدة|قطعة|件|片|套|台|hours?|seats?|projects?|licenses?|months?|小时|席位|项目|月)(?=$|[\s,，.。;；!?！？/）)])/i,
    );
    const termMatch = text.match(/\b(EXW|FCA|FOB|CFR|CIF|CPT|CIP)\b(?:\s+([A-Za-z][A-Za-z\s-]{2,30}))?/i);
    const sampleRequested = SAMPLE_RE.test(text);
    return {
      intent: 'RFQ_INQUIRY',
      reason: sampleRequested
        ? '检测到明确询盘/报价及寄样需求，建议核实报价与寄样地址后优先回复'
        : '检测到明确询盘/报价需求，需升级商机并优先响应',
      ...(sampleRequested ? { sampleRequested: true } : {}),
      rfq: {
        ...(qtyMatch ? { quantity: normalizeThousands(qtyMatch[1]!), unit: qtyMatch[2]!.toLowerCase() } : {}),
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

function unitKey(u: string) {
  const key = u.normalize('NFKC').trim().toLowerCase();
  if (/^(?:pcs?|pieces?|units?|chiếc|unidades?|peças?|وحدة|قطعة|件)$/.test(key)) return 'pcs';
  if (/^(?:sets?|套)$/.test(key)) return 'set';
  if (/^(?:discs?|片)$/.test(key)) return 'disc';
  if (/^(?:kg|kilograms?|千克|公斤)$/.test(key)) return 'kg';
  return key.replace(/^(hours?|seats?|projects?|months?|licenses?)$/, (s) => s.replace(/s$/, ''));
}
const serviceUnit = (unit: string) => /^(hour|seat|project|month|license|小时|席位|项目|月)$/.test(unitKey(unit));
const skuTokenPattern = /(?<![a-z0-9_-])([a-z]{1,10}[-_]?\d+[a-z0-9_-]*)(?![a-z0-9_-])/giu;

/**
 * 品名中的型号整词（字母前缀+数字，如 U120B/XP-70）。
 * 纯数字（HS 编码、规格参数）不是型号——避免「120」撞品名参数。
 */
export function modelTokensOf(productName: string): string[] {
  const name = productName.normalize('NFKC').toLowerCase();
  skuTokenPattern.lastIndex = 0;
  return [...name.matchAll(skuTokenPattern)].map((m) => m[1]!);
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^\x24{}()|[\]\\]/g, '\\$&');

export function catalogMatches(catalog: PriceCatalogItem[], raw: string) {
  const text = stripQuotedLines(raw).normalize('NFKC').toLowerCase();
  // HS codes and partial model numbers are not product identifiers.
  return catalog.filter((item) => {
    const name = item.productName.normalize('NFKC').trim().toLowerCase();
    if (!name) return false;
    if (new RegExp('(?<![a-z0-9_-])' + escapeRegExp(name) + '(?![a-z0-9_-])', 'u').test(text)) return true;
    // 全名未命中时按型号整词匹配——外文询盘以型号指代产品是外贸惯例，
    // 买家不可能写出中文全名。型号横跨多个价目时本 filter 返回多项，
    // 上游 quoteGap 照旧判「未找到唯一价目」保守拒收，无误配风险。
    return modelTokensOf(item.productName).some((token) =>
      new RegExp('(?<![a-z0-9_-])' + escapeRegExp(token) + '(?![a-z0-9_-])', 'u').test(text),
    );
  });
}
export function quoteGap(catalog: PriceCatalogItem[], raw: string, extracted?: InboundIntentResult['rfq']) {
  const matches = catalogMatches(catalog, raw);
  if (matches.length !== 1) return '请逐项核对具体产品或服务，未找到唯一价目。';
  const item = matches[0]!;
  const qty = Number(extracted?.quantity);
  if (!extracted?.unit || !Number.isSafeInteger(qty) || qty <= 0) return '请核对客户原始数量与单位。';
  const text = stripQuotedLines(raw);
  const amounts = [
    ...text.matchAll(
      /(?<![a-z0-9])(\d+(?:[.,]\d+)*)\s*(pcs?|pieces?|sets?|units?|discs?|tons?|mt|kg|chiếc|unidades?|peças?|وحدة|قطعة|件|片|套|台|hours?|seats?|licenses?|projects?|months?|小时|席位|项目|月)(?![a-z])/giu,
    ),
  ];
  const possibleSkus = stripSignatureBlock(text).match(/(?<![a-z0-9_-])(?:[a-z]{1,10}[-_]?\d+[a-z0-9_-]*)(?![a-z0-9_-])/gi) ?? [];
  if (possibleSkus.some((code) => !item.productName.toLowerCase().includes(code.toLowerCase())))
    return '询价含其他型号或编号，请逐行核实后报价。';
  const lines = amounts.filter((m) => !/^.{0,3}(?:samples?|样品)/iu.test(text.slice(m.index! + m[0].length)));
  if (
    !lines.length ||
    lines.some(
      (m) =>
        !/^(\d{1,3}(,\d{3})*|\d{1,3}(\.\d{3})*|\d+)$/.test(m[1]!) ||
        Number(normalizeThousands(m[1]!)) !== qty ||
        unitKey(m[2]!) !== unitKey(extracted.unit!),
    )
  )
    return '请逐行核实客户的原始数量和单位，样品单独处理。';
  if (unitKey(item.unit) !== unitKey(extracted.unit))
    return '客户要求 ' + qty + ' ' + extracted.unit + '，价目单位为 ' + item.unit + '，请核实换算。';
  if (qty < item.moq)
    return '客户要求 ' + qty + ' ' + extracted.unit + '，起订量 ' + item.moq + ' ' + item.unit + '，请确认试单或按起订量另报。';
  if (serviceUnit(item.unit) && extracted.term) return '请确认服务交付范围，不能套用货物贸易术语。';
  return '';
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
  overrides?: {
    term?: string;
    currency?: string;
    marginPct?: string;
    paymentTerms?: string;
    note?: string;
  },
): {
  product: string;
  quantity: string;
  unit: string;
  currency: string;
  estimatedCurrency: string;
  estimatedTotal: string | null;
  term: string;
  destination?: string;
  note: string;
  input: QuoteInput;
} | null {
  if (!catalog.length) return null;
  if (quoteGap(catalog, rfqText, extracted)) return null;
  const matched = catalogMatches(catalog, rfqText)[0]!;
  const qtyNum = Number(extracted!.quantity);
  const qty = String(qtyNum);
  const service = serviceUnit(matched.unit) || overrides?.term === 'SERVICE';
  const packages = String(Math.max(1, Math.ceil(qtyNum / Math.max(1, matched.unitsPerPackage))));
  const hasPackaging =
    matched.packagingConfirmed !== false && Boolean(matched.packageGrossKg?.trim()) && Boolean(matched.packageCbm?.trim());
  const pkgCount = Number(packages);
  const grossKg = hasPackaging ? (pkgCount * Number(matched.packageGrossKg)).toFixed(2) : '待补单件毛重';
  const cbm = hasPackaging ? (pkgCount * Number(matched.packageCbm)).toFixed(3) : '待补单件体积';
  const allowedTerms = ['EXW', 'FCA', 'FOB', 'CFR', 'CIF', 'CPT', 'CIP'] as const;
  type AllowedTerm = (typeof allowedTerms)[number];
  const rawPreferredTerm = (overrides?.term || 'EXW').trim().toUpperCase().split('/')[0] ?? 'EXW';
  const resolvedTerm: AllowedTerm | 'SERVICE' = service
    ? 'SERVICE'
    : (allowedTerms as readonly string[]).includes(rawPreferredTerm)
      ? (rawPreferredTerm as AllowedTerm)
      : 'EXW';
  const term = extracted?.term && (allowedTerms as readonly string[]).includes(extracted.term) ? extracted.term : resolvedTerm;
  const allowedCurrencies = ['USD', 'CNY', 'EUR', 'GBP', 'JPY', 'AUD', 'SGD', 'MYR', 'AED'] as const;
  const rawCurrency = (overrides?.currency || matched.currency).trim().toUpperCase();
  const resolvedCurrency = (allowedCurrencies as readonly string[]).includes(rawCurrency) ? rawCurrency : matched.currency;
  const resolvedMargin =
    overrides?.marginPct && /^\d+(?:\.\d{1,2})?$/.test(overrides.marginPct.trim()) ? overrides.marginPct.trim() : matched.defaultMarginPct;

  const validUntilDate = new Date(Date.parse(today + 'T00:00:00Z') + 15 * 86_400_000).toISOString().slice(0, 10);
  const template = makeQuote({
    today,
    description: matched.productName + (matched.hsCode ? ` (HS ${matched.hsCode})` : ''),
    quantity: qty,
  });
  const base: QuoteInput = {
    ...template,
    customerId,
    term: resolvedTerm,
    currency: resolvedCurrency as QuoteInput['currency'],
    date: today,
    validUntil: validUntilDate,
    pricing: { mode: 'margin', rate: resolvedMargin, scope: 'goods' },
    route: {
      mode: 'sea',
      origin: '',
      loadingPort: matched.loadingPort,
      destinationPort: extracted?.destination || '',
      handover: '',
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
        status: 'quoted',
      },
    ],
    cargo: {
      packages: matched.packagingConfirmed === false ? '' : packages,
      grossKg,
      chargeableKg: grossKg,
      cbm,
      containers: '0',
      containerType: '',
    },
    conditions: {
      packingIncluded: true,
      payment: overrides?.paymentTerms || matched.paymentTerms,
      leadTime: matched.leadTime,
      exclusions: overrides?.note || '运费、保险及目的港清关费用按最终确认贸易条款核定',
    },
    notes: `由询盘自动按企业价目表与 AI 作业档案预填 ${resolvedTerm} 试算（客户提及条款：${term}${extracted?.destination ? ' ' + extracted.destination : ''}）。${overrides?.note ? ' ' + overrides.note : ''}`,
  };

  if (service) {
    base.route = { ...base.route, origin: matched.productName, loadingPort: '', destinationPort: '', handover: '', destinationPlace: '' };
    base.cargo = { ...base.cargo, packages: '0', grossKg: '0', chargeableKg: '0', cbm: '0' };
    base.conditions.packingIncluded = false;
    base.conditions.exclusions = overrides?.note || '请确认服务范围、里程碑和验收标准';
  }
  const evalResult = evaluate(base, { today });
  const usedFallback = evalResult.computedTotal === null;
  const fallbackTotal = usedFallback
    ? evaluate({ ...base, term: service ? 'SERVICE' : 'EXW', currency: matched.currency as QuoteInput['currency'] }, { today })
        .computedTotal
    : evalResult.computedTotal;
  const effectiveCurrency = usedFallback ? matched.currency : resolvedCurrency;
  const effectiveTerm = usedFallback && !service ? 'EXW' : resolvedTerm;
  const displayTotal = fallbackTotal ?? '待补全';
  return {
    product: matched.productName,
    quantity: qty,
    unit: matched.unit || 'pcs',
    currency: resolvedCurrency,
    estimatedCurrency: effectiveCurrency,
    estimatedTotal: fallbackTotal,
    term: resolvedTerm,
    ...(extracted?.destination ? { destination: extracted.destination } : {}),
    note: service
      ? '服务试算，需核对范围、期限和验收条件。'
      : term !== 'EXW'
        ? `客户询及 ${term}，已先按企业价目表完成 ${effectiveTerm} 确定性试算（${effectiveCurrency} ${displayTotal}），请在报价构建器核对交货地点、包装及所需运保费。`
        : `已按企业价目表完成 ${effectiveTerm} 确定性试算（${effectiveCurrency} ${displayTotal}），请在报价构建器补充工厂交货地点并核对包装。`,
    input: base,
  };
}

export function promisesAttachment(body: string) {
  return /\b(?:attached|enclosed|adjunto|anexo|anexado|anexada)\b|随附|附件中|请查收附件|đính kèm|مرفق/i.test(stripQuotedLines(body));
}
