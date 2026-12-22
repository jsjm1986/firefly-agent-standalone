/**
 * DeepSeek 官方 Search API / Fetch API 及 deepseek-flash 轻量语义拆词封装：
 * - POST /v1/tools/search ：官方全网搜索（支持 site:、-site:、精确短语，返回 rerank_score、authority、snippet、summary）
 * - POST /v1/tools/fetch  ：官方网页抓取（返回干净 Markdown 正文，可作为本地抓取被 WAF/JS 拦截时的权威兜底）
 * - deepseek-flash 语义拆词：将任意行业/细分产品 + 目标国家实时拆解为精准的下游买方行业词、当地专业检索词与排噪词，
 *   彻底替代死板正则（解决「新能源汽车→光伏」「AOI软件→搜同行」「彩超→泛医疗」等跨行业精度问题）。
 */
import type { ProductOfferingMode } from '@firefly/shared';
import { assertModelCallAllowed, emitModelUsage } from '@firefly/shared';

export type DeepSeekSearchResultItem = {
  title: string;
  url: string;
  snippet: string;
  summary: string;
  content?: string;
  rerankScore: number;
  authority: number;
  siteName?: string;
  date?: string | null;
};

export type DeepSeekWebQueryPack = {
  /** 具体细分产品的英文与当地语种精准词（用于新闻与精准网页寻客，绝不退化成泛大类词） */
  specificProductTerms: string[];
  /** 真正的「下游采购方」行业/法人检索词（例如 AOI 软件对应 semiconductor/PCB/electronics 工厂，而非 software 同行） */
  downstreamBuyerEntityTerms: string[];
  /** 针对目标国域名与当地语言的 3–4 条高精准寻客查询（供 /v1/tools/search 直接执行） */
  webSearchQueries: string[];
  /** 精准细分产品 + 目标国采购/扩产动态新闻检索词 */
  newsQuery: string;
  /** 该细分品类的额外噪音排除词 */
  excludeTerms: string[];
};

export type DeepSeekWebTools = {
  searchWeb(opts: { query: string; count?: number; oriQuestion?: string; needContent?: boolean }): Promise<DeepSeekSearchResultItem[]>;
  fetchUrl(url: string): Promise<{ title: string; content: string } | null>;
  planQueryPack?(input: {
    productName: string;
    industryLabel: string;
    offeringMode: ProductOfferingMode;
    countryCode: string;
    countryNameEn: string;
    countryNameZh: string;
    languageName: string;
    localKeywords: string[];
    negativeKeywords: string[];
  }): Promise<DeepSeekWebQueryPack | null>;
};

const queryPackCache = new Map<string, { expiresAt: number; pack: DeepSeekWebQueryPack }>();

