/**
 * 报价编辑表单 —— 受控组件，覆盖报价输入的全部维度：
 * 基本信息（术语/币种/日期）、产品与定价、运输交货付款、装运参数、
 * 物流费用行（计费依据/金额/汇率/包含关系）、保险与汇率。
 *
 * 前端不做任何金额计算；术语相关显隐仅决定表单呈现，权威校验在服务端。
 */
import { App, Checkbox, Input, Select } from 'antd';
import { apiRequest } from '../api/client';
import { useState, type ReactNode } from 'react';
import {
  COST_STATUS_OPTIONS,
  DESTINATION_CHARGES_OPTIONS,
  GOODS_STATUS_OPTIONS,
  HANDOVER_TYPE_OPTIONS,
  INSURANCE_COVERAGE_OPTIONS,
  INSURANCE_MODE_OPTIONS,
  PRICING_MODE_OPTIONS,
  TERM_META,
  TRANSPORT_MODE_OPTIONS,
  type CustomerLite,
  type QuoteCalcLine,
  type QuoteCostRow,
  type QuoteGoodsRow,
  type QuoteInput,
} from './types';

type Meta = { terms: string[]; currencies: string[]; bases: Record<string, string> };

/* ---------- 小部件 ---------- */

function Field({
  label,
  children,
  hint,
  wide,
  required,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
  wide?: boolean;
  required?: boolean;
}) {
  return (
    <label className={`qf${wide ? ' qf-wide' : ''}`}>
      <span className="qf-label">
        {label}
        {required ? <em className="qf-required">*</em> : null}
      </span>
      {children}
      {hint ? <span className="qf-hint">{hint}</span> : null}
    </label>
  );
}

function moneyInput(value: string, onChange: (next: string) => void, placeholder = ''): ReactNode {
  return <Input value={value} inputMode="decimal" placeholder={placeholder} onChange={(event) => onChange(event.target.value)} />;
}

function dateInput(value: string, onChange: (next: string) => void): ReactNode {
  return <Input type="date" value={value} onChange={(event) => onChange(event.target.value)} />;
}

/* ---------- 主组件 ---------- */

