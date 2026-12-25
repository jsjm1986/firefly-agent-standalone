import { DocumentPreview } from '../workbench/DocumentPreview';
import { quotationUrl, useWorkspace } from '../WorkspaceScope';
/**
 * 报价构建器（/quotation 与 /quotation/:id）。
 *
 * 报价计算、Incoterms 校验与版本不可变保存均为服务端权威确定性逻辑：
 * - GET  /companies/:cid/quotations/template    模板 + terms/currencies/bases
 * - POST /companies/:cid/quotations/calculate   服务端试算（编辑后自动触发）
 * - POST /companies/:cid/quotations             幂等键保存不可变版本
 * - GET  /companies/:cid/quotations/:id(/documents)  版本详情与五类单证
 *
 * 路由说明：/quotation 为构建器（含版本列表），/quotation/:id 为版本详情 + 单证。
 * 深链参数：?customerId= 预选客户；?from=<versionId> 复制既有版本为新报价；?company= 指定企业。
 */
import { Alert, App, Button, Drawer, Select } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import type { AutopilotApprovalItem, PriceCatalogItem } from '@firefly/shared';
import { ApiError, apiRequest } from '../api/client';
import { asArray, asString, isRecord, pick } from '../utils/parse';
import { formatFullTime } from '../utils/time';
import { CalculatePanel } from '../quotation/CalculatePanel';
import { QuotationEditor } from '../quotation/QuotationEditor';
import { VersionDetail } from '../quotation/VersionDetail';
import { TradeOrdersIndex } from '../quotation/TradeOrders';
import { PriceCatalogPanel } from '../quotation/PriceCatalogPanel';
import { resolveCatalogFillQuantity } from '../quotation/catalog-fill';
import type {
  CustomerLite,
  QuoteEvaluation,
  QuoteInput,
  QuoteTemplateResponse,
  QuoteVersionSnapshot,
  QuoteVersionSummary,
} from '../quotation/types';
import { PageShell } from './PageShell';
import { AssessmentLinkageNote } from '../components/AssessmentLinkageNote';
import { BuyerAiBriefPanel } from '../components/BuyerAiBriefPanel';

/* ---------- 解析工具 ---------- */

function parseCustomers(payload: unknown): CustomerLite[] {
  const customers: CustomerLite[] = [];
  for (const raw of asArray(pick(payload, 'customers'))) {
    if (!isRecord(raw)) continue;
    const id = asString(raw.id);
    if (!id) continue;
    const domain = asString(raw.domain);
    const sourceType = asString(pick(raw.profile, 'sourceType'));
    customers.push({
      id,
      legalName: asString(raw.legalName) || asString(raw.name) || id,
      countryCode: asString(raw.countryCode),
      domain,
      exercise: sourceType === 'EXERCISE' || domain.endsWith('.invalid'),
    });
  }
  return customers;
}

type WorkspaceState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | {
      kind: 'ready';
      companyId: string;
      companyName: string;
      companies: Array<{ id: string; name: string }>;
      customers: CustomerLite[];
    };

/* ---------- 构建器视图（/quotation） ---------- */

