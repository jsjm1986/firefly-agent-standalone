/**
 * 跨行业通用决策与交互原语（ComparisonMatrix / ChartBlock / EditableTable）：
 *
 * 严格遵循 apps/web/DESIGN.md「靛蓝印泥·单证室」：
 * - 宣纸底色 + 1px 发丝线 + 深靛蓝（#2f3e8f）主强调 + tabular-nums 数字对齐；
 * - 零渐变、零阴影堆砌、零任意 HTML/脚本执行；
 * - 交互组件全部经 UiActionContext 发 POST /api/v1/ui-actions 回流服务端校验与审计。
 */
import { CheckCircleFilled, PlusOutlined } from '@ant-design/icons';
import { useState } from 'react';
import { useUiAction } from './context';
import { BlockShell } from './shared';

type ScalarCell = string | number | boolean | null;

function formatScalar(value: ScalarCell | undefined): string {
  if (value === undefined || value === null || value === '') return '—';
  if (typeof value === 'boolean') return value ? '是' : '否';
  return String(value);
}

/* ---------- ComparisonMatrix ---------- */
type ComparisonOption = {
  key?: string;
  title?: string;
  badge?: string;
  recommended?: boolean;
  summary?: string;
  actionLabel?: string;
  payload?: Record<string, unknown>;
};

type ComparisonCriterion = {
  key?: string;
  label?: string;
  hint?: string;
  values?: Record<string, ScalarCell>;
  highlightOptionKey?: string;
};

