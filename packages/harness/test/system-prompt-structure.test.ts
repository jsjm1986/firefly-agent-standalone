/**
 * 回复结构定版（FE-01④）——system prompt 生成侧约束的钉子测试。
 * 结构约定是模型行为的唯一约束通道，措辞被破坏时此测试必须失败。
 */
import { describe, expect, it } from 'vitest';
import { buildSystemPrompt } from '../src/system-prompt.js';

describe('system prompt 回复结构定版（FE-01④）', () => {
  const prompt = buildSystemPrompt();

  it('含回复结构定版专段', () => {
    expect(prompt).toContain('# 回复结构定版');
  });

  it('三段结构：结论→依据→待拍板', () => {
    expect(prompt).toContain('**结论**');
    expect(prompt).toContain('**依据**');
    expect(prompt).toContain('**待拍板**');
    expect(prompt).toContain('优先级提炼');
  });

  it('依据编号化且可点开溯源：编号列点 + markdown 链接出处', () => {
    expect(prompt).toContain('[1][2][3]');
    expect(prompt).toContain('markdown 链接');
    expect(prompt).toContain('没有出处的断言不写入依据');
  });

  it('任务号引用约定：短号 + 右侧任务列表对照', () => {
    expect(prompt).toContain('任务短号');
    expect(prompt).toContain('runId 前 8 位');
    expect(prompt).toContain('后台运行任务');
  });

  it('简单问答豁免三段约束（不过度格式化）', () => {
    expect(prompt).toContain('简单问答');
  });
});
