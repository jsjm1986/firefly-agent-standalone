/**
 * 调查员 system prompt 纪律锁：输出语言条款（架构原则 8）与证据铁律必须常驻——
 * 模型阅读外文材料自然漂移为英文输出（生产实证 step1/3 英文叙述），纪律缺失即回归。
 */
import { describe, expect, it } from 'vitest';
import { buildInvestigationSystemPrompt } from '../src/workflows/investigation-launch';

describe('调查员 system prompt 纪律', () => {
  const prompt = buildInvestigationSystemPrompt({
    companyName: '测试企业',
    goal: '测试目标',
    investigationKey: 'key-1',
    statusLine: '范围：SA。',
  });

  it('输出语言纪律在案：中文叙述强制+引文例外唯一', () => {
    expect(prompt).toContain('输出语言纪律');
    expect(prompt).toContain('一律使用中文');
    expect(prompt).toContain('引文');
  });

  it('证据铁律与反模式段落常驻', () => {
    expect(prompt).toContain('证据铁律');
    expect(prompt).toContain('逐字摘抄');
    expect(prompt).toContain('诚实缺口优于填补幻觉');
  });
});
