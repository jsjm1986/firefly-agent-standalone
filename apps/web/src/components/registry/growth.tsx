/**
 * 增长域组件：ContentProjectCard / ReviewReportCard / IntegrationStatusList。
 */
import { useState } from 'react';
import {
  BlockShell,
  asNumber,
  asRecordList,
  asText,
  DecisionButtons,
  looseItemText,
  normalizeDecisions,
  TextFold,
  WarningLines,
  languageZh,
} from './shared';
import { INTEGRATION_STATUS_ZH } from '../../utils/zh';
import { formatMaybeTime } from '../../utils/time';
import { useUiAction } from './context';

/* ---------- ContentProjectCard ---------- */
const CONTENT_STATUS_ZH: Record<string, string> = {
  draft: '草稿',
  review: '待复核',
  published: '已发布',
  archived: '已归档',
  generating: '生成中',
  DRAFT: '草稿',
  REVIEWED: '已复核',
  EXPORTED: '已导出',
  SUPERSEDED: '已被替代',
};

/** 分镜条目：schema 形状 { order / durationSeconds / visual / onScreenText / voiceover }，宽松兜底其他字段。 */
function storyboardLine(item: Record<string, unknown>, index: number): { title: string; detail?: string } {
  const order = asNumber(item['order']);
  const visual = asText(item['visual']) ?? asText(item['description']) ?? asText(item['text']) ?? asText(item['content']);
  const onScreen = asText(item['onScreenText']);
  const narration = asText(item['voiceover']) ?? asText(item['narration']) ?? asText(item['caption']);
  const seconds = asNumber(item['durationSeconds']) ?? asNumber(item['seconds']);
  const duration = seconds !== undefined ? `${seconds}s` : asText(item['duration']);
  const title = `分镜 ${order !== undefined ? order : index + 1}`;
  const detail =
    [visual, onScreen ? `屏幕：${onScreen}` : undefined, narration ? `旁白：${narration}` : undefined, duration]
      .filter((part): part is string => Boolean(part))
      .join('；') || looseItemText(item);
  return { title, detail };
}

