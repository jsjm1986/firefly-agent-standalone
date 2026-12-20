/**
 * 报价版本详情 + 贸易单证区。
 *
 * 版本是不可变快照：本组件只读渲染 input/result，不提供任何就地修改；
 * 「复制为新报价」把 input 带回构建器形成新版本。
 * 单证：五类（报价单/形式发票/商业发票/装箱单/销售合同），必填校验规则
 * 与服务端 422 文案一致；生成后可预览（iframe）与下载 HTML。
 */
import { Alert, App, Button, Input, Modal, Select } from 'antd';
import { useCallback, useEffect, useState } from 'react';
import { apiRequest, getToken } from '../api/client';
import { MiniTable } from '../components/registry/shared';
import { formatFullTime } from '../utils/time';
import { buildDocumentHtml, downloadDocumentHtml, emptyDocumentForm, validateDocumentForm, type DocumentFormData } from './document';
import { COST_STATUS_ZH, DOC_TYPE_ZH, TERM_META, type QuoteVersionSnapshot, type TradeDocument, type TradeDocumentType } from './types';
import { TradeOrdersPanel, useTradeOrders, type TradeOrder } from './TradeOrders';

const DOC_TYPES: TradeDocumentType[] = ['QUOTATION', 'PI', 'INVOICE', 'PACKING', 'CONTRACT'];

/* ---------- 单证表单 ---------- */

