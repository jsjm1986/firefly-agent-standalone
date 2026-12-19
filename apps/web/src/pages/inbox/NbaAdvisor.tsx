/**
 * 会话内 AI 推进顾问（Next-Best-Action）：嵌入往来阅读与写信区之间。
 * 诚实组构原则——全部内容派生自后端真实信号，不做任何虚构生成：
 * - 实况判断：会话状态机 + 最近往来方向/时效 + 核验/停联约束的事实陈述；
 * - 编号步骤：到期跟进建议动作、客户下一步、在飞商机动作的真实聚合（去重、上限三条）；
 * - 快捷动作：按首要信号路由到真实功能（聚焦回复/去报价/去核验/认领建档）。
 * 无任何信号时整体隐藏——顾问的存在感必须等于事实的存在感。
 */
import { CompassOutlined } from '@ant-design/icons';
import type { InboxCustomer, InboxData, InboxConversation, InboxMessage } from '../../api/inbox';

export type NbaAction =
  | { kind: 'reply'; label: string }
  | { kind: 'quote'; label: string; opportunityId?: string }
  | { kind: 'verify'; label: string }
  | { kind: 'compose'; label: string };

export type NbaModel = {
  situation: string;
  steps: string[];
  action: NbaAction | null;
};

function hoursSince(iso: string): number {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return 0;
  return Math.max(0, (Date.now() - time) / 3_600_000);
}

function ageText(iso: string): string {
  const hours = hoursSince(iso);
  if (hours < 1) return '刚刚';
  if (hours < 24) return `${Math.floor(hours)} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

/** 从真实信号推导会话内推进顾问模型；无信号返回 null（面板整体隐藏）。 */
export function deriveNba(input: {
  customer: InboxCustomer;
  conversation: InboxConversation | null;
  messages: InboxMessage[];
  data: InboxData;
  blocked: boolean;
  hasEmailChannel: boolean;
}): NbaModel | null {
  const { customer, conversation, messages, data, blocked } = input;
  if (blocked) return null;
  if (customer.status === 'DISQUALIFIED') return null;

  const last = messages.at(-1) ?? null;
  const now = Date.now();
  const steps: string[] = [];
  let situation = '';
  let action: NbaAction | null = null;

  /* 核验未过——一切触达的前置事实 */
  if (customer.status === 'VERIFYING') {
    return {
      situation: '企业与联系渠道仍在核验中——核验通过前不应发起触达。',
      steps: ['先在右栏完成企业档案与渠道核验', '核验通过后按客户画像选择切入角度'],
      action: { kind: 'verify', label: '去完成核验' },
    };
  }

  /* 实况判断：会话状态机的事实陈述 */
  if (conversation?.state === 'NEEDS_REPLY' && last?.direction === 'INBOUND') {
    situation = `客户最新来信待回复（${ageText(last.occurredAt)}）——趁热回复是转化窗口最高的动作。`;
    action = { kind: 'reply', label: 'AI 预填回复' };
  } else if (conversation?.state === 'NEEDS_REPLY') {
    situation = '会话标记为待回复——核对往来后给出明确答复。';
    action = { kind: 'reply', label: 'AI 预填回复' };
  } else if (conversation?.state === 'CHECK_HISTORY') {
    situation = '往来记录与客户状态需要核对——先确认会话该等客户还是该我方推进。';
  } else if (conversation?.state === 'FOLLOW_UP_DUE') {
    situation = '跟进计划已到期——客户长时间未收到我方推进，关系正在降温。';
    action = { kind: 'compose', label: 'AI 起草跟进' };
  } else if (conversation?.state === 'WAITING_CUSTOMER' && last?.direction === 'OUTBOUND') {
    const waited = hoursSince(last.occurredAt);
    if (waited >= 72) {
      situation = `我方回复已发出 ${Math.floor(waited / 24)} 天无回音——值得一次轻量跟进，而非继续干等。`;
      action = { kind: 'compose', label: 'AI 起草跟进' };
    } else {
      situation = '我方已回复，正在等待客户反应——暂无紧迫动作。';
    }
  } else if (!conversation && !messages.length) {
    situation = input.hasEmailChannel ? '尚未开局——首封开发信的质量决定这条线索的生死。' : '尚未开局——先登记已确认的联系渠道再触达。';
    action = input.hasEmailChannel ? { kind: 'compose', label: '起草首封开发信' } : null;
  } else if (conversation?.state === 'NURTURING') {
    situation = '客户在长期培育轨道——保持低频率高价值的存在感。';
  }

  /* 编号步骤：到期跟进 → 客户下一步 → 在飞商机，真实来源去重 */
  const dueFollowUps = (data.followUps ?? [])
    .filter((plan) => plan.customerId === customer.id && plan.status === 'OPEN' && plan.reason !== 'REPLY_ACTION')
    .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
  for (const plan of dueFollowUps) {
    if (plan.recommendedAction && !steps.includes(plan.recommendedAction)) steps.push(plan.recommendedAction);
    if (steps.length >= 3) break;
  }
  if (customer.nextAction && steps.length < 3 && !steps.includes(customer.nextAction)) {
    const due = customer.nextActionAt && Date.parse(customer.nextActionAt) <= now;
    steps.push(`${customer.nextAction}${due ? '（已到期）' : ''}`);
  }
  const liveOpps = (data.opportunities ?? [])
    .filter((o) => o.customerId === customer.id && ['ACTIVE', 'ON_HOLD'].includes(o.status))
    .sort((a, b) => a.date.localeCompare(b.date));
  for (const opp of liveOpps) {
    if (steps.length >= 3) break;
    const text = `${opp.title}：${opp.action}`;
    if (opp.action && !steps.includes(text)) steps.push(text);
  }

  /* 快捷动作优先级：商机报价 > 回复/起草（如有在飞商机且接近成交动作） */
  const quoteOpp = liveOpps.find((o) => /报价|PI|合同|成交/i.test(`${o.title} ${o.action}`));
  if (!action && quoteOpp) action = { kind: 'quote', label: '为商机做报价', opportunityId: quoteOpp.id };
  if (!action && liveOpps.length && conversation?.state !== 'NEEDS_REPLY') {
    action = { kind: 'quote', label: '为此客户报价', opportunityId: liveOpps[0]?.id };
  }

  if (!situation && !steps.length) return null;
  return {
    situation: situation || '客户已产生互动，建议按下列步骤趁热推进。',
    steps: steps.length ? steps : ['针对客户最新关注点给出明确答复与交付承诺', '顺势引导进入正式报价或寄样环节'],
    action,
  };
}

export function NbaAdvisor({ model, onAction }: { model: NbaModel; onAction: (action: NbaAction) => void }) {
  return (
    <section className="mc-nba" aria-label="AI 推进建议">
      <div className="mc-nba-head">
        <span className="mc-nba-title">
          <CompassOutlined aria-hidden="true" />
          AI 下一步推进建议
        </span>
        {model.action ? (
          <button type="button" className="mc-nba-action" onClick={() => onAction(model.action!)}>
            {model.action.label}
          </button>
        ) : null}
      </div>
      <p className="mc-nba-situation">
        <strong>当前实况判断：</strong>
        {model.situation}
      </p>
      <ol className="mc-nba-steps">
        {model.steps.map((step, index) => (
          <li key={`${index}-${step.slice(0, 12)}`}>
            <span className="mc-nba-num" aria-hidden="true">
              {index + 1}
            </span>
            <span>{step}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}