export function ContentProjectCardBlock(props: {
  projectId?: string;
  title?: string;
  contentType?: string;
  status?: string;
  summary?: string;
  updatedAt?: string;
  /** 扩展：中文正文全文。 */
  chineseBody?: string;
  /** 扩展：本地化正文全文。 */
  localizedBody?: string;
  /** 扩展：本地化标题。 */
  localizedTitle?: string;
  /** 扩展：行动号召文案。 */
  callToAction?: string;
  /** 扩展：行动号召文案（短别名，宽松兼容）。 */
  cta?: string;
  /** 扩展：复核警告。 */
  warnings?: string[];
  /** 扩展：分镜脚本列表（形状未定，宽松渲染）。 */
  storyboard?: unknown[];
  /** 扩展：版本号。 */
  version?: number;
  /** 扩展：目标语言代码。 */
  targetLanguage?: string;
  /** 扩展：目标受众（schema）。 */
  audience?: string;
  /** 扩展：视觉简报。 */
  visualBrief?: string;
}) {
  const statusText = asText(props.status);
  const statusZh = CONTENT_STATUS_ZH[statusText ?? ''] ?? statusText;
  const version = asNumber(props.version);
  const cta = asText(props.callToAction) ?? asText(props.cta);
  const chineseBody = asText(props.chineseBody);
  const localizedBody = asText(props.localizedBody);
  const localizedTitle = asText(props.localizedTitle);
  const storyboard = asRecordList(props.storyboard);
  const hasBody = Boolean(chineseBody || localizedBody);

  return (
    <div className="rg-content-card">
      <div className="rg-content-card-head">
        <span className="rg-tag-row">
          <span className="rg-tag rg-tag-soft">{props.contentType ?? '内容'}</span>
          {asText(props.targetLanguage) ? (
            <span className="rg-tag rg-tag-soft">{languageZh(asText(props.targetLanguage) ?? '')}</span>
          ) : null}
        </span>
        <span className="rg-content-status">
          {typeof version === 'number' && version > 0 ? <em className="rg-content-version">v{version}</em> : null}
          {statusZh ?? '—'}
        </span>
      </div>
      <h4 className="rg-content-title">{props.title ?? '内容项目'}</h4>
      {localizedTitle && localizedTitle !== props.title ? <p className="rg-content-alt-title">{localizedTitle}</p> : null}
      {props.summary ? <p className="rg-content-summary">{props.summary}</p> : null}
      <WarningLines warnings={props.warnings} />
      {hasBody ? (
        <div className="rg-content-bodies">
          {chineseBody ? (
            <section className="rg-content-body-block">
              <span className="rg-section-label">中文正文</span>
              <TextFold text={chineseBody} className="rg-content-body-text" />
            </section>
          ) : null}
          {localizedBody && localizedBody !== chineseBody ? (
            <section className="rg-content-body-block">
              <span className="rg-section-label">本地化正文</span>
              <TextFold text={localizedBody} className="rg-content-body-text" />
            </section>
          ) : null}
        </div>
      ) : null}
      {cta ? (
        <p className="rg-content-cta">
          <span className="rg-section-label">行动号召</span>
          {cta}
        </p>
      ) : null}
      {asText(props.audience) ? (
        <p className="rg-content-visual">
          <span className="rg-section-label">目标受众</span>
          {asText(props.audience)}
        </p>
      ) : null}
      {asText(props.visualBrief) ? (
        <p className="rg-content-visual">
          <span className="rg-section-label">视觉简报</span>
          {asText(props.visualBrief)}
        </p>
      ) : null}
      {storyboard.length > 0 ? (
        <details className="rg-content-storyboard">
          <summary>分镜脚本（{storyboard.length}）</summary>
          <ol className="rg-storyboard-list">
            {storyboard.map((item, index) => {
              const line = storyboardLine(item, index);
              return (
                <li key={index}>
                  <strong>{line.title}</strong>
                  {line.detail ? <span>{line.detail}</span> : null}
                </li>
              );
            })}
          </ol>
        </details>
      ) : null}
      {props.updatedAt ? <span className="rg-content-time">更新于 {formatMaybeTime(props.updatedAt)}</span> : null}
    </div>
  );
}

/* ---------- ReviewReportCard ---------- */

/** 复盘行动项（扩展）：带 actionId + 决策按钮配置时可操作。 */
type ReviewActionItem = {
  actionId?: string;
  id?: string;
  area?: string;
  title?: string;
  label?: string;
  detail?: string;
  expectedEffect?: string;
  status?: string;
  decisions?: unknown;
};

const REVIEW_AREA_ZH: Record<string, string> = {
  MARKET: '市场',
  ACQUISITION: '获客',
  OUTREACH: '触达',
  FOLLOW_UP: '跟进',
  OPPORTUNITY: '商机',
};

const REVIEW_ACTION_STATUS_ZH: Record<string, string> = {
  PROPOSED: '待决策',
  APPLIED: '已采纳',
  REJECTED: '已搁置',
  DONE: '已完成',
  CANCELLED: '已取消',
};

