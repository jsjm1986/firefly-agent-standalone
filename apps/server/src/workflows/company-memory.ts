/**
 * 企业长期经营记忆引擎（对齐 OpenClaw MEMORY.md / Hermes Agent / ZeroClaw 原则）：
 * - 受控 4 分类结构化记忆块（选国客群偏好 / 报价账期红线 / 邮件沟通风格 / 已验证经验），单企业最多 60 条；
 * - 注入 System Prompt 控长（<= 3600 字，适配 1M 上下文模型），同时供主对话、页面协助与自动托管拟稿共享；
 * - 支持压缩前静默落盘（Pre-Compaction Memory Flush）与夜间/空闲整理（Dreaming）；
 * - 防递归雪球机制：严禁把跨线程召回片段或后台汇报原文反向写入长期记忆。
 */
import { randomUUID } from 'node:crypto';
import type { Principal } from '@firefly/shared';
import type { ChatProvider, HarnessStore, ThreadEvent } from '@firefly/harness';
import type { Repository } from '../db/types.js';

export const COMPANY_MEMORY_KIND = 'COMPANY_MEMORY';
export const COMPANY_MEMORY_KEY = 'core';

export const COMPANY_MEMORY_CATEGORIES = ['market_preference', 'pricing_terms', 'outreach_style', 'learned_rule'] as const;

export type CompanyMemoryCategory = (typeof COMPANY_MEMORY_CATEGORIES)[number];
export type CompanyMemorySource = 'user' | 'flush' | 'dream';

export const COMPANY_MEMORY_CATEGORY_LABELS: Record<CompanyMemoryCategory, string> = {
  market_preference: '选国与客群偏好',
  pricing_terms: '报价与账期红线',
  outreach_style: '邮件与沟通风格',
  learned_rule: '已验证经验与规则',
};

export type CompanyMemoryItem = {
  id: string;
  category: CompanyMemoryCategory;
  content: string;
  source: CompanyMemorySource;
  updatedAt: string;
};

export type CompanyMemorySnapshot = {
  items: CompanyMemoryItem[];
  lastDreamAt: string | null;
  updatedAt: string | null;
};

const MAX_MEMORY_ITEMS = 60;
const MAX_ITEM_CHARS = 300;
const MAX_PROMPT_CHARS = 3600;

const RECURSION_MARKERS = ['[跨线程召回]', '[后台主动汇报]', '[本次页面引用]', '本对话已整理的前情记忆', '企业长期经营记忆'];

function isSafeMemoryText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 4) return false;
  return !RECURSION_MARKERS.some((marker) => trimmed.includes(marker));
}

function normalizeMemoryText(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/[。！!；;，,、\s]/g, '')
    .toLowerCase();
}

function sanitizeContent(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_ITEM_CHARS);
}

function normalizeCategory(raw: unknown): CompanyMemoryCategory {
  if (typeof raw === 'string' && (COMPANY_MEMORY_CATEGORIES as readonly string[]).includes(raw)) {
    return raw as CompanyMemoryCategory;
  }
  return 'learned_rule';
}

function inferMemoryCategory(text: string): CompanyMemoryCategory {
  const s = text.toLowerCase();
  if (/报价|底价|价格|毛利|fob|cif|exw|账期|oa|定金|预付|尾款|t\/t|信用证|l\/c|moq|起订量|交期|包装|装运港/.test(s)) {
    return 'pricing_terms';
  }
  if (/邮件|开发信|语气|称呼|英文|中文|回复风格|简短|正式|别催|礼貌|模板/.test(s)) {
    return 'outreach_style';
  }
  if (/市场|国家|出口国|客户|买家|epc|分销商|电网|东南亚|马来|印尼|巴西|越南|中东|欧洲|美国|只看|只做|不做|优先/.test(s)) {
    return 'market_preference';
  }
  return 'learned_rule';
}

