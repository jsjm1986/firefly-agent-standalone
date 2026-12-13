/**
 * 市场域组件：MarketComparisonTable / TargetMarketSelector。
 */
import { useState } from 'react';
import { useUiAction } from './context';
import { asRecordList, asText, BlockShell, ScoreBar } from './shared';

/* ---------- MarketComparisonTable ---------- */
type MarketRow = {
  countryCode?: string;
  countryName?: string;
  importScale?: string;
  growthRate?: string;
  competition?: string;
  matchScore?: number;
  reason?: string;
  risk?: string;
};

export function MarketComparisonTableBlock(props: { markets?: MarketRow[]; period?: string }) {
  const markets = [...(props.markets ?? [])].sort((a, b) => (b.matchScore ?? 0) - (a.matchScore ?? 0));
  return (
    <BlockShell title="目标市场对比" extra={props.period ? <span className="rg-block-note">数据周期：{props.period}</span> : undefined}>
      <div className="rg-table-wrap">
        <table className="rg-table rg-market-table">
          <thead>
            <tr>
              <th>市场</th>
              <th>进口规模</th>
              <th>增长率</th>
              <th>竞争度</th>
              <th className="rg-score-col">匹配度</th>
            </tr>
          </thead>
          <tbody>
            {markets.map((market, index) => (
              <MarketRowView key={market.countryCode ?? index} market={market} rank={index + 1} />
            ))}
          </tbody>
        </table>
      </div>
    </BlockShell>
  );
}

function MarketRowView({ market, rank }: { market: MarketRow; rank: number }) {
  const [expanded, setExpanded] = useState(false);
  const hasDetail = Boolean(market.reason || market.risk);
  return (
    <>
      <tr className={hasDetail ? 'rg-row-clickable' : ''} onClick={hasDetail ? () => setExpanded((value) => !value) : undefined}>
        <td>
          <span className="rg-market-country">
            <em className="rg-market-rank">{rank}</em>
            <strong>{market.countryName ?? market.countryCode ?? '—'}</strong>
            {market.countryCode ? <code className="rg-country-code">{market.countryCode}</code> : null}
          </span>
        </td>
        <td>{market.importScale ?? <span className="rg-null">—</span>}</td>
        <td>
          {market.growthRate ? (
            <span className={market.growthRate.startsWith('-') ? 'rg-growth-down' : 'rg-growth-up'}>{market.growthRate}</span>
          ) : (
            <span className="rg-null">—</span>
          )}
        </td>
        <td>{market.competition ?? <span className="rg-null">—</span>}</td>
        <td className="rg-score-col">
          {market.matchScore === undefined ? <span className="rg-null">—</span> : <ScoreBar score={market.matchScore} />}
        </td>
      </tr>
      {expanded ? (
        <tr className="rg-market-detail-row">
          <td colSpan={5}>
            {market.reason ? (
              <p className="rg-market-reason">
                <span className="rg-section-label">推荐理由</span>
                {market.reason}
              </p>
            ) : null}
            {market.risk ? (
              <p className="rg-market-risk">
                <span className="rg-section-label">风险提示</span>
                {market.risk}
              </p>
            ) : null}
          </td>
        </tr>
      ) : null}
    </>
  );
}

/* ---------- TargetMarketSelector ---------- */

/** 已有目标市场（契约字段 targetMarkets；兼容旧扩展 targets/existingTargets，宽松形状）。 */
type TargetMarket = {
  targetMarketId?: string;
  id?: string;
  countryCode?: string;
  countryName?: string;
  status?: string;
  /** schema：圈定时使用的产品。 */
  product?: string;
  /** schema：买方类型列表。 */
  buyerSegments?: string[];
};

const TARGET_STATUS_ZH: Record<string, string> = {
  ACTIVE: '开拓中',
  PAUSED: '已暂停',
  FOCUS: '重点',
  WATCH: '观察',
  EXCLUDED: '已排除',
};

