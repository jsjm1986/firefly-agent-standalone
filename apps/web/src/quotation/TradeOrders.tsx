import { Alert, Button, Checkbox, Form, Input, Modal, Select, Space, Tag } from 'antd';
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { quotationUrl, useWorkspace } from '../WorkspaceScope';
import { apiRequest } from '../api/client';

export type TradeEntry = {
  type: 'SHIPMENT' | 'PAYMENT' | 'REPURCHASE' | 'REVERSAL';
  reason?: string;
  paymentRef?: string;
  items?: Array<{ id: string; quantity: string; amount: string }>;
  reference: string;
  occurredOn: string;
  amount?: string;
  final?: boolean;
};
type Deadlines = { shipDueAt: string | null; paymentDueAt: string | null; repurchaseAt: string | null };
export type TradeOrder = Deadlines & {
  service?: boolean;
  id: string;
  quoteId: string;
  orderRef: string;
  confirmation: string;
  revision: number;
  currency: string;
  total: string;
  received: string;
  shipped: boolean;
  paid: boolean;
  repurchase: boolean;
  goods: Array<{ id: string; quantity: string; description: string; unit: string; amount: string }>;
  overpaid: string;
  balance: string;
  entries: TradeEntry[];
  due: string[];
};
const ENTRY_LABELS = { SHIPMENT: '交付', PAYMENT: '到账', REPURCHASE: '复购跟进', REVERSAL: '冲销误登记收款' };
const DEADLINES = [
  { name: 'shipDueAt', label: '承诺交付日期' },
  { name: 'paymentDueAt', label: '约定收款日期' },
  { name: 'repurchaseAt', label: '复购跟进日期' },
] as const;
type Editor = { type: 'order' } | { type: 'entry' | 'schedule'; order: TradeOrder };

export function useTradeOrders(companyId: string) {
  const [clock, setClock] = useState({ today: '', timeZone: '' });
  const [items, setItems] = useState<TradeOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const base = `/companies/${encodeURIComponent(companyId)}/trade-orders`;
  const load = useCallback(async () => {
    try {
      const data = await apiRequest<{ items: TradeOrder[]; timeZone: string; today: string }>(base);
      setClock({ timeZone: data.timeZone, today: data.today });
      setItems(data.items);
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '订单加载失败');
    } finally {
      setLoading(false);
    }
  }, [base]);
  useEffect(() => {
    setItems([]);
    setLoading(true);
    void load();
  }, [load]);
  return { items, loading, error, load, base, ...clock };
}

export function TradeOrdersIndex({ companyId, canWrite }: { companyId: string; canWrite: boolean }) {
  const state = useTradeOrders(companyId);
  return <TradeOrdersPanel companyId={companyId} canWrite={canWrite} state={state} />;
}