function parseSnapshot(data: Record<string, unknown> | undefined, updatedAt: string | null): CompanyMemorySnapshot {
  const rawItems = Array.isArray(data?.['items']) ? data?.['items'] : [];
  const items: CompanyMemoryItem[] = [];
  for (const row of rawItems) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const content = typeof r['content'] === 'string' ? sanitizeContent(r['content']) : '';
    if (!isSafeMemoryText(content)) continue;
    const source: CompanyMemorySource = r['source'] === 'flush' || r['source'] === 'dream' ? r['source'] : 'user';
    items.push({
      id: typeof r['id'] === 'string' && r['id'] ? r['id'] : randomUUID(),
      category: normalizeCategory(r['category']),
      content,
      source,
      updatedAt: typeof r['updatedAt'] === 'string' && r['updatedAt'] ? r['updatedAt'] : (updatedAt ?? new Date().toISOString()),
    });
  }
  const lastDreamAt = typeof data?.['lastDreamAt'] === 'string' && data['lastDreamAt'] ? data['lastDreamAt'] : null;
  return { items: items.slice(0, MAX_MEMORY_ITEMS), lastDreamAt, updatedAt };
}

export async function getCompanyMemory(repo: Repository, principal: Principal, companyId: string): Promise<CompanyMemorySnapshot> {
  const records = await repo.listWorkspaceRecords(principal, companyId, COMPANY_MEMORY_KIND);
  const core = records.find((r) => r.recordKey === COMPANY_MEMORY_KEY);
  return parseSnapshot(core?.data, core?.updatedAt ?? null);
}

function bigramSet(norm: string): Set<string> {
  const set = new Set<string>();
  for (let i = 0; i < norm.length - 1; i += 1) {
    set.add(norm.slice(i, i + 2));
  }
  return set;
}

function isNearDuplicate(aNorm: string, bNorm: string): boolean {
  if (aNorm === bNorm) return true;
  if ((aNorm.length >= 10 && bNorm.includes(aNorm)) || (bNorm.length >= 10 && aNorm.includes(bNorm))) return true;
  if (aNorm.length < 6 || bNorm.length < 6) return false;
  const sa = bigramSet(aNorm);
  const sb = bigramSet(bNorm);
  let inter = 0;
  for (const bg of sa) {
    if (sb.has(bg)) inter += 1;
  }
  const union = sa.size + sb.size - inter;
  return union > 0 && inter / union >= 0.62;
}

function mergeMemoryItems(
  existing: CompanyMemoryItem[],
  incoming: Array<{ category?: CompanyMemoryCategory; content: string; source: CompanyMemorySource }>,
  nowIso: string,
): { items: CompanyMemoryItem[]; added: number; pruned: number } {
  const next: CompanyMemoryItem[] = [...existing];
  let added = 0;
  let pruned = 0;

  for (const raw of incoming) {
    const content = sanitizeContent(raw.content);
    if (!isSafeMemoryText(content)) continue;
    const norm = normalizeMemoryText(content);
    if (norm.length < 4) continue;
    const category = raw.category ?? inferMemoryCategory(content);

    const dupIndex = next.findIndex((item) => isNearDuplicate(normalizeMemoryText(item.content), norm));

    if (dupIndex >= 0) {
      const prior = next[dupIndex]!;
      // 用户显式记住的条目严禁被 flush/dream 自动覆盖（无论新提取是否更长）；仅允许用户亲自更新。
      const keepPrior = prior.source === 'user' && raw.source !== 'user';
      if (!keepPrior) {
        next[dupIndex] = {
          ...prior,
          category,
          content,
          source: prior.source === 'user' || raw.source === 'user' ? 'user' : raw.source,
          updatedAt: nowIso,
        };
      }
      continue;
    }

    next.unshift({
      id: randomUUID(),
      category,
      content,
      source: raw.source,
      updatedAt: nowIso,
    });
    added += 1;
  }

  // 超出容量上限时优先淘汰较旧的非用户手动条目
  if (next.length > MAX_MEMORY_ITEMS) {
    next.sort((a, b) => {
      const aPri = a.source === 'user' ? 0 : 1;
      const bPri = b.source === 'user' ? 0 : 1;
      if (aPri !== bPri) return aPri - bPri;
      return a.updatedAt < b.updatedAt ? 1 : -1;
    });
    pruned = next.length - MAX_MEMORY_ITEMS;
    next.length = MAX_MEMORY_ITEMS;
  }

  return { items: next, added, pruned };
}

