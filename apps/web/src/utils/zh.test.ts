import { describe, expect, it } from 'vitest';
import { resolveStepZh } from './zh';

describe('resolveStepZh 步骤中文解析', () => {
  it('精确匹配命中', () => {
    expect(resolveStepZh('call-model')).toBe('AI 正在思考撰写');
  });
  it('动态后缀逐级削尾匹配', () => {
    expect(resolveStepZh('inspect-buyer-007')).toBe('查验买家背景');
    expect(resolveStepZh('generate-draft-abc123')).toBe('生成邮件草稿');
  });
  it('未知名称原样透出——不伪造中文', () => {
    expect(resolveStepZh('never-heard-of-this')).toBe('never-heard-of-this');
  });
});
