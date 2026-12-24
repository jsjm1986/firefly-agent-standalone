/**
 * 企业基础价目与包装参数表（/quotation?view=catalog）。
 *
 * 维护产品单位成本（不含利）、含利最低售价地板、默认毛利率、MOQ 与箱规后，
 * 托管引擎收到客户 RFQ 询盘时可自动调用 BigInt 报价引擎生成确定性试算预览，供老板一键拍板。
 */
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import { App } from 'antd';
import { useCallback, useEffect, useState } from 'react';
import type { PriceCatalogItem } from '@firefly/shared';
import { apiRequest } from '../api/client';

const CURRENCIES: PriceCatalogItem['currency'][] = ['USD', 'CNY', 'EUR', 'GBP', 'AUD', 'SGD', 'MYR', 'AED', 'JPY'];

function emptyItem(): PriceCatalogItem {
  return {
    id: crypto.randomUUID().slice(0, 12),
    productName: '',
    hsCode: '',
    currency: 'USD',
    unit: 'pcs',
    exwUnitPrice: '',
    floorUnitPrice: '',
    defaultMarginPct: '',
    moq: 1,
    leadTime: '',
    paymentTerms: '',
    unitsPerPackage: 1,
    packageGrossKg: '',
    packageNetKg: '',
    packageCbm: '',
    packagingConfirmed: false,
    loadingPort: '',
    attachmentSourceIds: [],
  };
}

