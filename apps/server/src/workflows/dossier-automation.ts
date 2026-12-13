/**
 * 全链路事件驱动自动编译流水线 + 批示驳回反哺学习飞轮（dossier-automation）：
 * 1. 画像核准就绪 -> 自动异步深度编译尚未编译的 PRODUCT_AI_SPEC；
 * 2. 选定目标国 -> 自动异步深度编译对应国家的 MARKET_AI_PLAYBOOK；
 * 3. 买家入池/冷询盘自动建档 -> 自动异步深度编译对应单客 BUYER_AI_BRIEF；
 * 4. 老板在批示包驳回草稿并填写理由 -> 自动沉淀到单客红线（BUYER_AI_BRIEF）与通用经营记忆（COMPANY_MEMORY），下轮重拟立生效。
 *
 * 所有后台编译均做并发去重、仅在存在真实大模型时运行，且永不阻塞或拖慢主业务响应。
 */
import type { AutopilotApprovalItem, Principal } from '@firefly/shared';
import { FakeChatProvider, type ChatProvider } from '@firefly/harness';
import type { Repository } from '../db/types.js';
import { compileProductAiSpec, listProductAiSpecs } from './product-ai-spec.js';
import { compileMarketAiPlaybook, listMarketAiPlaybooks, marketPlaybookKey } from './market-ai-playbook.js';
import { compileBuyerAiBrief, getBuyerAiBrief, updateBuyerAiBrief } from './buyer-ai-brief.js';
import { saveCompanyMemoryItem } from './company-memory.js';

export type DossierAutoDeps = {
  repository: Repository;
  chatProvider?: ChatProvider;
};

const inflightKeys = new Set<string>();

function runOnceInBackground(key: string, task: () => Promise<void>): void {
  if (inflightKeys.has(key)) return;
  inflightKeys.add(key);
  void task()
    .catch(() => undefined)
    .finally(() => {
      inflightKeys.delete(key);
    });
}

function hasRealLlm(chatProvider?: ChatProvider): chatProvider is ChatProvider {
  return Boolean(chatProvider && !(chatProvider instanceof FakeChatProvider));
}

/** 画像核准就绪后，自动为尚未深度编译的产品补跑 AI 产品作业说明书。 */
export function scheduleProductSpecsAutoCompile(deps: DossierAutoDeps, principal: Principal, companyId: string): void {
  if (!hasRealLlm(deps.chatProvider)) return;
  runOnceInBackground(`auto-specs:${companyId}`, async () => {
    const { specs } = await listProductAiSpecs(deps.repository, principal, companyId);
    const pending = specs.filter((s) => s.compiledFrom.mode !== 'llm').slice(0, 4);
    for (const item of pending) {
      await compileProductAiSpec(deps, principal, companyId, item.productName).catch(() => undefined);
    }
  });
}

/** 选定目标国家或生成新市场报告后，自动为尚未深度编译的目标国补跑分国 AI 作业打法。 */
export function scheduleMarketPlaybooksAutoCompile(
  deps: DossierAutoDeps,
  principal: Principal,
  companyId: string,
  productName: string,
  countryCodes: string[],
): void {
  if (!hasRealLlm(deps.chatProvider) || !countryCodes.length) return;
  const prod = productName.trim() || '主营产品';
  const codes = [...new Set(countryCodes.map((c) => c.trim().toUpperCase()).filter(Boolean))].slice(0, 4);
  runOnceInBackground(`auto-pb:${companyId}:${prod}:${codes.join(',')}`, async () => {
    const { playbooks } = await listMarketAiPlaybooks(deps.repository, principal, companyId);
    const byKey = new Map(playbooks.map((p) => [p.playbookKey, p]));
    for (const cc of codes) {
      const existing = byKey.get(marketPlaybookKey(prod, cc));
      if (existing?.mode === 'llm') continue;
      await compileMarketAiPlaybook(deps, principal, companyId, prod, cc).catch(() => undefined);
    }
  });
}

/** 候选买家入池或冷询盘建档后，自动为新客户编译单客 AI 作业档案（保护人工锁改）。 */
export function scheduleBuyerBriefsAutoCompile(
  deps: DossierAutoDeps,
  principal: Principal,
  companyId: string,
  customerIds: string[],
): void {
  if (!hasRealLlm(deps.chatProvider) || !customerIds.length) return;
  const uniqueIds = [...new Set(customerIds.filter(Boolean))].slice(0, 4);
  runOnceInBackground(`auto-buyer:${companyId}:${uniqueIds.join(',')}`, async () => {
    for (const cid of uniqueIds) {
      const current = await getBuyerAiBrief(deps.repository, principal, companyId, cid).catch(() => null);
      if (!current || current.mode === 'llm') continue;
      await compileBuyerAiBrief(deps, principal, companyId, cid).catch(() => undefined);
    }
  });
}

const COMPANY_WIDE_RULE_RE = /统一|一律|所有|以后|不要提|严禁|禁止|底价|毛利|账期|OA|FOB|CIF|EXW|语气|风格|认证|证书|建厂|仓库|交期|MOQ/i;

/** 批示包驳回草稿时，将老板填写的驳回理由自动沉淀为单客红线（及通用长期记忆），下轮拟稿立生效。 */
export async function learnFromApprovalRejection(
  repo: Repository,
  principal: Principal,
  companyId: string,
  item: AutopilotApprovalItem,
  reason?: string,
): Promise<{ learnedBuyerRedline: boolean; learnedCompanyMemory: boolean }> {
  const clean = (reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
  if (clean.length < 4) return { learnedBuyerRedline: false, learnedCompanyMemory: false };

  let learnedBuyerRedline = false;
  let learnedCompanyMemory = false;

  // 1) 写入该客户的单客 AI 档案红线（自动加锁防覆盖）
  try {
    const brief = await getBuyerAiBrief(repo, principal, companyId, item.customerId);
    const entry = `[批示驳回沉淀] ${clean}`;
    if (!brief.riskRedlines.some((r) => r.includes(clean))) {
      await updateBuyerAiBrief(repo, principal, companyId, item.customerId, {
        riskRedlines: [...brief.riskRedlines, entry].slice(-14),
      });
      learnedBuyerRedline = true;
    }
  } catch {
    // 客户不存在时静默忽略
  }

  // 2) 若驳回理由体现企业级通用口径/风格/报价红线，同步沉淀进 COMPANY_MEMORY（人工锁定）
  if (COMPANY_WIDE_RULE_RE.test(clean)) {
    const saved = await saveCompanyMemoryItem(repo, principal, companyId, {
      content: clean,
      source: 'user',
    }).catch(() => null);
    if (saved?.item) learnedCompanyMemory = true;
  }

  return { learnedBuyerRedline, learnedCompanyMemory };
}
