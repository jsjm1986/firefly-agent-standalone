/** 修复 #3：护栏性失败重分类——业务门槛拦截不是系统故障。
 *  EXISTING_CONVERSATION 等 409 护栏被正确触发是系统在做对的事，
 *  以红色「失败」呈现会让用户误判系统可靠性。投影层标注 failureKind，
 *  前端据此中性呈现（已拦截而非失败）。 */
import { describe, expect, it } from 'vitest';
import { projectRunSummary } from '../src/routes/tasks.js';

const base = {
  runId: 'r1',
  workflow: 'outreach_generate',
  status: 'failed' as const,
  stepSeq: 1,
  wakeAt: null,
  createdAt: '2026-12-21T00:00:00Z',
  updatedAt: '2026-12-21T00:01:00Z',
};

describe('任务投影·护栏失败重分类（修复 #3）', () => {
  it('已有沟通记录护栏——标注 guardrail 非系统失败', () => {
    const t = projectRunSummary({
      ...base,
      error: '步骤「load-context」已连续失败 3 次，重试次数耗尽，最后错误：客户已有沟通记录，请在统一会话继续联系',
    });
    expect(t.failureKind).toBe('guardrail');
  });
  it('客户未就绪/被排除/渠道未确认/事实未批准——护栏族系全认', () => {
    for (const msg of [
      '该客户已被排除，不能生成触达草稿',
      '客户尚未通过工作库核验',
      '该渠道尚未确认或不支持当前触达执行',
      '至少需要一条已批准企业事实',
      '请先生成企业画像',
      '该客户已有最新往来，请在统一会话继续联系',
      '步骤「load-context」已连续失败 3 次，重试次数耗尽，最后错误：该客户已有活跃商机，请进入现有项目推进',
      '已有同渠道草稿。请先查看原稿，确认需要改写后再生成新版本。',
      '拟稿期间收到新消息，请根据最新往来重新拟稿',
    ]) {
      expect(projectRunSummary({ ...base, error: msg }).failureKind).toBe('guardrail');
    }
  });
  it('技术性失败不误判——TypeError/超时/重试耗尽仍是 system', () => {
    for (const err of [
      '工作流「daily_buyers」执行失败：Cannot read properties of undefined',
      '步骤「call-model」已连续失败 3 次，重试次数耗尽，最后错误：DeepSeek 未返回可核验的网页来源',
      'fetch failed: ETIMEDOUT',
    ]) {
      expect(projectRunSummary({ ...base, error: err }).failureKind).toBe('system');
    }
  });
  it('非失败运行 failureKind 为空', () => {
    expect(projectRunSummary({ ...base, status: 'completed' as const, error: null }).failureKind).toBeNull();
  });
});