export function ComparisonMatrixBlock(props: {
  title?: string;
  subtitle?: string;
  options?: ComparisonOption[];
  criteria?: ComparisonCriterion[];
  selectAction?: string;
}) {
  const { send } = useUiAction();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [chosenKey, setChosenKey] = useState<string | null>(null);

  const options = props.options ?? [];
  const criteria = props.criteria ?? [];

  const handleSelect = async (opt: ComparisonOption) => {
    const key = opt.key ?? opt.title ?? '';
    if (!props.selectAction || !key || busyKey || chosenKey) return;
    setBusyKey(key);
    const ok = await send(props.selectAction, {
      ...(opt.payload ?? {}),
      topic: props.title ?? '方案比选',
      choiceKey: key,
      choiceLabel: opt.title ?? key,
      summary: opt.summary ?? '',
    });
    setBusyKey(null);
    if (ok) setChosenKey(key);
  };

  return (
    <BlockShell title={props.title} note={props.subtitle}>
      <div className="rg-table-wrap">
        <table className="rg-table rg-matrix-table">
          <thead>
            <tr>
              <th className="rg-matrix-dim-col">评估维度</th>
              {options.map((opt, idx) => {
                const key = opt.key ?? `opt_${idx}`;
                return (
                  <th
                    key={key}
                    className={`rg-matrix-opt-head${opt.recommended ? ' rg-matrix-opt-rec' : ''}${chosenKey === key ? ' rg-matrix-opt-chosen' : ''}`}
                  >
                    <div className="rg-matrix-opt-title">
                      <span>{opt.title ?? key}</span>
                      {opt.recommended ? <span className="rg-tag">推荐</span> : null}
                      {opt.badge ? <span className="rg-tag rg-tag-soft">{opt.badge}</span> : null}
                    </div>
                    {opt.summary ? <p className="rg-matrix-opt-summary">{opt.summary}</p> : null}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {criteria.map((row, rIdx) => (
              <tr key={row.key ?? rIdx}>
                <td className="rg-cell-lead rg-matrix-dim-cell">
                  <div>{row.label ?? row.key ?? '—'}</div>
                  {row.hint ? <small className="rg-matrix-dim-hint">{row.hint}</small> : null}
                </td>
                {options.map((opt, cIdx) => {
                  const optKey = opt.key ?? `opt_${cIdx}`;
                  const raw = row.values?.[optKey];
                  const isBest = Boolean(row.highlightOptionKey && row.highlightOptionKey === optKey);
                  return (
                    <td
                      key={optKey}
                      className={`rg-matrix-val-cell${opt.recommended ? ' rg-matrix-col-rec' : ''}${isBest ? ' rg-matrix-cell-best' : ''}`}
                    >
                      {typeof raw === 'boolean' ? (
                        <span className={raw ? 'rg-bool-yes' : 'rg-bool-no'}>{raw ? '✓ 满足' : '— 暂不满足'}</span>
                      ) : (
                        formatScalar(raw)
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
          {props.selectAction ? (
            <tfoot>
              <tr>
                <td className="rg-matrix-foot-label">快速拍板</td>
                {options.map((opt, idx) => {
                  const key = opt.key ?? `opt_${idx}`;
                  const isChosen = chosenKey === key;
                  return (
                    <td key={key} className={`rg-matrix-foot-cell${opt.recommended ? ' rg-matrix-col-rec' : ''}`}>
                      {isChosen ? (
                        <span className="rg-matrix-chosen-mark">
                          <CheckCircleFilled /> 已选定
                        </span>
                      ) : (
                        <button
                          type="button"
                          className={opt.recommended ? 'rg-btn rg-btn-sm rg-btn-primary' : 'rg-btn rg-btn-sm'}
                          disabled={Boolean(busyKey) || Boolean(chosenKey)}
                          onClick={() => void handleSelect(opt)}
                        >
                          {busyKey === key ? '提交中…' : (opt.actionLabel ?? '采用此方案')}
                        </button>
                      )}
                    </td>
                  );
                })}
              </tr>
            </tfoot>
          ) : null}
        </table>
      </div>
    </BlockShell>
  );
}

/* ---------- ChartBlock ---------- */
type ChartSeriesPoint = {
  label?: string;
  value?: number;
  secondaryValue?: number;
  hint?: string;
  highlight?: boolean;
};

function fmtChartNum(value: number, unit?: string): string {
  const num = Number.isInteger(value) ? value.toLocaleString('zh-CN') : value.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
  return unit ? `${num} ${unit}` : num;
}

export function ChartBlockBlock(props: {
  title?: string;
  subtitle?: string;
  chartType?: 'bar' | 'horizontal_bar' | 'line' | 'radar';
  unit?: string;
  primaryLegend?: string;
  secondaryLegend?: string;
  maxValue?: number;
  series?: ChartSeriesPoint[];
}) {
  const series = (props.series ?? []).map((s, i) => ({
    label: s.label ?? `项 ${i + 1}`,
    value: typeof s.value === 'number' && Number.isFinite(s.value) ? s.value : 0,
    secondaryValue: typeof s.secondaryValue === 'number' && Number.isFinite(s.secondaryValue) ? s.secondaryValue : undefined,
    hint: s.hint,
    highlight: Boolean(s.highlight),
  }));
  const chartType = props.chartType ?? 'horizontal_bar';
  const hasSecondary = series.some((s) => s.secondaryValue !== undefined);
  const rawMax = Math.max(
    1,
    ...series.map((s) => Math.max(Math.abs(s.value), s.secondaryValue !== undefined ? Math.abs(s.secondaryValue) : 0)),
  );
  const scaleMax = props.maxValue && props.maxValue > 0 ? props.maxValue : rawMax * 1.12;

  const legend =
    props.primaryLegend || (hasSecondary && props.secondaryLegend) ? (
      <div className="rg-chart-legend">
        {props.primaryLegend ? (
          <span>
            <i className="rg-chart-swatch rg-chart-swatch-primary" />
            {props.primaryLegend}
          </span>
        ) : null}
        {hasSecondary ? (
          <span>
            <i className="rg-chart-swatch rg-chart-swatch-secondary" />
            {props.secondaryLegend ?? '对比基准'}
          </span>
        ) : null}
      </div>
    ) : null;

  if (series.length === 0) {
    return (
      <BlockShell title={props.title} note={props.subtitle}>
        <div className="rg-empty">暂无可绘制数据</div>
      </BlockShell>
    );
  }

  return (
    <BlockShell title={props.title} note={props.subtitle}>
      {legend}
      {chartType === 'horizontal_bar' ? (
        <div className="rg-hbar-list">
          {series.map((item, idx) => {
            const pct = Math.max(2, Math.min(100, (Math.max(0, item.value) / scaleMax) * 100));
            const secPct =
              item.secondaryValue !== undefined ? Math.max(2, Math.min(100, (Math.max(0, item.secondaryValue) / scaleMax) * 100)) : null;
            return (
              <div className="rg-hbar-row" key={`${item.label}-${idx}`}>
                <div className="rg-hbar-label" title={item.hint || item.label}>
                  <span>{item.label}</span>
                  {item.hint ? <small>{item.hint}</small> : null}
                </div>
                <div className="rg-hbar-tracks">
                  <div className="rg-hbar-track">
                    <span
                      className={`rg-hbar-fill${item.highlight ? ' rg-hbar-fill-highlight' : ''}`}
                      style={{ width: `${pct.toFixed(1)}%` }}
                    />
                  </div>
                  {secPct !== null ? (
                    <div className="rg-hbar-track rg-hbar-track-sec">
                      <span className="rg-hbar-fill-sec" style={{ width: `${secPct.toFixed(1)}%` }} />
                    </div>
                  ) : null}
                </div>
                <div className="rg-hbar-val">
                  <strong>{fmtChartNum(item.value, props.unit)}</strong>
                  {item.secondaryValue !== undefined ? <small>{fmtChartNum(item.secondaryValue, props.unit)}</small> : null}
                </div>
              </div>
            );
          })}
        </div>
      ) : chartType === 'radar' ? (
        (() => {
          const size = 280;
          const cx = size / 2;
          const cy = size / 2;
          const r = 92;
          const n = Math.max(3, series.length);
          const pointAt = (index: number, ratio: number) => {
            const angle = (Math.PI * 2 * index) / n - Math.PI / 2;
            return { x: cx + Math.cos(angle) * r * ratio, y: cy + Math.sin(angle) * r * ratio };
          };
          const polyPoints = (ratios: number[]) =>
            ratios
              .map((ratio, i) => {
                const pt = pointAt(i, Math.max(0.04, Math.min(1, ratio)));
                return `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`;
              })
              .join(' ');
          const primaryPts = polyPoints(series.map((s) => s.value / (props.maxValue ?? Math.max(100, rawMax))));
          const secondaryPts = hasSecondary
            ? polyPoints(series.map((s) => (s.secondaryValue ?? 0) / (props.maxValue ?? Math.max(100, rawMax))))
            : null;
          return (
            <div className="rg-chart-radar-wrap">
              <svg viewBox={`0 0 ${size} ${size}`} className="rg-chart-radar-svg" role="img" aria-label={props.title ?? '雷达图'}>
                {[0.25, 0.5, 0.75, 1].map((ring) => (
                  <polygon
                    key={ring}
                    points={polyPoints(Array.from({ length: n }, () => ring))}
                    fill="none"
                    stroke="#e2e0d8"
                    strokeWidth="1"
                  />
                ))}
                {series.map((_, i) => {
                  const end = pointAt(i, 1);
                  return <line key={i} x1={cx} y1={cy} x2={end.x} y2={end.y} stroke="#e2e0d8" strokeWidth="1" />;
                })}
                {secondaryPts ? (
                  <polygon
                    points={secondaryPts}
                    fill="rgba(130, 138, 152, 0.12)"
                    stroke="#8b92a0"
                    strokeWidth="1.5"
                    strokeDasharray="4 3"
                  />
                ) : null}
                <polygon points={primaryPts} fill="rgba(47, 62, 143, 0.16)" stroke="#2f3e8f" strokeWidth="2" />
                {series.map((s, i) => {
                  const pt = pointAt(i, Math.max(0.04, Math.min(1, s.value / (props.maxValue ?? Math.max(100, rawMax)))));
                  const lbl = pointAt(i, 1.24);
                  const anchor = lbl.x < cx - 10 ? 'end' : lbl.x > cx + 10 ? 'start' : 'middle';
                  return (
                    <g key={s.label}>
                      <circle cx={pt.x} cy={pt.y} r="3" fill="#2f3e8f" />
                      <text x={lbl.x} y={lbl.y} textAnchor={anchor} dominantBaseline="middle" className="rg-svg-label">
                        {s.label.slice(0, 8)}
                      </text>
                    </g>
                  );
                })}
              </svg>
              <ul className="rg-chart-radar-list">
                {series.map((s, idx) => (
                  <li key={`${s.label}-${idx}`}>
                    <span>{s.label}</span>
                    <strong>{fmtChartNum(s.value, props.unit)}</strong>
                    {s.secondaryValue !== undefined ? <small>基准 {fmtChartNum(s.secondaryValue, props.unit)}</small> : null}
                  </li>
                ))}
              </ul>
            </div>
          );
        })()
      ) : (
        (() => {
          const w = Math.max(460, series.length * 76);
          const h = 210;
          const padL = 44;
          const padR = 16;
          const padT = 22;
          const padB = 40;
          const plotW = w - padL - padR;
          const plotH = h - padT - padB;
          const slotW = plotW / series.length;
          const yOf = (v: number) => padT + plotH - (Math.max(0, v) / scaleMax) * plotH;

          return (
            <div className="rg-chart-svg-scroll">
              <svg viewBox={`0 0 ${w} ${h}`} className="rg-chart-svg" role="img" aria-label={props.title ?? '数据图表'}>
                {[0, 0.5, 1].map((tick) => {
                  const y = padT + plotH * (1 - tick);
                  const val = Math.round(scaleMax * tick);
                  return (
                    <g key={tick}>
                      <line x1={padL} y1={y} x2={w - padR} y2={y} stroke="#e6e4dc" strokeWidth="1" />
                      <text x={padL - 6} y={y + 3} textAnchor="end" className="rg-svg-axis">
                        {val}
                      </text>
                    </g>
                  );
                })}
                {chartType === 'bar' ? (
                  series.map((s, i) => {
                    const barW = hasSecondary ? Math.min(20, slotW * 0.34) : Math.min(30, slotW * 0.52);
                    const cx = padL + slotW * i + slotW / 2;
                    const y1 = yOf(s.value);
                    const h1 = Math.max(2, padT + plotH - y1);
                    const x1 = hasSecondary ? cx - barW - 2 : cx - barW / 2;
                    const y2 = s.secondaryValue !== undefined ? yOf(s.secondaryValue) : padT + plotH;
                    const h2 = s.secondaryValue !== undefined ? Math.max(2, padT + plotH - y2) : 0;
                    return (
                      <g key={`${s.label}-${i}`}>
                        <rect x={x1} y={y1} width={barW} height={h1} rx="1.5" fill={s.highlight ? '#1d2b6f' : '#2f3e8f'} />
                        <text x={x1 + barW / 2} y={y1 - 5} textAnchor="middle" className="rg-svg-val">
                          {s.value}
                        </text>
                        {s.secondaryValue !== undefined ? (
                          <rect x={cx + 2} y={y2} width={barW} height={h2} rx="1.5" fill="#9ea5b3" />
                        ) : null}
                        <text x={cx} y={h - 14} textAnchor="middle" className="rg-svg-label">
                          {s.label.slice(0, 9)}
                        </text>
                      </g>
                    );
                  })
                ) : (
                  <>
                    {hasSecondary ? (
                      <polyline
                        fill="none"
                        stroke="#9ea5b3"
                        strokeWidth="1.5"
                        strokeDasharray="4 3"
                        points={series
                          .map((s, i) => `${(padL + slotW * i + slotW / 2).toFixed(1)},${yOf(s.secondaryValue ?? 0).toFixed(1)}`)
                          .join(' ')}
                      />
                    ) : null}
                    <polyline
                      fill="none"
                      stroke="#2f3e8f"
                      strokeWidth="2"
                      points={series.map((s, i) => `${(padL + slotW * i + slotW / 2).toFixed(1)},${yOf(s.value).toFixed(1)}`).join(' ')}
                    />
                    {series.map((s, i) => {
                      const cx = padL + slotW * i + slotW / 2;
                      const cy = yOf(s.value);
                      return (
                        <g key={`${s.label}-${i}`}>
                          <circle cx={cx} cy={cy} r="3.5" fill="#2f3e8f" />
                          <text x={cx} y={cy - 8} textAnchor="middle" className="rg-svg-val">
                            {s.value}
                          </text>
                          <text x={cx} y={h - 14} textAnchor="middle" className="rg-svg-label">
                            {s.label.slice(0, 9)}
                          </text>
                        </g>
                      );
                    })}
                  </>
                )}
              </svg>
            </div>
          );
        })()
      )}
    </BlockShell>
  );
}

/* ---------- EditableTable ---------- */
type EditableColumn = {
  key?: string;
  title?: string;
  editable?: boolean;
  type?: 'text' | 'number' | 'select' | 'checkbox';
  options?: Array<{ value: string; label: string }>;
  placeholder?: string;
};

export function EditableTableBlock(props: {
  title?: string;
  subtitle?: string;
  columns?: EditableColumn[];
  rows?: Array<Record<string, ScalarCell>>;
  allowAddRow?: boolean;
  submitAction?: string;
  submitLabel?: string;
  contextPayload?: Record<string, unknown>;
}) {
  const { send } = useUiAction();
  const columns = (props.columns ?? []).map((col, idx) => ({
    key: col.key ?? `col_${idx}`,
    title: col.title ?? col.key ?? `列 ${idx + 1}`,
    editable: Boolean(col.editable),
    type: col.type ?? 'text',
    options: col.options ?? [],
    placeholder: col.placeholder,
  }));
  const [rows, setRows] = useState<Array<Record<string, ScalarCell>>>(() => (props.rows ?? []).map((r) => ({ ...r })));
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  const updateCell = (rowIdx: number, colKey: string, value: ScalarCell) => {
    setRows((prev) => prev.map((row, idx) => (idx === rowIdx ? { ...row, [colKey]: value } : row)));
  };

  const addRow = () => {
    if (rows.length >= 30) return;
    const blank: Record<string, ScalarCell> = {};
    for (const col of columns) {
      blank[col.key] = col.type === 'checkbox' ? false : '';
    }
    setRows((prev) => [...prev, blank]);
  };

  const handleSubmit = async () => {
    if (!props.submitAction || busy || done) return;
    setBusy(true);
    const ok = await send(props.submitAction, {
      ...(props.contextPayload ?? {}),
      title: props.title ?? '结构化表格确认',
      columns: columns.map((c) => ({ key: c.key, title: c.title })),
      rows,
    });
    setBusy(false);
    if (ok) setDone(true);
  };

  return (
    <BlockShell title={props.title} note={props.subtitle}>
      <div className="rg-table-wrap">
        <table className="rg-table rg-edit-table">
          <thead>
            <tr>
              {columns.map((col) => (
                <th key={col.key}>{col.title}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, rIdx) => (
              <tr key={rIdx}>
                {columns.map((col, cIdx) => {
                  const val = row[col.key];
                  if (!col.editable || done) {
                    return (
                      <td key={col.key} className={cIdx === 0 ? 'rg-cell-lead' : undefined}>
                        {formatScalar(val)}
                      </td>
                    );
                  }
                  if (col.type === 'checkbox') {
                    return (
                      <td key={col.key}>
                        <input
                          type="checkbox"
                          className="rg-edit-check"
                          checked={Boolean(val)}
                          aria-label={`${col.title} 第 ${rIdx + 1} 行`}
                          onChange={(e) => updateCell(rIdx, col.key, e.target.checked)}
                        />
                      </td>
                    );
                  }
                  if (col.type === 'select') {
                    return (
                      <td key={col.key}>
                        <select
                          className="rg-edit-input"
                          value={val === null || val === undefined ? '' : String(val)}
                          aria-label={`${col.title} 第 ${rIdx + 1} 行`}
                          onChange={(e) => updateCell(rIdx, col.key, e.target.value)}
                        >
                          <option value="">请选择</option>
                          {col.options.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </td>
                    );
                  }
                  return (
                    <td key={col.key}>
                      <input
                        type={col.type === 'number' ? 'number' : 'text'}
                        step={col.type === 'number' ? 'any' : undefined}
                        className={`rg-edit-input${col.type === 'number' ? ' rg-edit-num' : ''}`}
                        value={val === null || val === undefined ? '' : String(val)}
                        placeholder={col.placeholder}
                        aria-label={`${col.title} 第 ${rIdx + 1} 行`}
                        onChange={(e) => {
                          if (col.type === 'number') {
                            const raw = e.target.value;
                            updateCell(rIdx, col.key, raw === '' ? null : Number(raw));
                          } else {
                            updateCell(rIdx, col.key, e.target.value);
                          }
                        }}
                      />
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="rg-edit-table-foot">
        {done ? (
          <span className="rg-form-done">
            <CheckCircleFilled /> 已确认并提交 {rows.length} 行数据，助手正在继续处理。
          </span>
        ) : (
          <>
            {props.allowAddRow && rows.length < 30 ? (
              <button type="button" className="rg-btn rg-btn-sm" disabled={busy} onClick={addRow}>
                <PlusOutlined /> 新增一行
              </button>
            ) : null}
            <button
              type="button"
              className="rg-btn rg-btn-sm rg-btn-primary"
              disabled={!props.submitAction || busy}
              onClick={() => void handleSubmit()}
            >
              {busy ? '正在提交…' : (props.submitLabel ?? '确认并提交修改')}
            </button>
          </>
        )}
      </div>
    </BlockShell>
  );
}