function ReviewActionRow({ action }: { action: ReviewActionItem }) {
  const { send } = useUiAction();
  const [settled, setSettled] = useState<string | null>(null);
  const actionId = asText(action.actionId) ?? asText(action.id);
  // schema 契约：PROPOSED 行动项渲染 采纳(APPLIED)/驳回(REJECTED) 默认按钮；
  // 显式 decisions 配置（前瞻兼容）优先。
  const explicit = normalizeDecisions(action.decisions);
  const buttons =
    explicit.length > 0
      ? explicit
      : [
          { decision: 'APPLIED', label: '采纳', style: 'primary' as const },
          { decision: 'REJECTED', label: '驳回' },
        ];
  const status = asText(action.status)?.toUpperCase();
  const statusResolved = status !== undefined && status !== 'PROPOSED' && status !== 'PENDING' && status !== 'OPEN';
  const operable = Boolean(actionId) && !statusResolved;
  const resolved = settled ?? (statusResolved ? status : null);

  const fire = async (decision: string): Promise<boolean> => {
    if (!actionId) return false;
    const ok = await send('decide-review-action', { actionId, decision });
    if (ok) setSettled(decision.toUpperCase());
    return ok;
  };

  return (
    <li className="rg-review-action">
      <div className="rg-review-action-main">
        <div className="rg-review-action-line">
          {asText(action.area) ? (
            <span className="rg-tag rg-tag-soft">{REVIEW_AREA_ZH[asText(action.area) ?? ''] ?? asText(action.area)}</span>
          ) : null}
          <strong>{asText(action.title) ?? asText(action.label) ?? '行动项'}</strong>
        </div>
        {asText(action.detail) ? <p>{asText(action.detail)}</p> : null}
        {asText(action.expectedEffect) ? <small>预期效果：{asText(action.expectedEffect)}</small> : null}
      </div>
      {resolved ? (
        <span className={`rg-review-action-state rg-review-action-${resolved.toLowerCase()}`}>
          {REVIEW_ACTION_STATUS_ZH[resolved] ?? resolved}
        </span>
      ) : operable ? (
        <DecisionButtons buttons={buttons} fire={fire} />
      ) : null}
    </li>
  );
}

/** 阶段流失 / 渠道表现明细行（形状宽松：提取常见字段，余者兜底）。 */
function stageLossRows(value: unknown): Array<{ stage: string; count?: number; explanation?: string }> {
  return asRecordList(value)
    .map((row) => ({
      stage: asText(row['stage']) ?? asText(row['label']) ?? asText(row['name']) ?? '阶段',
      count: asNumber(row['count']) ?? asNumber(row['lost']) ?? asNumber(row['value']),
      explanation: asText(row['explanation']) ?? asText(row['reason']) ?? asText(row['detail']),
    }))
    .filter((row) => row.count !== undefined || row.explanation !== undefined);
}

function channelRows(value: unknown): Array<{ channel: string; metrics: string }> {
  return asRecordList(value)
    .map((row) => {
      const channel = asText(row['channel']) ?? asText(row['name']) ?? asText(row['channelType']) ?? '渠道';
      const parts: string[] = [];
      const replyRate = asNumber(row['replyRate']);
      if (replyRate !== undefined) parts.push(`回复率 ${replyRate}%`);
      const sent = asNumber(row['sent']) ?? asNumber(row['outreach']) ?? asNumber(row['executed']);
      if (sent !== undefined) parts.push(`触达 ${sent}`);
      const replies = asNumber(row['replies']) ?? asNumber(row['replyCount']);
      if (replies !== undefined) parts.push(`回复 ${replies}`);
      const note = asText(row['note']) ?? asText(row['detail']) ?? asText(row['explanation']);
      if (note) parts.push(note);
      return { channel, metrics: parts.join(' · ') || looseItemText(row) };
    })
    .filter((row) => row.metrics.length > 0);
}

