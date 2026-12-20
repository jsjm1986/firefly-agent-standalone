import { requestsNoContact } from '../db/contact-policy.js';
import { normalizedFactText as normalize } from '../db/profile-facts.js';
import type { ConversationMessage } from '../db/types.js';

// 仅检查客户新写的原文。自动回复、退信、拒绝、转发和引用的历史询盘不作正向样本。
function ownText(text: string) {
  const own = text
    .split(/^\s*(?:>+|On .+wrote:|From:|发件人[:：]|Em .+escreveu:|-+ *(?:Original Message|Forwarded message)|--\s*$)/im, 1)[0]!
    .trim();
  return own;
}

export const quoteRequest =
  /báo\s*giá|عرض\s*(?:ال)?سعر|عرض أسعار|طلب تسعير|询价|请.{0,16}(?:报价|报个价|价格)|报价单|多少钱|\b(?:rfq|request for (?:a )?(?:quote|quotation)|please (?:quote|price)|(?:send|provide|share|need|request|offer|give|receive|get).{0,38}\b(?:quote|quotation|prices?|pricing)|what (?:is|are).{0,16}prices?|cotización|cotação|devis|preisanfrage|preventivo)\b/iu;
const locked =
  /已有(?:长期|稳定|固定)?供应商|现有供应商|合同尚未到期|\b(?:existing supplier|current supplier|under contract|happy with our supplier|locked into)\b/i;
const evaluating = /正在(?:试用|测试|评估|比选)|(?:evaluating|testing|trialling) (?:another|other|a different|a competing)/i;
const later =
  /(?:暂时不|暂不|下个?(?:月|季度|星期|周|财年)再|稍后再联系|推迟采购|预算未批)|\b(?:not (?:right )?now|no budget (?:yet|this|until)|(?:check back|reconnect|contact (?:us|me)|reach out|follow up) (?:in |after |next |again |later)|on hold|próximo trimestre|volte a entrar em contato)\b/iu;
const price =
  /太贵|价格(?:过高|太高|偏高)|超(?:出)?预算|能否降价|\b(?:too (?:high|expensive|costly)|over (?:our )?budget|lower (?:the |your )?price|preço alto|muito caro|zu teuer)\b/iu;
const wrong =
  /不负责|找错人|非本人负责|wrong (?:person|recipient)|not (?:the )?(?:person|responsible for|right contact)|não sou responsável|nicht zuständig/iu;