export function createDeepSeekWebTools(opts: {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  fetchFn?: typeof fetch;
}): DeepSeekWebTools {
  const baseUrl = (opts.baseUrl ?? 'https://api.deepseek.com/v1').replace(/\/$/, '');
  const model = opts.model ?? 'deepseek-flash';
  const fetchFn = opts.fetchFn ?? fetch;

  async function searchWeb(params: {
    query: string;
    count?: number;
    oriQuestion?: string;
    needContent?: boolean;
  }): Promise<DeepSeekSearchResultItem[]> {
    const cleanQuery = params.query.replace(/\s+/g, ' ').trim().slice(0, 128);
    if (!cleanQuery) return [];
    const body: Record<string, unknown> = {
      query: cleanQuery,
      count: Math.max(1, Math.min(20, params.count ?? 8)),
      need_content: Boolean(params.needContent),
    };
    if (params.oriQuestion?.trim()) {
      body['ori_question'] = params.oriQuestion.trim().slice(0, 128);
    }
    // BE-12 计量闭合：/tools/search 按次计费——闸在 try 外，余额不足必须击沉找客循环，
    // 绝不被下方 fail-soft 吞成「空结果」继续白烧（安全终审实证漏计量洞）。
    await assertModelCallAllowed();
    try {
      const res = await fetchFn(`${baseUrl}/tools/search`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${opts.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      // 语义分界：HTTP 错误（余额耗尽/鉴权失败/限流）是故障，必须抛出——
      // 绝不能伪装成「该市场无候选」的空结果，否则用户会对市场得出错误结论。
      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 200);
        throw new Error(`DeepSeek 联网搜索失败（HTTP ${res.status}）${detail ? `：${detail}` : ''}`);
      }
      const json = (await res.json()) as {
        results?: Array<{
          title?: string;
          url?: string;
          snippet?: string;
          summary?: string;
          content?: string;
          rerank_score?: number;
          authority?: number;
          site_name?: string;
          date?: string | null;
        }>;
      };
      // 官方法则如实映射：仅 HTTP 200 且 results 非空的请求计费——空结果/失败/超时官方不计费。
      if ((json.results ?? []).length > 0) {
        await emitModelUsage({
          provider: 'DeepSeek',
          model: 'deepseek-web-search',
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          callCount: 1,
        });
      }
      return (json.results ?? [])
        .filter((r) => typeof r.url === 'string' && /^https?:\/\//i.test(r.url))
        .map((r) => ({
          title: (r.title ?? '').trim(),
          url: r.url!.replace(/#.*$/, ''),
          snippet: (r.snippet ?? '').trim(),
          summary: (r.summary ?? '').trim(),
          ...(r.content ? { content: r.content } : {}),
          rerankScore: Number(r.rerank_score ?? 0),
          authority: Number(r.authority ?? 0),
          ...(r.site_name ? { siteName: r.site_name.trim() } : {}),
          date: r.date ?? null,
        }));
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('DeepSeek 联网搜索失败')) throw err;
      // 网络异常/超时同样是故障而非空结果——包装传播，由调用方切片级容错决定降级或硬失败
      throw new Error(`DeepSeek 联网搜索异常：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function fetchUrl(url: string): Promise<{ title: string; content: string } | null> {
    if (!/^https?:\/\//i.test(url)) return null;
    // BE-12 计量闭合：/tools/fetch 按次计费——闸在 try 外。
    await assertModelCallAllowed();
    try {
      const res = await fetchFn(`${baseUrl}/tools/fetch`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${opts.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ url: url.slice(0, 8192) }),
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as { title?: string; content?: string };
      const content = (json.content ?? '').trim();
      // 官方法则如实映射：仅返回网页正文才计费——无正文不计费。
      if (content) {
        await emitModelUsage({
          provider: 'DeepSeek',
          model: 'deepseek-web-fetch',
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          callCount: 1,
        });
      }
      if (!content) return null;
      return { title: (json.title ?? '').trim(), content };
    } catch {
      return null;
    }
  }

  async function planQueryPack(input: {
    productName: string;
    industryLabel: string;
    offeringMode: ProductOfferingMode;
    countryCode: string;
    countryNameEn: string;
    countryNameZh: string;
    languageName: string;
    localKeywords: string[];
    negativeKeywords: string[];
  }): Promise<DeepSeekWebQueryPack | null> {
    const cacheKey = `${input.countryCode}|${input.offeringMode}|${input.productName.toLowerCase()}|${input.industryLabel.toLowerCase()}`;
    const hit = queryPackCache.get(cacheKey);
    if (hit && hit.expiresAt > Date.now()) return hit.pack;

    const system = [
      '你是资深全球 B2B 外贸获客检索专家。根据卖方真实产品、业务形态与目标国家，输出用于精准寻找【买方企业】（绝非卖方同行或金融壳）的 JSON 检索词包。',
      '严格规则：',
      '1. downstreamBuyerEntityTerms（2-4 个英文词，每个 1-2 个词）：用于查 GLEIF/Wikidata 法人库，必须代表【谁会买这个产品】的下游行业，绝不能用太泛的词，也绝不能给软件/OEM找同行！',
      '   - 例：卖「工业视觉 AOI 检测软件」→ 买方是 semiconductor, electronics, PCB, automotive（绝不能写 software!）',
      '   - 例：卖「新能源汽车铝压铸电池托盘 OEM」→ 买方是 automotive, automaker, tier 1 auto parts（绝不能写 solar/renewable!）',
      '   - 例：卖「便携式医用彩超」→ 买方是 ultrasound, medical imaging, medizintechnik, clinic（避免泛词 healthcare）',
      '   - 例：卖「高压玻璃绝缘子」→ 买方是 transmission, utility, grid, substation, electric power',
      '   - 例：卖「有机冻干抹茶原料」→ 买方是 tea, matcha, beverage, confectionery（避免泛词 foods）',
      '2. specificProductTerms（2-4 个）：具体细分产品的英文及目标国当地专业名词。',
      '3. webSearchQueries（3 条，每条不超过 90 字符）：供搜索引擎直查目标国真实买方/分销商/整机厂/EPC 官网（可用当地语种 + 目标国名或 site: 顶级域），明确指向 distributor / Fachhändler / 卸売 / proveedor / EPC / installer / manufacturer，排除 B2B 平台和新闻站。',
      '4. newsQuery（1 条，不超过 80 字符）：用【具体细分产品英文词 + 目标国名】查近期真实采购、中标、扩产、建厂或分销签约新闻，绝不用大类泛词。',
      '5. excludeTerms（2-6 个）：该品类容易撞词的无关行业词（如电力排除 car rental, coffee, tent rental；医疗排除 cannabis, veterinary）。',
      '只返回合法 JSON 对象，字段：specificProductTerms, downstreamBuyerEntityTerms, webSearchQueries, newsQuery, excludeTerms。',
    ].join('\n');

    try {
      // BE-12：调用前余额闸（未注册钩子时无操作）。语义拆词是真实 token 调用。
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
          temperature: 0.1,
          max_tokens: 600,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: JSON.stringify(input) },
          ],
        }),
        signal: AbortSignal.timeout(9_000),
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
      const parsed = JSON.parse(cleaned) as Partial<DeepSeekWebQueryPack>;
      const toArr = (v: unknown, max: number) =>
        Array.isArray(v)
          ? v
              .filter((x): x is string => typeof x === 'string' && x.trim().length >= 2)
              .map((x) => x.trim())
              .slice(0, max)
          : [];
      const pack: DeepSeekWebQueryPack = {
        specificProductTerms: toArr(parsed.specificProductTerms, 4),
        downstreamBuyerEntityTerms: toArr(parsed.downstreamBuyerEntityTerms, 4),
        webSearchQueries: toArr(parsed.webSearchQueries, 4).map((q) => q.slice(0, 120)),
        newsQuery: typeof parsed.newsQuery === 'string' ? parsed.newsQuery.trim().slice(0, 100) : '',
        excludeTerms: toArr(parsed.excludeTerms, 8),
      };
      if (!pack.downstreamBuyerEntityTerms.length && !pack.webSearchQueries.length) return null;
      if (queryPackCache.size > 128) queryPackCache.clear();
      queryPackCache.set(cacheKey, { expiresAt: Date.now() + 30 * 60_000, pack });
      return pack;
    } catch (error) {
      // 余额闸（enforcement）必须传播——降级为 null 会让拦截形同虚设；
      // 其余故障（网络/解析/超时）保持原语义：拆词是优化项，失败降级简易查询。
      if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'INSUFFICIENT_BALANCE') throw error;
      return null;
    }
  }

  return { searchWeb, fetchUrl, planQueryPack };
}