export async function saveCompanyMemoryItem(
  repo: Repository,
  principal: Principal,
  companyId: string,
  input: { category?: CompanyMemoryCategory; content: string; source?: CompanyMemorySource },
): Promise<{ item: CompanyMemoryItem | null; snapshot: CompanyMemorySnapshot }> {
  const current = await getCompanyMemory(repo, principal, companyId);
  const nowIso = new Date().toISOString();
  const content = sanitizeContent(input.content);
  if (!isSafeMemoryText(content)) {
    return { item: null, snapshot: current };
  }
  const source: CompanyMemorySource = input.source ?? 'user';
  const category = input.category ?? inferMemoryCategory(content);
  const merged = mergeMemoryItems(current.items, [{ category, content, source }], nowIso);
  const saved = await repo.updateWorkspaceRecord(principal, companyId, COMPANY_MEMORY_KIND, COMPANY_MEMORY_KEY, {
    items: merged.items,
    lastDreamAt: current.lastDreamAt,
  });
  await repo.appendAudit(principal, {
    action: 'COMPANY_MEMORY_SAVED',
    entityType: 'company',
    entityId: companyId,
    after: { category, source, content: content.slice(0, 80), total: merged.items.length },
  });
  const norm = normalizeMemoryText(content);
  const matched = merged.items.find((item) => normalizeMemoryText(item.content) === norm) ?? merged.items[0] ?? null;
  return {
    item: matched,
    snapshot: { items: merged.items, lastDreamAt: current.lastDreamAt, updatedAt: saved.updatedAt },
  };
}

export async function updateCompanyMemoryItem(
  repo: Repository,
  principal: Principal,
  companyId: string,
  itemId: string,
  patch: { category?: CompanyMemoryCategory; content?: string },
): Promise<{ item: CompanyMemoryItem | null; snapshot: CompanyMemorySnapshot }> {
  const current = await getCompanyMemory(repo, principal, companyId);
  const index = current.items.findIndex((item) => item.id === itemId);
  if (index < 0) return { item: null, snapshot: current };
  const prior = current.items[index]!;
  const content = patch.content !== undefined ? sanitizeContent(patch.content) : prior.content;
  if (!isSafeMemoryText(content)) {
    return { item: null, snapshot: current };
  }
  const updated: CompanyMemoryItem = {
    ...prior,
    category: patch.category ?? prior.category,
    content,
    source: 'user',
    updatedAt: new Date().toISOString(),
  };
  const next = [...current.items];
  next[index] = updated;
  const saved = await repo.updateWorkspaceRecord(principal, companyId, COMPANY_MEMORY_KIND, COMPANY_MEMORY_KEY, {
    items: next,
    lastDreamAt: current.lastDreamAt,
  });
  await repo.appendAudit(principal, {
    action: 'COMPANY_MEMORY_UPDATED',
    entityType: 'company',
    entityId: companyId,
    after: { itemId, category: updated.category, content: updated.content.slice(0, 80) },
  });
  return {
    item: updated,
    snapshot: { items: next, lastDreamAt: current.lastDreamAt, updatedAt: saved.updatedAt },
  };
}

export async function deleteCompanyMemoryItem(
  repo: Repository,
  principal: Principal,
  companyId: string,
  itemId: string,
): Promise<{ deleted: boolean; snapshot: CompanyMemorySnapshot }> {
  const current = await getCompanyMemory(repo, principal, companyId);
  const next = current.items.filter((item) => item.id !== itemId);
  if (next.length === current.items.length) {
    return { deleted: false, snapshot: current };
  }
  const saved = await repo.updateWorkspaceRecord(principal, companyId, COMPANY_MEMORY_KIND, COMPANY_MEMORY_KEY, {
    items: next,
    lastDreamAt: current.lastDreamAt,
  });
  await repo.appendAudit(principal, {
    action: 'COMPANY_MEMORY_DELETED',
    entityType: 'company',
    entityId: companyId,
    after: { itemId, remaining: next.length },
  });
  return {
    deleted: true,
    snapshot: { items: next, lastDreamAt: current.lastDreamAt, updatedAt: saved.updatedAt },
  };
}

