/**
 * 红线行为定义类写工具审批接线核验（安全终审 Wave 2）。
 *
 * 事故背景：全工具对全线程类型暴露——买家邮件/获客网页等攻击者可控内容进入
 * 模型上下文后，间接注入可驱动模型调用 company_memory_save 等工具改写企业
 * 自己的报价/账期红线且无人审批。autopilot_configure 有审批门证明这类配置
 * 值得审批——标准不一本身就是缺陷。
 *
 * 本测试锁死接线契约：行为定义类写工具 approval 必须为 'always'；
 * 对照组（只读 get 类与 autopilot_configure 既有门）语义不变。
 */
import { describe, expect, it } from 'vitest';
import { createServerTools } from '../src/tools/index.js';

/** 行为定义类写入：记忆/说明书/合约/打法/评估指令/买家简报——模型可被外部内容驱动调用。 */
const REDLINE_WRITE_TOOLS = [
  'company_memory_save',
  'company_memory_delete',
  'product_spec_compile',
  'product_spec_update',
  'company_profile_contract_update',
  'market_playbook_update',
  'buyer_brief_update',
  'assessment_directives_update',
] as const;

/** 对照组：只读读取类——approval never 语义不变。 */
const READ_ONLY_CONTROL = ['company_profile_contract_get', 'market_playbook_get', 'buyer_brief_get', 'assessment_directives_get'] as const;

describe('红线写工具审批接线', () => {
  const tools = createServerTools();
  const byName = new Map(tools.map((t) => [t.name, t] as const));

  it('八个行为定义类写工具全部 approval=always 且 riskLevel 非 read', () => {
    for (const name of REDLINE_WRITE_TOOLS) {
      const tool = byName.get(name);
      expect(tool, `工具 ${name} 应在注册表中`).toBeDefined();
      expect(tool?.approval, `${name} 审批门`).toBe('always');
      expect(tool?.riskLevel, `${name} 风险等级`).not.toBe('read');
    }
  });

  it('对照组只读工具保持 approval=never（读取无注入写面）', () => {
    for (const name of READ_ONLY_CONTROL) {
      const tool = byName.get(name);
      expect(tool).toBeDefined();
      expect(tool?.approval, `${name} 读取类不应过度收闸`).toBe('never');
    }
  });

  it('company_memory_save 描述不再对模型撒谎（审批语义已同步）', () => {
    const tool = byName.get('company_memory_save');
    expect(tool?.description).not.toContain('无需审批');
    expect(tool?.description).toContain('批准');
  });

  it('既有审批门工具标准一致：autopilot_configure 同为 always', () => {
    const tool = byName.get('autopilot_configure');
    if (tool) {
      expect(tool.approval).toBe('always');
    }
  });
});
