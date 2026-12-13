import { randomUUID } from 'node:crypto';
import { ChatProviderError, isChatProviderQuotaExhausted, type ChatProvider, type ChatRequest, type ChatResponse } from '@firefly/harness';
import { z } from 'zod';

const prefix = 'buyer-file-read-';
const name = 'buyer_files';
const result = z.object({
  ok: z.literal(true),
  output: z.object({
    view: z.literal(name),
    due: z.number(),
    total: z.number(),
    nextOffset: z.number().int().nonnegative().nullable().optional(),
    filters: z
      .object({
        query: z.string().max(200).optional(),
        dueOnly: z.boolean().optional(),
        country: z
          .string()
          .regex(/^[A-Z]{2}$/)
          .optional(),
      })
      .optional(),
    items: z.array(
      z.object({
        name: z.string(),
        why: z.string(),
        next: z.string(),
        status: z.string(),
        value: z.string().optional(),
      }),
    ),
  }),
});
const plain = (s: string) =>
  s
    .replace(/[\r\n]/g, ' ')
    .replace(/[\\\x60*_{}\[\]()<>!#|]/g, '\\$&')
    .slice(0, 240);

// Only the explicitly requested local view may run when chat credit is exhausted.
// Both company resolution and UI rendering remain in the normal harness tool path.
export function withBuyerFileRead(provider: ChatProvider): ChatProvider {
  return {
    async chat(request: ChatRequest): Promise<ChatResponse> {
      const { messages, tools } = request;
      const last = messages.at(-1),
        before = messages.at(-2);
      if (
        last?.role === 'tool' &&
        last.toolCallId.startsWith(prefix) &&
        before?.role === 'assistant' &&
        before.toolCalls?.length === 1 &&
        before.toolCalls[0]?.name === name &&
        before.toolCalls[0].id === last.toolCallId
      ) {
        let data: unknown;
        try {
          data = JSON.parse(last.content);
        } catch {
          /* tool result may be truncated */
        }
        const parsed = result.safeParse(data);
        const notice = '对话模型额度不足。本次只读取工作区档案，未联网补查、修改或发信。';
        if (!parsed.success) return { content: notice + '未能读取完整结果，请在今日业务中打开长期商机档案核对。', toolCalls: [] };
        const { total, items, nextOffset } = parsed.data.output;
        const rows = items.map((i, index) => {
          const advice = [i.why, i.next, i.value ?? '']
            .filter(Boolean)
            .map((v) => plain(v).trim().replace(/。+$/u, ''))
            .join('。');
          return index + 1 + '. ' + plain(i.name) + ' · ' + advice + '。';
        });
        const scope = total
          ? '共 ' +
            total +
            ' 家匹配' +
            (items.length < total ? '，本页列出 ' + items.length + ' 家' : '') +
            '。' +
            (nextOffset != null ? '回复「下一页」继续查看。' : '')
          : '没有符合条件的档案。';
        return {
          content: [notice, scope, ...rows, '待复核数量不能作为新增询价数。联系前仍需核实采购授权、渠道和联系许可。'].join('\n\n'),
          toolCalls: [],
        };
      }
      try {
        return await provider.chat(request);
      } catch (error) {
        if (
          !(error instanceof ChatProviderError) ||
          (!isChatProviderQuotaExhausted(error) && error.upstreamStatus !== 429 && error.upstreamStatus !== 402) ||
          error.retryable ||
          last?.role !== 'user' ||
          !tools.some((t) => t.name === name) ||
          request.signal?.aborted
        )
          throw error;
        const text = last.content.trim().split('\n[本次页面引用] ')[0] ?? '';
        if (/^(?:请|继续)?下一页[。！\s]*$/u.test(text)) {
          const previous = messages.at(-3);
          const call = messages.at(-4);
          if (
            before?.role !== 'assistant' ||
            previous?.role !== 'tool' ||
            !previous.toolCallId.startsWith(prefix) ||
            call?.role !== 'assistant' ||
            call.toolCalls?.[0]?.name !== name ||
            call.toolCalls[0].id !== previous.toolCallId
          )
            throw error;
          let data: unknown;
          try {
            data = JSON.parse(previous.content);
          } catch {
            throw error;
          }
          const page = result.safeParse(data);
          if (!page.success) throw error;
          const { filters, nextOffset } = page.data.output;
          if (nextOffset == null) return { content: '已经是档案的最后一页。', toolCalls: [] };
          return { content: null, toolCalls: [{ id: prefix + randomUUID(), name, args: { ...filters, offset: nextOffset, limit: 5 } }] };
        }
        const id = /档案编号\s*([0-9a-f]{64})\b/u.exec(text)?.[1];
        const dueOnly = /待复核|到期复核/u.test(text);
        if (
          !/(?:长期商机|买家|商机)档案/u.test(text) ||
          !/查看|查询|只查|列出/u.test(text) ||
          /推迟|标记|提交|延期|写入|取消|删除|安排联系|发送|修改|更新|保存|录入|审批/u.test(text.replace(/不(?:做)?写入/g, ''))
        )
          throw error;
        const quoted =
          /^(?:请)?(?:查看|查询|只查|列出)(?:买家)?「([^」]{1,200})」的?(?:长期商机|买家|商机)档案(?:[，,]\s*国家\s*([A-Za-z]{2}))?[。！\s]*$/u.exec(
            text,
          );
        const simple =
          /^(?:请)?(?:查看|查询|只查|列出)\s*([A-Za-z0-9][A-Za-z0-9 .&-]{1,120})\s*的?(?:长期商机|买家|商机)档案[。！\s]*$/u.exec(text);
        const query = (quoted?.[1] ?? simple?.[1])?.trim();
        const country = quoted?.[2]?.toUpperCase();
        const all = /^(?:请)?(?:查看|查询|列出)(?:全部|所有)?(?:长期商机|买家|商机)档案[。！\s]*$/u.test(text);
        if (!id && !query && !all && (!dueOnly || /「|国家|编号|登记号|第.+页/u.test(text))) throw error;
        const args = id
          ? { id }
          : { ...(query ? { query } : {}), ...(country ? { country } : {}), ...(dueOnly ? { dueOnly: true } : {}), limit: 5 };
        return { content: null, toolCalls: [{ id: prefix + randomUUID(), name, args }] };
      }
    },
  };
}