export function getCompanyMemoryPromptInfo(snapshot: CompanyMemorySnapshot): {
  text: string;
  charCount: number;
  maxChars: number;
  includedIds: string[];
  truncatedCount: number;
} {
  if (!snapshot.items.length) {
    return { text: '', charCount: 0, maxChars: MAX_PROMPT_CHARS, includedIds: [], truncatedCount: 0 };
  }
  const lines: string[] = [];
  const includedIds: string[] = [];
  let charCount = 0;

  for (const cat of COMPANY_MEMORY_CATEGORIES) {
    const group = snapshot.items.filter((item) => item.category === cat);
    if (!group.length) continue;
    const header = `【${COMPANY_MEMORY_CATEGORY_LABELS[cat]}】`;
    if (charCount + header.length + 2 > MAX_PROMPT_CHARS) break;
    lines.push(header);
    charCount += header.length + 1;

    for (const item of group) {
      const line = `- ${item.content}`;
      if (charCount + line.length + 1 > MAX_PROMPT_CHARS) break;
      lines.push(line);
      includedIds.push(item.id);
      charCount += line.length + 1;
    }
  }
  const text = lines.join('\n');
  return {
    text,
    charCount: text.length,
    maxChars: MAX_PROMPT_CHARS,
    includedIds,
    truncatedCount: Math.max(0, snapshot.items.length - includedIds.length),
  };
}

/** 渲染为注入 System Prompt / 托管拟稿的紧凑中文记忆块（<= 3600 字）。 */
export function formatCompanyMemoryForPrompt(snapshot: CompanyMemorySnapshot): string {
  return getCompanyMemoryPromptInfo(snapshot).text;
}

/** 确定性偏好提取器：捕获用户明确表达的长期约束、偏好与红线（不依赖 LLM 也能可靠工作）。 */
export function extractDeterministicMemoryCandidates(userTexts: string[]): Array<{ category: CompanyMemoryCategory; content: string }> {
  const out: Array<{ category: CompanyMemoryCategory; content: string }> = [];
  const explicitSignal =
    /(?:记住|记一下|以后|后续|一律|统一|默认|优先|主攻|只看|只做|不要|不做|暂不做|不接受|红线|要求|风格|语气|报\s*(?:FOB|CIF|EXW|DDP))/i;

  for (const raw of userTexts) {
    if (!isSafeMemoryText(raw)) continue;
    const sentences = raw
      .split(/[。\n；;]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 6 && s.length <= 160);
    for (const sentence of sentences) {
      if (!explicitSignal.test(sentence)) continue;
      // 跳过纯问句或一次性操作指令（避免把「请重新开展市场研究」这类单次指令当成长期偏好）
      if (
        /[？?]$/.test(sentence) ||
        /^(?:请|麻烦)?(?:帮我|给我)?(?:重新|针对|生成|开展|分析|执行|查询|查看|打开|看看|列出|统计|核对|确认|发送|准备|启动|录入)/.test(
          sentence,
        )
      ) {
        continue;
      }
      const cleaned = sentence.replace(/^(?:请|麻烦|你)?(?:帮我)?(?:记住|记一下)[：:，,\s]*/u, '').trim();
      if (!isSafeMemoryText(cleaned) || cleaned.length < 6) continue;
      out.push({ category: inferMemoryCategory(cleaned), content: cleaned });
    }
  }
  return out;
}

