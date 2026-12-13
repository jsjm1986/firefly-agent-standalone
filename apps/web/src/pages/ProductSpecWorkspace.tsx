/**
 * 企业专属「给 AI 用的产品作业说明书」可视化工作台（/library?tab=specs）。
 *
 * 面向 AI 消费而非营销展示：
 * - 固定 AI 行动骨架：形态定位 / 检索与防偏词包 / 目标买方与剔除 / 商业交付边界 / 核准背书与禁说红线；
 * - 行业自适应动态规格表：不同行业按资料动态长出参数，标明 AI 用途、原文来源与用户锁改态；
 * - 支持「查看 AI 实际读取原文」（所见即 AI 所读）、一键 AI 深度编译与手工微调锁定。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { App } from 'antd';
import { Link } from 'react-router-dom';
import {
  AI_SPEC_USAGES,
  AI_SPEC_USAGE_LABELS,
  PRODUCT_OFFERING_MODES,
  PRODUCT_OFFERING_MODE_LABELS,
  type AiSpecUsage,
  type ProductAiSpec,
  type ProductDynamicSpec,
  type ProductOfferingMode,
} from '@firefly/shared';
import { apiRequest } from '../api/client';
import { formatFullTime } from '../utils/time';
import '../styles/product-spec.css';
import '../styles/ai-dossiers.css';

function splitLinesOrComma(raw: string): string[] {
  return raw
    .split(/[\n,，、;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function joinComma(list: string[]): string {
  return list.join('，');
}

function joinLines(list: string[]): string {
  return list.join('\n');
}

export function ProductSpecWorkspace({
  companyId,
  initialProduct,
  canWrite,
  onNeedUpload,
}: {
  companyId: string;
  initialProduct?: string;
  canWrite: boolean;
  onNeedUpload: () => void;
}) {
  const { message } = App.useApp();
  const [specs, setSpecs] = useState<ProductAiSpec[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selectedKey, setSelectedKey] = useState('');
  const [newProductName, setNewProductName] = useState('');
  const [addingProduct, setAddingProduct] = useState(false);
  const [compiling, setCompiling] = useState<'none' | 'one' | 'all'>('none');
  const [showPrompt, setShowPrompt] = useState(false);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);

  // 编辑表单态
  const [draftMode, setDraftMode] = useState<ProductOfferingMode>('STANDARD_GOODS');
  const [draftIndustry, setDraftIndustry] = useState('');
  const [draftDefinition, setDraftDefinition] = useState('');
  const [draftEnNames, setDraftEnNames] = useState('');
  const [draftAliases, setDraftAliases] = useState('');
  const [draftHsCodes, setDraftHsCodes] = useState('');
  const [draftPosKw, setDraftPosKw] = useState('');
  const [draftNegKw, setDraftNegKw] = useState('');
  const [draftApps, setDraftApps] = useState('');
  const [draftRoles, setDraftRoles] = useState('');
  const [draftSignals, setDraftSignals] = useState('');
  const [draftDisq, setDraftDisq] = useState('');
  const [draftPricingModel, setDraftPricingModel] = useState('');
  const [draftDelivery, setDraftDelivery] = useState('');
  const [draftRedlines, setDraftRedlines] = useState('');
  const [draftDynamicSpecs, setDraftDynamicSpecs] = useState<ProductDynamicSpec[]>([]);

  const loadSpecs = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await apiRequest<{ specs: ProductAiSpec[] }>(`/companies/${encodeURIComponent(companyId)}/product-specs`);
      setSpecs(data.specs ?? []);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '加载 AI 产品说明书失败');
    } finally {
      setLoading(false);
    }
  }, [companyId]);

  useEffect(() => {
    void loadSpecs();
  }, [loadSpecs]);

  const activeSpec = useMemo(() => {
    if (!specs.length) return null;
    if (selectedKey) {
      const matched = specs.find((s) => s.productKey === selectedKey);
      if (matched) return matched;
    }
    if (initialProduct) {
      const lower = initialProduct.trim().toLowerCase();
      const byInit = specs.find((s) => s.productName.toLowerCase() === lower || s.productName.toLowerCase().includes(lower));
      if (byInit) return byInit;
    }
    return specs[0]!;
  }, [specs, selectedKey, initialProduct]);

  const enterEdit = (spec: ProductAiSpec) => {
    setDraftMode(spec.offeringMode);
    setDraftIndustry(spec.industryLabel);
    setDraftDefinition(spec.aiDefinition);
    setDraftEnNames(joinComma(spec.searchPack.englishNames));
    setDraftAliases(joinComma(spec.searchPack.localAliases));
    setDraftHsCodes(joinComma(spec.searchPack.hsCodes));
    setDraftPosKw(joinComma(spec.searchPack.positiveKeywords));
    setDraftNegKw(joinComma(spec.searchPack.negativeKeywords));
    setDraftApps(joinLines(spec.buyerIcp.applications));
    setDraftRoles(joinComma(spec.buyerIcp.targetBuyerRoles));
    setDraftSignals(joinComma(spec.buyerIcp.buyingSignals));
    setDraftDisq(joinLines(spec.buyerIcp.disqualifiers));
    setDraftPricingModel(spec.commercialBoundary.pricingModel);
    setDraftDelivery(spec.commercialBoundary.deliveryOrPackaging);
    setDraftRedlines(joinLines(spec.proofAndRedlines.redlines));
    setDraftDynamicSpecs(spec.dynamicSpecs.map((d) => ({ ...d, aiUsage: [...d.aiUsage] })));
    setEditing(true);
  };

  const handleCompile = async (productName?: string) => {
    if (!canWrite || compiling !== 'none') return;
    setCompiling(productName ? 'one' : 'all');
    try {
      const res = await apiRequest<{ specs: ProductAiSpec[]; message?: string }>(
        `/companies/${encodeURIComponent(companyId)}/product-specs/compile`,
        {
          method: 'POST',
          body: productName ? { productName } : { all: true },
        },
      );
      setSpecs(res.specs ?? []);
      setEditing(false);
      message.success(res.message || 'AI 产品说明书编译完成');
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '编译失败，请稍后重试');
    } finally {
      setCompiling('none');
    }
  };

  const handleSaveEdit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!activeSpec || !canWrite || saving) return;
    setSaving(true);
    try {
      // 仅提交实际发生改动的区块，避免改一个错别字就把全部 7 个区块锁死（从而保留价目表实时同步）
      const patch: Record<string, unknown> = { productName: activeSpec.productName };
      if (draftMode !== activeSpec.offeringMode) patch.offeringMode = draftMode;
      if (draftIndustry.trim() !== activeSpec.industryLabel) patch.industryLabel = draftIndustry.trim();
      if (draftDefinition.trim() !== activeSpec.aiDefinition) patch.aiDefinition = draftDefinition.trim();

      const nextSearchPack = {
        englishNames: splitLinesOrComma(draftEnNames),
        localAliases: splitLinesOrComma(draftAliases),
        hsCodes: draftMode === 'SOFTWARE_SERVICE' ? [] : splitLinesOrComma(draftHsCodes),
        positiveKeywords: splitLinesOrComma(draftPosKw),
        negativeKeywords: splitLinesOrComma(draftNegKw),
      };
      const prevSearchPack = {
        englishNames: activeSpec.searchPack.englishNames,
        localAliases: activeSpec.searchPack.localAliases,
        hsCodes: activeSpec.searchPack.hsCodes,
        positiveKeywords: activeSpec.searchPack.positiveKeywords,
        negativeKeywords: activeSpec.searchPack.negativeKeywords,
      };
      if (JSON.stringify(nextSearchPack) !== JSON.stringify(prevSearchPack)) {
        patch.searchPack = nextSearchPack;
      }

      const nextBuyerIcp = {
        applications: draftApps
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean),
        targetBuyerRoles: splitLinesOrComma(draftRoles),
        buyingSignals: splitLinesOrComma(draftSignals),
        disqualifiers: draftDisq
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean),
      };
      if (JSON.stringify(nextBuyerIcp) !== JSON.stringify(activeSpec.buyerIcp)) {
        patch.buyerIcp = nextBuyerIcp;
      }

      if (
        draftPricingModel.trim() !== activeSpec.commercialBoundary.pricingModel ||
        draftDelivery.trim() !== activeSpec.commercialBoundary.deliveryOrPackaging
      ) {
        patch.commercialBoundary = {
          pricingModel: draftPricingModel.trim(),
          deliveryOrPackaging: draftDelivery.trim(),
        };
      }

      const nextRedlines = draftRedlines
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      if (JSON.stringify(nextRedlines) !== JSON.stringify(activeSpec.proofAndRedlines.redlines)) {
        patch.proofAndRedlines = { redlines: nextRedlines };
      }

      const cleanedDynamic = draftDynamicSpecs
        .filter((d) => d.label.trim() && d.value.trim())
        .map((d) => {
          const orig = activeSpec.dynamicSpecs.find((o) => o.id === d.id);
          const changed =
            !orig ||
            orig.group !== d.group.trim() ||
            orig.label !== d.label.trim() ||
            orig.value !== d.value.trim() ||
            JSON.stringify(orig.aiUsage) !== JSON.stringify(d.aiUsage) ||
            orig.verifiable !== d.verifiable;
          return {
            ...d,
            group: d.group.trim() || '行业规格',
            label: d.label.trim(),
            value: d.value.trim(),
            aiUsage: d.aiUsage.length ? d.aiUsage : (['TECH_REPLY'] as AiSpecUsage[]),
            locked: changed ? true : Boolean(d.locked),
          };
        });
      if (JSON.stringify(cleanedDynamic) !== JSON.stringify(activeSpec.dynamicSpecs)) {
        patch.dynamicSpecs = cleanedDynamic;
      }

      if (Object.keys(patch).length <= 1) {
        setEditing(false);
        setSaving(false);
        return;
      }

      const res = await apiRequest<{ specs: ProductAiSpec[]; message?: string }>(
        `/companies/${encodeURIComponent(companyId)}/product-specs`,
        { method: 'PUT', body: patch },
      );
      setSpecs(res.specs ?? []);
      setEditing(false);
      message.success(res.message || '已保存并锁定本次改动区块');
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleUnlockField = async (field: string) => {
    if (!activeSpec || !canWrite) return;
    try {
      const res = await apiRequest<{ specs: ProductAiSpec[] }>(`/companies/${encodeURIComponent(companyId)}/product-specs`, {
        method: 'PUT',
        body: { productName: activeSpec.productName, unlockFields: [field] },
      });
      setSpecs(res.specs ?? []);
      message.success(`已解除「${field}」锁定，恢复随 AI 编译与价目表自动同步`);
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '解锁失败');
    }
  };

  if (loading) {
    return (
      <div className="context-skeleton page-skeleton">
        <span />
        <span />
        <span />
      </div>
    );
  }

  if (error) {
    return (
      <div className="page-error">
        <p>{error}</p>
        <button type="button" className="rg-btn rg-btn-sm" onClick={() => void loadSpecs()}>
          重试
        </button>
      </div>
    );
  }

  const handleCreateCustomProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newProductName.trim();
    if (!name || !canWrite || compiling !== 'none') return;
    await handleCompile(name);
    setNewProductName('');
    setAddingProduct(false);
  };

  if (!specs.length || !activeSpec) {
    return (
      <div className="lib-empty">
        <p>
          尚未从企业资料库识别出主营产品。上传产品目录、规格书或企业简介后，系统会自动编译给 AI
          消费的行业专属产品说明书，也可手动新增一条产品线。
        </p>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'center', alignItems: 'center' }}>
          {canWrite ? (
            <button type="button" className="rg-btn rg-btn-primary rg-btn-sm" onClick={onNeedUpload}>
              上传第一份产品资料
            </button>
          ) : null}
          {canWrite ? (
            <form onSubmit={(e) => void handleCreateCustomProduct(e)} style={{ display: 'inline-flex', gap: 6 }}>
              <input
                type="text"
                className="pe-product-input"
                placeholder="手动输入产品名（如：手持激光清洗机）"
                value={newProductName}
                onChange={(e) => setNewProductName(e.target.value)}
              />
              <button type="submit" className="rg-btn rg-btn-sm" disabled={!newProductName.trim() || compiling !== 'none'}>
                {compiling !== 'none' ? '编译中…' : '新增并编译'}
              </button>
            </form>
          ) : null}
        </div>
      </div>
    );
  }

  const isService = (editing ? draftMode : activeSpec.offeringMode) === 'SOFTWARE_SERVICE';

  return (
    <div className="ps-layout">
      {/* 左侧产品线切换轨 */}
      <aside className="ps-rail" aria-label="主营产品线">
        <div className="ps-rail-head">
          <strong>产品线（{specs.length}）</strong>
          {canWrite ? (
            <div style={{ display: 'inline-flex', gap: 4 }}>
              <button type="button" className="rg-btn rg-btn-sm" onClick={() => setAddingProduct((v) => !v)}>
                {addingProduct ? '取消' : '+ 新增'}
              </button>
              <button type="button" className="rg-btn rg-btn-sm" disabled={compiling !== 'none'} onClick={() => void handleCompile()}>
                {compiling === 'all' ? '编译中…' : '编译全部'}
              </button>
            </div>
          ) : null}
        </div>
        {addingProduct && canWrite ? (
          <form
            onSubmit={(e) => void handleCreateCustomProduct(e)}
            style={{ display: 'grid', gap: 6, padding: '8px 10px', borderBottom: '1px solid var(--line-soft)' }}
          >
            <input
              type="text"
              style={{ width: '100%', padding: '5px 8px', fontSize: 12.5, border: '1px solid var(--line)', borderRadius: 2 }}
              placeholder="输入新产品名称…"
              value={newProductName}
              onChange={(e) => setNewProductName(e.target.value)}
            />
            <button type="submit" className="rg-btn rg-btn-sm rg-btn-primary" disabled={!newProductName.trim() || compiling !== 'none'}>
              {compiling !== 'none' ? 'AI 编译中…' : '生成 AI 产品说明书'}
            </button>
          </form>
        ) : null}
        <ul className="ps-rail-list">
          {specs.map((spec) => {
            const isActive = spec.productKey === activeSpec.productKey;
            return (
              <li key={spec.productKey}>
                <button
                  type="button"
                  className={`ps-rail-item${isActive ? ' active' : ''}`}
                  onClick={() => {
                    setSelectedKey(spec.productKey);
                    setEditing(false);
                    setShowPrompt(false);
                  }}
                >
                  <div className="ps-rail-item-top">
                    <span className="ps-rail-item-name" title={spec.productName}>
                      {spec.productName}
                    </span>
                    <span className="ps-rail-item-score">{spec.readiness.score} 分</span>
                  </div>
                  <div className="ps-rail-item-meta">
                    <span>{PRODUCT_OFFERING_MODE_LABELS[spec.offeringMode].split(' / ')[0]}</span>
                    <span className="ps-dots" title="四项 AI 能力就绪点：搜市场 / 筛买家 / 回询盘 / 算报价">
                      <span className={`ps-dot${spec.readiness.canMarketSearch ? ' ok' : ''}`} />
                      <span className={`ps-dot${spec.readiness.canBuyerMatch ? ' ok' : ''}`} />
                      <span className={`ps-dot${spec.readiness.canTechReply ? ' ok' : ''}`} />
                      <span className={`ps-dot${spec.readiness.canAutoQuote ? ' ok' : ''}`} />
                    </span>
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      </aside>

      {/* 右侧给 AI 用的产品单证说明书 */}
      <section className="ps-sheet" aria-label={`${activeSpec.productName} AI 作业说明书`}>
        <header className="ps-sheet-head">
          <div className="ps-sheet-title-wrap">
            <div className="ps-sheet-title-row">
              <h2>{activeSpec.productName}</h2>
              <span className="ps-tag">{PRODUCT_OFFERING_MODE_LABELS[activeSpec.offeringMode]}</span>
              {activeSpec.industryLabel ? <span className="ps-tag ps-tag-muted">{activeSpec.industryLabel}</span> : null}
            </div>
            <div className="ps-sheet-sub">
              <span>
                AI 作业就绪度 <strong className="ps-mono">{activeSpec.readiness.score}/100</strong>
              </span>
              <span className="ps-mono">V{activeSpec.version}</span>
              <span>{activeSpec.compiledFrom.mode === 'llm' ? 'AI 深度编译' : '资料库即时基线（建议点右侧深度编译）'}</span>
              <span>
                基于 {activeSpec.compiledFrom.sourceCount} 份资料 · {activeSpec.compiledFrom.factCount} 条事实 ·{' '}
                {formatFullTime(activeSpec.compiledFrom.compiledAt)}
              </span>
            </div>
          </div>

          <div className="ps-sheet-actions">
            <button type="button" className="rg-btn rg-btn-sm" onClick={() => setShowPrompt((v) => !v)}>
              {showPrompt ? '收起 AI 原文视图' : '查看 AI 读取原文'}
            </button>
            {canWrite && !editing ? (
              <>
                <button type="button" className="rg-btn rg-btn-sm" onClick={() => enterEdit(activeSpec)}>
                  编辑修订
                </button>
                <button
                  type="button"
                  className="rg-btn rg-btn-primary rg-btn-sm"
                  disabled={compiling !== 'none'}
                  onClick={() => void handleCompile(activeSpec.productName)}
                >
                  {compiling === 'one' ? '正在编译…' : 'AI 深度编译'}
                </button>
              </>
            ) : null}
          </div>
        </header>

        {/* AI 四项下游任务就绪体检条 */}
        <div className="ps-readiness-bar">
          <div className="ps-readiness-grid">
            {[
              { label: '全球市场搜索', ok: activeSpec.readiness.canMarketSearch },
              { label: '精准买家筛选', ok: activeSpec.readiness.canBuyerMatch },
              { label: '技术询盘回复', ok: activeSpec.readiness.canTechReply },
              { label: '报价自动试算', ok: activeSpec.readiness.canAutoQuote },
            ].map((cell) => (
              <div className="ps-ready-cell" key={cell.label}>
                <span>{cell.label}</span>
                <span className={`ps-ready-status ${cell.ok ? 'ok' : 'warn'}`}>
                  <span className={`ps-dot${cell.ok ? ' ok' : ''}`} />
                  {cell.ok ? '就绪' : '待补'}
                </span>
              </div>
            ))}
          </div>
          {activeSpec.readiness.missingItems.length > 0 ? (
            <ul className="ps-missing-list">
              {activeSpec.readiness.missingItems.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          ) : null}
          {activeSpec.userEditedFields.length > 0 ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
              {activeSpec.userEditedFields.map((field) => (
                <span key={field} className="aid-badge aid-badge-indigo">
                  已人工锁定：{field}
                  {canWrite ? (
                    <button type="button" className="aid-unlock-btn" onClick={() => void handleUnlockField(field)}>
                      解锁
                    </button>
                  ) : null}
                </span>
              ))}
            </div>
          ) : null}
        </div>

        {/* 所见即 AI 所读原文预览 */}
        {showPrompt && activeSpec.aiPromptPreview ? (
          <div className="ps-prompt-box">
            <div className="ps-prompt-head">
              <strong>所见即 AI 所读（实际喂给大模型与下游工作流的结构化说明书）</strong>
              <button
                type="button"
                className="rg-btn rg-btn-sm"
                onClick={() =>
                  navigator.clipboard
                    .writeText(activeSpec.aiPromptPreview || '')
                    .then(() => message.success('已复制 AI 读取原文'))
                    .catch(() => message.error('复制失败，请手动选中复制'))
                }
              >
                复制全文
              </button>
            </div>
            <pre className="ps-prompt-pre">{activeSpec.aiPromptPreview}</pre>
          </div>
        ) : null}

        {editing ? (
          <form className="ps-edit-grid" onSubmit={(e) => void handleSaveEdit(e)}>
            <div className="ps-two-col">
              <label className="ps-edit-field">
                业务形态（决定 AI 的检索与报价逻辑）
                <select value={draftMode} onChange={(e) => setDraftMode(e.target.value as ProductOfferingMode)}>
                  {PRODUCT_OFFERING_MODES.map((mode) => (
                    <option key={mode} value={mode}>
                      {PRODUCT_OFFERING_MODE_LABELS[mode]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="ps-edit-field">
                细分行业标签
                <input
                  value={draftIndustry}
                  onChange={(e) => setDraftIndustry(e.target.value)}
                  placeholder="如：高压输变电绝缘装备 / 精细化工 / 工业 SaaS"
                />
              </label>
            </div>

            <label className="ps-edit-field">
              给 AI 看的一句话定位（无营销废话：是什么、解决什么问题、怎么交付）
              <textarea rows={2} value={draftDefinition} onChange={(e) => setDraftDefinition(e.target.value)} />
            </label>

            <div className="ps-two-col">
              <div className="ps-subblock">
                <h4>AI 检索与防偏词包（逗号分隔）</h4>
                <label className="ps-edit-field">
                  英文标准名
                  <input
                    value={draftEnNames}
                    onChange={(e) => setDraftEnNames(e.target.value)}
                    placeholder="Tempered Glass Insulator, Toughened Glass Suspension Insulator"
                  />
                </label>
                <label className="ps-edit-field">
                  行业/当地别名
                  <input
                    value={draftAliases}
                    onChange={(e) => setDraftAliases(e.target.value)}
                    placeholder="Aislador de vidrio templado, U120B disc insulator"
                  />
                </label>
                {!isService ? (
                  <label className="ps-edit-field">
                    HS 税号
                    <input value={draftHsCodes} onChange={(e) => setDraftHsCodes(e.target.value)} placeholder="85461000" />
                  </label>
                ) : null}
                <label className="ps-edit-field">
                  正向检索词
                  <input value={draftPosKw} onChange={(e) => setDraftPosKw(e.target.value)} />
                </label>
                <label className="ps-edit-field">
                  负向排除词（防搜偏，严禁混入）
                  <input
                    value={draftNegKw}
                    onChange={(e) => setDraftNegKw(e.target.value)}
                    placeholder="玻璃杯，建筑幕墙玻璃，家装玻璃，餐具"
                  />
                </label>
              </div>

              <div className="ps-subblock">
                <h4>目标买方与剔除规则</h4>
                <label className="ps-edit-field">
                  应用场景（每行一条）
                  <textarea rows={2} value={draftApps} onChange={(e) => setDraftApps(e.target.value)} />
                </label>
                <label className="ps-edit-field">
                  目标买方角色（逗号分隔）
                  <input
                    value={draftRoles}
                    onChange={(e) => setDraftRoles(e.target.value)}
                    placeholder="110kV 电网 EPC 总包，电力设备区域分销商"
                  />
                </label>
                <label className="ps-edit-field">
                  高意向采购信号（逗号分隔）
                  <input
                    value={draftSignals}
                    onChange={(e) => setDraftSignals(e.target.value)}
                    placeholder="电网扩建招标，输电线路新建项目"
                  />
                </label>
                <label className="ps-edit-field">
                  直接剔除的无效买家（每行一条）
                  <textarea
                    rows={2}
                    value={draftDisq}
                    onChange={(e) => setDraftDisq(e.target.value)}
                    placeholder="纯终端零售消费者\n无高压项目资质的日用贸易商"
                  />
                </label>
              </div>
            </div>

            <div className="ps-two-col">
              <div className="ps-subblock">
                <h4>商业与交付口径</h4>
                <label className="ps-edit-field">
                  计价与报价模式
                  <input value={draftPricingModel} onChange={(e) => setDraftPricingModel(e.target.value)} />
                </label>
                <label className="ps-edit-field">
                  包装 / 交付范围补充
                  <input value={draftDelivery} onChange={(e) => setDraftDelivery(e.target.value)} />
                </label>
              </div>

              <div className="ps-subblock ps-subblock-redline">
                <h4>对外禁说红线（每行一条，严禁 AI 承诺）</h4>
                <label className="ps-edit-field">
                  红线清单（重新编译将永久保留）
                  <textarea
                    rows={4}
                    value={draftRedlines}
                    onChange={(e) => setDraftRedlines(e.target.value)}
                    placeholder="暂不具备 UL 认证，不得对北美客户承诺 UL\n不接受 OA 90 天账期"
                  />
                </label>
              </div>
            </div>

            <div className="ps-subblock">
              <div className="ps-section-head">
                <h4>行业专属动态规格（按你行业自由增删，保存后自动锁定）</h4>
                <button
                  type="button"
                  className="rg-btn rg-btn-sm"
                  onClick={() =>
                    setDraftDynamicSpecs((prev) => [
                      ...prev,
                      {
                        id: `manual-${Date.now()}`,
                        group: '核心技术规格',
                        label: '',
                        value: '',
                        aiUsage: ['TECH_REPLY'],
                        verifiable: true,
                        locked: true,
                      },
                    ])
                  }
                >
                  + 新增规格项
                </button>
              </div>
              {draftDynamicSpecs.map((spec, idx) => (
                <div className="ps-spec-editor-row" key={spec.id}>
                  <input
                    value={spec.group}
                    placeholder="维度组"
                    onChange={(e) =>
                      setDraftDynamicSpecs((prev) => prev.map((row, i) => (i === idx ? { ...row, group: e.target.value } : row)))
                    }
                  />
                  <input
                    value={spec.label}
                    placeholder="指标名（如电压等级）"
                    onChange={(e) =>
                      setDraftDynamicSpecs((prev) => prev.map((row, i) => (i === idx ? { ...row, label: e.target.value } : row)))
                    }
                  />
                  <input
                    value={spec.value}
                    placeholder="规格值（如 110kV–500kV / IEC 60383）"
                    onChange={(e) =>
                      setDraftDynamicSpecs((prev) => prev.map((row, i) => (i === idx ? { ...row, value: e.target.value } : row)))
                    }
                  />
                  <select
                    value={spec.aiUsage[0] ?? 'TECH_REPLY'}
                    onChange={(e) =>
                      setDraftDynamicSpecs((prev) =>
                        prev.map((row, i) => (i === idx ? { ...row, aiUsage: [e.target.value as AiSpecUsage] } : row)),
                      )
                    }
                  >
                    {AI_SPEC_USAGES.map((u) => (
                      <option key={u} value={u}>
                        {AI_SPEC_USAGE_LABELS[u]}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="rg-btn rg-btn-sm"
                    onClick={() => setDraftDynamicSpecs((prev) => prev.filter((_, i) => i !== idx))}
                  >
                    删除
                  </button>
                </div>
              ))}
            </div>

            <div className="hs-footer ps-sticky-footer">
              <button type="submit" className="rg-btn rg-btn-primary rg-btn-sm" disabled={saving}>
                {saving ? '正在保存…' : '保存并锁定修订'}
              </button>
              <button type="button" className="rg-btn rg-btn-sm" onClick={() => setEditing(false)}>
                取消
              </button>
              <span className="settings-note">你手工修改的排除词、红线与规格会被锁定，后续 AI 重新编译不会覆盖。</span>
            </div>
          </form>
        ) : (
          <>
            {/* ① AI 定义 */}
            <section className="ps-section">
              <div className="ps-section-head">
                <h3>1. 给 AI 的精准产品定位</h3>
                <small>无营销修辞，直接告诉 AI 这是什么产品、怎么卖</small>
              </div>
              <p className="ps-definition">{activeSpec.aiDefinition}</p>
            </section>

            {/* ② 行业专属动态规格表 */}
            <section className="ps-section">
              <div className="ps-section-head">
                <h3>2. 行业专属动态规格表（{activeSpec.dynamicSpecs.length} 项）</h3>
                <small>按所属行业从企业资料动态提取，不写死固定行业模板</small>
              </div>
              {activeSpec.dynamicSpecs.length > 0 ? (
                <div className="ps-table-wrap">
                  <table className="ps-table">
                    <thead>
                      <tr>
                        <th style={{ width: 120 }}>维度组</th>
                        <th style={{ width: 148 }}>指标名</th>
                        <th>规格值与依据</th>
                        <th style={{ width: 168 }}>AI 用途</th>
                        <th style={{ width: 108 }}>引用许可</th>
                      </tr>
                    </thead>
                    <tbody>
                      {activeSpec.dynamicSpecs.map((row) => (
                        <tr key={row.id}>
                          <td>
                            <span className="ps-tag ps-tag-muted">{row.group}</span>
                          </td>
                          <td>
                            <strong>{row.label}</strong>
                            {row.locked ? <span className="ps-source-hint">手工锁定</span> : null}
                          </td>
                          <td>
                            {row.value}
                            {row.sourceTitle ? <span className="ps-source-hint">来源：{row.sourceTitle}</span> : null}
                          </td>
                          <td>
                            <div className="ps-tags">
                              {row.aiUsage.map((u) => (
                                <span key={u} className={`ps-tag${u === 'INTERNAL_ONLY' ? ' ps-tag-neg' : ''}`}>
                                  {AI_SPEC_USAGE_LABELS[u]}
                                </span>
                              ))}
                            </div>
                          </td>
                          <td>
                            <span className={`ps-tag ${row.verifiable ? 'ps-tag-ok' : 'ps-tag-muted'}`}>
                              {row.verifiable ? '可对外引用' : '内部参考'}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="settings-note">暂无结构化行业参数，点击右上角「AI 深度编译」自动从企业资料库提炼。</p>
              )}
            </section>

            {/* ③ 检索与防偏词包 + ④ 买方匹配与剔除 */}
            <section className="ps-section">
              <div className="ps-two-col">
                <div className="ps-subblock">
                  <h4>3. AI 检索与防偏词包（搜市场 / 搜海关 / 搜标讯）</h4>
                  <div className="ps-kv-row">
                    <span className="ps-kv-label">英文标准名</span>
                    <div className="ps-tags">
                      {activeSpec.searchPack.englishNames.length ? (
                        activeSpec.searchPack.englishNames.map((w) => (
                          <span className="ps-tag ps-tag-mono" key={w}>
                            {w}
                          </span>
                        ))
                      ) : (
                        <span className="settings-note">待补充（点 AI 深度编译自动生成）</span>
                      )}
                    </div>
                  </div>
                  {activeSpec.searchPack.localAliases.length > 0 ? (
                    <div className="ps-kv-row">
                      <span className="ps-kv-label">行业 / 当地别名</span>
                      <div className="ps-tags">
                        {activeSpec.searchPack.localAliases.map((w) => (
                          <span className="ps-tag ps-tag-muted" key={w}>
                            {w}
                          </span>
                        ))}
                      </div>
                    </div>
                  ) : null}
                  {!isService ? (
                    <div className="ps-kv-row">
                      <span className="ps-kv-label">HS 税号 / 采购代码</span>
                      <div className="ps-tags">
                        {activeSpec.searchPack.hsCodes.length ? (
                          activeSpec.searchPack.hsCodes.map((h) => (
                            <span className="ps-tag ps-tag-mono" key={h}>
                              HS {h}
                            </span>
                          ))
                        ) : (
                          <span className="settings-note">待补 6–8 位 HS 编码</span>
                        )}
                        {activeSpec.searchPack.cpvCodes.map((c) => (
                          <span className="ps-tag ps-tag-mono" key={c}>
                            CPV {c}
                          </span>
                        ))}
                      </div>
                    </div>
                  ) : null}
                  <div className="ps-kv-row">
                    <span className="ps-kv-label">正向检索词</span>
                    <div className="ps-tags">
                      {activeSpec.searchPack.positiveKeywords.map((w) => (
                        <span className="ps-tag" key={w}>
                          {w}
                        </span>
                      ))}
                    </div>
                  </div>
                  <div className="ps-kv-row">
                    <span className="ps-kv-label">负向排除词（防止 AI 搜偏跨品类）</span>
                    <div className="ps-tags">
                      {activeSpec.searchPack.negativeKeywords.length ? (
                        activeSpec.searchPack.negativeKeywords.map((w) => (
                          <span className="ps-tag ps-tag-neg" key={w}>
                            排除：{w}
                          </span>
                        ))
                      ) : (
                        <span className="settings-note">暂无排除词（点「AI 深度编译」自动生成）</span>
                      )}
                    </div>
                  </div>
                </div>

                <div className="ps-subblock">
                  <h4>4. 目标买方与剔除规则（精准获客 / 打分依据）</h4>
                  <div className="ps-kv-row">
                    <span className="ps-kv-label">精准应用场景</span>
                    {activeSpec.buyerIcp.applications.length ? (
                      <ul className="ps-bullets">
                        {activeSpec.buyerIcp.applications.map((a) => (
                          <li key={a}>{a}</li>
                        ))}
                      </ul>
                    ) : (
                      <span className="settings-note">待补充应用场景</span>
                    )}
                  </div>
                  <div className="ps-kv-row">
                    <span className="ps-kv-label">目标买方角色</span>
                    <div className="ps-tags">
                      {activeSpec.buyerIcp.targetBuyerRoles.length ? (
                        activeSpec.buyerIcp.targetBuyerRoles.map((r) => (
                          <span className="ps-tag" key={r}>
                            {r}
                          </span>
                        ))
                      ) : (
                        <span className="settings-note">待补充目标买方类型</span>
                      )}
                    </div>
                  </div>
                  {activeSpec.buyerIcp.buyingSignals.length > 0 ? (
                    <div className="ps-kv-row">
                      <span className="ps-kv-label">高意向采购信号</span>
                      <div className="ps-tags">
                        {activeSpec.buyerIcp.buyingSignals.map((s) => (
                          <span className="ps-tag ps-tag-ok" key={s}>
                            {s}
                          </span>
                        ))}
                      </div>
                    </div>
                  ) : null}
                  <div className="ps-kv-row">
                    <span className="ps-kv-label">直接剔除的无效买家</span>
                    {activeSpec.buyerIcp.disqualifiers.length ? (
                      <ul className="ps-bullets ps-bullets-red">
                        {activeSpec.buyerIcp.disqualifiers.map((d) => (
                          <li key={d}>{d}</li>
                        ))}
                      </ul>
                    ) : (
                      <span className="settings-note">暂无剔除规则（点「AI 深度编译」自动生成）</span>
                    )}
                  </div>
                </div>
              </div>
            </section>

            {/* ⑤ 商业交付边界 + ⑥ 核准背书与禁说红线 */}
            <section className="ps-section">
              <div className="ps-two-col">
                <div className="ps-subblock">
                  <div className="ps-section-head">
                    <h4>5. 商业与交付边界（联动底价表）</h4>
                    <Link to={`/quotation?company=${encodeURIComponent(companyId)}&view=catalog`} style={{ fontSize: 12 }}>
                      管理底价表
                    </Link>
                  </div>
                  <ul className="ps-bullets">
                    <li>
                      <strong>报价口径：</strong>
                      {activeSpec.commercialBoundary.pricingModel || '待补充'}
                    </li>
                    <li>
                      <strong>底价参考：</strong>
                      {activeSpec.commercialBoundary.floorPriceSummary || '尚未录入'}
                    </li>
                    <li>
                      <strong>起订门槛 / 交期：</strong>
                      {activeSpec.commercialBoundary.moqSummary} · {activeSpec.commercialBoundary.leadTimeSummary}
                    </li>
                    {activeSpec.commercialBoundary.deliveryOrPackaging ? (
                      <li>
                        <strong>包装 / 交付：</strong>
                        {activeSpec.commercialBoundary.deliveryOrPackaging}
                      </li>
                    ) : null}
                  </ul>
                </div>

                <div className="ps-subblock ps-subblock-redline">
                  <h4>6. 核准背书与对外禁说红线（防 AI 幻觉）</h4>
                  {activeSpec.proofAndRedlines.verifiedProofs.length > 0 ? (
                    <div className="ps-kv-row">
                      <span className="ps-kv-label">可对外引用的核准背书</span>
                      <ul className="ps-bullets">
                        {activeSpec.proofAndRedlines.verifiedProofs.map((p, idx) => (
                          <li key={`${p.label}-${idx}`}>
                            <strong>{p.label}：</strong>
                            {p.detail}
                            {p.sourceTitle ? `（${p.sourceTitle}）` : ''}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  <div className="ps-kv-row">
                    <span className="ps-kv-label">严禁对外承诺的红线</span>
                    {activeSpec.proofAndRedlines.redlines.length ? (
                      <ul className="ps-bullets ps-bullets-red">
                        {activeSpec.proofAndRedlines.redlines.map((r) => (
                          <li key={r}>{r}</li>
                        ))}
                      </ul>
                    ) : (
                      <span className="settings-note">默认红线：资料未核准的认证、产能与账期严禁对外承诺。</span>
                    )}
                  </div>
                </div>
              </div>
            </section>
          </>
        )}
      </section>
    </div>
  );
}