function ExistingTargetRow({ target }: { target: TargetMarket }) {
  const { send } = useUiAction();
  const id = asText(target.targetMarketId) ?? asText(target.id);
  const [localStatus, setLocalStatus] = useState(asText(target.status)?.toUpperCase() ?? 'ACTIVE');
  const [busy, setBusy] = useState(false);
  const paused = localStatus === 'PAUSED';

  const setStatus = async (next: 'ACTIVE' | 'PAUSED') => {
    if (!id || busy) return;
    setBusy(true);
    const ok = await send('set-target-market-status', { targetMarketId: id, status: next });
    if (ok) setLocalStatus(next);
    setBusy(false);
  };

  return (
    <li className={`rg-target${paused ? ' rg-target-paused' : ''}`}>
      <span className="rg-target-main">
        <strong>{asText(target.countryName) ?? asText(target.countryCode) ?? '目标市场'}</strong>
        {asText(target.countryCode) ? <code className="rg-country-code">{asText(target.countryCode)}</code> : null}
        {asText(target.product) || (Array.isArray(target.buyerSegments) && target.buyerSegments.length > 0) ? (
          <small className="rg-target-detail">
            {[asText(target.product), ...(Array.isArray(target.buyerSegments) ? target.buyerSegments : [])].filter(Boolean).join(' · ')}
          </small>
        ) : null}
      </span>
      <span className={`rg-target-status rg-target-status-${paused ? 'paused' : 'active'}`}>
        {TARGET_STATUS_ZH[localStatus] ?? localStatus}
      </span>
      {id ? (
        paused ? (
          <button type="button" className="rg-btn rg-btn-sm" disabled={busy} onClick={() => void setStatus('ACTIVE')}>
            {busy ? '处理中…' : '恢复开拓'}
          </button>
        ) : (
          <button type="button" className="rg-btn rg-btn-sm" disabled={busy} onClick={() => void setStatus('PAUSED')}>
            {busy ? '处理中…' : '暂停'}
          </button>
        )
      ) : null}
    </li>
  );
}

