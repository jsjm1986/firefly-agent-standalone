/**
 * 模型与能力面板（BE-10）——槽位登记簿呈现。
 * 车道拓扑（主/次选模型+端点）、实时降级状态、降级事件时间线、能力上限登记、
 * 单价登记（BE-12 成本折算事实源）与网关余额快照——全部服务端装配事实推导，前端零推断。
 */
import { App, Tag } from 'antd';
import { useCallback, useEffect, useState } from 'react';
import { CheckCircleOutlined, ReloadOutlined, WarningOutlined } from '@ant-design/icons';
import { apiRequest } from '../api/client';
import { asArray, asBoolean, asNumber, asRecord, asString, isRecord, pick } from '../utils/parse';
import { formatFullTime } from '../utils/time';

type LaneModel = { provider: string; model: string; endpoint: string };
type Lane = {
  key: string;
  label: string;
  primary: LaneModel | null;
  secondary: LaneModel | null;
  inFallback: boolean;
  fallbackUntil: string | null;
  lastReason: string | null;
  note?: string;
};
type Slot = {
  key: string;
  label: string;
  laneKey: string;
  capabilities: Array<{ key: string; label: string }>;
  lane: Lane | null;
};
type FallbackEvent = {
  id: string;
  lane: string;
  kind: string;
  operation: string;
  primaryProvider: string;
  fallbackProvider: string;
  errorCode: string;
  message: string;
  occurredAt: string;
};
type PriceEntry = {
  provider: string;
  model: string;
  inputPricePerMillion: number;
  outputPricePerMillion: number;
  currency: string;
  pricePerMinute?: number | null;
  updatedAt: string;
};
type LimitLane = { laneKey: string; entries: Array<{ limit: string; value: string; enforcement: string }> };
type Balance = { available: boolean; balance: string; currency: string; note: string; lowThreshold: number };

type SlotsData = {
  generatedAt: string;
  mode: string;
  slots: Slot[];
  lanes: Lane[];
  capabilityLimits: LimitLane[];
  prices: PriceEntry[];
  fallbackEvents: FallbackEvent[];
  balance: Balance;
};

function parseLane(raw: unknown): Lane | null {
  if (!isRecord(raw)) return null;
  const model = (v: unknown): LaneModel | null =>
    isRecord(v) ? { provider: asString(v.provider), model: asString(v.model), endpoint: asString(v.endpoint) } : null;
  return {
    key: asString(raw.key),
    label: asString(raw.label),
    primary: model(raw.primary),
    secondary: model(raw.secondary),
    inFallback: asBoolean(raw.inFallback),
    fallbackUntil: asString(raw.fallbackUntil) || null,
    lastReason: asString(raw.lastReason) || null,
    ...(asString(raw.note) ? { note: asString(raw.note) } : {}),
  };
}