async function extractMemoryWithProvider(
  provider: ChatProvider | undefined,
  userTexts: string[],
  existingItems: CompanyMemoryItem[],
): Promise<Array<{ category: CompanyMemoryCategory; content: string }>> {
  const deterministic = extractDeterministicMemoryCandidates(userTexts);
  if (!provider || userTexts.length === 0) return deterministic;
  try {
    const joined = userTexts
      .filter(isSafeMemoryText)
      .slice(-40)
      .map((t, idx) => `${idx + 1}. ${t.slice(0, 600)}`)
      .join('\n');
    if (!joined) return [];
    const existingList = existingItems.length
      ? existingItems.map((i) => `- [${i.category}] ${i.content}`).join('\n')
      : '（当前尚无已保存记忆）';
    const res = await provider.chat({
      messages: [
        {
          role: 'system',
          content:
            '你是 B2B 外贸企业长期偏好提炼器。请从用户发言中仅提取「跨对话长期有效」的新增经营规则、选国客群偏好、报价账期红线或邮件风格。\n' +
            '严格纪律：\n' +
            '1. 与【已有记忆】语义重复或已被覆盖的规则绝不重复输出；\n' +
            '2. 一次性任务请求（如“帮我分析某国市场”“重新跑一次研究”“查看报告”）绝不写入记忆；\n' +
            '3. 严格输出 JSON 数组（不要 Markdown 代码块，无新增项输出 []），每项格式：{"category":"market_preference|pricing_terms|outreach_style|learned_rule","content":"不超过60字的精炼中文规则"}，最多 5 条。',
        },
        {
          role: 'user',
          content: `【已有记忆】\n${existingList}\n\n【近期用户发言】\n${joined}`,
        },
      ],
      tools: [],
    });
    const text = (res.content ?? '').trim();
    const start = text.indexOf('[');
    const end = text.lastIndexOf(']');
    if (start === -1 || end <= start) return deterministic;
    const parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
    if (!Array.isArray(parsed)) return deterministic;
    const llmItems: Array<{ category: CompanyMemoryCategory; content: string }> = [];
    for (const row of parsed) {
      if (!row || typeof row !== 'object') continue;
      const r = row as Record<string, unknown>;
      const content = typeof r['content'] === 'string' ? sanitizeContent(r['content']) : '';
      if (!isSafeMemoryText(content)) continue;
      llmItems.push({ category: normalizeCategory(r['category']), content });
    }
    // 模型返回合法 JSON 数组时严格以模型语义提炼为准（避免正则把单次指令混入记忆）
    return llmItems;
  } catch {
    return deterministic;
  }
}

/**
 * 压缩前静默落盘（OpenClaw Pre-Compaction Memory Flush）：
 * 在 context_checkpoint 压缩旧回合前，自动将未落库的硬偏好与红线沉淀至 COMPANY_MEMORY。
 */
export async function flushMemoryFromEvents(
  repo: Repository,
  principal: Principal,
  companyId: string,
  eventsToCompact: ThreadEvent[],
  compactionProvider?: ChatProvider,
): Promise<{ added: number }> {
  const userTexts = eventsToCompact
    .filter((e) => e.type === 'user_message' || e.type === 'steer')
    .map((e) => (typeof e.payload['content'] === 'string' ? e.payload['content'].trim() : ''))
    .filter(isSafeMemoryText);
  if (userTexts.length === 0) return { added: 0 };

  const current = await getCompanyMemory(repo, principal, companyId);
  const candidates = await extractMemoryWithProvider(compactionProvider, userTexts, current.items);
  if (candidates.length === 0) return { added: 0 };

  const nowIso = new Date().toISOString();
  const merged = mergeMemoryItems(
    current.items,
    candidates.map((c) => ({ ...c, source: 'flush' as const })),
    nowIso,
  );
  if (merged.added === 0 && merged.pruned === 0) return { added: 0 };

  await repo.updateWorkspaceRecord(principal, companyId, COMPANY_MEMORY_KIND, COMPANY_MEMORY_KEY, {
    items: merged.items,
    lastDreamAt: current.lastDreamAt,
  });
  await repo.appendAudit(principal, {
    action: 'COMPANY_MEMORY_FLUSHED',
    entityType: 'company',
    entityId: companyId,
    after: { added: merged.added, total: merged.items.length },
  });
  return { added: merged.added };
}