export function TargetMarketSelectorBlock(props: {
  companyId?: string;
  reportId?: string;
  reportVersion?: number;
  buyerSegments?: string[];
  archiveAvailable?: boolean;
  markets?: Array<{ countryCode?: string; countryName?: string; matchScore?: number; reason?: string; selected?: boolean }>;
  /** 契约字段：已圈定目标市场列表（含状态与暂停/恢复操作）。 */
  targetMarkets?: unknown[];
  /** 旧扩展字段（宽松兼容）。 */
  targets?: unknown[];
  /** 旧扩展别名（宽松兼容）。 */
  existingTargets?: unknown[];
}) {
  const { send } = useUiAction();
  const markets = props.markets ?? [];
  const targetMarketRows = asRecordList(props.targetMarkets);
  const legacyTargetRows = asRecordList(props.targets).length > 0 ? asRecordList(props.targets) : asRecordList(props.existingTargets);
  const targets = (targetMarketRows.length > 0 ? targetMarketRows : legacyTargetRows) as TargetMarket[];
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(markets.filter((market) => market.selected).map((market) => market.countryCode ?? '')),
  );
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [quantity, setQuantity] = useState('10');
  const [buyerTypes, setBuyerTypes] = useState('');
  const [signalText, setSignalText] = useState('');
  const [source, setSource] = useState<'default' | 'live' | 'archive' | 'procurement'>('default');
  const [newResearch, setNewResearch] = useState(false);
  const targetCount = Number(quantity);
  const countValid = Number.isInteger(targetCount) && targetCount >= 1 && targetCount <= 100;
  const splitTerms = (value: string, maxLength: number) =>
    [
      ...new Set(
        value
          .split(/[，、,\n]+/)
          .map((term) => term.trim().slice(0, maxLength))
          .filter(Boolean),
      ),
    ].slice(0, 20);

  const toggle = (code: string) => {
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(code)) next.delete(code);
      else next.add(code);
      return next;
    });
  };

  const confirm = async (startMatching = false) => {
    if (busy || selected.size === 0 || (startMatching && !countValid)) return;
    const buyerSegments = splitTerms(buyerTypes, 150);
    const requiredSignals = splitTerms(signalText, 200);
    setBusy(true);
    const ok = await send('select-markets', {
      countryCodes: [...selected],
      ...(props.companyId ? { companyId: props.companyId } : {}),
      ...(props.reportId ? { reportId: props.reportId, reportVersion: props.reportVersion } : {}),
      ...(buyerSegments.length ? { buyerSegments } : {}),
      ...(requiredSignals.length ? { requiredSignals } : {}),
      ...(startMatching
        ? {
            startMatching: true,
            targetCount,
            ...(newResearch ? { newResearch } : {}),
            ...(source === 'default' ? {} : { sourceMode: source }),
          }
        : {}),
    });
    setBusy(false);
    if (ok) setDone(true);
  };

  return (
    <BlockShell
      title="选择目标市场"
      extra={<span className="rg-block-note">{props.reportVersion ? `市场研究第 ${props.reportVersion} 版` : '管理已选范围'}</span>}
    >
      {targets.length > 0 ? (
        <div className="rg-target-existing">
          <span className="rg-section-label">已有目标市场（{targets.length}）</span>
          <ul className="rg-target-list">
            {targets.map((target, index) => (
              <ExistingTargetRow
                key={asText(target.targetMarketId) ?? asText(target.id) ?? asText(target.countryCode) ?? index}
                target={target}
              />
            ))}
          </ul>
        </div>
      ) : null}
      {markets.length > 0 && props.reportId ? (
        <>
          {targets.length > 0 ? <span className="rg-section-label rg-market-candidates-label">候选市场</span> : null}
          <ul className="rg-market-select-list">
            {markets.map((market, index) => {
              const code = market.countryCode ?? `market-${index}`;
              const checked = selected.has(market.countryCode ?? '');
              return (
                <li key={code}>
                  <label className={`rg-market-option${checked ? ' rg-market-option-on' : ''}`}>
                    <input type="checkbox" checked={checked} onChange={() => toggle(market.countryCode ?? '')} disabled={done} />
                    <span className="rg-market-option-main">
                      <strong>{market.countryName ?? code}</strong>
                      {market.matchScore !== undefined ? <ScoreBar score={market.matchScore} /> : null}
                    </span>
                    {market.reason ? <span className="rg-market-option-reason">{market.reason}</span> : null}
                  </label>
                </li>
              );
            })}
          </ul>
          {!done ? (
            <details className="rg-material-files rg-market-match-options">
              <summary>匹配条件 · 每个市场最多 {countValid ? targetCount : '—'} 家</summary>
              <div className="rg-material-confirm">
                <label>
                  每个市场的买家上限
                  <input
                    type="number"
                    min={1}
                    max={100}
                    step={1}
                    value={quantity}
                    disabled={busy}
                    onChange={(event) => setQuantity(event.target.value)}
                  />
                </label>
                <label>
                  优先采购信号
                  <textarea
                    value={signalText}
                    maxLength={4_020}
                    disabled={busy}
                    onChange={(event) => setSignalText(event.target.value)}
                    placeholder="每行一项，例如近一年公开招标"
                  />
                </label>
                {props.buyerSegments?.length ? (
                  <fieldset>
                    <legend>买家类型</legend>
                    {props.buyerSegments.map((item) => (
                      <label key={item}>
                        <input
                          type="checkbox"
                          disabled={busy}
                          checked={splitTerms(buyerTypes, 150).includes(item)}
                          onChange={(event) => {
                            const selectedTypes = splitTerms(buyerTypes, 150);
                            setBuyerTypes(
                              (event.target.checked ? [...selectedTypes, item] : selectedTypes.filter((value) => value !== item)).join(
                                '\n',
                              ),
                            );
                          }}
                        />
                        {item}
                      </label>
                    ))}
                  </fieldset>
                ) : (
                  <label>
                    目标买家类型
                    <textarea
                      value={buyerTypes}
                      maxLength={3_020}
                      disabled={busy}
                      onChange={(event) => setBuyerTypes(event.target.value)}
                      placeholder="每行一项，留空则使用报告范围"
                    />
                  </label>
                )}
                <label>
                  买家来源
                  <select value={source} disabled={busy} onChange={(event) => setSource(event.target.value as typeof source)}>
                    <option value="default">按当前市场自动选择</option>
                    {props.archiveAvailable ? <option value="archive">已有归档资料</option> : null}
                    <option value="live">联网和公开采购来源</option>
                    <option value="procurement">仅查公开采购</option>
                  </select>
                </label>
                <label>
                  <input type="checkbox" checked={newResearch} disabled={busy} onChange={(event) => setNewResearch(event.target.checked)} />
                  重新找一批买家
                </label>
              </div>
            </details>
          ) : null}
          <div className="rg-action-bar">
            <button
              type="button"
              className="rg-btn rg-btn-primary"
              disabled={busy || selected.size === 0 || done}
              onClick={() => void confirm()}
            >
              {done ? '已确认' : busy ? '正在确认…' : `确认 ${selected.size} 个目标市场`}
            </button>
            {props.reportId && !done ? (
              <button
                type="button"
                className="rg-btn"
                disabled={busy || selected.size === 0 || !countValid}
                onClick={() => void confirm(true)}
              >
                选定并开始匹配
              </button>
            ) : null}
          </div>
        </>
      ) : null}
    </BlockShell>
  );
}