function DocumentPanel({
  companyId,
  version,
  orders,
  onGenerated,
}: {
  companyId: string;
  version: QuoteVersionSnapshot;
  orders: TradeOrder[];
  onGenerated: (doc: TradeDocument) => void;
}) {
  const [form, setForm] = useState<DocumentFormData>(() => emptyDocumentForm());
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [orderId, setOrderId] = useState('');
  const order = orders.find((item) => item.id === orderId);

  const patch = (key: keyof DocumentFormData, value: string): void => {
    setForm((current) => ({ ...current, [key]: value }));
    setError('');
  };

  const submit = async (): Promise<void> => {
    const issue = validateDocumentForm(form);
    if (issue) {
      setError(issue);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const payload = await apiRequest<{ document: TradeDocument }>(
        `/companies/${encodeURIComponent(companyId)}/quotations/${encodeURIComponent(version.id)}/documents`,
        {
          method: 'POST',
          body: { ...form, ...(order ? { orderId: order.id } : {}) },
        },
      );
      onGenerated(payload.document);
      setForm(emptyDocumentForm());
      setOrderId('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '单证生成失败，请稍后重试');
    } finally {
      setBusy(false);
    }
  };

  const showOrder = form.type === 'CONTRACT' || form.type === 'INVOICE' || form.type === 'PACKING';
  const showShipment = form.type === 'INVOICE' || form.type === 'PACKING';
  const showPacking = form.type === 'PACKING';
  const showTerms = form.type === 'CONTRACT';
  const showBank = form.type === 'PI';

  return (
    <div className="quote-docs-editor">
      <div className="qf-grid">
        <label className="qf">
          <span className="qf-label">单证类型</span>
          <Select
            value={form.type}
            options={DOC_TYPES.filter((t) => version.input.term !== 'SERVICE' || t !== 'PACKING').map((value) => ({
              value,
              label: DOC_TYPE_ZH[value],
            }))}
            onChange={(next) => {
              setOrderId('');
              setForm({ ...emptyDocumentForm(), type: next });
            }}
          />
        </label>
        {showOrder && orders.length ? (
          <label className="qf">
            <span className="qf-label">使用已登记订单</span>
            <Select
              allowClear
              value={orderId || undefined}
              options={orders.map((item) => ({ value: item.id, label: item.orderRef }))}
              onChange={(value) => {
                setOrderId(value ?? '');
                setForm((current) => ({ ...current, orderRef: orders.find((item) => item.id === value)?.orderRef ?? '', shipmentRef: '' }));
              }}
            />
          </label>
        ) : null}
        {showOrder ? (
          <label className="qf qf-wide">
            <span className="qf-label">
              已确认订单 / 双方记录<em className="qf-required">*</em>
            </span>
            <Input
              value={form.orderRef}
              readOnly={Boolean(order)}
              placeholder="真实订单号或双方确认记录"
              onChange={(event) => patch('orderRef', event.target.value)}
            />
          </label>
        ) : null}
        {showShipment ? (
          <label className="qf qf-wide">
            <span className="qf-label">
              本批交付依据<em className="qf-required">*</em>
            </span>
            {order ? (
              <Select
                value={form.shipmentRef || undefined}
                placeholder="选择已登记的交付凭据"
                options={order.entries
                  .filter((entry) => entry.type === 'SHIPMENT')
                  .map((entry) => ({ value: entry.reference, label: entry.reference }))}
                onChange={(value) => patch('shipmentRef', value)}
              />
            ) : (
              <Input
                value={form.shipmentRef}
                placeholder="本批全部报价项目的交付依据"
                onChange={(event) => patch('shipmentRef', event.target.value)}
              />
            )}
          </label>
        ) : null}
        {showPacking ? (
          <>
            <label className="qf">
              <span className="qf-label">
                实际包装件数<em className="qf-required">*</em>
              </span>
              <Input value={form.packages} inputMode="numeric" onChange={(event) => patch('packages', event.target.value)} />
            </label>
            <label className="qf">
              <span className="qf-label">
                净重（kg）<em className="qf-required">*</em>
              </span>
              <Input value={form.netKg} inputMode="decimal" onChange={(event) => patch('netKg', event.target.value)} />
            </label>
            <label className="qf">
              <span className="qf-label">
                毛重（kg）<em className="qf-required">*</em>
              </span>
              <Input value={form.grossKg} inputMode="decimal" onChange={(event) => patch('grossKg', event.target.value)} />
            </label>
            <label className="qf qf-wide">
              <span className="qf-label">
                唛头及包装明细<em className="qf-required">*</em>
              </span>
              <Input value={form.marks} onChange={(event) => patch('marks', event.target.value)} />
            </label>
          </>
        ) : null}
        {showTerms ? (
          <label className="qf qf-wide">
            <span className="qf-label">
              双方确认的条款及依据<em className="qf-required">*</em>
            </span>
            <Input.TextArea rows={2} value={form.terms} onChange={(event) => patch('terms', event.target.value)} />
          </label>
        ) : null}
        {showBank ? (
          <label className="qf qf-wide">
            <span className="qf-label">付款资料（选填）</span>
            <Input.TextArea rows={2} value={form.bank} onChange={(event) => patch('bank', event.target.value)} />
          </label>
        ) : null}
      </div>
      {error ? <Alert type="error" title={error} showIcon /> : null}
      <Button type="primary" loading={busy} onClick={() => void submit()}>
        生成单证草稿
      </Button>
    </div>
  );
}

/* ---------- 版本详情 ---------- */

export function VersionDetail({
  companyId,
  versionId,
  customers,
  canWrite,
  onCopy,
}: {
  companyId: string;
  versionId: string;
  customers: readonly { id: string; exercise: boolean }[];
  canWrite: boolean;
  onCopy: () => void;
}) {
  const { message } = App.useApp();
  const [version, setVersion] = useState<QuoteVersionSnapshot | null>(null);
  const [picked, selectDocs] = useState<string[]>([]);
  const [exporting, toggleExport] = useState(false);
  useEffect(() => selectDocs([]), [versionId, companyId]);
  async function downloadBundle() {
    if (!version || !picked.length || exporting) return;
    toggleExport(true);
    try {
      const response = await fetch('/api/v1/companies/' + companyId + '/quotations/' + version.id + '/documents/bundle', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + getToken(), 'content-type': 'application/json' },
        body: JSON.stringify({ ids: picked }),
      });
      if (!response.ok || !response.headers.get('content-type')?.includes('application/zip'))
        throw new Error('打包失败，请重新核对报价版本与所选单证。');
      const href = URL.createObjectURL(await response.blob());
      const a = document.createElement('a');
      a.href = href;
      a.download = '单证-V' + version.revision + '.zip';
      a.click();
      setTimeout(() => URL.revokeObjectURL(href), 2000);
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      toggleExport(false);
    }
  }
  const [documents, setDocuments] = useState<TradeDocument[]>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorText, setErrorText] = useState('');
  const [preview, setPreview] = useState<{ title: string; html: string } | null>(null);
  const [docsKey, setDocsKey] = useState(0);
  const [sendOpen, setSendOpen] = useState(false);
  const [sendSubject, setSendSubject] = useState('');
  const [sendBody, setSendBody] = useState('');
  const [sendingEmail, setSendingEmail] = useState(false);
  const orders = useTradeOrders(companyId);

  const load = useCallback(async () => {
    setState('loading');
    try {
      const versionPayload = await apiRequest<{ version: QuoteVersionSnapshot }>(
        `/companies/${encodeURIComponent(companyId)}/quotations/${encodeURIComponent(versionId)}`,
      );
      setVersion(versionPayload.version);
      setState('ready');
    } catch (cause) {
      setErrorText(cause instanceof Error ? cause.message : '报价版本加载失败');
      setState('error');
    }
  }, [companyId, versionId]);

  // 单证独立静默刷新：生成新单证后不回骨架态，避免打断预览交互。
  const loadDocuments = useCallback(async () => {
    try {
      const payload = await apiRequest<{ items: TradeDocument[] }>(
        `/companies/${encodeURIComponent(companyId)}/quotations/${encodeURIComponent(versionId)}/documents`,
      );
      setDocuments(Array.isArray(payload.items) ? payload.items : []);
    } catch {
      // 单证列表刷新失败不打断版本详情主内容。
    }
  }, [companyId, versionId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    void loadDocuments();
  }, [loadDocuments, docsKey]);

  if (state === 'loading') {
    return (
      <div className="context-skeleton page-skeleton">
        <span />
        <span />
        <span />
      </div>
    );
  }
  if (state === 'error' || !version) {
    return (
      <div className="page-error">
        <p>{errorText || '未找到该报价版本'}</p>
        <button type="button" className="rg-btn rg-btn-sm" onClick={() => void load()}>
          重试
        </button>
      </div>
    );
  }

  const { input, result } = version;
  const meta = TERM_META[input.term];
  const customerName = version.customer?.name ?? '';
  const exercise = input.simulation || customers.some((c) => c.id === input.customerId && c.exercise);
  const displayVersion = exercise && !input.simulation ? { ...version, input: { ...input, simulation: true } } : version;
  const canTransact = !exercise && Boolean(input.customerId);
  const warnings = result?.warnings ?? [];
  const activeLines = (result?.lines ?? []).filter((line) => line.active);
  const inactiveLines = (result?.lines ?? []).filter((line) => !line.active);
  const insurance = result?.insurance;

  const openSendModal = (): void => {
    const defaultSubject = `Official Quotation V${version.revision} (${input.term} ${input.currency} ${result?.computedTotal ?? 'TBD'})`;
    const goodsLines = (input.goods ?? []).map((g, idx) => `${idx + 1}. ${g.description} — Qty: ${g.quantity} ${g.unit}`).join('\n');
    const defaultBody = [
      `Dear ${customerName || 'Partner'} Team,`,
      '',
      `Please find below our formal quotation (Revision V${version.revision}) for your review:`,
      '',
      `Trade Term: ${input.term}`,
      `Total Amount: ${input.currency} ${result?.computedTotal ?? 'TBD'}`,
      input.validUntil ? `Valid Until: ${input.validUntil}` : '',
      input.conditions?.leadTime ? `Lead Time: ${input.conditions.leadTime}` : '',
      input.conditions?.payment ? `Payment Terms: ${input.conditions.payment}` : '',
      goodsLines ? `\nItems:\n${goodsLines}` : '',
      '',
      'Please let us know if you need any technical datasheet, sample arrangement, or proforma invoice.',
      '',
      'Best regards,',
    ]
      .filter((line) => line !== '')
      .join('\n');
    setSendSubject(defaultSubject);
    setSendBody(defaultBody);
    setSendOpen(true);
  };

  const sendQuoteEmail = async (): Promise<void> => {
    if (!version || sendingEmail) return;
    setSendingEmail(true);
    try {
      const res = await apiRequest<{ sent: boolean; toEmail: string; transport: string }>(
        `/companies/${encodeURIComponent(companyId)}/quotations/${encodeURIComponent(version.id)}/send-email`,
        {
          method: 'POST',
          body: {
            ...(sendSubject.trim() ? { subject: sendSubject.trim() } : {}),
            ...(sendBody.trim() ? { body: sendBody.trim() } : {}),
          },
        },
      );
      message.success(`正式报价单已通过企业邮箱发出至 ${res.toEmail}，并已同步记入客户会话`);
      setSendOpen(false);
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '发送报价邮件失败，请检查企业邮箱配置');
    } finally {
      setSendingEmail(false);
    }
  };

  return (
    <div className="quote-version">
      <section className="quote-head-card">
        <div className="quote-head-main">
          <h2>
            {customerName || '报价版本'} <span className="quote-version-v">V{version.revision}</span>
          </h2>
          <div className="quote-head-meta">
            <span className="rg-tag">{input.term}</span>
            <span className="rg-tag rg-tag-soft">{input.currency}</span>
            {exercise ? <span className="rg-tag quote-sim-tag">演练 · 不可外发或登记实际订单</span> : null}
            <span>保存于 {formatFullTime(version.createdAt)}</span>
            {meta ? (
              <span>
                {meta.label}
                {input.term !== 'SERVICE' && ' · Incoterms® 2020'}
              </span>
            ) : null}
          </div>
        </div>
        <div className="quote-head-side">
          <strong className="quote-head-total">
            {input.currency} {result?.computedTotal ?? '—'}
          </strong>
          {canWrite && canTransact ? (
            <Button size="small" type="primary" onClick={openSendModal}>
              预览并发送报价邮件
            </Button>
          ) : null}
          <Button size="small" onClick={onCopy}>
            复制为新报价
          </Button>
        </div>
      </section>

      <Modal
        title={`预览并发送正式报价邮件 V${version.revision}`}
        open={sendOpen}
        width={620}
        onCancel={() => setSendOpen(false)}
        onOk={() => void sendQuoteEmail()}
        okText="确认发送"
        cancelText="取消"
        confirmLoading={sendingEmail}
      >
        <p style={{ marginBottom: 10, fontSize: 12.5, color: 'var(--muted)' }}>
          发送前将检查 <strong>{customerName || '目标买家'}</strong> 的邮箱和发送权限。成功后记入统一会话，安排 3
          天后跟进。发送前可自由修改主题与正文语种：
        </p>
        <div style={{ display: 'grid', gap: 10 }}>
          <Input value={sendSubject} onChange={(e) => setSendSubject(e.target.value)} placeholder="邮件主题" />
          <Input.TextArea rows={10} value={sendBody} onChange={(e) => setSendBody(e.target.value)} placeholder="完整报价邮件正文" />
        </div>
      </Modal>

      {warnings.length > 0 ? (
        <section className="quote-section">
          <h3>提示</h3>
          <ul className="quote-warning-list">
            {warnings.map((warning, index) => (
              <li key={index}>{warning.message}</li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="quote-section">
        <h3>产品明细</h3>
        <MiniTable
          columns={[
            { key: 'description', title: '产品' },
            { key: 'quantity', title: '数量' },
            { key: 'unit', title: '单位' },
            { key: 'unitPrice', title: '单价' },
            { key: 'amount', title: '金额' },
          ]}
          rows={(result?.items ?? []).map((item) => ({
            description: item.description,
            quantity: item.quantity,
            unit: item.unit,
            unitPrice: item.unitPrice ?? '—',
            amount: item.amount ? `${input.currency} ${item.amount}` : '—',
          }))}
          emptyText="无产品行"
        />
        {result?.goodsSubtotal ? (
          <p className="quote-subtotal-line">
            {input.term === 'SERVICE' ? '服务' : '货物'}小计 {input.currency} {result.goodsSubtotal}
          </p>
        ) : null}
      </section>

      <section className="quote-section">
        <h3>费用明细</h3>
        {activeLines.length > 0 ? (
          <MiniTable
            columns={[
              { key: 'label', title: '费用项目' },
              { key: 'status', title: '状态' },
              { key: 'original', title: '原始报价' },
              { key: 'amount', title: '计入金额' },
            ]}
            rows={activeLines.map((line) => ({
              label: line.label,
              status: COST_STATUS_ZH[line.status] ?? line.status,
              original:
                line.status === 'included'
                  ? `包含于${line.includedIn === 'goods' ? '货物售价' : line.includedIn}`
                  : line.originalRate
                    ? `${line.originalCurrency} ${line.originalRate}${line.billedQuantity ? ` × ${line.billedQuantity}` : ''}`
                    : '—',
              amount: line.amount !== null && line.amount !== undefined ? `${input.currency} ${line.amount}` : '—',
            }))}
            emptyText="无计入费用"
          />
        ) : (
          <div className="rg-empty">本术语下无卖方承担的物流费用。</div>
        )}
        {result?.logisticsSubtotal ? (
          <p className="quote-subtotal-line">
            物流费用小计 {input.currency} {result.logisticsSubtotal}
          </p>
        ) : null}
        {inactiveLines.length > 0 ? (
          <p className="quote-inactive-line">术语外不计入：{inactiveLines.map((line) => line.label).join('、')}</p>
        ) : null}
        {insurance ? (
          <div className="quote-insurance-summary">
            <span className="rg-section-label">保险</span>
            <p>
              保费{' '}
              {insurance.premium !== null && insurance.premium !== undefined
                ? `${input.currency} ${insurance.premium}`
                : insurance.includedIn
                  ? '已包含在其他费用'
                  : '—'}
              {insurance.insuredAmount ? ` · 保额 ${input.currency} ${insurance.insuredAmount}（${insurance.multiplier}%）` : ''} · ICC(
              {insurance.coverage})
            </p>
          </div>
        ) : null}
      </section>

      <section className="quote-section">
        <h3>金额汇总</h3>
        <div className="rg-kv-grid quote-kv">
          <div className="rg-kv-item">
            <span className="rg-kv-label">报价合计</span>
            <span className="rg-kv-value">
              {input.currency} {result?.computedTotal ?? '—'}
            </span>
          </div>
          {result?.profit !== null && result?.profit !== undefined ? (
            <div className="rg-kv-item">
              <span className="rg-kv-label">预期毛利</span>
              <span className="rg-kv-value">
                {input.currency} {result.profit}
              </span>
              {result.dealMargin ? <span className="rg-kv-hint">毛利率 {result.dealMargin}%</span> : null}
            </div>
          ) : null}
          <div className="rg-kv-item">
            <span className="rg-kv-label">报价日期</span>
            <span className="rg-kv-value">{input.date}</span>
          </div>
          <div className="rg-kv-item">
            <span className="rg-kv-label">有效期至</span>
            <span className="rg-kv-value">{input.validUntil}</span>
          </div>
        </div>
      </section>

      <section className="quote-section">
        <h3>交易参数</h3>
        <div className="rg-kv-grid quote-kv">
          {result?.namedPlace ? (
            <div className="rg-kv-item">
              <span className="rg-kv-label">{meta?.placeLabel ?? '指定地点'}</span>
              <span className="rg-kv-value">{result.namedPlace}</span>
            </div>
          ) : null}
          {input.shipmentDate ? (
            <div className="rg-kv-item">
              <span className="rg-kv-label">预计交付日</span>
              <span className="rg-kv-value">{input.shipmentDate}</span>
            </div>
          ) : null}
          <div className="rg-kv-item">
            <span className="rg-kv-label">付款条款</span>
            <span className="rg-kv-value">{input.conditions.payment}</span>
          </div>
          <div className="rg-kv-item">
            <span className="rg-kv-label">交付条件</span>
            <span className="rg-kv-value">{input.conditions.leadTime}</span>
          </div>
          {input.route.loadingPort ? (
            <div className="rg-kv-item">
              <span className="rg-kv-label">装运港</span>
              <span className="rg-kv-value">{input.route.loadingPort}</span>
            </div>
          ) : null}
          {input.route.destinationPort ? (
            <div className="rg-kv-item">
              <span className="rg-kv-label">目的港</span>
              <span className="rg-kv-value">{input.route.destinationPort}</span>
            </div>
          ) : null}
          {input.term !== 'SERVICE' && input.cargo?.packages ? (
            <div className="rg-kv-item">
              <span className="rg-kv-label">装运参数</span>
              <span className="rg-kv-value">
                {input.cargo.packages} 件{input.cargo.grossKg ? ` · 毛重 ${input.cargo.grossKg}kg` : ''}
                {input.cargo.cbm ? ` · ${input.cargo.cbm}m³` : ''}
              </span>
            </div>
          ) : null}
        </div>
        {input.conditions.exclusions ? <p className="quote-exclusions">除外责任：{input.conditions.exclusions}</p> : null}
        {input.notes ? <p className="quote-exclusions">内部备注：{input.notes}</p> : null}
      </section>

      <TradeOrdersPanel companyId={companyId} quoteId={versionId} canWrite={canWrite} canCreate={canTransact} state={orders} />
      <section className="quote-section">
        <h3>贸易单证</h3>
        <p className="quote-section-note">按这份报价填写单证信息。分批交付时请选择对应批次，生成后可预览或下载。</p>
        {canWrite ? (
          <DocumentPanel
            companyId={companyId}
            version={version}
            orders={orders.items.filter((order) => order.quoteId === versionId)}
            onGenerated={(doc) => {
              setDocsKey((value) => value + 1);
              setPreview({ title: `${DOC_TYPE_ZH[doc.type] ?? doc.type} 预览`, html: buildDocumentHtml(doc, displayVersion) });
            }}
          />
        ) : null}
        {documents.length > 0 ? (
          <>
            <div className="wb-ui flex gap-2 items-center flex-wrap">
              <button
                type="button"
                className="btn-outline"
                onClick={() => selectDocs(picked.length ? [] : documents.slice(0, 25).map((d) => d.id))}
              >
                {picked.length ? '清空选择' : documents.length > 25 ? '选择前 25 份' : '全选本版本'}
              </button>
              <button type="button" className="btn-primary" disabled={!picked.length || exporting} onClick={downloadBundle}>
                {exporting ? '正在打包…' : '打包下载 PDF（' + picked.length + '）'}
              </button>
              <span className="wb-muted">仅打包已生成的单证，请核对交付批次。</span>
            </div>
            <ul className="quote-doc-list">
              {documents.map((doc) => (
                <li key={doc.id}>
                  <input
                    type="checkbox"
                    aria-label={'选择' + DOC_TYPE_ZH[doc.type] + ' ' + doc.id.slice(0, 8)}
                    checked={picked.includes(doc.id)}
                    disabled={exporting || (!picked.includes(doc.id) && picked.length >= 25)}
                    onChange={(e) => selectDocs(e.target.checked ? [...picked, doc.id] : picked.filter((v) => v !== doc.id))}
                  />
                  <div className="quote-doc-main">
                    <strong>{DOC_TYPE_ZH[doc.type] ?? doc.type}</strong>
                    <small>
                      {formatFullTime(doc.createdAt)}
                      {doc.shipmentRef && ' · ' + doc.shipmentRef}
                      {doc.shipmentTotal && ' · ' + input.currency + ' ' + doc.shipmentTotal}
                      {exercise || doc.simulation ? ' · 演练' : ''} · {doc.id.slice(0, 8)}
                    </small>
                  </div>
                  <span className="quote-doc-actions">
                    <button
                      type="button"
                      className="rg-btn rg-btn-sm"
                      onClick={() =>
                        setPreview({ title: `${DOC_TYPE_ZH[doc.type] ?? doc.type} 预览`, html: buildDocumentHtml(doc, displayVersion) })
                      }
                    >
                      预览
                    </button>
                    <button
                      type="button"
                      className="rg-btn rg-btn-sm rg-btn-primary"
                      onClick={() => {
                        const token = getToken();
                        const url = `/api/v1/companies/${encodeURIComponent(companyId)}/quotations/${encodeURIComponent(version.id)}/documents/${encodeURIComponent(doc.id)}/pdf`;
                        void fetch(url, { headers: token ? { authorization: `Bearer ${token}` } : {} })
                          .then((r) => {
                            if (!r.ok) throw new Error('PDF 生成失败');
                            return r.blob();
                          })
                          .then((blob) => {
                            const href = URL.createObjectURL(blob);
                            const a = document.createElement('a');
                            a.href = href;
                            a.download = `${DOC_TYPE_ZH[doc.type] ?? doc.type}-V${version.revision}-${doc.id.slice(0, 8)}.pdf`;
                            a.click();
                            setTimeout(() => URL.revokeObjectURL(href), 1500);
                          })
                          .catch((err) => {
                            message.error(err instanceof Error ? err.message : 'PDF 下载失败，请稍后重试');
                          });
                      }}
                    >
                      下载 PDF
                    </button>
                    <button
                      type="button"
                      className="rg-btn rg-btn-sm"
                      onClick={() => downloadDocumentHtml(doc, displayVersion, DOC_TYPE_ZH[doc.type] ?? doc.type)}
                    >
                      下载 HTML
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <div className="rg-empty">尚未生成单证。</div>
        )}
      </section>

      <Modal open={preview !== null} title={preview?.title} width="min(880px, 96vw)" footer={null} onCancel={() => setPreview(null)}>
        {preview ? <iframe className="quote-doc-preview" title="单证预览" srcDoc={preview.html} /> : null}
      </Modal>
    </div>
  );
}