export function PriceCatalogPanel({ companyId, canWrite }: { companyId: string; canWrite: boolean }) {
  const { message } = App.useApp();
  const [items, setItems] = useState<PriceCatalogItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [showPackaging, setShowPackaging] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const res = await apiRequest<{ items: PriceCatalogItem[] }>(`/companies/${encodeURIComponent(companyId)}/price-catalog`);
      setItems(res.items);
    } catch (cause) {
      setItems([]);
      setLoadError(cause instanceof Error ? cause.message : '加载基础价目表失败，请稍后重试');
    } finally {
      setLoading(false);
    }
  }, [companyId]);

  useEffect(() => {
    void load();
  }, [load]);

  const updateRow = (index: number, patch: Partial<PriceCatalogItem>) => {
    setItems((prev) => prev.map((row, idx) => (idx === index ? { ...row, ...patch } : row)));
  };

  const save = async () => {
    if (busy) return;
    const cleaned = items.filter((i) => i.productName.trim().length > 0);
    for (const row of cleaned) {
      if (!/^\d+(\.\d{1,6})?$/.test(String(row.exwUnitPrice).trim()) || Number(row.exwUnitPrice) <= 0) {
        message.warning(`「${row.productName}」工厂出厂价须为大于 0 的数字`);
        return;
      }
      if ((row.defaultMarginPct && !/^\d+(\.\d{1,2})?$/.test(String(row.defaultMarginPct).trim())) || Number(row.defaultMarginPct) >= 95) {
        message.warning(`「${row.productName}」建议毛利率须在 0–94% 之间`);
        return;
      }
      const floor = String(row.floorUnitPrice ?? '').trim();
      if (floor && (!/^\d+(\.\d{1,6})?$/.test(floor) || Number(floor) <= 0)) {
        message.warning(`「${row.productName}」最低售价地板须为大于 0 的数字，或留空`);
        return;
      }
      if (floor && Number(floor) < Number(row.exwUnitPrice)) {
        message.warning(`「${row.productName}」最低售价地板低于单位成本——地板是含利红线，请核对`);
        return;
      }
      const gross = String(row.packageGrossKg ?? '').trim();
      const net = String(row.packageNetKg ?? '').trim();
      const cbm = String(row.packageCbm ?? '').trim();
      if (
        (gross && !/^\d+(\.\d{1,4})?$/.test(gross)) ||
        (net && !/^\d+(\.\d{1,4})?$/.test(net)) ||
        (cbm && !/^\d+(\.\d{1,6})?$/.test(cbm))
      ) {
        message.warning(`「${row.productName}」箱规毛重、净重或体积格式无效`);
        return;
      }
      row.packagingConfirmed = Boolean(gross && cbm);
    }
    setBusy(true);
    try {
      const res = await apiRequest<{ items: PriceCatalogItem[] }>(`/companies/${encodeURIComponent(companyId)}/price-catalog`, {
        method: 'PUT',
        body: { items: cleaned },
      });
      setItems(res.items);
      message.success(`已保存 ${res.items.length} 条基础价目参数`);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '保存基础价目表失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="hs-block">
      <div className="hs-block-head">
        <div>
          <h2>产品成本、最低售价与包装表</h2>
          <p>
            收到询盘后，系统按「成本+毛利」试算报价，跌破最低售价地板的单会被直接拦下。海关编码可选填。
            {showPackaging ? '向右滚动查看箱规与付款条款。' : '也可以在对话中录入底价。'}
          </p>
        </div>
        <div className="ap-actions">
          {items.length > 0 ? (
            <button type="button" className="rg-btn rg-btn-sm" onClick={() => setShowPackaging((v) => !v)}>
              {showPackaging ? '收起箱规与付款' : '编辑箱规与付款'}
            </button>
          ) : null}
          {canWrite ? (
            <button type="button" className="rg-btn rg-btn-sm" onClick={() => setItems((prev) => [...prev, emptyItem()])}>
              <PlusOutlined /> 新增产品行
            </button>
          ) : null}
        </div>
      </div>

      {loading ? (
        <div className="context-skeleton page-skeleton">
          <span />
          <span />
        </div>
      ) : loadError ? (
        <div className="page-error">
          <p>{loadError}</p>
          <button type="button" className="rg-btn rg-btn-sm" onClick={() => void load()}>
            重试
          </button>
        </div>
      ) : items.length === 0 ? (
        <p className="settings-note">尚未维护基础价目表。点击右上角「新增产品行」录入单位成本、最低售价地板、毛利率和箱规。</p>
      ) : (
        <div className="quote-catalog-scroll" tabIndex={0} role="region" aria-label="产品价格与包装参数">
          <table className={'hs-table quote-catalog' + (showPackaging ? ' with-packing' : '')}>
            <thead>
              <tr>
                <th>产品名称</th>
                <th>海关编码</th>
                <th>币种</th>
                <th className="hs-num">单位成本（不含利）</th>
                <th className="hs-num">最低售价地板</th>
                <th className="hs-num">建议毛利 %</th>
                <th className="hs-num">起订量</th>
                <th>单位</th>
                <th>发货港口</th>
                <th>生产交期</th>
                {showPackaging ? (
                  <>
                    <th className="hs-num">每件数量</th>
                    <th className="hs-num">毛重 kg</th>
                    <th className="hs-num">净重 kg</th>
                    <th className="hs-num">体积 CBM</th>
                    <th>默认付款条款</th>
                  </>
                ) : null}
                {canWrite ? <th className="catalog-operation">操作</th> : null}
              </tr>
            </thead>
            <tbody>
              {items.map((row, idx) => (
                <tr key={row.id}>
                  <td>
                    <input
                      className="hs-inline-input"
                      aria-label={`第${idx + 1}行产品名称`}
                      value={row.productName}
                      disabled={!canWrite}
                      placeholder="例如：玻璃绝缘子 U120B"
                      onChange={(e) => updateRow(idx, { productName: e.target.value })}
                    />
                  </td>
                  <td>
                    <input
                      className="hs-inline-input"
                      aria-label={`第${idx + 1}行海关编码`}
                      value={row.hsCode}
                      disabled={!canWrite}
                      placeholder="854610"
                      onChange={(e) => updateRow(idx, { hsCode: e.target.value })}
                    />
                  </td>
                  <td>
                    <select
                      className="hs-inline-input"
                      aria-label={`第${idx + 1}行币种`}
                      value={row.currency}
                      disabled={!canWrite}
                      onChange={(e) => updateRow(idx, { currency: e.target.value as PriceCatalogItem['currency'] })}
                    >
                      {CURRENCIES.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="hs-num">
                    <input
                      className="hs-inline-input hs-num"
                      aria-label={`第${idx + 1}行单位成本`}
                      value={row.exwUnitPrice}
                      disabled={!canWrite}
                      placeholder="不含利"
                      onChange={(e) => updateRow(idx, { exwUnitPrice: e.target.value })}
                    />
                  </td>
                  <td className="hs-num">
                    <input
                      className="hs-inline-input hs-num"
                      aria-label={`第${idx + 1}行最低售价地板`}
                      value={row.floorUnitPrice ?? ''}
                      disabled={!canWrite}
                      placeholder="含利红线"
                      onChange={(e) => updateRow(idx, { floorUnitPrice: e.target.value })}
                    />
                  </td>
                  <td className="hs-num">
                    <input
                      className="hs-inline-input hs-num"
                      aria-label={`第${idx + 1}行建议毛利百分比`}
                      value={row.defaultMarginPct}
                      disabled={!canWrite}
                      onChange={(e) => updateRow(idx, { defaultMarginPct: e.target.value })}
                    />
                  </td>
                  <td className="hs-num">
                    <input
                      type="number"
                      className="hs-inline-input hs-num"
                      aria-label={`第${idx + 1}行起订量`}
                      value={row.moq}
                      disabled={!canWrite}
                      onChange={(e) => updateRow(idx, { moq: Number(e.target.value) || 1 })}
                    />
                  </td>
                  <td>
                    <input
                      className="hs-inline-input"
                      aria-label={`第${idx + 1}行单位`}
                      value={row.unit}
                      disabled={!canWrite}
                      onChange={(e) => updateRow(idx, { unit: e.target.value })}
                    />
                  </td>
                  <td>
                    <input
                      className="hs-inline-input"
                      aria-label={`第${idx + 1}行发货港口`}
                      value={row.loadingPort}
                      disabled={!canWrite}
                      onChange={(e) => updateRow(idx, { loadingPort: e.target.value })}
                    />
                  </td>
                  <td>
                    <input
                      className="hs-inline-input"
                      aria-label={`第${idx + 1}行生产交期`}
                      value={row.leadTime}
                      disabled={!canWrite}
                      onChange={(e) => updateRow(idx, { leadTime: e.target.value })}
                    />
                  </td>
                  {showPackaging ? (
                    <>
                      <td className="hs-num">
                        <input
                          type="number"
                          min={1}
                          className="hs-inline-input hs-num"
                          aria-label={`第${idx + 1}行每件数量`}
                          value={row.unitsPerPackage}
                          disabled={!canWrite}
                          onChange={(e) => updateRow(idx, { unitsPerPackage: Math.max(1, Number(e.target.value) || 1) })}
                        />
                      </td>
                      <td className="hs-num">
                        <input
                          className="hs-inline-input hs-num"
                          aria-label={`第${idx + 1}行毛重 kg`}
                          value={row.packageGrossKg}
                          disabled={!canWrite}
                          onChange={(e) => updateRow(idx, { packageGrossKg: e.target.value })}
                        />
                      </td>
                      <td className="hs-num">
                        <input
                          className="hs-inline-input hs-num"
                          aria-label={`第${idx + 1}行净重 kg`}
                          value={row.packageNetKg}
                          disabled={!canWrite}
                          onChange={(e) => updateRow(idx, { packageNetKg: e.target.value })}
                        />
                      </td>
                      <td className="hs-num">
                        <input
                          className="hs-inline-input hs-num"
                          aria-label={`第${idx + 1}行体积 CBM`}
                          value={row.packageCbm}
                          disabled={!canWrite}
                          onChange={(e) => updateRow(idx, { packageCbm: e.target.value })}
                        />
                      </td>
                      <td>
                        <input
                          className="hs-inline-input"
                          aria-label={`第${idx + 1}行默认付款条款`}
                          value={row.paymentTerms}
                          disabled={!canWrite}
                          onChange={(e) => updateRow(idx, { paymentTerms: e.target.value })}
                        />
                      </td>
                    </>
                  ) : null}
                  {canWrite ? (
                    <td className="catalog-operation">
                      <button
                        type="button"
                        className="rg-btn rg-btn-sm"
                        title="删除产品行"
                        aria-label={`删除第${idx + 1}行产品`}
                        onClick={() => setItems((prev) => prev.filter((_, i) => i !== idx))}
                      >
                        <DeleteOutlined />
                      </button>
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {canWrite ? (
        <div className="hs-footer">
          <button type="button" className="rg-btn rg-btn-primary" disabled={busy} onClick={() => void save()}>
            {busy ? '保存中…' : '保存基础价目表'}
          </button>
        </div>
      ) : null}
    </section>
  );
}
