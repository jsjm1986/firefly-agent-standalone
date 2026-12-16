/**
 * 报价试算面板 —— 服务端权威试算结果的只读呈现 + 核算 / 保存动作。
 *
 * 展示：总价、货物与物流小计、保险、毛利与毛利率、贸易术语责任说明、
 * 问题清单（issues 必须修复 / warnings 建议处理，中文文案原样）。
 * 前端不做任何金额计算，全部数字来自 POST calculate 响应。
 */
import { Alert, Button } from 'antd';
import type { QuoteEvaluation, QuoteIssue } from './types';

function IssueList({ title, tone, issues }: { title: string; tone: 'error' | 'warning'; issues: QuoteIssue[] }) {
  if (issues.length === 0) return null;
  return (
    <div className={`quote-issues quote-issues-${tone}`}>
      <span className="quote-issues-title">{title}</span>
      <ul>
        {issues.map((issue, index) => (
          <li key={`${issue.code}-${issue.path}-${index}`}>
            <p>{issue.message}</p>
            <small>
              {issue.path ? <span className="rg-tag rg-tag-soft">{issue.path}</span> : null}
              <code>{issue.code}</code>
            </small>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function CalculatePanel({
  calculation,
  calculating,
  calcError,
  dirty,
  canWrite,
  saving,
  saveError,
  onCalculate,
  onSave,
}: {
  calculation: QuoteEvaluation | null;
  calculating: boolean;
  calcError: string;
  /** 试算结果是否已落后于当前编辑内容（等待重新核算）。 */
  dirty: boolean;
  /** 当前角色是否有写权限（REVIEWER/VIEWER 无 calculate/save 权限）。 */
  canWrite: boolean;
  saving: boolean;
  saveError: string;
  onCalculate: () => void;
  onSave: () => void;
}) {
  const ready = Boolean(calculation?.ready) && !dirty;
  const currency = calculation?.currency ?? '';
  const insurance = calculation?.insurance;

  return (
    <aside className="quote-aside">
      <section className="quote-result-card">
        <div className="quote-result-head">
          <h3>核算结果</h3>
          {calculating ? <span className="quote-calc-pending">正在核算…</span> : null}
        </div>

        {calcError ? <Alert type="error" title={calcError} showIcon /> : null}

        {calculation ? (
          <div className={`quote-result-body${dirty ? ' quote-result-stale' : ''}`}>
            {calculation.computedTotal !== null && calculation.computedTotal !== undefined ? (
              <div className="quote-total">
                <span className="quote-total-label">报价合计</span>
                <strong className="quote-total-value">
                  {currency} {calculation.computedTotal}
                </strong>
                {calculation.tradeLabel ? <small>{calculation.tradeLabel}</small> : null}
              </div>
            ) : (
              <div className="quote-total quote-total-empty">
                <span className="quote-total-label">总价暂不可计算</span>
                <small>补齐下方标出的信息，就可以查看合计。</small>
              </div>
            )}

            <dl className="quote-breakdown">
              {calculation.goodsSubtotal !== null && calculation.goodsSubtotal !== undefined ? (
                <div>
                  <dt>{calculation.term === 'SERVICE' ? '服务小计' : '货物小计'}</dt>
                  <dd>
                    {currency} {calculation.goodsSubtotal}
                  </dd>
                </div>
              ) : null}
              {calculation.term !== 'SERVICE' && calculation.logisticsSubtotal !== null && calculation.logisticsSubtotal !== undefined ? (
                <div>
                  <dt>物流费用小计</dt>
                  <dd>
                    {currency} {calculation.logisticsSubtotal}
                  </dd>
                </div>
              ) : null}
              {insurance ? (
                <div>
                  <dt>保险费{insurance.includedIn ? '（已包含）' : ''}</dt>
                  <dd>{insurance.premium !== null && insurance.premium !== undefined ? `${currency} ${insurance.premium}` : '—'}</dd>
                </div>
              ) : null}
              {insurance?.insuredAmount ? (
                <div>
                  <dt>保额（{insurance.multiplier}%）</dt>
                  <dd>
                    {currency} {insurance.insuredAmount}
                  </dd>
                </div>
              ) : null}
              {calculation.profit !== null && calculation.profit !== undefined ? (
                <div>
                  <dt>预期毛利</dt>
                  <dd>
                    {currency} {calculation.profit}
                    {calculation.dealMargin !== null && calculation.dealMargin !== undefined ? (
                      <small className="quote-margin">毛利率 {calculation.dealMargin}%</small>
                    ) : null}
                  </dd>
                </div>
              ) : null}
            </dl>

            {calculation.items.length > 0 && calculation.items.some((item) => item.amount) ? (
              <details className="quote-items-detail">
                <summary>产品分摊明细（{calculation.items.length} 行）</summary>
                <ul>
                  {calculation.items.map((item) => (
                    <li key={item.id}>
                      <span>{item.description || '未命名产品'}</span>
                      <small>
                        {item.quantity} {item.unit} × {item.unitPrice ?? '—'} = {item.amount ?? '—'}
                      </small>
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}

            {calculation.risk ? (
              <details className="quote-term-detail">
                <summary>{calculation.term === 'SERVICE' ? '交付与验收' : '术语责任与风险转移'}</summary>
                <p>
                  <b>风险：</b>
                  {calculation.risk}
                </p>
                {calculation.responsibility ? (
                  <p>
                    <b>费用：</b>
                    {calculation.responsibility}
                  </p>
                ) : null}
                {calculation.note ? (
                  <p>
                    <b>注意：</b>
                    {calculation.note}
                  </p>
                ) : null}
                {insurance?.formula ? (
                  <p>
                    <b>保险口径：</b>
                    {insurance.formula}
                  </p>
                ) : null}
              </details>
            ) : null}

            <IssueList title="必须修复" tone="error" issues={calculation.issues} />
            <IssueList title="建议处理" tone="warning" issues={calculation.warnings} />
            {calculation.issues.length === 0 ? (
              <p className="quote-pass">
                {calculation.warnings.length > 0 ? '无阻断问题，可保存为不可变报价版本。' : '校验通过，可保存为不可变报价版本。'}
              </p>
            ) : null}
          </div>
        ) : !calcError ? (
          <p className="quote-result-hint">修改数量、单价或费用后会自动重新核算，也可以手动重算。</p>
        ) : null}

        {dirty && calculation && !calculating ? <p className="quote-stale-note">内容已修改，等待重新核算…</p> : null}

        <div className="quote-actions">
          <Button block disabled={calculating || !canWrite} loading={calculating} onClick={onCalculate}>
            计算并核对
          </Button>
          <Button block type="primary" disabled={!ready || saving || !canWrite} loading={saving} onClick={onSave}>
            保存报价版本
          </Button>
          {!canWrite ? <small className="quote-actions-note">当前角色为只读 / 复核，无法核算与保存。</small> : null}
          {!ready && canWrite ? <small className="quote-actions-note">校验通过后才能保存；版本不可变，每次保存生成新版本。</small> : null}
        </div>
        {saveError ? <Alert type="error" title={saveError} showIcon /> : null}
      </section>
    </aside>
  );
}