const decline =
  /不(?:需要|感兴趣|采购|考虑|要报价)|无需报价|not (?:currently )?interested|no (?:need|interest|longer)|(?:do not|don['’]t) (?:need|want|quote)|no estamos interesados|sem interesse|pas intéressé|kein Interesse/iu;
const machine =
  /auto(?:matic)?[ -]?(?:reply|response)|out of (?:the )?office|delivery (?:status|failed)|undeliverable|mail delivery|address not found|自动回复|不在办公室|退信|投递失败|réponse automatique|resposta automática|respuesta automática|abwesenheitsnotiz|trả lời tự động|thư trả lời tự động|phản hồi tự động|رد تلقائي|الرد التلقائي|auto submitted|vacation responder|\(空正文邮件\)/iu;

export function inboundText(text: string) {
  const own = ownText(text);
  if (
    !own ||
    requestsNoContact(own) ||
    machine.test(own) ||
    decline.test(own) ||
    wrong.test(own) ||
    later.test(own) ||
    locked.test(own) ||
    evaluating.test(own) ||
    reviewDate(own, '2000-01-01') !== undefined ||
    price.test(own)
  )
    return '';
  return normalize(own);
}

const bounced =
  /\b(?:undeliverable|delivery (?:failed|failure|status notification)|mail delivery (?:failed|subsystem)|recipient address rejected|address not found|unknown user|user unknown|mailbox unavailable|no such (?:user|mailbox)|5[.]1[.]1|550[ -]5\.|5[.]1[.][0-9]|5[.]2[.]1|invalid recipient|recipient not found|mailbox disabled|unknown recipient|unbekannter empfänger|destinataire inconnu|destinatário desconhecido)\b|退信|投递失败|收件人不存在|邮件无法送达/iu;

export function isSyncedMail(m: ConversationMessage) {
  return (
    m.channelType === 'EMAIL' &&
    m.direction === 'INBOUND' &&
    ((m.origin === 'ZOHO_API_SYNC' && /^zoho:\S+$/.test(m.externalReference ?? '')) ||
      (m.origin === 'IMAP_SYNC' && /^imap:\S+$/.test(m.externalReference ?? '')))
  );
}
export function isMailboxBounce(text: string) {
  return bounced.test(ownText(text));
}
export function hasCustomerReply(m: ConversationMessage, address?: string) {
  const author = /^\[(?:同企业同事发来回复|陌生买家主动来询盘)[^\n]*?：([^\]\s]+)\]/u.exec(m.originalText);
  if (author && author[1]!.toLowerCase() !== address?.trim().toLowerCase()) return false;
  if (!isSyncedMail(m) || isMailboxBounce(m.originalText)) return false;
  const body = m.originalText
    .replace(/^\[(?:同企业同事发来回复|陌生买家主动来询盘)[^\n]*\]\r?\n/, '')
    .replace(/^Subject:[^\n]*(?:\n|$)/i, '')
    .trim();
  return !!inboundText(m.originalText) && !!inboundText(body);
}

type Advice = { tasks?: string[]; quote?: boolean; dueAt?: string; action: 'check' | 'reply' | 'wait'; why: string; next: string };
export function responseStrategy(message: ConversationMessage | null | undefined): Advice | undefined {
  if (
    !message ||
    message.direction !== 'INBOUND' ||
    !['MANUAL_IMPORT', 'ZOHO_API_SYNC', 'IMAP_SYNC', 'WHATSAPP_CLOUD'].includes(message.origin)
  )
    return;
  return strategyForText(message.originalText, message.occurredAt);
}
export function strategyForText(text: string, occurredAt: string): Advice | undefined {
  const own = ownText(text);
  if (!own || requestsNoContact(own)) return;
  if (machine.test(own))
    return { action: 'check', why: '可能是自动回复或退信', next: '核对退信原因或返岗时间，先别追发，也不计入有效回复' };
  if (wrong.test(own))
    return { action: 'check', why: '对方可能不负责此事', next: '先停用当前对接人，查找负责部门，核对转介绍和新渠道归属' };
  const due = reviewDate(own, occurredAt);
  // 只看本次正文，分开即时交付要求与复查约定。未来报价、否定请求不生成即时任务。
  const body = own.replace(/^Subject:[^\n]*(?:\n|$)/im, '').trim();
  const immediate = body
    .split(/[。！？!?;；\n]|[，,]|\b(?:and then|then|and follow up)\b/i)
    .filter(
      (part) =>
        !/(?:以后|之后|再报价|暂缓|过几|下个?[周月季]|[天周月]后|\b(?:later|next|after|in (?:\d+|one|two|three|six) (?:days?|weeks?|months?))\b)/i.test(
          part,
        ),
    )
    .join(' ');
  const quote = quoteRequest.test(immediate);
  const documents = /证书|测试报告|认证|\b(?:certificates?|certification|test reports?|compliance documents?)\b/i.test(immediate);
  const sample = /样品|打样|samples?|amostra|échantillon/iu.test(immediate);
  const tasks = [
    quote && '核对规格、数量、交付地、成本和报价条款',
    documents && '核对证书范围及有效期',
    sample && '确认样品标准、费用和收件要求',
    price.test(immediate) && '核对比价口径，未经授权不降价',
  ].filter((v): v is string => !!v);
  if (
    !decline.test(own) &&
    !/不要|暂不|无需|别发|no need|do not|don.t|not yet/i.test(body) &&
    (due !== undefined || tasks.length > 1) &&
    tasks.length &&
    /请|今天|现在|需要|please|today|now|send|quote|provide|share/i.test(immediate)
  ) {
    const dueAt = due === undefined ? undefined : new Date(due).toISOString();
    return {
      action: 'reply',
      quote,
      tasks,
      dueAt,
      why: '客户有当前请求' + (dueAt ? '，另有复查约定' : ''),
      next: '先' + tasks.join('、') + (dueAt ? '。另于 ' + dueAt.slice(0, 10) + ' 内部复查' : ''),
    };
  }
  if (due !== undefined)
    return {
      action: 'wait',
      why: '客户指定了后续联系时间',
      dueAt: new Date(due).toISOString(),
      next: '在 ' + new Date(due).toISOString().slice(0, 10) + ' 复查客户需求，到期后先核对最新往来',
    };
  if (
    later.test(own) ||
    /[天周月]后再?报价|quote (?:next |in )|预算不足|没有预算|暂无预算|no budget|budget (?:is )?(?:frozen|not approved)/i.test(own)
  )
    return { action: 'wait', why: '客户希望稍后再谈', next: '核对客户约定的时间，记录复查日期，期间先不跟进' };
  if (decline.test(own))
    return { action: 'wait', why: '客户表示暂时没有需求', next: '暂停当前推介，复核是否应停止联系，有明确新需求后再评估' };
  if (price.test(own))
    return { action: 'reply', why: '客户对价格有异议', next: '先核对数量、规格、运费和贸易条款是否一致，再评估替代方案，不擅自承诺折扣' };
  if (locked.test(own) && !quoteRequest.test(own))
    return { action: 'wait', why: '客户已有供应商', next: '记录合同到期或备选供应商评审窗口，未获邀请前暂停推介' };
  if (evaluating.test(own) && !quoteRequest.test(own))
    return { action: 'wait', why: '客户正在评估其他方案', next: '先核对测试结束日期和验收指标，到评审节点再比较差异' };
  if (
    /(?:请|需要|提供|发来).{0,20}(?:认证|证书|测试报告)|\b(?:certificates?|certification|test reports?|compliance documents?)\b/i.test(own)
  )
    return { action: 'reply', why: '客户要求合规资料', next: '核实型号、适用市场、证书范围及有效期，仅提供核准的原件' };
  if (quoteRequest.test(body))
    return {
      action: 'reply',
      quote: true,
      why: '客户可能在询价',
      next: '对照来信核实规格、数量、交付地和时间，仅追问缺项，报价前复核成本和条款',
    };
  if (/样品|打样|send (?:a |us )?samples?|amostra|échantillon/iu.test(own))
    return { action: 'reply', why: '客户提到样品', next: '先确认样品型号、测试标准、数量和收件要求，核实费用后再答复' };
}
export function reviewDate(text: string, occurredAt: string) {
  const own = text.split(/^\s*(?:>|On .+wrote:|From:|发件人[:：]|--\s*$)/im, 1)[0]!;
  const match =
    /(?:check back|reconnect|contact (?:us|me)|reach out|follow up|再联系|回访)(?:\s+(?:on|after))?\s*(\d{4}-\d\d-\d\d)\b|(?:请|等到|到)\s*(\d{4}-\d\d-\d\d)\s*(?:之后|后)?再联系/iu.exec(
      own,
    );
  const value = match?.[1] ?? match?.[2];
  if (!value) {
    const duration =
      /\b(?:check back|reconnect|contact (?:us|me)|reach out|follow up)\s+(?:again\s+)?(?:in|after)\s+(\d{1,2}|one|two|three|six)\s+(days?|weeks?|months?)\b|(?:(半年)|(\d{1,2}|一|二|两|三|六)\s*(个?月|周|天))\s*(?:之?后|以后)再?(?:联系|回访|沟通)/giu;
    const matches = [...own.matchAll(duration)];
    if (matches.length !== 1 || /\d{4}-\d\d-\d\d|不要联系|do not contact|don.t contact/i.test(own)) return;
    const m = matches[0]!;
    const raw = (m[1] ?? m[4] ?? '6').toLowerCase();
    const amount = Number(raw) || ({ one: 1, two: 2, three: 3, six: 6, 一: 1, 二: 2, 两: 2, 三: 3, 六: 6 } as Record<string, number>)[raw];
    const unit = m[2] ?? m[5] ?? '月';
    const date = new Date(occurredAt);
    if (!amount || amount > 36 || !Number.isFinite(date.valueOf())) return;
    if (/month|月/i.test(unit)) {
      const day = date.getUTCDate();
      date.setUTCDate(1);
      date.setUTCMonth(date.getUTCMonth() + amount);
      const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
      date.setUTCDate(Math.min(day, last));
    } else date.setUTCDate(date.getUTCDate() + amount * (/week|周/i.test(unit) ? 7 : 1));
    return date.getTime();
  }
  if (own.match(/\d{4}-\d\d-\d\d/g)?.length !== 1) return;
  const time = Date.parse(value);
  return Number.isFinite(time) && time > Date.parse(occurredAt) && new Date(time).toISOString().startsWith(value) ? time : undefined;
}
