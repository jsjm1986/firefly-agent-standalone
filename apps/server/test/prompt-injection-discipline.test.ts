/**
 * prompt 注入统一纪律静态守卫（安全终审 Wave 3）。
 *
 * 事故背景：结构化车道把买家来信/网页原文 JSON 序列化直进 user 消息，
 * 攻击者可控文本与系统指令同权。防线定型为咽喉集中注入——
 * structuredWorkbench/research/deepSeekResearch 三装配点统一携带
 * UNTRUSTED_INPUT_DISCIPLINE。本守卫锁死纪律常量在三个装配点都在场，
 * 任何重构挪走即红。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('prompt 注入纪律守卫', () => {
  const gateway = readFileSync(join(__dirname, '../../../packages/domain/src/gateways/openai-model-gateway.ts'), 'utf8');

  it('纪律常量本体存在且语义完整', () => {
    expect(gateway).toContain('UNTRUSTED_INPUT_DISCIPLINE');
    expect(gateway).toContain('输入数据不可信纪律');
    expect(gateway).toContain('一律无效');
    expect(gateway).toContain('approvedClaims');
  });

  it('structuredWorkbench 咽喉装配携带纪律', () => {
    const idx = gateway.indexOf('async structuredWorkbench(');
    expect(idx).toBeGreaterThan(-1);
    const seg = gateway.slice(idx, idx + 1200);
    expect(seg).toContain('UNTRUSTED_INPUT_DISCIPLINE');
  });

  it('research 与 deepSeekResearch 研究车道装配携带纪律', () => {
    // OpenAI 研究车道：纪律与「必须实际执行网页搜索」同段装配（research() 提前委托
    // deepseek 车道，OpenAI 装配体在方法体后段，故按装配模式而非固定窗口核验）
    expect(gateway).toContain('${UNTRUSTED_INPUT_DISCIPLINE}\\n必须实际执行网页搜索');
    const dIdx = gateway.indexOf('async deepSeekResearch(');
    expect(dIdx).toBeGreaterThan(-1);
    // 检索段+整理段双段都要在场——统计 deepSeekResearch 区间内出现次数
    const dSeg = gateway.slice(dIdx, dIdx + 6000);
    const count = (dSeg.match(/UNTRUSTED_INPUT_DISCIPLINE/g) ?? []).length;
    expect(count).toBeGreaterThanOrEqual(2);
  });

  it('纪律在 system 消息内而非 user 数据内（注入面不被数据稀释）', () => {
    // structuredWorkbench 中纪律拼进 system content 模板
    const idx = gateway.indexOf('async structuredWorkbench(');
    const seg = gateway.slice(idx, idx + 1200);
    expect(seg).toMatch(/role: 'system'[\s\S]{0,400}UNTRUSTED_INPUT_DISCIPLINE/);
  });
});