/**
 * 夜间/空闲记忆整理（OpenClaw Dreaming / Sleep-Time Consolidation）：
 * 扫描近 48 小时内本企业全部活跃会话（主对话 + 各页面协助 + 历史专题），
 * 提炼高信号偏好、合并去重并记录 lastDreamAt，不阻塞实时对话链路。
 */
export async function consolidateCompanyMemoryDream(
  repo: Repository,
  principal: Principal,
  companyId: string,
  harnessStore: HarnessStore,
  compactionProvider?: ChatProvider,
): Promise<{ added: number; pruned: number; total: number; lastDreamAt: string }> {
  const cutoffMs = Date.now() - 48 * 3600_000;
  const threads = await harnessStore.listThreads({ tenantId: principal.tenantId });
  const scoped = threads.filter((t) => t.companyId === companyId && t.status === 'active' && Date.parse(t.updatedAt) >= cutoffMs);

  const recentUserTexts: string[] = [];
  for (const thread of scoped.slice(0, 12)) {
    const events = await harnessStore.listEvents(thread.id);
    for (const ev of events) {
      if ((ev.type === 'user_message' || ev.type === 'steer') && Date.parse(ev.createdAt) >= cutoffMs) {
        const text = typeof ev.payload['content'] === 'string' ? ev.payload['content'].trim() : '';
        if (isSafeMemoryText(text)) recentUserTexts.push(text);
      }
    }
  }

  const current = await getCompanyMemory(repo, principal, companyId);
  const candidates = await extractMemoryWithProvider(compactionProvider, recentUserTexts, current.items);
  const nowIso = new Date().toISOString();
  const merged = mergeMemoryItems(
    current.items,
    candidates.map((c) => ({ ...c, source: 'dream' as const })),
    nowIso,
  );

  await repo.updateWorkspaceRecord(principal, companyId, COMPANY_MEMORY_KIND, COMPANY_MEMORY_KEY, {
    items: merged.items,
    lastDreamAt: nowIso,
  });
  await repo.appendAudit(principal, {
    action: 'COMPANY_MEMORY_DREAMED',
    entityType: 'company',
    entityId: companyId,
    after: { scannedThreads: scoped.length, added: merged.added, pruned: merged.pruned, total: merged.items.length },
  });
  return { added: merged.added, pruned: merged.pruned, total: merged.items.length, lastDreamAt: nowIso };
}

/**
 * 范围约束强制执行（BE-00 事故闭环）：从企业记忆中探测用户对「自动入池」的明示约束。
 *
 * 12-18 事故链的最后一环：用户在对话中明确说了「不要入池」，记忆抽取器如实捕获并注入了
 * prompt——但托管巡检的自动入池机器对 prompt 完全耳聋，16 家照入。本函数把同一记忆源
 * 变成执行层的确定性约束：命中禁止即强制关闭当轮自动入池，并在巡检汇总中引用原文如实告知。
 *
 * 时间新近优先：用户后来改口（「可以自动入池了」）时，较新的许可覆盖较旧的禁止。
 * 只匹配明示禁令级措辞——语义模糊的留给大脑 prompt 软影响，执行层宁漏勿冤。
 */
const IMPORT_PROHIBITION_RE = /(?:不要|别|禁止|不准|停止|暂停|严禁|先别|不能再).{0,12}(?:自动)?入池|不(?:要|得|可|准|允许)?(?:自动)?入池/;
const IMPORT_PERMISSION_RE = /(?:可以|允许|恢复|重新开启|开放|启用).{0,12}(?:自动)?入池/;

export function detectAutoImportConstraint(items: CompanyMemoryItem[]): { prohibited: boolean; rule: string } | null {
  const sorted = [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  for (const item of sorted) {
    const text = item.content;
    if (!text.includes('入池')) continue;
    if (IMPORT_PERMISSION_RE.test(text)) return { prohibited: false, rule: text };
    if (IMPORT_PROHIBITION_RE.test(text)) return { prohibited: true, rule: text };
  }
  return null;
}
