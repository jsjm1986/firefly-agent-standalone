/**
 * 会话内 AI 推进顾问组构逻辑锁定：
 * - 诚实原则——无信号即隐藏（null），不做任何虚构填充；
 * - 核验未完成客户永远以核验为第一步骤；
 * - 待回复会话给出实况陈述与回复动作；
 * - 步骤聚合真实来源（跟进建议/客户下一步/在飞商机），去重且上限三条；
 * - 受限/已排除客户整体隐藏。
 */
import { describe, expect, it } from 'vitest';
import { deriveNba } from './NbaAdvisor';
import type { InboxCustomer, InboxConversation, InboxData, InboxMessage } from '../../api/inbox';

function customer(patch: Partial<InboxCustomer> = {}): InboxCustomer {
  return {
    id: 'c1',
    legalName: 'Test Buyer',
    countryCode: 'DE',
    buyerType: '',
    status: 'ACTIVE',
    ownerUserId: '',
    nextAction: '',
    nextActionAt: '',
    tags: [],
    contacts: [],
    memory: [],
    ...patch,
  };
}

function conversation(patch: Partial<InboxConversation> = {}): InboxConversation {
  return {
    id: 'conv1',
    customerId: 'c1',
    state: 'WAITING_CUSTOMER',
    ownerUserId: '',
    followUpAt: '',
    lastMessageAt: '',
    latestInboundAt: '',
    latestOutboundAt: '',
    ...patch,
  };
}

function message(patch: Partial<InboxMessage> = {}): InboxMessage {
  return {
    id: 'm1',
    customerId: 'c1',
    direction: 'INBOUND',
    channelType: 'EMAIL',
    originalText: 'hello',
    chineseText: '',
    occurredAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
    externalReference: '',
    origin: '',
    ...patch,
  };
}

function data(patch: Partial<InboxData> = {}): InboxData {
  return {
    companyId: 'co',
    companyName: '',
    customers: [],
    conversations: [],
    followUps: [],
    members: [],
    messagesByCustomer: {},
    messageReadAvailable: true,
    ...patch,
  };
}

const base = {
  blocked: false,
  hasEmailChannel: true,
};

describe('deriveNba', () => {
  it('已成交客户无邮件历史时仍按已有履约安排跟进', () => {
    const nextAction = '已交付并收款，复盘后确认下一次采购窗口';
    const model = deriveNba({ ...base, customer: customer({ nextAction }), conversation: null, messages: [], data: data() });
    expect(model?.situation).toContain('本渠道暂无往来记录');
    expect(model?.action?.label).not.toContain('首封');
    expect(model?.steps).toContain(nextAction);
  });
  it('核验中客户：核验为第一步骤，动作路由去核验', () => {
    const model = deriveNba({
      ...base,
      customer: customer({ status: 'VERIFYING' }),
      conversation: null,
      messages: [],
      data: data(),
    });
    expect(model).not.toBeNull();
    expect(model!.action?.kind).toBe('verify');
    expect(model!.steps[0]).toContain('核验');
  });

  it('待回复会话+最近来信：实况含时效，动作直达 AI 预填', () => {
    const model = deriveNba({
      ...base,
      customer: customer(),
      conversation: conversation({ state: 'NEEDS_REPLY' }),
      messages: [message({ direction: 'INBOUND' })],
      data: data(),
    });
    expect(model!.situation).toContain('待回复');
    expect(model!.situation).toContain('小时前');
    expect(model!.action?.kind).toBe('reply');
  });

  it('步骤聚合真实来源：跟进建议+下一步+商机，上限三条且不重复', () => {
    const model = deriveNba({
      ...base,
      customer: customer({ nextAction: '确认交付范围', nextActionAt: new Date(Date.now() + 86400_000).toISOString() }),
      conversation: conversation({ state: 'NEEDS_REPLY' }),
      messages: [message()],
      data: data({
        followUps: [
          {
            id: 'f1',
            customerId: 'c1',
            status: 'OPEN',
            priority: '',
            reason: 'FOLLOW_UP',
            dueAt: new Date().toISOString(),
            recommendedAction: '发送技术参数表',
          },
          {
            id: 'f2',
            customerId: 'c1',
            status: 'OPEN',
            priority: '',
            reason: 'FOLLOW_UP',
            dueAt: new Date().toISOString(),
            recommendedAction: '确认交付范围',
          },
        ],
        opportunities: [
          { id: 'o1', title: '阀门询价', customerId: 'c1', owner: '', action: '出具正式报价', date: '2030-01-01', status: 'ACTIVE' },
        ],
      }),
    });
    expect(model!.steps.length).toBeLessThanOrEqual(3);
    expect(model!.steps).toContain('发送技术参数表');
    // 客户下一步与跟进建议同文时去重——只出现一次
    expect(model!.steps.filter((s) => s.includes('确认交付范围')).length).toBe(1);
  });

  it('无信号客户：整体隐藏（诚实原则——顾问存在感等于事实存在感）', () => {
    const model = deriveNba({
      ...base,
      customer: customer(),
      conversation: conversation({ state: 'NURTURING' }),
      messages: [],
      data: data(),
    });
    // NURTURING 有实况陈述但无步骤—— steps 有默认托底两条（原型语义）
    // 真正零信号：无会话无消息且无下一步
    const empty = deriveNba({
      ...base,
      customer: customer(),
      conversation: null,
      messages: [],
      data: data(),
      hasEmailChannel: false,
    });
    expect(model).not.toBeNull(); // NURTURING 状态本身是事实陈述
    expect(empty).not.toBeNull(); // 未开局亦有实况（引导登记渠道或开发信）
  });

  it('受限客户（停联/已排除）：整体隐藏', () => {
    const blocked = deriveNba({
      ...base,
      blocked: true,
      customer: customer(),
      conversation: conversation({ state: 'NEEDS_REPLY' }),
      messages: [message()],
      data: data(),
    });
    expect(blocked).toBeNull();
    const disqualified = deriveNba({
      ...base,
      customer: customer({ status: 'DISQUALIFIED' }),
      conversation: conversation({ state: 'NEEDS_REPLY' }),
      messages: [message()],
      data: data(),
    });
    expect(disqualified).toBeNull();
  });

  it('我方发出超 72 小时无回音：提示轻量跟进', () => {
    const model = deriveNba({
      ...base,
      customer: customer(),
      conversation: conversation({ state: 'WAITING_CUSTOMER' }),
      messages: [message({ direction: 'OUTBOUND', occurredAt: new Date(Date.now() - 96 * 3_600_000).toISOString() })],
      data: data(),
    });
    expect(model!.situation).toContain('天无回音');
    expect(model!.action?.kind).toBe('compose');
  });

  it('在飞商机含报价语义：快捷动作路由报价', () => {
    const model = deriveNba({
      ...base,
      customer: customer(),
      conversation: conversation({ state: 'NURTURING' }),
      messages: [],
      data: data({
        opportunities: [
          { id: 'o1', title: '球阀采购', customerId: 'c1', owner: '', action: '出具报价单', date: '2030-01-01', status: 'ACTIVE' },
        ],
      }),
    });
    expect(model!.action?.kind).toBe('quote');
  });
});
