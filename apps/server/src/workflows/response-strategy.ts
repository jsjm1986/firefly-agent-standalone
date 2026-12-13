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
  /询价|请.{0,16}(?:报价|报个价|价格)|报价单|多少钱|\b(?:rfq|request for (?:a )?(?:quote|quotation)|please (?:quote|price)|(?:send|provide|share|need|request|offer|give|receive|get).{0,38}\b(?:quote|quotation|prices?|pricing)|what (?:is|are).{0,16}prices?|cotización|cotação|devis|preisanfrage|preventivo)\b/iu;
const later =
  /(?:暂时不|暂不|下个?(?:月|季度|星期|周|财年)再|稍后再联系|推迟采购|预算未批)|\b(?:not (?:right )?now|no budget (?:yet|this|until)|(?:check back|reconnect|contact (?:us|me)|reach out|follow up) (?:in |after |next |again |later)|on hold|próximo trimestre|volte a entrar em contato)\b/iu;
const price =
  /太贵|价格(?:过高|太高|偏高)|超(?:出)?预算|能否降价|\b(?:too (?:high|expensive|costly)|over (?:our )?budget|lower (?:the |your )?price|preço alto|muito caro|zu teuer)\b/iu;
const wrong =
  /不负责|找错人|非本人负责|wrong (?:person|recipient)|not (?:the )?(?:person|responsible for|right contact)|não sou responsável|nicht zuständig/iu;
const decline =
  /不(?:需要|感兴趣|采购|考虑|要报价)|无需报价|not (?:currently )?interested|no (?:need|interest|longer)|(?:do not|don['’]t) (?:need|want|quote)|no estamos interesados|sem interesse|pas intéressé|kein Interesse/iu;
const machine =
  /auto(?:matic)?[ -]?(?:reply|response)|out of (?:the )?office|delivery (?:status|failed)|undeliverable|mail delivery|address not found|自动回复|不在办公室|退信|投递失败|réponse automatique|resposta automática|respuesta automática|abwesenheitsnotiz/iu;

export function inboundText(text: string) {
  const own = ownText(text);
  if (!own || requestsNoContact(own) || machine.test(own) || decline.test(own) || wrong.test(own) || later.test(own) || price.test(own))
    return '';
  return normalize(own);
}

type Advice = { action: 'check' | 'reply' | 'wait'; why: string; next: string };
export function responseStrategy(message: ConversationMessage | null | undefined): Advice | undefined {
  if (!message || message.direction !== 'INBOUND' || !['MANUAL_IMPORT', 'ZOHO_API_SYNC'].includes(message.origin)) return;
  const own = ownText(message.originalText);
  if (!own || requestsNoContact(own)) return;
  if (machine.test(own))
    return { action: 'check', why: '可能是自动回复或退信', next: '核对退信原因或返岗时间，先别追发，也不计入有效回复' };
  if (wrong.test(own))
    return { action: 'check', why: '对方可能不负责此事', next: '先停用当前对接人，查找负责部门，核对转介绍和新渠道归属' };
  if (later.test(own)) return { action: 'wait', why: '客户希望稍后再谈', next: '核对客户约定的时间，记录复查日期，期间先不跟进' };
  if (decline.test(own))
    return { action: 'wait', why: '客户表示暂时没有需求', next: '暂停当前推介，复核是否应停止联系，有明确新需求后再评估' };
  if (price.test(own))
    return { action: 'reply', why: '客户对价格有异议', next: '先核对数量、规格、运费和贸易条款是否一致，再评估替代方案，不擅自承诺折扣' };
  if (quoteRequest.test(own))
    return { action: 'reply', why: '客户可能在询价', next: '对照来信核实规格、数量、交付地和时间，仅追问缺项，报价前复核成本和条款' };
  if (/样品|打样|send (?:a |us )?samples?|amostra|échantillon/iu.test(own))
    return { action: 'reply', why: '客户提到样品', next: '先确认样品型号、测试标准、数量和收件要求，核实费用后再答复' };
}