export function ModelSlotsPanel({ companyId, isAdmin }: { companyId: string; isAdmin: boolean }) {
  const { message } = App.useApp();
  const [data, setData] = useState<SlotsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [priceForm, setPriceForm] = useState({ provider: '', model: '', input: '', output: '', perMinute: '', currency: 'USD' });
  const [saving, setSaving] = useState(false);

  const reload = useCallback(async () => {
    if (!companyId) return;
    setLoading(true);
    try {
      const res = await apiRequest(`/companies/${encodeURIComponent(companyId)}/model-slots`);
      setData({
        generatedAt: asString(pick(res, 'generatedAt')),
        mode: asString(pick(res, 'mode')),
        slots: asArray(pick(res, 'slots'))
          .filter(isRecord)
          .map((row) => ({
            key: asString(row.key),
            label: asString(row.label),
            laneKey: asString(row.laneKey),
            capabilities: asArray(row.capabilities)
              .filter(isRecord)
              .map((cap) => ({ key: asString(cap.key), label: asString(cap.label) })),
            lane: parseLane(row.lane),
          })),
        lanes: asArray(pick(res, 'lanes'))
          .map(parseLane)
          .filter((lane): lane is Lane => Boolean(lane)),
        capabilityLimits: asArray(pick(res, 'capabilityLimits'))
          .filter(isRecord)
          .map((row) => ({
            laneKey: asString(row.laneKey),
            entries: asArray(row.entries)
              .filter(isRecord)
              .map((entry) => ({ limit: asString(entry.limit), value: asString(entry.value), enforcement: asString(entry.enforcement) })),
          })),
        prices: asArray(pick(res, 'prices'))
          .filter(isRecord)
          .map((row) => ({
            provider: asString(row.provider),
            model: asString(row.model),
            inputPricePerMillion: asNumber(row.inputPricePerMillion),
            outputPricePerMillion: asNumber(row.outputPricePerMillion),
            pricePerMinute: row.pricePerMinute == null ? null : asNumber(row.pricePerMinute),
            currency: asString(row.currency),
            updatedAt: asString(row.updatedAt),
          })),
        fallbackEvents: asArray(pick(res, 'fallbackEvents'))
          .filter(isRecord)
          .map((row) => ({
            id: asString(row.id),
            lane: asString(row.lane),
            kind: asString(row.kind),
            operation: asString(row.operation),
            primaryProvider: asString(row.primaryProvider),
            fallbackProvider: asString(row.fallbackProvider),
            errorCode: asString(row.errorCode),
            message: asString(row.message),
            occurredAt: asString(row.occurredAt),
          })),
        balance: (() => {
          const raw = asRecord(pick(res, 'balance'));
          return {
            available: asBoolean(raw.available),
            balance: asString(raw.balance),
            currency: asString(raw.currency),
            note: asString(raw.note),
            lowThreshold: asNumber(raw.lowThreshold),
          };
        })(),
      });
    } catch {
      message.error('模型槽位读取失败，请重试');
    } finally {
      setLoading(false);
    }
  }, [companyId, message]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const savePrice = async () => {
    if (!priceForm.provider.trim() || !priceForm.model.trim()) {
      message.warning('请填写供应商与模型名');
      return;
    }
    setSaving(true);
    try {
      await apiRequest(`/companies/${encodeURIComponent(companyId)}/model-prices`, {
        method: 'PUT',
        body: {
          provider: priceForm.provider.trim(),
          model: priceForm.model.trim(),
          inputPricePerMillion: Number(priceForm.input) || 0,
          outputPricePerMillion: Number(priceForm.output) || 0,
          currency: priceForm.currency,
          ...(Number(priceForm.perMinute) > 0 ? { pricePerMinute: Number(priceForm.perMinute) } : {}),
        },
      });
      message.success('单价已登记');
      setPriceForm({ provider: '', model: '', input: '', output: '', perMinute: '', currency: 'USD' });
      void reload();
    } catch (error) {
      message.error('单价登记失败：' + (error instanceof Error ? error.message : '未知错误'));
    } finally {
      setSaving(false);
    }
  };

  const laneLabel: Record<string, string> = {
    gateway: '工作流',
    chat: '主对话',
    'source-extractor': '资料解析',
  };

  return (
    <div className="settings-section" data-testid="model-slots-panel">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
        <p className="settings-note" style={{ margin: 0 }}>
          模型槽位登记簿：每槽位的主/次选模型、端点、实时降级状态与能力上限——全部来自运行时装配事实。
        </p>
        <button type="button" className="rg-btn rg-btn-sm" onClick={() => void reload()} disabled={loading}>
          <ReloadOutlined spin={loading} /> 刷新
        </button>
      </div>

      {loading && !data ? (
        <div className="context-skeleton page-skeleton">
          <span />
          <span />
        </div>
      ) : null}

      {data ? (
        <>
          {/* 余额快照 */}
          <div className="settings-subsection">
            <h4>网关余额</h4>
            {data.balance.balance ? (
              <p style={{ margin: '4px 0' }}>
                {Number(data.balance.balance) < data.balance.lowThreshold || !data.balance.available ? (
                  <Tag color="warning" icon={<WarningOutlined />}>
                    低位
                  </Tag>
                ) : (
                  <Tag color="success" icon={<CheckCircleOutlined />}>
                    正常
                  </Tag>
                )}
                DeepSeek 余额 <strong>{data.balance.balance}</strong> {data.balance.currency}
                <span className="settings-note" style={{ marginLeft: 8 }}>
                  预警线 {data.balance.lowThreshold}；低位自动告警主对话
                </span>
              </p>
            ) : (
              <p className="settings-note">{data.balance.note}</p>
            )}
          </div>

          {/* 槽位矩阵 */}
          <div className="settings-subsection">
            <h4>能力槽位</h4>
            <table className="rg-table" style={{ width: '100%' }}>
              <thead>
                <tr>
                  <th>槽位</th>
                  <th>能力</th>
                  <th>主用模型</th>
                  <th>降级备选</th>
                  <th>状态</th>
                </tr>
              </thead>
              <tbody>
                {data.slots.map((slot) => (
                  <tr key={slot.key}>
                    <td>
                      <strong>{slot.label}</strong>
                    </td>
                    <td style={{ fontSize: 12 }}>{slot.capabilities.map((cap) => cap.label).join('、')}</td>
                    <td style={{ fontSize: 12 }}>
                      {slot.lane?.primary ? (
                        <>
                          {slot.lane.primary.provider}/{slot.lane.primary.model}
                          <div className="settings-note" style={{ fontSize: 11 }}>
                            {slot.lane.primary.endpoint}
                          </div>
                        </>
                      ) : (
                        <span className="settings-note">未配置</span>
                      )}
                    </td>
                    <td style={{ fontSize: 12 }}>
                      {slot.lane?.secondary ? (
                        `${slot.lane.secondary.provider}/${slot.lane.secondary.model}`
                      ) : (
                        <span className="settings-note">无备选</span>
                      )}
                    </td>
                    <td>
                      {slot.lane?.inFallback ? (
                        <Tag color="warning" icon={<WarningOutlined />}>
                          降级中
                        </Tag>
                      ) : (
                        <Tag color="success">正常</Tag>
                      )}
                      {slot.lane?.note ? (
                        <div className="settings-note" style={{ fontSize: 11, maxWidth: 200 }}>
                          {slot.lane.note}
                        </div>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* 能力上限 */}
          <div className="settings-subsection">
            <h4>能力上限与执行口径</h4>
            {data.capabilityLimits.map((lane) => (
              <div key={lane.laneKey} style={{ marginBottom: 10 }}>
                <strong style={{ fontSize: 13 }}>{data.lanes.find((l) => l.key === lane.laneKey)?.label ?? lane.laneKey}</strong>
                <ul style={{ margin: '4px 0', paddingLeft: 18, fontSize: 12 }}>
                  {lane.entries.map((entry) => (
                    <li key={entry.limit}>
                      {entry.limit}：{entry.value} —— {entry.enforcement}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>

          {/* 降级事件时间线 */}
          <div className="settings-subsection">
            <h4>降级事件时间线</h4>
            {data.fallbackEvents.length === 0 ? (
              <p className="settings-note">暂无降级事件——所有模型链路运行在主供应商。</p>
            ) : (
              <ul style={{ margin: 0, paddingLeft: 0, listStyle: 'none', fontSize: 12 }}>
                {data.fallbackEvents.map((event) => (
                  <li key={event.id} style={{ padding: '6px 0', borderBottom: '1px solid rgba(0,0,0,0.06)' }}>
                    {event.kind === 'recovery' ? <Tag color="success">恢复</Tag> : <Tag color="warning">降级</Tag>}
                    <strong>{laneLabel[event.lane] ?? event.lane}</strong> {event.operation}：{event.primaryProvider} →{' '}
                    {event.fallbackProvider}
                    <span className="settings-note" style={{ marginLeft: 8 }}>
                      {formatFullTime(event.occurredAt)}
                    </span>
                    {event.message ? (
                      <div className="settings-note" style={{ fontSize: 11 }}>
                        {event.message}
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* 单价登记 */}
          <div className="settings-subsection">
            <h4>模型单价登记（token 价为每百万 tokens 美元；分钟价为时长计量模型专用）</h4>
            {data.prices.length > 0 ? (
              <table className="rg-table" style={{ width: '100%', marginBottom: 10 }}>
                <thead>
                  <tr>
                    <th>供应商/模型</th>
                    <th>输入单价</th>
                    <th>输出单价</th>
                    <th>分钟单价</th>
                    <th>币种</th>
                    <th>更新时间</th>
                  </tr>
                </thead>
                <tbody>
                  {data.prices.map((price) => (
                    <tr key={`${price.provider}/${price.model}`}>
                      <td style={{ fontSize: 12 }}>
                        {price.provider}/{price.model}
                      </td>
                      <td>{price.inputPricePerMillion}</td>
                      <td>{price.outputPricePerMillion}</td>
                      <td>{price.pricePerMinute ?? '—'}</td>
                      <td>{price.currency}</td>
                      <td style={{ fontSize: 11 }}>{formatFullTime(price.updatedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="settings-note">尚未登记单价——登记后计量计费（BE-12）将按此折算成本。</p>
            )}
            {isAdmin ? (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                <input
                  className="rg-input"
                  style={{ width: 100 }}
                  placeholder="供应商"
                  value={priceForm.provider}
                  onChange={(e) => setPriceForm((prev) => ({ ...prev, provider: e.target.value }))}
                />
                <input
                  className="rg-input"
                  style={{ width: 160 }}
                  placeholder="模型名"
                  value={priceForm.model}
                  onChange={(e) => setPriceForm((prev) => ({ ...prev, model: e.target.value }))}
                />
                <input
                  className="rg-input"
                  style={{ width: 90 }}
                  placeholder="输入价"
                  type="number"
                  value={priceForm.input}
                  onChange={(e) => setPriceForm((prev) => ({ ...prev, input: e.target.value }))}
                />
                <input
                  className="rg-input"
                  style={{ width: 90 }}
                  placeholder="输出价"
                  type="number"
                  value={priceForm.output}
                  onChange={(e) => setPriceForm((prev) => ({ ...prev, output: e.target.value }))}
                />
                <input
                  className="rg-input"
                  style={{ width: 90 }}
                  placeholder="分钟价"
                  type="number"
                  title="按分钟单价（美元）——音视频转写等时长计量模型专用"
                  value={priceForm.perMinute}
                  onChange={(e) => setPriceForm((prev) => ({ ...prev, perMinute: e.target.value }))}
                />
                <select
                  className="rg-select"
                  value={priceForm.currency}
                  onChange={(e) => setPriceForm((prev) => ({ ...prev, currency: e.target.value }))}
                >
                  <option value="USD">USD</option>
                </select>
                <button type="button" className="rg-btn rg-btn-sm" onClick={() => void savePrice()} disabled={saving}>
                  {saving ? '登记中…' : '登记单价'}
                </button>
              </div>
            ) : (
              <p className="settings-note">单价登记需管理员权限。</p>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}