export function TradeOrdersPanel({
  companyId,
  quoteId,
  canWrite,
  canCreate = false,
  state,
}: {
  companyId: string;
  quoteId?: string;
  canWrite: boolean;
  canCreate?: boolean;
  state: ReturnType<typeof useTradeOrders>;
}) {
  const { items, load, base, loading, error, timeZone, today } = state;
  const { role } = useWorkspace();
  const [editor, setEditor] = useState<Editor>();
  const [entryType, setEntryType] = useState<TradeEntry['type']>('SHIPMENT');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [form] = Form.useForm();
  const [dueOnly, setDueOnly] = useState(false);

  const open = (target: Editor) => {
    form.resetFields();
    setSaveError('');
    setEntryType('SHIPMENT');
    if (target.type === 'entry')
      form.setFieldsValue({ entryType: 'SHIPMENT', occurredOn: today, final: !target.order.entries.some((e) => e.type === 'SHIPMENT') });
    if (target.type === 'schedule') form.setFieldsValue(Object.fromEntries(DEADLINES.map(({ name }) => [name, target.order[name] ?? ''])));
    setEditor(target);
  };

  const save = async (values: Record<string, string | boolean>) => {
    if (!editor) return;
    setSaving(true);
    setSaveError('');
    const dates = Object.fromEntries(DEADLINES.map(({ name }) => [name, values[name] || null]));
    try {
      if (editor.type === 'order') {
        await apiRequest(base, {
          method: 'POST',
          body: { quoteId, orderRef: values.orderRef, confirmation: values.confirmation, ...dates },
        });
      } else {
        const allocation = editor.order.goods.flatMap((line, index) => {
          const quantity = values['qty' + index];
          const amount = values['value' + index];
          if (amount && !quantity) throw new Error('请同时填写这行的交付数量');
          return quantity ? [{ id: line.id, quantity, ...(amount ? { amount } : {}) }] : [];
        });
        const body =
          editor.type === 'schedule'
            ? { action: 'SCHEDULE', note: values.note, ...dates }
            : {
                action: 'RECORD',
                entry: {
                  type: entryType,
                  reference: values.reference,
                  occurredOn: values.occurredOn,
                  ...(entryType === 'SHIPMENT'
                    ? { final: Boolean(values.final), ...(allocation.length ? { items: allocation } : {}) }
                    : {}),
                  ...(entryType === 'PAYMENT'
                    ? { amount: values.amount, confirmExcess: !!values.confirmExcess, reason: values.reason || undefined }
                    : {}),
                  ...(entryType === 'REVERSAL' ? { paymentRef: values.paymentRef, reason: values.reason } : {}),
                },
              };
        await apiRequest(`${base}/${encodeURIComponent(editor.order.id)}`, {
          method: 'PATCH',
          body: { revision: editor.order.revision, ...body },
        });
      }
      setEditor(undefined);
      await load();
    } catch (cause) {
      setSaveError(cause instanceof Error ? cause.message : '订单保存失败');
      await load();
    } finally {
      setSaving(false);
    }
  };

  const shown = items.filter((order) => (!quoteId || quoteId === order.quoteId) && (!dueOnly || order.due.length > 0));
  return (
    <section className="quote-section" aria-label="订单履约">
      <h3>订单履约</h3>
      <Space wrap>
        业务日期 {today} · {timeZone}
        {['OWNER', 'ADMIN'].includes(role) && (
          <Button
            size="small"
            onClick={() => {
              const zone = window.prompt(
                '企业业务时区，例如 Asia/Shanghai 或 America/New_York。调整后会影响到期提醒和复盘日期。',
                timeZone,
              );
              if (zone && zone !== timeZone)
                void apiRequest(base + '/time-zone', { method: 'PUT', body: { timeZone: zone.trim() } })
                  .then(load)
                  .catch((e) => Modal.error({ title: '调整失败', content: e.message }));
            }}
          >
            设置时区
          </Button>
        )}
      </Space>
      <Space wrap>
        {canWrite && canCreate ? <Button onClick={() => open({ type: 'order' })}>登记已确认订单</Button> : null}
        <Checkbox checked={dueOnly} onChange={(event) => setDueOnly(event.target.checked)}>
          仅看到期
        </Checkbox>
      </Space>
      {error ? <Alert type="error" title={error} /> : null}
      {loading ? <p role="status">正在加载订单</p> : null}
      {!loading && !error && !shown.length ? <p>{dueOnly ? '暂无到期订单待办' : '暂无订单'}</p> : null}
      <ul className="rg-plain-list">
        {shown.map((order) => (
          <li key={order.id} className="quote-section">
            <h4>{order.orderRef}</h4>
            <p>
              {order.currency} {order.received} 已到账 / {order.total} · 未收 {order.balance}
            </p>
            {Number(order.overpaid) > 0 && <Alert type="warning" title={'超收待核对 ' + order.currency + ' ' + order.overpaid} />}
            <p>{order.confirmation}</p>
            {order.shipped ? (
              <Tag color="success">{order.service ? '已完成交付' : '已全部出运'}</Tag>
            ) : (
              <Tag>{order.service ? '待完成交付' : '待全部出运'}</Tag>
            )}
            {order.paid ? <Tag color="success">已收齐</Tag> : <Tag>待收齐</Tag>}
            {order.repurchase ? <Tag color="success">已记录复购跟进</Tag> : null}
            {order.due.map((key) => (
              <Tag color="error" key={key}>
                {ENTRY_LABELS[key as keyof typeof ENTRY_LABELS]}到期
              </Tag>
            ))}
            <div className="rg-action-bar">
              {canWrite ? (
                <Button size="small" onClick={() => open({ type: 'entry', order })}>
                  登记凭据
                </Button>
              ) : null}
              {canWrite ? (
                <Button size="small" onClick={() => open({ type: 'schedule', order })}>
                  调整承诺日期
                </Button>
              ) : null}
              {!quoteId ? <Link to={quotationUrl(companyId, order.quoteId)}>报价与单证</Link> : null}
            </div>
            <ul className="rg-plain-list">
              {DEADLINES.map(({ name, label }) =>
                order[name] ? (
                  <li key={name}>
                    {label} {order[name]}
                  </li>
                ) : null,
              )}
              {order.entries.map((entry) => (
                <li key={`${entry.type}:${entry.reference}`}>
                  {entry.occurredOn} · {ENTRY_LABELS[entry.type]} · {entry.reference}
                  {entry.amount ? ` · ${order.currency} ${entry.amount}` : ''}
                  {entry.paymentRef && ' · 原凭据 ' + entry.paymentRef}
                  {entry.reason && ' · ' + entry.reason}
                  {entry.items?.map((i) => (
                    <div key={i.id}>
                      {order.goods.find((g) => g.id === i.id)?.description} · {i.quantity} · {order.currency} {i.amount}
                    </div>
                  ))}
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
      <Modal
        open={Boolean(editor)}
        title={editor?.type === 'order' ? '登记已确认订单' : editor?.type === 'schedule' ? '调整承诺日期' : '登记履约凭据'}
        okText="确认登记"
        cancelText="取消"
        confirmLoading={saving}
        forceRender
        onOk={() => form.submit()}
        onCancel={() => {
          if (!saving) setEditor(undefined);
        }}
      >
        <Form layout="vertical" form={form} scrollToFirstError={{ focus: true }} onFinish={(values) => void save(values)}>
          {editor?.type === 'order' ? (
            <>
              <Form.Item name="orderRef" label="真实订单号" rules={[{ required: true }]}>
                <Input maxLength={160} autoCorrect="off" autoCapitalize="none" spellCheck={false} />
              </Form.Item>
              <Form.Item name="confirmation" label="订单或双方确认依据" rules={[{ required: true }]}>
                <Input.TextArea maxLength={1000} rows={2} />
              </Form.Item>
            </>
          ) : null}
          {editor?.type === 'schedule' ? (
            <Form.Item name="note" label="日期变更依据" rules={[{ required: true }]}>
              <Input maxLength={1000} />
            </Form.Item>
          ) : null}
          {editor && editor.type !== 'entry'
            ? DEADLINES.map(({ name, label }) => (
                <Form.Item name={name} label={label} key={name}>
                  <Input type="date" />
                </Form.Item>
              ))
            : null}
          {editor?.type === 'entry' ? (
            <>
              <Form.Item name="entryType" label="凭据类型">
                <Select options={Object.entries(ENTRY_LABELS).map(([value, label]) => ({ value, label }))} onChange={setEntryType} />
              </Form.Item>
              <Form.Item name="reference" label="凭据编号或沟通记录" rules={[{ required: true }]}>
                <Input maxLength={160} />
              </Form.Item>
              <Form.Item name="occurredOn" label="实际发生日期" rules={[{ required: true }]}>
                <Input type="date" max={today} />
              </Form.Item>
              {entryType === 'PAYMENT' ? (
                <Form.Item name="amount" label={`实际到账金额（${editor.order.currency}）`} rules={[{ required: true }]}>
                  <Input inputMode="decimal" />
                </Form.Item>
              ) : null}
              {entryType === 'REVERSAL' && (
                <Form.Item name="paymentRef" label="选择误录的原收款（全额冲销，保留原凭据）" rules={[{ required: true }]}>
                  <Select
                    options={editor.order.entries
                      .filter((e) => e.type === 'PAYMENT' && !editor.order.entries.some((r) => r.paymentRef === e.reference))
                      .map((e) => ({ value: e.reference, label: e.reference + ' · ' + e.amount }))}
                  />
                </Form.Item>
              )}
              {entryType === 'PAYMENT' && (
                <Form.Item name="confirmExcess" valuePropName="checked">
                  <Checkbox>已核对银行凭据，确认真实超收</Checkbox>
                </Form.Item>
              )}
              {['PAYMENT', 'REVERSAL'].includes(entryType) && (
                <Form.Item name="reason" label="超收或冲销原因">
                  <Input maxLength={1000} />
                </Form.Item>
              )}
              {entryType === 'SHIPMENT' && (
                <>
                  <p>整单一次交付可留空。分批交付请填本批数量，金额默认按数量分摊，最后一批结清尾差。</p>
                  {editor.order.goods.map((line, index) => {
                    const used = editor.order.entries
                      .flatMap((e) => e.items ?? [])
                      .filter((i) => i.id === line.id)
                      .reduce((sum, i) => sum + Number(i.quantity), 0);
                    return (
                      <div key={line.id}>
                        <strong>{line.description}</strong> · 剩余 {Number((Number(line.quantity) - used).toFixed(4))} {line.unit}
                        <Space wrap>
                          <Form.Item name={'qty' + index} label="本批数量">
                            <Input inputMode="decimal" />
                          </Form.Item>
                          <Form.Item name={'value' + index} label={'核对金额 ' + editor.order.currency}>
                            <Input inputMode="decimal" placeholder="自动分摊" />
                          </Form.Item>
                        </Space>
                      </div>
                    );
                  })}
                </>
              )}
              {entryType === 'SHIPMENT' ? (
                <Form.Item name="final" valuePropName="checked">
                  <Checkbox>这是最后一批交付</Checkbox>
                </Form.Item>
              ) : null}
            </>
          ) : null}
          {saveError ? <Alert type="error" title={saveError} /> : null}
        </Form>
      </Modal>
    </section>
  );
}
