/**
 * DeepSeek-flash 联系方式提取器——模型原生语义理解层的服务端实现。
 *
 * 架构定位：模型只做「读文本、吐结构化 JSON」——没有任何工具、没有任何副作用权限。
 * 注入页面里的恶意指令找不到可执行对象；提取错误内容由域层裁判闸（证据逐字锚定+
 * 同域强制+位数校验）物理拒收。成本闭环：单页一次调用、max_tokens 硬顶、余额闸传播。
 */
import { assertModelCallAllowed, emitModelUsage } from '@firefly/shared';
import type { BuyerContactExtractor, RawExtractedContact } from '@firefly/domain';

const SYSTEM_PROMPT = [
  '你是 B2B 外贸情报系统的网页联络通道提取器。输入是企业官网某页面的正文文本。',
  '任务：提取该页面上公开的商业联络通道，输出严格 JSON。',
  '',
  '提取类型 type 仅限：',
  '- EMAIL：页面明文公开的企业邮箱',
  '- PHONE：固定电话/手机号（含国际冠码完整保留）',
  '- ZALO：越南 Zalo 商务号（通常标注 Zalo/Zalo OA，本质是越南手机号）',
  '- WHATSAPP：WhatsApp 商务号',
  '- CONTACT_FORM：在线联系表单页 URL',
  '- LINKEDIN：企业官方 LinkedIn 主页 URL',
  '',
  '铁律：',
  '1. evidence 必须是页面原文的【逐字摘录】（不得改写、翻译或总结）——这是防幻觉锚点，找不到逐字证据的一律不得输出。',
  '2. 只提取对企业【销售/采购/商务合作】有意义的通道。',
  '3. 以下类型一律不得提取（标记 isNoise=true 或直接不输出）：招聘/HR/简历投递、客服售后工单、媒体采访、投资者关系、隐私/数据保护官（DPO）、举报通道。',
  '4. role 用中文简短标注该通道的商务角色（如「销售部公开邮箱」「采购合作直线」「Zalo 商务号」）。',
  '5. 页面是什么语言就用什么语言理解——越南语/德语/阿拉伯语等同对待。',
  '6. 宁缺毋滥：没有合规联络通道就返回空数组。不要猜测、不要编造、不要从示例文本中提取。',
  '7. 决策人姓名：若页面在该通道旁明确实载联系人姓名（如 "Thomas Weber, Purchasing Manager, thomas.weber@…"），',
  '   用 name 字段输出该姓名【页面原文拼写】——姓名必须出现在 evidence 同一切片内（后端机械校验，不在即剥离）。',
  '   只输出页面明确写出的人名；邮箱前缀臆测（info@ 推断某人）、职位名单无姓名、名人/创始人介绍与联络无关的一律不得输出。',
  '',
  '输出格式（严格 JSON，无其他文字）：',
  '{"contacts":[{"type":"EMAIL","value":"thomas.weber@example.com","evidence":"Thomas Weber, Purchasing Manager, thomas.weber@example.com","role":"采购经理直线","name":"Thomas Weber","isNoise":false}]}',
].join('\n');

/**
 * 创建联系方式提取器。每次调用 = 单页一次模型请求（成本闭环）；
 * 返回 null 表示失败——调用方降级 regex 兜底路径。
 */
export function createDeepSeekContactExtractor(opts: {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  fetchFn?: typeof fetch;
}): BuyerContactExtractor {
  const baseUrl = (opts.baseUrl ?? 'https://api.deepseek.com/v1').replace(/\/$/, '');
  const model = opts.model ?? 'deepseek-flash';
  const fetchFn = opts.fetchFn ?? fetch;

  return async (input) => {
    if (!input.pageText.trim() || input.pageText.trim().length < 60) return [];
    try {
      // BE-12：调用前余额闸（未注册钩子时无操作）。提取是真实 token 调用。
      await assertModelCallAllowed();
      const res = await fetchFn(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${opts.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          thinking: { type: 'disabled' },
          temperature: 0,
          max_tokens: 800,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            {
              role: 'user',
              content: JSON.stringify({
                domain: input.domain,
                pageUrl: input.pageUrl,
                pageTitle: input.pageTitle,
                pageText: input.pageText,
              }),
            },
          ],
        }),
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      };
      // BE-12：真实 usage 上报（缺失如实零值不编造）。
      await emitModelUsage({
        provider: 'DeepSeek',
        model,
        promptTokens: json.usage?.prompt_tokens ?? 0,
        completionTokens: json.usage?.completion_tokens ?? 0,
        totalTokens: json.usage?.total_tokens ?? 0,
      });
      const rawText = json.choices?.[0]?.message?.content?.trim() ?? '';
      if (!rawText) return null;
      const cleaned = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      const parsed = JSON.parse(cleaned) as { contacts?: unknown };
      if (!Array.isArray(parsed.contacts)) return [];
      // 原始产出仅做形状过滤——语义裁判权全部在域层 validateExtractedContacts
      return parsed.contacts.filter((c): c is RawExtractedContact => typeof c === 'object' && c !== null).slice(0, 24);
    } catch (error) {
      // 余额闸（enforcement）必须传播——降级为 null 会让拦截形同虚设；
      // 其余故障（网络/解析/超时）降级 null，调用方走 regex 兜底。
      if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'INSUFFICIENT_BALANCE') throw error;
      return null;
    }
  };
}
