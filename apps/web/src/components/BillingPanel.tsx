/**
 * 计量计费面板（BE-12 余额制）——余额、消耗汇总、计量事件三级归属、台账流水。
 * 全部金额服务端以「分」为事实源、display 字段为呈现值；前端不做货币计算。
 */
import { App, Button, Input, InputNumber, Modal, Table, Tag } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import { DownloadOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { apiRequest } from '../api/client';
import { asArray, asNumber, asRecord, asString, isRecord, pick } from '../utils/parse';
import { formatFullTime } from '../utils/time';

type Balance = { cents: number; display: string; currency: string; updatedAt: string };
type CapabilitySpend = { capability: string; costCents: number; costDisplay: string; totalTokens: number; calls: number };
type MeteringEvent = {
  id: string;
  capability: string;
  taskRunId: string | null;
  provider: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costCents: number;
  costDisplay: string;
  createdAt: string;
};
type Transaction = {
  id: string;
  kind: string;
  amountCents: number;
  amountDisplay: string;
  balanceAfterDisplay: string;
  note: string | null;
  createdAt: string;
};

type BillingData = {
  enforcementEnabled: boolean;
  balance: Balance;
  summary: { spend30dDisplay: string; tokens30d: number; byCapability: CapabilitySpend[] };
  events: MeteringEvent[];
  transactions: Transaction[];
};

const CURRENCY_SYMBOL: Record<string, string> = { CNY: '¥', USD: '$', EUR: '€' };
const currencySign = (currency: string) => CURRENCY_SYMBOL[currency] ?? `${currency} `;

const TX_KIND_LABEL: Record<string, { label: string; color: string }> = {
  RECHARGE: { label: '充值', color: 'green' },
  DEDUCTION: { label: '消耗扣减', color: 'default' },
  ADJUSTMENT: { label: '调整', color: 'orange' },
};

export function BillingPanel({ isAdmin }: { isAdmin: boolean }) {
  const { message } = App.useApp();
  const [data, setData] = useState<BillingData | null>(null);
  const [loading, setLoading] = useState(true);
  const [rechargeOpen, setRechargeOpen] = useState(false);
  const [rechargeYuan, setRechargeYuan] = useState<number | null>(100);
  const [rechargeNote, setRechargeNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const rechargeKey = useRef<string>(crypto.randomUUID());

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest('/billing');
      const balance = asRecord(pick(res, 'balance'));
      const summary = asRecord(pick(res, 'summary'));
      setData({
        enforcementEnabled: pick(res, 'enforcementEnabled') === true,
        balance: {
          cents: asNumber(balance.cents),
          display: asString(balance.display),
          currency: asString(balance.currency),
          updatedAt: asString(balance.updatedAt),
        },
        summary: {
          spend30dDisplay: asString(summary.spend30dDisplay),
          tokens30d: asNumber(summary.tokens30d),
          byCapability: asArray(summary.byCapability)
            .filter(isRecord)
            .map((row) => ({
              capability: asString(row.capability),
              costCents: asNumber(row.costCents),
              costDisplay: asString(row.costDisplay),
              totalTokens: asNumber(row.totalTokens),
              calls: asNumber(row.calls),
            })),
        },
        events: asArray(pick(res, 'events'))
          .filter(isRecord)
          .map((row) => ({
            id: asString(row.id),
            capability: asString(row.capability),
            taskRunId: asString(row.taskRunId) || null,
            provider: asString(row.provider),
            model: asString(row.model),
            promptTokens: asNumber(row.promptTokens),
            completionTokens: asNumber(row.completionTokens),
            totalTokens: asNumber(row.totalTokens),
            costCents: asNumber(row.costCents),
            costDisplay: asString(row.costDisplay),
            createdAt: asString(row.createdAt),
          })),
        transactions: asArray(pick(res, 'transactions'))
          .filter(isRecord)
          .map((row) => ({
            id: asString(row.id),
            kind: asString(row.kind),
            amountCents: asNumber(row.amountCents),
            amountDisplay: asString(row.amountDisplay),
            balanceAfterDisplay: asString(row.balanceAfterDisplay),
            note: asString(row.note) || null,
            createdAt: asString(row.createdAt),
          })),
      });
    } catch {
      message.error('计费数据加载失败');
    } finally {
      setLoading(false);
    }
  }, [message]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // 裸 href 新开导航不携 Bearer token（token 存 localStorage）——必须认证 fetch 后 blob 下载。
  const exportCsv = async () => {
    try {
      const { getToken } = await import('../api/client');
      const res = await fetch('/api/v1/billing/export', { headers: getToken() ? { authorization: `Bearer ${getToken()}` } : {} });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `billing-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
    } catch {
      message.error('导出失败——请确认已登录且有管理员权限');
    }
  };

  const submitRecharge = async () => {
    if (!rechargeYuan || rechargeYuan === 0 || !rechargeNote.trim()) {
      message.warning('金额与备注均必填（备注留痕审计）');
      return;
    }
    setSubmitting(true);
    try {
      await apiRequest('/billing/recharge', {
        method: 'POST',
        body: {
          amountCents: Math.round(rechargeYuan * 100),
          note: rechargeNote.trim(),
          // 幂等键按表单会话生成：双击/重试同键不重复入账；刻意再次充值须重开表单（新键）。
          idempotencyKey: rechargeKey.current,
        },
      });
      message.success('已入账');
      setRechargeOpen(false);
      setRechargeNote('');
      rechargeKey.current = crypto.randomUUID();
      await reload();
    } catch (error) {
      message.error('入账失败：' + (error instanceof Error ? error.message : '未知错误'));
    } finally {
      setSubmitting(false);
    }
  };

  if (loading && !data) return <p className="settings-note">加载中…</p>;
  if (!data)
    return (
      <p className="settings-note">
        计费数据加载失败。
        <Button size="small" onClick={() => void reload()}>
          重试
        </Button>
      </p>
    );
  const negative = data.balance.cents < 0;
  const depleted = data.balance.cents <= 0;

  return (
    <section className="settings-section">
      <div style={{ display: 'flex', gap: 24, alignItems: 'center', flexWrap: 'wrap', marginBottom: 16 }}>
        <div>
          <div className="settings-note">当前余额</div>
          <div style={{ fontSize: 28, fontWeight: 600, color: negative ? '#cf1322' : undefined }}>
            {currencySign(data.balance.currency)}
            {data.balance.display}
            {negative ? (
              <Tag color="red" style={{ marginLeft: 8 }}>
                {data.enforcementEnabled ? '透支——AI 调用已被拦截，充值后恢复' : '透支中——计量继续记账，请尽快充值'}
              </Tag>
            ) : null}
            {!negative && depleted && data.enforcementEnabled ? (
              <Tag color="orange" style={{ marginLeft: 8 }}>
                余额用尽——AI 调用已被拦截
              </Tag>
            ) : null}
          </div>
        </div>
        <div>
          <div className="settings-note">近 30 天消耗</div>
          <div style={{ fontSize: 20 }}>
            {currencySign(data.balance.currency)}
            {data.summary.spend30dDisplay} · {data.summary.tokens30d.toLocaleString()} tokens
          </div>
        </div>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
          {isAdmin ? (
            <Button type="primary" icon={<PlusOutlined />} onClick={() => setRechargeOpen(true)}>
              充值入账
            </Button>
          ) : null}
          <Button icon={<DownloadOutlined />} onClick={() => void exportCsv()}>
            导出账单 CSV
          </Button>
          <Button icon={<ReloadOutlined />} onClick={() => void reload()} loading={loading} />
        </div>
      </div>

      <h3>近 30 天按能力分布</h3>
      {data.summary.byCapability.length === 0 ? (
        <p className="settings-note">
          暂无计量事件。计量在真实模型调用发生时自动记录（租户/任务/能力三级归属）；未登记模型单价时成本如实记零——请先在「模型与能力」页签登记单价。
        </p>
      ) : (
        <Table
          size="small"
          rowKey="capability"
          pagination={false}
          dataSource={data.summary.byCapability}
          columns={[
            { title: '能力（工作流）', dataIndex: 'capability' },
            { title: '调用次数', dataIndex: 'calls', width: 100 },
            { title: 'Tokens', dataIndex: 'totalTokens', width: 140, render: (v: number) => v.toLocaleString() },
            { title: `成本（${data.balance.currency}）`, dataIndex: 'costDisplay', width: 120 },
          ]}
        />
      )}

      <h3 style={{ marginTop: 24 }}>计量事件</h3>
      <Table
        size="small"
        rowKey="id"
        pagination={{ pageSize: 20, showSizeChanger: false }}
        dataSource={data.events}
        columns={[
          { title: '时间', dataIndex: 'createdAt', width: 170, render: (v: string) => formatFullTime(v) },
          { title: '能力', dataIndex: 'capability', width: 170 },
          {
            title: '模型',
            key: 'model',
            width: 200,
            render: (_, row) => (
              <span>
                <Tag>{row.provider}</Tag>
                {row.model}
              </span>
            ),
          },
          {
            title: 'Tokens（入/出）',
            key: 'tokens',
            width: 150,
            render: (_, row) => `${row.promptTokens.toLocaleString()} / ${row.completionTokens.toLocaleString()}`,
          },
          { title: `成本（${data.balance.currency}）`, dataIndex: 'costDisplay', width: 100 },
          {
            title: '任务',
            dataIndex: 'taskRunId',
            render: (v: string | null) =>
              v ? <span className="settings-note">{v.slice(0, 8)}…</span> : <span className="settings-note">—</span>,
          },
        ]}
      />

      <h3 style={{ marginTop: 24 }}>余额台账</h3>
      <Table
        size="small"
        rowKey="id"
        pagination={{ pageSize: 20, showSizeChanger: false }}
        dataSource={data.transactions}
        columns={[
          { title: '时间', dataIndex: 'createdAt', width: 170, render: (v: string) => formatFullTime(v) },
          {
            title: '类型',
            dataIndex: 'kind',
            width: 110,
            render: (v: string) => {
              const meta = TX_KIND_LABEL[v] ?? { label: v, color: 'default' };
              return <Tag color={meta.color}>{meta.label}</Tag>;
            },
          },
          {
            title: `金额（${data.balance.currency}）`,
            dataIndex: 'amountDisplay',
            width: 110,
            render: (v: string, row) => (
              <span style={{ color: row.amountCents > 0 ? '#3f8600' : undefined }}>{row.amountCents > 0 ? `+${v}` : v}</span>
            ),
          },
          { title: `余额（${data.balance.currency}）`, dataIndex: 'balanceAfterDisplay', width: 110 },
          { title: '备注', dataIndex: 'note', render: (v: string | null) => v ?? <span className="settings-note">—</span> },
        ]}
      />

      <Modal
        title="充值入账"
        open={rechargeOpen}
        onCancel={() => setRechargeOpen(false)}
        onOk={() => void submitRecharge()}
        confirmLoading={submitting}
        okText="确认入账"
      >
        <p className="settings-note">正数为充值、负数为调减；备注必填并永久留痕。余额以「分」记账无浮点误差。</p>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 12 }}>
          <InputNumber
            style={{ width: '100%' }}
            value={rechargeYuan}
            onChange={(v) => setRechargeYuan(v)}
            precision={2}
            placeholder={`金额（${data.balance.currency}），负数为调减`}
          />
          <Input.TextArea
            rows={2}
            value={rechargeNote}
            onChange={(e) => setRechargeNote(e.target.value)}
            placeholder="备注（必填）：如「3 月充值，对公转账尾号 1234」"
          />
        </div>
      </Modal>
    </section>
  );
}
