import { describe, expect, it } from 'vitest';
import { isAutoNextAction } from '../src/lib/customer-next-action.js';

/**
 * nextAction 自动值族谱锁。
 * 缺陷史：买家手工/截图导入回信后，客户滞留「等待客户回复，到期核对进展」——
 * 该值由 outbound-follow-up 自动写入却不在自动族谱正则里，导入链误认为是人工
 * 拍板内容而拒绝覆盖，回复处理链永远点不着火。
 */
describe('isAutoNextAction 自动值族谱', () => {
  it('通用占位全族命中', () => {
    for (const v of ['处理客户最新回复并形成下一步', '核对客户回复并准备下一步动作', '待首次触达', '待跟进', '等待客户回复'])
      expect(isAutoNextAction(v), v).toBe(true);
  });

  it('outbound-follow-up 等待变体命中（缺陷复现原位）', () => {
    expect(isAutoNextAction('等待客户回复，到期核对进展')).toBe(true);
  });

  it('客户约定复查变体命中——来信即等待终结', () => {
    expect(isAutoNextAction('按客户约定内部复查，先核对最新往来，不自动联系')).toBe(true);
  });

  it('空值/空白命中（无行动等于待分配）', () => {
    expect(isAutoNextAction(null)).toBe(true);
    expect(isAutoNextAction(undefined)).toBe(true);
    expect(isAutoNextAction('  ')).toBe(true);
  });

  it('人工拍板具体行动绝不命中（防覆盖红线）', () => {
    expect(isAutoNextAction('以招标事务邮箱询问下一批线路绝缘子招标计划与合格供应商注册要求')).toBe(false);
    expect(isAutoNextAction('核实业务与联系渠道')).toBe(false);
    expect(isAutoNextAction('等待客户回复！')).toBe(false);
  });
});
