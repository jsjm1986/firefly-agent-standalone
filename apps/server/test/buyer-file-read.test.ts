import { it, expect, vi } from 'vitest';
import { ChatProviderError, type ChatRequest } from '@firefly/harness';
import { withBuyerFileRead } from '../src/tools/buyer-file-read.js';

const error = new ChatProviderError('provider', '额度不足', { upstreamStatus: 429, retryable: false });
const tools = [{ name: 'buyer_files', description: '读取', parameters: {} }];
const input = (content: string): ChatRequest => ({ messages: [{ role: 'user', content }], tools });
it('用尽额度时仅处理明确只读档案，原工具提供真实数据和表格，绝不再调用模型', async () => {
  const chat = vi.fn().mockRejectedValue(error);
  const provider = withBuyerFileRead({ chat });
  const req = input('查询长期商机档案，列出待复核买家');
  const r = await provider.chat(req);
  const call = r.toolCalls[0]!;
  expect(call).toMatchObject({ name: 'buyer_files', args: { dueOnly: true, limit: 5 } });
  const result = {
    ok: true,
    output: { view: 'buyer_files', due: 1, total: 1, items: [{ name: 'Acme', status: 'DUE', why: '历史记录', next: '查原件' }] },
  };
  const response = await provider.chat({
    tools,
    messages: [...req.messages, { role: 'assistant', ...r }, { role: 'tool', toolCallId: call.id, content: JSON.stringify(result) }],
  });
  expect(chat).toHaveBeenCalledTimes(1);
  expect(response.content).toContain('模型额度不足');
  expect(response.content).toContain('Acme');
  expect(response.toolCalls).toHaveLength(0);
  const id = '3'.repeat(64);
  expect(
    (await provider.chat(input('查看买家「Acme」的长期商机档案，国家 BR，档案编号 ' + id + '。只查档案，不发信。'))).toolCalls[0]?.args,
  ).toEqual({ id });
});
it('正常调用不改写，权限、限流、写操作或缺失工具不降级', async () => {
  const chat = vi.fn().mockRejectedValue(error);
  const provider = withBuyerFileRead({ chat });
  await expect(provider.chat(input('查看待复核的商机档案并推迟复核'))).rejects.toBe(error);
  const req = input('查看待复核的商机档案');
  await expect(provider.chat({ ...req, tools: [] })).rejects.toBe(error);
  for (const status of [401, 403, 429, 500]) {
    const upstream = new ChatProviderError('provider', 'error', { retryable: status >= 429, upstreamStatus: status });
    chat.mockRejectedValueOnce(upstream);
    await expect(provider.chat(req)).rejects.toBe(upstream);
  }
  const good = { content: 'ok', toolCalls: [] };
  chat.mockResolvedValueOnce(good);
  expect(await provider.chat(req)).toBe(good);
});

it('按名称查档案并沿用当前筛选翻页，不能切换企业或跳过审批', async () => {
  const provider = withBuyerFileRead({ chat: vi.fn().mockRejectedValue(error) });
  const req = input('查看买家「DMED」的长期商机档案，国家 BR');
  const r = await provider.chat(req),
    call = r.toolCalls[0]!;
  expect(call.args).toEqual({ query: 'DMED', country: 'BR', limit: 5 });
  expect((await provider.chat(input('查看DMED的商机档案'))).toolCalls[0]?.args).toEqual({ query: 'DMED', limit: 5 });
  const output = {
    view: 'buyer_files',
    due: 1,
    total: 6,
    nextOffset: 5,
    filters: { query: 'DMED', country: 'BR', companyId: 'foreign' },
    items: [],
  };
  const more = await provider.chat({
    tools,
    messages: [
      ...req.messages,
      { role: 'assistant', ...r },
      { role: 'tool', toolCallId: call.id, content: JSON.stringify({ ok: true, output }) },
      { role: 'assistant', content: '本页 5 条' },
      { role: 'user', content: '下一页' },
    ],
  });
  expect(more.toolCalls[0]?.args).toEqual({ query: 'DMED', country: 'BR', limit: 5, offset: 5 });
  await expect(provider.chat(input('下一页'))).rejects.toBe(error);
  await expect(provider.chat(input('查看买家「DMED」的长期商机档案并保存备注'))).rejects.toBe(error);
});