function BuilderView({
  workspace,
  companyId,
  customers,
}: {
  workspace: Extract<WorkspaceState, { kind: 'ready' }>;
  companyId: string;
  customers: CustomerLite[];
}) {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const base = `/companies/${encodeURIComponent(companyId)}/quotations`;

  const [template, setTemplate] = useState<QuoteTemplateResponse | null>(null);
  const [templateError, setTemplateError] = useState('');
  const [versions, setVersions] = useState<QuoteVersionSummary[]>([]);
  const [catalog, setCatalog] = useState<PriceCatalogItem[]>([]);
  const [prefillBanner, setPrefillBanner] = useState('');
  const [versionsDrawerOpen, setVersionsDrawerOpen] = useState(false);
  const [briefDrawerOpen, setBriefDrawerOpen] = useState(false);
  const [aiPrefilling, setAiPrefilling] = useState(false);
  const [quote, setQuote] = useState<QuoteInput | null>(null);
  const [copiedOpportunityId, setCopiedOpportunityId] = useState('');
  const [calculation, setCalculation] = useState<QuoteEvaluation | null>(null);
  const [calcError, setCalcError] = useState('');
  const [calculating, setCalculating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [exampleBusy, setExampleBusy] = useState(false);
  const [edited, setEdited] = useState(false);

  const calcForRef = useRef<QuoteInput | null>(null);
  const calcPanelRef = useRef<HTMLDivElement | null>(null);
  const calcSeqRef = useRef(0);
  const idempotencyKeyRef = useRef<string>(crypto.randomUUID());
  const initKeyRef = useRef('');

  const { role } = useWorkspace();
  const canWrite = role ? ['OWNER', 'ADMIN', 'OPERATOR'].includes(role) : true;

  const customerIdParam = searchParams.get('customerId') ?? '';
  const opportunityId = searchParams.get('opportunityId') || copiedOpportunityId;
  const fromParam = searchParams.get('from') ?? '';
  const approvalIdParam = searchParams.get('approvalId') ?? '';

  /* ---- 模板、底价表与版本列表加载 ---- */
  useEffect(() => {
    let cancelled = false;
    setTemplate(null);
    setTemplateError('');
    setQuote(null);
    setPrefillBanner('');
    setCopiedOpportunityId('');
    setCalculation(null);
    initKeyRef.current = '';
    void (async () => {
      try {
        const [templatePayload, versionsPayload, catalogPayload] = await Promise.all([
          apiRequest<QuoteTemplateResponse>(`${base}/template`),
          apiRequest<{ items: QuoteVersionSummary[] }>(base),
          apiRequest<{ items: PriceCatalogItem[] }>(`/companies/${encodeURIComponent(companyId)}/price-catalog`).catch(() => ({
            items: [],
          })),
        ]);
        if (cancelled) return;
        setTemplate(templatePayload);
        setVersions(Array.isArray(versionsPayload.items) ? versionsPayload.items : []);
        setCatalog(Array.isArray(catalogPayload.items) ? catalogPayload.items : []);
      } catch (cause) {
        if (cancelled) return;
        setTemplateError(cause instanceof Error ? cause.message : '报价模板加载失败');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [base, companyId]);

  /* ---- 初始化编辑内容：RFQ 预填 / 复制版本 / 空白模板（幂等，按 from+approvalId+customerId 键控） ---- */
  useEffect(() => {
    if (!template || quote) return;
    const initKey = `${companyId}:${fromParam}:${approvalIdParam}:${customerIdParam}`;
    if (initKeyRef.current === initKey) return;
    initKeyRef.current = initKey;
    let cancelled = false;
    void (async () => {
      if (approvalIdParam) {
        try {
          const payload = await apiRequest<{ item: AutopilotApprovalItem }>(
            `/companies/${encodeURIComponent(companyId)}/autopilot/approvals/${encodeURIComponent(approvalIdParam)}`,
          );
          if (cancelled) return;
          const prefill = payload.item?.prefillQuote;
          if (prefill?.input && isRecord(prefill.input)) {
            const merged: QuoteInput = {
              ...structuredClone(template.template),
              ...(structuredClone(prefill.input) as unknown as QuoteInput),
              customerId: customerIdParam || payload.item.customerId,
            };
            setPrefillBanner(prefill.note || `已按「${payload.item.customerName}」询盘与企业基础底价表自动预填报价参数。`);
            applyQuote(merged, true);
            return;
          }
        } catch {
          /* 读取预填失败时回落到空白模板 */
        }
      }
      if (fromParam) {
        try {
          const payload = await apiRequest<{ version: QuoteVersionSnapshot }>(`${base}/${encodeURIComponent(fromParam)}`);
          if (cancelled) return;
          const copy = structuredClone(payload.version.input);
          copy.id = 'working';
          copy.revision = 0;
          setCopiedOpportunityId(payload.version.opportunityId ?? '');
          applyQuote(copy);
        } catch {
          if (!cancelled) setTemplateError('无法读取要复制的报价。请返回报价列表核对原版本后再试。');
        }
        return;
      }
      // 空白模板初始化不触发自动试算（避免首次打开即出现整屏问题清单），首次编辑后开始自动核算。
      applyQuote(
        { ...structuredClone(template.template), customerId: customerIdParam || (customers.length === 1 ? customers[0]!.id : '') },
        false,
      );
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [template, quote, companyId, fromParam, approvalIdParam, customerIdParam, base, customers]);

  /** 从企业基础底价表一键填入产品、成本价、毛利、起订量、装运港与包装参数。 */
  const applyCatalogItem = (itemId: string): void => {
    const item = catalog.find((c) => c.id === itemId);
    if (!item || !quote || !template) return;
    const today = new Date().toISOString().slice(0, 10);
    const validUntil = new Date(Date.now() + 15 * 86_400_000).toISOString().slice(0, 10);
    const qtyNum = resolveCatalogFillQuantity(quote.goods?.[0]?.quantity, item.moq);
    const pkgCount = Math.max(1, Math.ceil(qtyNum / Math.max(1, item.unitsPerPackage)));
    const grossKg = item.packagingConfirmed && item.packageGrossKg ? (pkgCount * Number(item.packageGrossKg)).toFixed(2) : '';
    const cbm = item.packagingConfirmed && item.packageCbm ? (pkgCount * Number(item.packageCbm)).toFixed(3) : '';
    const next: QuoteInput = {
      ...structuredClone(quote),
      currency: item.currency,
      date: quote.date || today,
      validUntil: quote.validUntil || validUntil,
      pricing: { mode: 'margin', rate: item.defaultMarginPct, scope: 'goods' },
      route: {
        ...quote.route,
        loadingPort: item.loadingPort,
      },
      goods: [
        {
          id: 'item-1',
          description: item.productName + (item.hsCode ? ` (HS ${item.hsCode})` : ''),
          quantity: String(qtyNum),
          unit: item.unit || 'pcs',
          unitCost: item.exwUnitPrice,
          ...(item.floorUnitPrice ? { floorUnitPrice: item.floorUnitPrice } : {}),
          currency: item.currency,
          source: '企业基础底价表',
          validUntil,
          status: 'quoted',
        },
      ],
      cargo: {
        ...quote.cargo,
        packages: item.packagingConfirmed ? String(pkgCount) : '',
        grossKg,
        chargeableKg: grossKg,
        cbm,
      },
      conditions: {
        ...quote.conditions,
        packingIncluded: false,
        payment: item.paymentTerms,
        leadTime: item.leadTime,
      },
    };
    setPrefillBanner(
      `已从底价表载入「${item.productName}」（EXW ${item.currency} ${item.exwUnitPrice}/${item.unit}，毛利 ${item.defaultMarginPct}%，起订量 ${item.moq}）。`,
    );
    applyQuote(next, true);
  };

  const runAiPrefillFromCustomer = async (): Promise<void> => {
    if (!quote?.customerId || aiPrefilling) return;
    setAiPrefilling(true);
    try {
      const res = await apiRequest<{ prefill: { input: QuoteInput }; message?: string }>(
        `/companies/${encodeURIComponent(companyId)}/customers/${encodeURIComponent(quote.customerId)}/quote-prefill`,
        { method: 'POST', body: {} },
      );
      if (res.prefill?.input) {
        applyQuote({ ...res.prefill.input, customerId: quote.customerId }, true);
        setPrefillBanner(res.message || '已结合单客 AI 作业档案、客户询盘与市场商务护栏自动预填报价。');
      }
    } catch (cause) {
      setPrefillBanner(cause instanceof Error ? cause.message : 'AI 预填失败，请检查价目表或单客产品绑定');
    } finally {
      setAiPrefilling(false);
    }
  };

  /** 应用新报价内容：编辑入口统一走这里（幂等键同步轮换）。 */
  function applyQuote(next: QuoteInput, markEdited = true): void {
    idempotencyKeyRef.current = crypto.randomUUID();
    setQuote(next);
    setSaveError('');
    if (markEdited) setEdited(true);
  }

  /** 用户编辑入口：含演练算例切换客户时的重置语义（对齐旧系统）。 */
  function handleQuoteChange(next: QuoteInput): void {
    if (quote && template && next.customerId !== quote.customerId && next.simulation) {
      next = { ...structuredClone(template.template), customerId: next.customerId };
    }
    applyQuote(next);
  }

  /* ---- 服务端试算：手动 + 编辑后防抖自动触发 ---- */
  const runCalculate = useCallback(
    async (input: QuoteInput) => {
      const seq = ++calcSeqRef.current;
      setCalculating(true);
      try {
        const payload = await apiRequest<{ calculation: QuoteEvaluation }>(`${base}/calculate`, { method: 'POST', body: input });
        if (seq !== calcSeqRef.current) return;
        calcForRef.current = input;
        setCalculation(payload.calculation);
        setCalcError('');
      } catch (cause) {
        if (seq !== calcSeqRef.current) return;
        setCalcError(cause instanceof Error ? cause.message : '试算请求失败，请稍后重试');
      } finally {
        if (seq === calcSeqRef.current) setCalculating(false);
      }
    },
    [base],
  );

  useEffect(() => {
    if (!quote || !edited || !canWrite) return;
    const timer = setTimeout(() => void runCalculate(quote), 800);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quote, edited, runCalculate]);

  /* ---- 载入演示算例 ---- */
  const loadExample = async (): Promise<void> => {
    if (!quote?.customerId) return;
    setExampleBusy(true);
    setSaveError('');
    try {
      const payload = await apiRequest<QuoteTemplateResponse>(
        `${base}/template?example=1&customerId=${encodeURIComponent(quote.customerId)}`,
      );
      applyQuote(structuredClone(payload.template));
    } catch (cause) {
      setSaveError(cause instanceof Error ? cause.message : '演示算例载入失败');
    } finally {
      setExampleBusy(false);
    }
  };

  /* ---- 新建报价（放弃当前编辑） ---- */
  const { modal } = App.useApp();
  const resetQuote = (): void => {
    if (!template) return;
    const nextParams = new URLSearchParams(searchParams);
    for (const key of ['from', 'customerId', 'opportunityId', 'approvalId']) nextParams.delete(key);
    if (nextParams.toString() !== searchParams.toString()) setSearchParams(nextParams, { replace: true });
    setCopiedOpportunityId('');
    setPrefillBanner('');
    initKeyRef.current = `${companyId}:::`;
    idempotencyKeyRef.current = crypto.randomUUID();
    setQuote({ ...structuredClone(template.template), customerId: customers.length === 1 ? customers[0]!.id : '' });
    calcSeqRef.current += 1;
    setCalculating(false);
    setCalculation(null);
    setCalcError('');
    calcForRef.current = null;
    setSaveError('');
    setEdited(false);
  };

  /* ---- 保存不可变版本 ---- */
  const save = async (): Promise<void> => {
    if (!quote || saving) return;
    setSaving(true);
    setSaveError('');
    try {
      const payload = await apiRequest<{ version: QuoteVersionSnapshot }>(base, {
        method: 'POST',
        body: opportunityId ? { ...quote, opportunityId } : quote,
        headers: { 'idempotency-key': idempotencyKeyRef.current },
      });
      setEdited(false);
      navigate(quotationUrl(companyId, payload.version.id));
    } catch (cause) {
      // QUOTE_INCOMPLETE 携带服务端问题清单：同步进试算面板，用户不用猜。
      if (cause instanceof ApiError && Array.isArray(cause.details)) {
        setCalculation((current) =>
          current
            ? { ...current, ready: false, issues: cause.details as QuoteEvaluation['issues'] }
            : ({
                ready: false,
                issues: cause.details as QuoteEvaluation['issues'],
                warnings: [],
                items: [],
                lines: [],
                computedTotal: null,
              } as QuoteEvaluation),
        );
        calcForRef.current = quote;
      }
      setSaveError(cause instanceof Error ? cause.message : '保存失败，请稍后重试');
      // 保存被拦时问题清单已注入试算面板——用户在长表单里看不到等于没有,自动把它带进视口。
      if (cause instanceof ApiError && Array.isArray(cause.details)) {
        window.setTimeout(() => calcPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
      }
    } finally {
      setSaving(false);
    }
  };

  const selectedCustomer = customers.find((customer) => customer.id === quote?.customerId);
  const calcDirty = calculation !== null && calcForRef.current !== quote;

  if (templateError) {
    return (
      <div className="page-error">
        <p>{templateError}</p>
      </div>
    );
  }
  if (!template || !quote) {
    return (
      <div className="context-skeleton page-skeleton">
        <span />
        <span />
        <span />
      </div>
    );
  }

  const latestVersion = versions[0];
  const exerciseVersion = (v: QuoteVersionSummary) => v.simulation || customers.some((c) => c.id === v.customer?.id && c.exercise);

  return (
    <div className="quote-builder">
      <AssessmentLinkageNote companyId={companyId} target="quotationHint" />
      {/* ---- 已保存版本单行摘要（点击抽屉浏览全部，不再以滚框埋压下方报价编辑器） ---- */}
      <div className="quote-versions-strip">
        <div className="quote-versions-strip-info">
          <strong>已保存报价（{versions.length}）</strong>
          {latestVersion ? (
            <span>
              最新 V{latestVersion.revision} · {latestVersion.customer?.name || '未命名客户'}
              {exerciseVersion(latestVersion) ? '（演示）' : ''} · {latestVersion.term} {latestVersion.currency}{' '}
              {latestVersion.total ?? '—'}（{formatFullTime(latestVersion.createdAt)}）
            </span>
          ) : (
            <span>
              保存后可按版本制单。
              {quote.term === 'SERVICE' ? '服务交付支持报价单、形式发票、商业发票和合同。' : '货物贸易可按需生成 5 类单证。'}
            </span>
          )}
        </div>
        {versions.length > 0 ? (
          <div className="quote-builder-bar-actions">
            {latestVersion ? (
              <Button size="small" onClick={() => navigate(quotationUrl(companyId, latestVersion.id))}>
                查看最新 V{latestVersion.revision}
              </Button>
            ) : null}
            <Button size="small" onClick={() => setVersionsDrawerOpen(true)}>
              全部历史版本（{versions.length}）
            </Button>
          </div>
        ) : null}
      </div>

      {/* ---- 构建器工具行 ---- */}
      <div className="quote-builder-bar">
        <div className="quote-builder-bar-info">
          {opportunityId ? <span className="rg-tag">关联商机</span> : null}
          {quote.simulation ? <span className="rg-tag quote-sim-tag">演示数据</span> : null}
          {selectedCustomer ? (
            <span className="quote-customer-hint">
              当前客户：{selectedCustomer.legalName}
              {selectedCustomer.exercise ? '（演示客户）' : ''}
            </span>
          ) : (
            <span className="quote-customer-hint quote-customer-none">请先选择报价客户，核对后再填写数量和价格</span>
          )}
        </div>
        <div className="quote-builder-bar-actions">
          {selectedCustomer && !selectedCustomer.exercise ? (
            <Button size="small" onClick={() => setBriefDrawerOpen(true)}>
              客户 AI 档案与报价约束
            </Button>
          ) : null}
          {quote.term !== 'SERVICE' && selectedCustomer && !selectedCustomer.exercise && canWrite ? (
            <Button size="small" type="primary" loading={aiPrefilling} onClick={() => void runAiPrefillFromCustomer()}>
              AI 按客户询盘预填
            </Button>
          ) : null}
          {quote.term !== 'SERVICE' && catalog.length > 0 && canWrite ? (
            <Select<string>
              size="small"
              placeholder="从底价表一键填入"
              aria-label="从底价表一键填入"
              style={{ minWidth: 180 }}
              value={null}
              options={catalog.map((c) => ({
                value: c.id,
                label: `${c.productName}（${c.currency} ${c.exwUnitPrice}/${c.unit}）`,
              }))}
              onChange={(val) => {
                if (typeof val === 'string') applyCatalogItem(val);
              }}
            />
          ) : null}
          {/* FE-10：空价目表时带价入口不能整个消失——留引导入口，否则用户无从得知「价格只能手输」是因价目表未建。 */}
          {quote.term !== 'SERVICE' && catalog.length === 0 && canWrite ? (
            <Button size="small" type="dashed" onClick={() => navigate(quotationUrl(companyId, '', { view: 'catalog' }))}>
              先维护基础价目表，报价即可一键带价
            </Button>
          ) : null}
          {selectedCustomer?.exercise ? (
            <Button size="small" loading={exampleBusy} onClick={() => void loadExample()}>
              载入演示算例
            </Button>
          ) : null}
          <Button
            size="small"
            disabled={saving || aiPrefilling || exampleBusy}
            onClick={() => {
              if (!edited) return resetQuote();
              modal.confirm({
                title: '新建空白报价？',
                content: '当前未保存的编辑内容将丢失，已保存的报价版本不受影响。',
                okText: '放弃编辑并新建',
                cancelText: '继续编辑',
                onOk: resetQuote,
              });
            }}
          >
            新建空白报价
          </Button>
        </div>
      </div>

      {prefillBanner ? <Alert type="info" title={prefillBanner} showIcon closable onClose={() => setPrefillBanner('')} /> : null}
      {saveError && !calculation ? <Alert type="error" title={saveError} showIcon /> : null}

      {/* ---- 表单 + 试算面板（直达首屏） ---- */}
      <div className="quote-layout">
        <QuotationEditor
          companyId={companyId}
          value={quote}
          onChange={handleQuoteChange}
          meta={{ terms: template.terms, currencies: template.currencies, bases: template.bases }}
          customers={customers}
          customerLocked={Boolean(opportunityId)}
          calculationLines={calcDirty ? undefined : calculation?.lines}
        />
        <div className="quote-preview-stack">
          <DocumentPreview
            input={quote}
            result={calcDirty ? null : calculation}
            seller={workspace.companyName}
            buyer={customers.find((c) => c.id === quote.customerId)?.legalName ?? ''}
          />
          <div ref={calcPanelRef}>
            <CalculatePanel
              calculation={calculation}
              calculating={calculating}
              calcError={calcError}
              dirty={calcDirty}
              canWrite={canWrite}
              saving={saving}
              saveError={saveError}
              onCalculate={() => void runCalculate(quote)}
              onSave={() => void save()}
            />
          </div>
        </div>
      </div>

      <Drawer
        open={versionsDrawerOpen}
        title={`已保存报价版本（${versions.length}）`}
        size="min(560px, 100vw)"
        onClose={() => setVersionsDrawerOpen(false)}
      >
        <ul className="quote-versions">
          {versions.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                className="quote-version-link"
                onClick={() => {
                  setVersionsDrawerOpen(false);
                  navigate(quotationUrl(companyId, item.id));
                }}
              >
                <span className="quote-version-num">V{item.revision}</span>
                <div className="quote-version-main">
                  <p>{item.customer?.name || '未命名客户'}</p>
                  <small>
                    {item.term} · {formatFullTime(item.createdAt)}
                    {exerciseVersion(item) ? ' · 演示' : ''}
                  </small>
                </div>
                <b className="quote-version-total">
                  {item.currency} {item.total ?? '—'}
                </b>
              </button>
            </li>
          ))}
        </ul>
      </Drawer>

      <Drawer
        open={briefDrawerOpen && Boolean(selectedCustomer && !selectedCustomer.exercise)}
        title={selectedCustomer ? `${selectedCustomer.legalName} · AI 作业档案与报价约束` : '客户 AI 档案'}
        size="min(780px, 100vw)"
        onClose={() => setBriefDrawerOpen(false)}
      >
        {selectedCustomer && !selectedCustomer.exercise ? (
          <BuyerAiBriefPanel companyId={companyId} customerId={selectedCustomer.id} canWrite={canWrite} />
        ) : null}
      </Drawer>
    </div>
  );
}

/* ---------- 页面装配 ---------- */

export function QuotationPage() {
  const { id } = useParams<{ id: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const [workspace, setWorkspace] = useState<WorkspaceState>({ kind: 'loading' });

  const { role } = useWorkspace();
  const companyParam = searchParams.get('company') ?? '';
  const orderView = !id && searchParams.get('view') === 'orders';
  const catalogView = !id && searchParams.get('view') === 'catalog';
  const canWrite = ['OWNER', 'ADMIN', 'OPERATOR'].includes(role);

  const load = useCallback(async () => {
    setWorkspace({ kind: 'loading' });
    try {
      const payload = await apiRequest('/workspace/open', { method: 'POST', body: companyParam ? { companyId: companyParam } : {} });
      const company = pick(payload, 'company');
      const companyId = asString(pick(company, 'id'));
      if (!companyId) throw new Error('尚未建立企业工作区，请先在对话中完善企业资料');
      const companies = asArray(pick(payload, 'companies'))
        .filter(isRecord)
        .map((entry) => ({ id: asString(entry.id), name: asString(entry.name) || asString(entry.legalName) || '企业' }))
        .filter((entry) => entry.id);
      setWorkspace({
        kind: 'ready',
        companyId,
        companyName: asString(pick(company, 'name')) || asString(pick(company, 'legalName')) || '当前企业',
        companies,
        customers: parseCustomers(payload),
      });
    } catch (cause) {
      setWorkspace({ kind: 'error', message: cause instanceof Error ? cause.message : '工作区加载失败' });
    }
  }, [companyParam]);

  useEffect(() => {
    void load();
  }, [load]);

  const activeCompanyId = workspace.kind === 'ready' ? workspace.companyId : companyParam;

  const companySelector =
    workspace.kind === 'ready' && workspace.companies.length > 1 ? (
      <Select
        size="small"
        value={workspace.companyId}
        options={workspace.companies.map((entry) => ({ value: entry.id, label: entry.name }))}
        onChange={(next) => {
          const params = new URLSearchParams({ company: next });
          if (orderView) params.set('view', 'orders');
          else if (catalogView) params.set('view', 'catalog');
          if (id) navigate(`/quotation?${params}`, { replace: true });
          else setSearchParams(params, { replace: true });
        }}
      />
    ) : null;

  return (
    <PageShell
      page={id ? { page: 'quotation', versionId: id } : undefined}
      wide
      title={id ? '报价、订单与单证' : orderView ? '订单履约' : catalogView ? '基础价目表' : '报价与外贸单证'}
      subtitle={
        id
          ? '单证使用这份报价的商品和金额，支持直接导出正式 PDF。要改价，请复制并保存为新版本。'
          : orderView
            ? '查看出运、收款与复购待办。'
            : catalogView
              ? '维护标准出厂底价与包装参数，托管系统收到询盘时自动预填基准试算。'
              : '计算报价并保存不可变版本。'
      }
      actions={
        <div className="quote-page-actions">
          {companySelector}
          {!catalogView ? (
            <Button size="small" onClick={() => navigate(quotationUrl(activeCompanyId, '', { view: 'catalog' }))}>
              基础价目表
            </Button>
          ) : null}
          {!orderView ? (
            <Button size="small" onClick={() => navigate(quotationUrl(activeCompanyId, '', { view: 'orders' }))}>
              订单履约
            </Button>
          ) : null}
          {id || orderView || catalogView ? (
            <Button size="small" onClick={() => navigate(quotationUrl(activeCompanyId))}>
              返回报价与外贸单证
            </Button>
          ) : null}
        </div>
      }
    >
      {workspace.kind === 'loading' ? (
        <div className="context-skeleton page-skeleton">
          <span />
          <span />
          <span />
        </div>
      ) : null}

      {workspace.kind === 'error' ? (
        <div className="page-error">
          <p>{workspace.message}</p>
          <button type="button" className="rg-btn rg-btn-sm" onClick={() => void load()}>
            重试
          </button>
        </div>
      ) : null}

      {workspace.kind === 'ready' ? (
        id ? (
          <VersionDetail
            companyId={workspace.companyId}
            versionId={id}
            customers={workspace.customers}
            canWrite={canWrite}
            onCopy={() => navigate(quotationUrl(workspace.companyId, '', { from: id }))}
          />
        ) : orderView ? (
          <TradeOrdersIndex key={workspace.companyId} companyId={workspace.companyId} canWrite={canWrite} />
        ) : catalogView ? (
          <PriceCatalogPanel key={workspace.companyId} companyId={workspace.companyId} canWrite={canWrite} />
        ) : (
          <BuilderView workspace={workspace} companyId={workspace.companyId} customers={workspace.customers} />
        )
      ) : null}
    </PageShell>
  );
}