export function ReviewReportCardBlock(props: {
  period?: string;
  highlights?: string[];
  problems?: string[];
  suggestions?: string[];
  metricsSummary?: string;
  /** 扩展：管理层结论（schema）。 */
  executiveConclusion?: string;
  /** 扩展：阶段流失明细（[{ stage, count, explanation? }]）。 */
  stageLosses?: unknown;
  /** 扩展：渠道表现明细（[{ channel, replyRate?, sent?, replies? }]）。 */
  channelPerformance?: unknown;
  /** 扩展：复盘行动项（带 actionId + decisions 时可操作）。 */
  actions?: unknown;
}) {
  const losses = stageLossRows(props.stageLosses);
  const channels = channelRows(props.channelPerformance);
  const actions = asRecordList(props.actions) as ReviewActionItem[];
  return (
    <BlockShell title={`经营复盘 · ${props.period ?? ''}`}>
      {props.executiveConclusion ? <p className="rg-review-executive">{props.executiveConclusion}</p> : null}
      {props.metricsSummary ? <p className="rg-review-metrics">{props.metricsSummary}</p> : null}
      <div className="rg-review-grid">
        <section>
          <span className="rg-section-label rg-review-hl">亮点</span>
          <ul className="rg-plain-list">
            {(props.highlights ?? []).map((item, index) => (
              <li key={index}>{item}</li>
            ))}
          </ul>
        </section>
        <section>
          <span className="rg-section-label rg-review-pb">问题</span>
          <ul className="rg-plain-list">
            {(props.problems ?? []).map((item, index) => (
              <li key={index}>{item}</li>
            ))}
          </ul>
        </section>
        <section>
          <span className="rg-section-label rg-review-sg">建议</span>
          <ul className="rg-plain-list">
            {(props.suggestions ?? []).map((item, index) => (
              <li key={index}>{item}</li>
            ))}
          </ul>
        </section>
      </div>
      {losses.length > 0 ? (
        <section className="rg-review-detail">
          <span className="rg-section-label">阶段流失明细</span>
          <ul className="rg-review-detail-list">
            {losses.map((row, index) => (
              <li key={index}>
                <span className="rg-review-detail-name">{row.stage}</span>
                {row.count !== undefined ? (
                  <span className={`rg-review-loss-count${row.count > 0 ? ' rg-review-loss-nonzero' : ''}`}>流失 {row.count}</span>
                ) : null}
                {row.explanation ? <small>{row.explanation}</small> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {channels.length > 0 ? (
        <section className="rg-review-detail">
          <span className="rg-section-label">渠道表现明细</span>
          <ul className="rg-review-detail-list">
            {channels.map((row, index) => (
              <li key={index}>
                <span className="rg-review-detail-name">{row.channel}</span>
                <small>{row.metrics}</small>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {actions.length > 0 ? (
        <section className="rg-review-detail">
          <span className="rg-section-label">行动项</span>
          <ul className="rg-review-action-list">
            {actions.map((action, index) => (
              <ReviewActionRow key={asText(action.actionId) ?? asText(action.id) ?? index} action={action} />
            ))}
          </ul>
        </section>
      ) : null}
    </BlockShell>
  );
}

/* ---------- IntegrationStatusList ---------- */
const STATUS_CLASS: Record<string, string> = {
  connected: 'ok',
  CONNECTED: 'ok',
  CONFIGURED: 'ok',
  AVAILABLE: 'ok',
  REGISTERED: 'ok',
  disconnected: 'off',
  NOT_CONFIGURED: 'off',
  PLANNED: 'off',
  error: 'err',
  ERROR: 'err',
  SETUP: 'mid',
};

export function IntegrationStatusListBlock(props: {
  integrations?: Array<{ key?: string; name?: string; status?: string; detail?: string }>;
}) {
  const integrations = props.integrations ?? [];
  return (
    <BlockShell title="集成状态" extra={<span className="rg-block-note">详细配置在「集成」页面完成</span>}>
      <ul className="rg-integration-list">
        {integrations.map((integration, index) => {
          const status = integration.status ?? 'disconnected';
          return (
            <li key={integration.key ?? index}>
              <span className={`rg-int-dot rg-int-${STATUS_CLASS[status] ?? 'off'}`} />
              <div className="rg-int-main">
                <strong>{integration.name ?? integration.key ?? '集成'}</strong>
                {integration.detail ? <small>{integration.detail}</small> : null}
              </div>
              <span className="rg-int-status">{INTEGRATION_STATUS_ZH[status] ?? status}</span>
            </li>
          );
        })}
      </ul>
    </BlockShell>
  );
}