export function QuotationEditor({
  companyId,
  value: q,
  onChange,
  meta,
  customers,
  customerLocked,
  calculationLines,
}: {
  companyId: string;
  value: QuoteInput;
  onChange: (next: QuoteInput) => void;
  meta: Meta;
  customers: CustomerLite[];
  customerLocked?: boolean;
  /** 最近一次服务端试算的物流行（用于标注费用行归属与金额）；可为空。 */
  calculationLines?: QuoteCalcLine[];
}) {
  const { modal } = App.useApp();
  const termMeta = TERM_META[q.term];
  const insuranceRequired = Boolean(termMeta?.insurance);
  const service = q.term === 'SERVICE';
  const isExw = service || q.term === 'EXW';

  const update = (patch: Partial<QuoteInput>): void => onChange({ ...q, ...patch });
  const updateRoute = (key: string, val: string | boolean): void => update({ route: { ...q.route, [key]: val } });
  const updatePricing = (key: string, val: string): void => update({ pricing: { ...q.pricing, [key]: val } });
  const updateCargo = (key: string, val: string): void => update({ cargo: { ...q.cargo, [key]: val } });
  const updateConditions = (key: string, val: string | boolean): void => update({ conditions: { ...q.conditions, [key]: val } });
  const updateInsurance = (key: string, val: string | boolean): void => update({ insurance: { ...q.insurance, [key]: val } });

  const updateGoods = (index: number, key: keyof QuoteGoodsRow, val: string): void => {
    const goods = q.goods.map((row, position) => {
      if (position !== index) return row;
      const next = { ...row, [key]: val };
      // 对齐旧系统：编辑产品行任意字段视为操作人确认价格 / 成本（状态可手工改回）。
      if (key !== 'status' && row.status === 'pending') next.status = 'quoted';
      return next;
    });
    update({ goods });
  };

  const updateCost = (index: number, key: keyof QuoteCostRow, val: string): void => {
    const costs = q.costs.map((row, position) => {
      if (position !== index) return row;
      const next = { ...row, [key]: val };
      // 对齐旧系统：编辑金额类字段把「待询价」自动推进为「已取得报价」。
      if (['amount', 'minimum', 'currency', 'source', 'validUntil'].includes(key) && row.status === 'pending') next.status = 'quoted';
      return next;
    });
    update({ costs });
  };

  const addGoodsRow = (): void => {
    const row: QuoteGoodsRow = {
      id: crypto.randomUUID(),
      description: '',
      quantity: '',
      unit: service ? '' : 'pcs',
      unitCost: '',
      currency: q.currency,
      source: '',
      validUntil: '',
      status: 'pending',
    };
    update({ goods: [...q.goods, row] });
  };

  const removeGoodsRow = (index: number): void => {
    update({ goods: q.goods.filter((_, position) => position !== index) });
  };

  // 汇率区：货行 / 费用行 / 保险中出现的非报价币种（对齐旧系统并补入保险币种）。
  const fxCurrencies = [
    ...new Set(
      [...q.goods.map((row) => row.currency), ...q.costs.map((row) => row.currency), q.insurance.currency].filter(
        (currency) => currency && currency !== q.currency,
      ),
    ),
  ];

  type Snapshot = { target: string; rates: Record<string, string>; asOf: string; source: string };
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [fxBusy, setFxBusy] = useState(false);
  const [fxError, setFxError] = useState('');
  const rates = snapshot?.target === q.currency && snapshot.asOf <= q.date ? snapshot : undefined;
  const fetchRates = async () => {
    setFxError('');
    setSnapshot(undefined);
    setFxBusy(true);
    try {
      const response = await apiRequest<Snapshot>(
        '/companies/' + companyId + '/quotations/reference-rates?' + new URLSearchParams({ currency: q.currency, date: q.date }),
      );
      setSnapshot(response);
    } catch (e) {
      setFxError((e as Error).message);
    } finally {
      setFxBusy(false);
    }
  };
  const updateFx = (currency: string, key: 'rate' | 'source' | 'asOf', val: string): void => {
    update({ fx: { ...q.fx, [currency]: { ...q.fx[currency], [key]: val } } });
  };

  const lineOf = (costId: string): QuoteCalcLine | undefined => calculationLines?.find((line) => line.id === costId);

  return (
    <div className="quote-form">
      {/* ---------- 基本信息 ---------- */}
      <section className="quote-form-section">
        <h3>1. {service ? '核对服务交付与报价日期' : '选择贸易术语与交货地点'}</h3>
        {q.simulation ? (
          <p className="quote-sim-banner">演示数据 · 输入的成本与运费为验证算例，保存与导出均标记为演示，不构成实际报价。</p>
        ) : null}
        <div className="qf-grid">
          <Field label="报价客户" required wide hint={customerLocked ? '随关联商机确定；为其他客户报价可新建空白报价。' : undefined}>
            <Select
              showSearch
              disabled={customerLocked}
              optionFilterProp="label"
              placeholder="选择本企业的报价客户"
              value={q.customerId || undefined}
              options={customers.map((customer) => ({
                value: customer.id,
                label: `${customer.legalName}${customer.countryCode ? ` · ${customer.countryCode}` : ''}${customer.exercise ? '（演示）' : ''}`,
              }))}
              onChange={(next) => update({ customerId: next })}
            />
          </Field>
          <Field label="贸易术语或服务交付" required wide hint={termMeta ? `${termMeta.label} · ${termMeta.name}` : undefined}>
            <div className="quote-term-pills" role="radiogroup" aria-label="贸易术语">
              {meta.terms.map((term) => {
                const active = q.term === term;
                return (
                  <button
                    key={term}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    title={TERM_META[term] ? `${TERM_META[term].label} · ${TERM_META[term].name}` : term}
                    className={'quote-term-pill' + (active ? ' is-active' : '')}
                    onClick={() =>
                      update(
                        (term === 'SERVICE') === service
                          ? { term }
                          : {
                              term,
                              route: { ...q.route, origin: '', loadingPort: '', destinationPort: '', handover: '', destinationPlace: '' },
                              goods: q.goods.map((row) => ({ ...row, unit: row.unit === 'pcs' ? '' : row.unit })),
                              conditions: { ...q.conditions, packingIncluded: false, exclusions: '', payment: '', leadTime: '' },
                            },
                      )
                    }
                  >
                    <span className="quote-term-code">{term}</span>
                    {TERM_META[term]?.label ? <span className="quote-term-zh">{TERM_META[term].label}</span> : null}
                  </button>
                );
              })}
            </div>
          </Field>
          <Field label="报价币种" required>
            <Select
              value={q.currency}
              options={meta.currencies.map((currency) => ({ value: currency }))}
              onChange={(next) => {
                if (next === q.currency) return;
                const apply = () => {
                  setSnapshot(undefined);
                  update({ currency: next, fx: {} });
                };
                if (!Object.keys(q.fx).length) {
                  apply();
                  return;
                }
                modal.confirm({
                  title: '切换报价币种',
                  content: '切换后已录入的汇率将被清空，需要重新核对。确认切换？',
                  okText: '清空并切换',
                  cancelText: '取消',
                  onOk: apply,
                });
              }}
            />
          </Field>
          <Field label="报价日期" required>
            {dateInput(q.date, (next) => update({ date: next }))}
          </Field>
          <Field label="报价有效期" required>
            {dateInput(q.validUntil, (next) => update({ validUntil: next }))}
          </Field>
          <Field label={service ? '预计交付日' : '预计出运日'}>{dateInput(q.shipmentDate, (next) => update({ shipmentDate: next }))}</Field>
        </div>
      </section>
      {/* ---------- 产品与定价 ---------- */}
      <section className="quote-form-section">
        <h3>
          2. {service ? '服务明细' : '货品明细'}（{q.goods.length} 行）
        </h3>
        <div className="quote-goods-list">
          {q.goods.map((row, index) => (
            <div className="quote-goods-row" key={row.id || index}>
              <div className="quote-goods-head">
                <span className="quote-goods-index">
                  {service ? '服务' : '产品'} {index + 1}
                </span>
                <span className="quote-goods-tools">
                  <Select
                    size="small"
                    value={row.status}
                    options={GOODS_STATUS_OPTIONS}
                    onChange={(next) => updateGoods(index, 'status', next)}
                  />
                  {q.goods.length > 1 ? (
                    <button type="button" className="rg-btn rg-btn-sm rg-btn-ghost-danger" onClick={() => removeGoodsRow(index)}>
                      移除本行
                    </button>
                  ) : null}
                </span>
              </div>
              <div className="qf-grid">
                <Field label={service ? '服务项目' : '产品及型号'} required wide>
                  <Input
                    value={row.description}
                    placeholder={service ? '服务名称、范围或套餐' : '产品名称、型号或规格'}
                    onChange={(event) => updateGoods(index, 'description', event.target.value)}
                  />
                </Field>
                <Field label="数量" required>
                  {moneyInput(row.quantity, (next) => updateGoods(index, 'quantity', next))}
                </Field>
                <Field label="销售单位" required>
                  <Input
                    value={row.unit}
                    placeholder={service ? '账号 / 月 / 人日…' : 'pcs / 片 / 套…'}
                    onChange={(event) => updateGoods(index, 'unit', event.target.value)}
                  />
                </Field>
                <Field label="单位成本或指定售价" required>
                  {moneyInput(row.unitCost, (next) => updateGoods(index, 'unitCost', next))}
                </Field>
                <Field label="成本币种">
                  <Select
                    value={row.currency}
                    options={meta.currencies.map((currency) => ({ value: currency }))}
                    onChange={(next) => updateGoods(index, 'currency', next)}
                  />
                </Field>
                <Field
                  label="成本依据"
                  required
                  hint="写清成本出处（采购单、核价记录等）——这是防亏本的底线：有依据的报价将来亏了他查得到源头，没依据的低价系统宁可不发。"
                >
                  <Input
                    value={row.source}
                    placeholder="采购单 / 核价记录等"
                    onChange={(event) => updateGoods(index, 'source', event.target.value)}
                  />
                </Field>
                <Field label="依据有效期" required>
                  {dateInput(row.validUntil, (next) => updateGoods(index, 'validUntil', next))}
                </Field>
              </div>
            </div>
          ))}
        </div>
        <button type="button" className="rg-btn rg-btn-sm" onClick={addGoodsRow}>
          {service ? '添加服务' : '添加产品'}
        </button>
        <div className="qf-grid quote-pricing-grid">
          <Field label="计价方法" required>
            <Select value={q.pricing.mode} options={PRICING_MODE_OPTIONS} onChange={(next) => updatePricing('mode', next)} />
          </Field>
          {q.pricing.mode !== 'sell' ? (
            <Field label={q.pricing.mode === 'margin' ? '销售毛利率（%）' : '成本加价率（%）'} required>
              {moneyInput(q.pricing.rate, (next) => updatePricing('rate', next))}
            </Field>
          ) : null}
        </div>
      </section>
      {/* ---------- 运输、交货与付款 ---------- */}
      <section className="quote-form-section">
        <h3>{service ? '交付与付款' : '运输、交货与付款'}</h3>
        <div className="qf-grid">
          <Field
            label={service ? '服务交付范围或方式' : '工厂交货地点'}
            required={isExw}
            hint={service ? '例如云端部署，12 个月支持' : isExw ? 'EXW 术语下此处即指定交货地点' : undefined}
          >
            <Input value={q.route.origin} onChange={(event) => updateRoute('origin', event.target.value)} />
          </Field>
          {!isExw ? (
            <>
              <Field label="运输方式" required hint={termMeta?.sea ? '当前术语仅适用于海运或内河运输' : undefined}>
                <Select value={q.route.mode} options={TRANSPORT_MODE_OPTIONS} onChange={(next) => updateRoute('mode', next)} />
              </Field>
              <Field label="实际交接方式" required>
                <Select
                  value={q.route.handoverType}
                  options={HANDOVER_TYPE_OPTIONS}
                  onChange={(next) => updateRoute('handoverType', next)}
                />
              </Field>
              {q.term === 'FCA' ? (
                <div className="qf qf-check">
                  <Checkbox checked={q.route.fcaAtSeller} onChange={(event) => updateRoute('fcaAtSeller', event.target.checked)}>
                    在卖方场所交货
                  </Checkbox>
                </div>
              ) : null}
              <Field label="装运港" required={q.term === 'FOB'}>
                <Input value={q.route.loadingPort} onChange={(event) => updateRoute('loadingPort', event.target.value)} />
              </Field>
              <Field label="目的港" required={q.term === 'CFR' || q.term === 'CIF'}>
                <Input value={q.route.destinationPort} onChange={(event) => updateRoute('destinationPort', event.target.value)} />
              </Field>
              <Field label="承运人交接点" required={q.term === 'FCA' || q.term === 'CPT' || q.term === 'CIP'}>
                <Input value={q.route.handover} onChange={(event) => updateRoute('handover', event.target.value)} />
              </Field>
              <Field label="指定目的地" required={q.term === 'CPT' || q.term === 'CIP'}>
                <Input value={q.route.destinationPlace} onChange={(event) => updateRoute('destinationPlace', event.target.value)} />
              </Field>
              <Field label="目的地费用" required={Boolean(termMeta?.main)}>
                <Select
                  value={q.route.destinationCharges}
                  options={DESTINATION_CHARGES_OPTIONS}
                  onChange={(next) => updateRoute('destinationCharges', next)}
                />
              </Field>
            </>
          ) : null}
          <Field label="付款条款" required wide>
            <Input
              value={q.conditions.payment}
              placeholder={service ? '请按合同约定填写付款节点' : '如 30% 预付，70% 装运前付清'}
              onChange={(event) => updateConditions('payment', event.target.value)}
            />
          </Field>
          <Field label="交付条件 / 交期" required wide>
            <Input
              value={q.conditions.leadTime}
              placeholder="交期及起算条件"
              onChange={(event) => updateConditions('leadTime', event.target.value)}
            />
          </Field>
          <Field label="除外责任说明" wide>
            <Input.TextArea
              rows={2}
              value={q.conditions.exclusions}
              onChange={(event) => updateConditions('exclusions', event.target.value)}
            />
          </Field>
          {!service && (
            <div className="qf qf-check">
              <Checkbox
                checked={q.conditions.packingIncluded}
                onChange={(event) => updateConditions('packingIncluded', event.target.checked)}
              >
                基础报价含约定包装
              </Checkbox>
            </div>
          )}
        </div>
      </section>
      {!service && (
        <>
          {' '}
          {/* ---------- 计费数量与装运参数 ---------- */}
          <section className="quote-form-section">
            <h3>计费数量与装运参数</h3>
            <p className="quote-section-note">按件 / 按柜 / 按重量体积计费的费用行从这里取数，W/M 取吨与立方米较大者。</p>
            <div className="qf-grid">
              <Field label="包装件数">{moneyInput(q.cargo.packages, (next) => updateCargo('packages', next))}</Field>
              <Field label="总毛重（kg）">{moneyInput(q.cargo.grossKg, (next) => updateCargo('grossKg', next))}</Field>
              <Field label="计费重量（kg）">{moneyInput(q.cargo.chargeableKg, (next) => updateCargo('chargeableKg', next))}</Field>
              <Field label="体积（m³）">{moneyInput(q.cargo.cbm, (next) => updateCargo('cbm', next))}</Field>
              <Field label="柜数">{moneyInput(q.cargo.containers, (next) => updateCargo('containers', next))}</Field>
              <Field label="柜型">
                <Input
                  value={q.cargo.containerType}
                  placeholder="如 40HQ；混合柜型分别报价"
                  onChange={(event) => updateCargo('containerType', event.target.value)}
                />
              </Field>
            </div>
          </section>
          {/* ---------- 物流费用 ---------- */}
          <section className="quote-form-section">
            <h3>3. {q.term} 卖方费用构成</h3>
            <p className="quote-section-note">费用归属由贸易术语决定；不在卖方责任范围内的行不参与合计。每笔费用需有报价依据与有效期。</p>
            <div className="quote-cost-list">
              {q.costs.map((cost, index) => {
                const line = lineOf(cost.id);
                const inactive = line ? !line.active : false;
                const amountEditable = cost.status === 'quoted' || cost.status === 'pending';
                return (
                  <details className={`quote-cost${inactive ? ' quote-cost-inactive' : ''}`} key={cost.id || index}>
                    <summary>
                      <span className="quote-cost-label">{cost.label || cost.id}</span>
                      <span className="quote-cost-head-tags">
                        {line ? (
                          <span className={`rg-tag ${inactive ? 'rg-tag-soft' : ''}`}>
                            {inactive
                              ? '术语外 · 不计入'
                              : line.amount !== null && line.amount !== undefined
                                ? `${q.currency} ${line.amount}`
                                : '计入'}
                          </span>
                        ) : null}
                        <span className="rg-tag rg-tag-soft">
                          {COST_STATUS_OPTIONS.find((item) => item.value === cost.status)?.label ?? cost.status}
                        </span>
                      </span>
                    </summary>
                    <div className="qf-grid">
                      <Field label="费用状态" required>
                        <Select value={cost.status} options={COST_STATUS_OPTIONS} onChange={(next) => updateCost(index, 'status', next)} />
                      </Field>
                      {cost.status === 'included' ? (
                        <Field label="由哪项费用包含" required>
                          <Select
                            value={cost.includedIn || undefined}
                            placeholder="选择包含项"
                            options={[
                              { value: 'goods', label: '货物售价' },
                              ...q.costs.filter((row) => row.id !== cost.id).map((row) => ({ value: row.id, label: row.label || row.id })),
                            ]}
                            onChange={(next) => updateCost(index, 'includedIn', next)}
                          />
                        </Field>
                      ) : null}
                      <Field label="计费依据" required>
                        <Select
                          value={cost.basis}
                          disabled={!amountEditable}
                          options={Object.entries(meta.bases).map(([value, label]) => ({ value, label }))}
                          onChange={(next) => updateCost(index, 'basis', next)}
                        />
                      </Field>
                      <Field label="金额（单价）" required={cost.status === 'quoted'}>
                        <Input
                          value={cost.amount}
                          inputMode="decimal"
                          disabled={!amountEditable}
                          onChange={(event) => updateCost(index, 'amount', event.target.value)}
                        />
                      </Field>
                      <Field label="原币">
                        <Select
                          value={cost.currency}
                          disabled={!amountEditable}
                          options={meta.currencies.map((currency) => ({ value: currency }))}
                          onChange={(next) => updateCost(index, 'currency', next)}
                        />
                      </Field>
                      <Field label="最低收费">
                        <Input
                          value={cost.minimum}
                          inputMode="decimal"
                          disabled={!amountEditable}
                          onChange={(event) => updateCost(index, 'minimum', event.target.value)}
                        />
                      </Field>
                      <Field label={cost.status === 'included' ? '包含依据' : cost.status === 'na' ? '不适用依据' : '报价来源'} required>
                        <Input value={cost.source} onChange={(event) => updateCost(index, 'source', event.target.value)} />
                      </Field>
                      <Field label="有效期" required>
                        {dateInput(cost.validUntil, (next) => updateCost(index, 'validUntil', next))}
                      </Field>
                    </div>
                  </details>
                );
              })}
            </div>
          </section>
        </>
      )}{' '}
      {/* ---------- 保险（CIF / CIP） ---------- */}
      {insuranceRequired ? (
        <section className="quote-form-section">
          <h3>保险</h3>
          <p className="quote-section-note">{q.term === 'CIP' ? 'CIP 标准方案采用 ICC(A) 或同等保障，' : ''}保额不得低于合同金额 110%。</p>
          <div className="qf-grid">
            <Field label="保险口径" required>
              <Select value={q.insurance.mode} options={INSURANCE_MODE_OPTIONS} onChange={(next) => updateInsurance('mode', next)} />
            </Field>
            {q.insurance.mode === 'premium' ? (
              <Field label="固定保费" required>
                {moneyInput(q.insurance.premium, (next) => updateInsurance('premium', next))}
              </Field>
            ) : null}
            {q.insurance.mode === 'rate' ? (
              <Field label="费率（%）" required>
                {moneyInput(q.insurance.rate, (next) => updateInsurance('rate', next))}
              </Field>
            ) : null}
            {q.insurance.mode === 'included' ? (
              <Field label="保险费包含于" required>
                <Select
                  value={q.insurance.includedIn || undefined}
                  placeholder="选择包含项"
                  options={[
                    { value: 'goods', label: '货物售价' },
                    ...q.costs.map((row) => ({ value: row.id, label: row.label || row.id })),
                  ]}
                  onChange={(next) => updateInsurance('includedIn', next)}
                />
              </Field>
            ) : null}
            <Field label="保额比例（%）" required hint="标准方案不低于 110%">
              {moneyInput(q.insurance.multiplier, (next) => updateInsurance('multiplier', next))}
            </Field>
            <Field label="承保条款" required>
              <Select
                value={q.insurance.coverage}
                options={INSURANCE_COVERAGE_OPTIONS}
                onChange={(next) => updateInsurance('coverage', next)}
              />
            </Field>
            {q.insurance.mode === 'premium' ? (
              <Field label="保费币种">
                <Select
                  value={q.insurance.currency}
                  options={meta.currencies.map((currency) => ({ value: currency }))}
                  onChange={(next) => updateInsurance('currency', next)}
                />
              </Field>
            ) : null}
            <Field label="保险依据" required>
              <Input value={q.insurance.source} onChange={(event) => updateInsurance('source', event.target.value)} />
            </Field>
            <Field label="保险有效期" required>
              {dateInput(q.insurance.validUntil, (next) => updateInsurance('validUntil', next))}
            </Field>
            <div className="qf qf-check">
              <Checkbox checked={q.insurance.routeConfirmed} onChange={(event) => updateInsurance('routeConfirmed', event.target.checked)}>
                已确认承保区间覆盖约定交货点至目的地、币种与索赔安排
              </Checkbox>
            </div>
          </div>
        </section>
      ) : null}
      {/* ---------- 汇率 ---------- */}
      {fxCurrencies.length > 0 ? (
        <section className="quote-form-section">
          <h3>汇率</h3>
          <button type="button" className="rg-btn" disabled={!q.date || fxBusy} onClick={fetchRates}>
            {fxBusy ? '读取中…' : '获取欧洲央行参考汇率'}
          </button>
          {fxError && <p role="alert">{fxError}</p>}
          {rates && <p>欧洲央行 · {rates.asOf} · 仅供参考，请核对银行结算价后采用。</p>}
          <p className="quote-section-note">非报价币种的成本需要有效汇率、日期与依据；汇率日期不得晚于报价日期。</p>
          {fxCurrencies.map((currency) => {
            const entry = q.fx[currency] ?? {};
            return (
              <div className="quote-fx-row" key={currency}>
                {rates &&
                  (rates.rates[currency] ? (
                    <button
                      type="button"
                      className="rg-btn"
                      onClick={() =>
                        update({
                          fx: {
                            ...q.fx,
                            [currency]: {
                              rate: rates.rates[currency]!,
                              asOf: rates.asOf,
                              source: 'ECB ' + rates.source + ' ' + currency + ' → ' + q.currency,
                            },
                          },
                        })
                      }
                    >
                      采用 {currency} → {q.currency} {rates.rates[currency]}
                    </button>
                  ) : (
                    <span>该币种需手工填写</span>
                  ))}
                <strong className="quote-fx-pair">
                  {currency} → {q.currency}
                </strong>
                <div className="qf-grid">
                  <Field label="汇率" required>
                    {moneyInput(entry.rate ?? '', (next) => updateFx(currency, 'rate', next))}
                  </Field>
                  <Field label="日期" required>
                    {dateInput(entry.asOf ?? '', (next) => updateFx(currency, 'asOf', next))}
                  </Field>
                  <Field label="来源" required>
                    <Input value={entry.source ?? ''} onChange={(event) => updateFx(currency, 'source', event.target.value)} />
                  </Field>
                </div>
              </div>
            );
          })}
        </section>
      ) : null}
      {/* ---------- 备注 ---------- */}
      <section className="quote-form-section">
        <h3>内部备注</h3>
        <Input.TextArea
          rows={2}
          value={q.notes}
          placeholder="仅团队内部可见，不进入报价单证"
          onChange={(event) => update({ notes: event.target.value })}
        />
      </section>
    </div>
  );
}
