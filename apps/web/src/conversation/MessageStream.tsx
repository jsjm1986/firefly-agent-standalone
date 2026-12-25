/**
 * 对话流渲染器：采用「右用户 / 左统一助手回合」布局（严格按时间顺序呈现工具状态、UI 单证与完整正文）。
 */
import { LoadingOutlined, RightOutlined } from '@ant-design/icons';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { StreamItem } from './stream-reducer';
import type { UiActionDispatcher } from '../components/ComponentRenderer';
import { ComponentRenderer } from '../components/ComponentRenderer';
import { ApprovalCardView } from '../components/ApprovalCardView';
import { Markdown } from '../components/Markdown';
import { WorkflowProgressBlock } from '../components/registry/generic';
import { TOOL_ZH } from '../utils/zh';

function formatEntryTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

type ToolItem = Extract<StreamItem, { kind: 'tool' }>;
type CheckpointItem = Extract<StreamItem, { kind: 'checkpoint' }>;
type AnnounceItem = Extract<StreamItem, { kind: 'announce' }>;
type AssistantEntry =
  | Exclude<StreamItem, { kind: 'user' } | { kind: 'tool' } | { kind: 'checkpoint' } | { kind: 'announce' }>
  | { kind: 'toolGroup'; key: string; items: ToolItem[]; time?: string };

type ConversationTurn =
  | { kind: 'user'; key: string; item: Extract<StreamItem, { kind: 'user' }>; time?: string }
  | { kind: 'checkpoint'; key: string; item: CheckpointItem; time?: string }
  | { kind: 'announce'; key: string; item: AnnounceItem; time?: string }
  | { kind: 'assistant'; key: string; entries: AssistantEntry[]; time?: string };

/**
 * 将平铺渲染项整理为清晰对话回合：
 * - 用户消息独立成右对齐回合；
 * - 上下文压缩检查点（checkpoint）独立成横向分隔条；
 * - 后台主动汇报（announce）独立成单证式汇报卡片；
 * - 两个用户消息之间的所有非用户条目（工具执行、UI 卡片、审批、工作流、正文回复、异常）
 *   归入同一个左对齐助手回合，严格保持时间顺序，共用一次头像与时间标识。
 */
function groupIntoTurns(items: StreamItem[]): ConversationTurn[] {
  const coalesced: Array<Extract<StreamItem, { kind: 'user' }> | CheckpointItem | AnnounceItem | AssistantEntry> = [];
  let toolBuffer: ToolItem[] = [];

  const flushTools = () => {
    if (toolBuffer.length === 0) return;
    const first = toolBuffer[0]!;
    const last = toolBuffer[toolBuffer.length - 1]!;
    coalesced.push({
      kind: 'toolGroup',
      key: 'tg-' + first.key,
      items: [...toolBuffer],
      time: last.time ?? first.time,
    });
    toolBuffer = [];
  };

  for (const item of items) {
    if (item.kind === 'tool') {
      toolBuffer.push(item);
    } else {
      flushTools();
      coalesced.push(item);
    }
  }
  flushTools();

  const turns: ConversationTurn[] = [];
  for (const entry of coalesced) {
    if (entry.kind === 'user') {
      turns.push({ kind: 'user', key: entry.key, item: entry, time: entry.time });
      continue;
    }
    if (entry.kind === 'checkpoint') {
      turns.push({ kind: 'checkpoint', key: entry.key, item: entry, time: entry.time });
      continue;
    }
    if (entry.kind === 'announce') {
      turns.push({ kind: 'announce', key: entry.key, item: entry, time: entry.time });
      continue;
    }
    const prev = turns[turns.length - 1];
    if (prev && prev.kind === 'assistant') {
      prev.entries.push(entry);
      if (entry.time) prev.time = entry.time;
    } else {
      turns.push({ kind: 'assistant', key: 'turn-' + entry.key, entries: [entry], time: entry.time });
    }
  }
  return turns;
}

const ANNOUNCE_LABELS: Record<AnnounceItem['category'], string> = {
  rfq: '新询盘提醒',
  approval_batch: '待拍板批示',
  circuit_breaker: '托管停发预警',
  workflow: '后台任务完成',
  memory: '记忆沉淀',
  digest: '托管日报',
};

/** 后台主动汇报卡（OpenClaw Announce）：高优询盘/批示/熔断/长任务完成直接回推到唯一主对话。 */
function AnnounceCard({ item, time, onQuickPrompt }: { item: AnnounceItem; time?: string; onQuickPrompt?: (prompt: string) => void }) {
  const isUrgent = item.category === 'rfq' || item.category === 'circuit_breaker';
  return (
    <section className={`stream-announce${isUrgent ? ' stream-announce-urgent' : ''}`} aria-label={item.title}>
      <header className="stream-announce-head">
        <span className={`stream-announce-tag${isUrgent ? ' urgent' : ''}`}>{ANNOUNCE_LABELS[item.category]}</span>
        <strong>{item.title}</strong>
        {time ? <time className="stream-announce-time">{time}</time> : null}
      </header>
      <p className="stream-announce-summary">{item.summary}</p>
      {item.actionPrompt || item.link ? (
        <div className="stream-announce-actions">
          {item.actionPrompt && onQuickPrompt ? (
            <button type="button" className="rg-btn rg-btn-sm rg-btn-primary" onClick={() => onQuickPrompt(item.actionPrompt!)}>
              在对话中立即处理
            </button>
          ) : null}
          {item.link && item.link.startsWith('/') && !item.link.startsWith('//') ? (
            <Link to={item.link} className="rg-btn rg-btn-sm">
              查看详情页
            </Link>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/** 单对话上下文压缩分隔条：默认安静收敛，点按可核对 AI 当前保留的前情记忆。 */
function CheckpointDivider({ item, time }: { item: CheckpointItem; time?: string }) {
  const [open, setOpen] = useState(false);
  const label =
    item.mode === 'manual'
      ? `已整理前情（涵盖此前 ${item.compactedTurns} 轮）· 新话题起点`
      : `已自动浓缩早期 ${item.compactedTurns} 轮对话为前情记忆`;
  return (
    <section className="stream-checkpoint" aria-label={label}>
      <div className="stream-checkpoint-bar">
        <span className="stream-checkpoint-line" aria-hidden />
        <button type="button" className="stream-checkpoint-pill" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <RightOutlined className="stream-checkpoint-chevron" rotate={open ? 90 : 0} />
          <span>{label}</span>
          {time ? <time className="stream-checkpoint-time">{time}</time> : null}
          <span className="stream-checkpoint-action">{open ? '收起记忆' : '查看记忆'}</span>
        </button>
        <span className="stream-checkpoint-line" aria-hidden />
      </div>
      {open ? (
        <div className="stream-checkpoint-body">
          <Markdown content={item.summary} />
        </div>
      ) : null}
    </section>
  );
}

function ToolChip({ item }: { item: ToolItem }) {
  const label = TOOL_ZH[item.tool] ?? item.tool;
  const detail =
    item.state === 'running'
      ? item.argsSummary || '正在执行…'
      : item.summary || item.argsSummary || (item.state === 'ok' ? '已完成' : '执行失败');
  return (
    <div className={`tool-chip tool-chip-${item.state}`}>
      <span className="tool-chip-icon" aria-hidden>
        {item.state === 'running' ? <LoadingOutlined /> : item.state === 'ok' ? '✓' : '✕'}
      </span>
      <span className="tool-chip-body">
        <span className="tool-chip-label">{label}</span>
        <span className="tool-chip-summary">{detail}</span>
      </span>
    </div>
  );
}

/** 单次或连续工具执行条：执行中展示当前步骤，完成后收敛为安静的单行状态，点击可展开查看摘要。 */
function ToolGroup({ items }: { items: ToolItem[] }) {
  const failed = items.filter((item) => item.state === 'failed').length;
  const [open, setOpen] = useState(failed > 0);
  useEffect(() => {
    if (failed > 0) setOpen(true);
  }, [failed]);

  const running = items.filter((item) => item.state === 'running').length;
  const done = running === 0;
  const last = items[items.length - 1]!;
  const lastLabel = TOOL_ZH[last.tool] ?? last.tool;

  let summary: string;
  if (items.length === 1) {
    if (!done) {
      summary = `正在执行：${lastLabel}`;
    } else if (failed > 0) {
      summary = `${lastLabel} · 执行失败`;
    } else {
      summary = `已执行：${lastLabel}`;
    }
  } else if (!done) {
    summary = `${lastLabel} · 正在执行（${items.filter((i) => i.state === 'ok').length + 1}/${items.length}）`;
  } else if (failed > 0) {
    summary = `已完成 ${items.length} 项操作 · ${failed} 项失败`;
  } else if (items.length <= 2) {
    const labels = [...new Set(items.map((item) => TOOL_ZH[item.tool] ?? item.tool))];
    summary = `已执行：${labels.join('、')}`;
  } else {
    summary = `已完成 ${items.length} 项操作`;
  }

  return (
    <div className={`tool-group${done ? ' tool-group-done' : ''}${failed ? ' tool-group-failed' : ''}`}>
      <button type="button" className="tool-group-trigger" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="tool-group-status" aria-hidden>
          {done ? null : <LoadingOutlined />}
        </span>
        <span className="tool-group-label">{summary}</span>
        <RightOutlined className="tool-group-chevron" rotate={open ? 90 : 0} />
      </button>
      {open ? (
        <div className="tool-group-detail">
          {items.map((item) => (
            <ToolChip item={item} key={item.key} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * 单证卡收敛体系：多卡回合默认只保留最后一张内容卡展开（结果展示位），
 * 更早的过程卡收敛为单行摘要，点击逐张展开；用户手动操作后不再随新卡到达而改变。
 *
 * 永不收敛的卡：需要用户输入的交互表单、实时进度、错误恢复与操作条——
 * 它们是「要用户做事」的卡，藏起来会阻断流程。
 */
const COLLAPSE_EXEMPT = new Set([
  'WorkflowProgress',
  'ErrorRecoveryCard',
  'ProfileClarification',
  'SchemaForm',
  'ClaimReviewList',
  'TargetMarketSelector',
  'OutreachDraftEditor',
  'SourceIntake',
  'CompanyProfileSummary',
  'ApprovalCard',
  'ActionBar',
  'ProgressSteps',
  'EditableTable',
]);

const COMPONENT_ZH: Record<string, string> = {
  Notice: '提醒',
  MetricRow: '指标概览',
  DataTable: '数据表',
  CustomerTable: '客户队列',
  CustomerDetailPanel: '客户详情',
  CustomerCard: '客户卡',
  LeadTable: '买家线索',
  KeyValueGrid: '键值明细',
  MarkdownText: '文字说明',
  EvidenceList: '证据摘录',
  MarketComparisonTable: '市场对比',
  ComparisonMatrix: '对比矩阵',
  ChartBlock: '图表',
  ConversationTimeline: '往来时间线',
  FollowUpList: '跟进清单',
  TaskChecklist: '任务清单',
  OpportunityChecklist: '商机清单',
  DocumentChecklist: '单证清单',
  QuotationIssues: '报价问题',
  ContentProjectCard: '内容项目',
  ReviewReportCard: '复核报告',
  IntegrationStatusList: '集成状态',
};

type UiEntry = Extract<AssistantEntry, { kind: 'ui' }>;

/** 从 Markdown 首行提取纯文本预览，去掉加粗/标题/链接等标记。 */
function firstLinePlain(markdown: string, max = 42): string {
  const first = markdown.split(/\r?\n/).find((line) => line.trim().length > 0) ?? '';
  const plain = first
    .replace(/^\s{0,3}#{1,6}\s+/, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`~]/g, '')
    .trim();
  return plain.length > max ? plain.slice(0, max) + '…' : plain;
}

/**
 * 折叠行标题提取：优先显式标题，其次人名/企业名，再退化到内容首行——
 * 目标是每行都携带可判读的信息，而不是「文字说明 文字说明」式的空标签。
 */
function blockSlimTitle(block: UiEntry['block']): string {
  const props = block.props;
  const title = props['title'];
  if (typeof title === 'string' && title.trim()) return title.trim();
  for (const key of ['customerName', 'buyerName', 'companyName', 'name', 'label']) {
    const value = props[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  for (const key of ['content', 'text', 'summary', 'message']) {
    const value = props[key];
    if (typeof value === 'string' && value.trim()) return firstLinePlain(value);
  }
  for (const key of ['evidence', 'items', 'rows', 'claims', 'metrics']) {
    const list = props[key];
    if (Array.isArray(list)) {
      const first = list.find((item) => item && typeof item === 'object');
      const label = first ? (first['title'] ?? first['label'] ?? first['name']) : null;
      if (typeof label === 'string' && label.trim()) {
        const trimmed = label.trim();
        return trimmed.length > 42 ? trimmed.slice(0, 42) + '…' : trimmed;
      }
    }
  }
  return COMPONENT_ZH[block.component] ?? block.component;
}

/** 折叠行附加信息：列表类卡片带出行数，让人一眼判断值不值得展开。 */
function blockSlimMeta(block: UiEntry['block']): string | null {
  const props = block.props;
  for (const key of ['rows', 'customers', 'items', 'claims', 'evidence', 'leads', 'followUps', 'tasks', 'documents', 'entries']) {
    const value = props[key];
    if (Array.isArray(value) && value.length > 0) return `${value.length} 项`;
  }
  return null;
}

/** 展开卡高度封顶：超高内容截断+渐隐，可再展开全量，避免单卡占满数屏。 */
function HeightCapped({ children, max = 560 }: { children: ReactNode; max?: number }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [needsCap, setNeedsCap] = useState(false);
  const [uncapped, setUncapped] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const check = () => setNeedsCap(el.scrollHeight > max + 48);
    check();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(check);
    observer.observe(el);
    return () => observer.disconnect();
  }, [max]);

  const capped = needsCap && !uncapped;
  return (
    <div className="cardheight">
      <div ref={ref} className={`cardheight-body${capped ? ' cardheight-capped' : ''}`} style={capped ? { maxHeight: max } : undefined}>
        {children}
      </div>
      {needsCap ? (
        <button type="button" className="cardheight-toggle" onClick={() => setUncapped((v) => !v)}>
          {uncapped ? '收起为摘要高度' : '展开全部内容'}
        </button>
      ) : null}
    </div>
  );
}

function CollapsibleUiBlock({
  entry,
  defaultExpanded,
  threadId,
  dispatchAction,
}: {
  entry: UiEntry;
  defaultExpanded: boolean;
  threadId: string;
  dispatchAction: UiActionDispatcher;
}) {
  const [touched, setTouched] = useState(false);
  const [expanded, setExpanded] = useState(defaultExpanded);

  // 未手动操作前跟随「最新卡展示位」：新卡到达时旧卡自动收敛、新卡自动展开；
  // 一旦用户点开/收起过，尊重用户选择不再自动变化。
  useEffect(() => {
    if (!touched) setExpanded(defaultExpanded);
  }, [defaultExpanded, touched]);

  const toggle = () => {
    setTouched(true);
    setExpanded((v) => !v);
  };

  const title = blockSlimTitle(entry.block);
  const meta = blockSlimMeta(entry.block);
  const typeLabel = COMPONENT_ZH[entry.block.component] ?? entry.block.component;

  return (
    <div className={`cardfold${expanded ? ' cardfold-open' : ''}`} id={'conversation-task-' + entry.block.id} tabIndex={-1}>
      <button type="button" className="cardfold-line" aria-expanded={expanded} onClick={toggle}>
        <RightOutlined className="cardfold-chevron" rotate={expanded ? 90 : 0} />
        <span className="cardfold-type">{typeLabel}</span>
        {title !== typeLabel ? <span className="cardfold-title">{title}</span> : null}
        {meta ? <span className="cardfold-meta">{meta}</span> : null}
      </button>
      {expanded ? (
        <div className="cardfold-body">
          <HeightCapped>
            <ComponentRenderer block={entry.block} threadId={threadId} dispatchAction={dispatchAction} />
          </HeightCapped>
        </div>
      ) : null}
    </div>
  );
}

/** 同型过程卡连发（≥4 张）时再收敛一层：先收成一个组，展开组后再逐张展开。 */
function CollapsedCardGroup({
  component,
  entries,
  threadId,
  dispatchAction,
}: {
  component: string;
  entries: UiEntry[];
  threadId: string;
  dispatchAction: UiActionDispatcher;
}) {
  const [open, setOpen] = useState(false);
  const typeLabel = COMPONENT_ZH[component] ?? component;
  const firstTitle = blockSlimTitle(entries[0]!.block);
  return (
    <div className={`cardfold-group${open ? ' cardfold-group-open' : ''}`}>
      <button type="button" className="cardfold-line cardfold-group-line" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <RightOutlined className="cardfold-chevron" rotate={open ? 90 : 0} />
        <span className="cardfold-type">{typeLabel}</span>
        <span className="cardfold-title">
          共 {entries.length} 张 · {firstTitle}
          {entries.length > 1 ? ' 等' : ''}
        </span>
      </button>
      {open ? (
        <div className="cardfold-group-items">
          {entries.map((entry) => (
            <CollapsibleUiBlock key={entry.key} entry={entry} defaultExpanded={false} threadId={threadId} dispatchAction={dispatchAction} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

type RenderUnit = { type: 'entry'; entry: AssistantEntry } | { type: 'cardGroup'; key: string; component: string; entries: UiEntry[] };

type RenderNode = { type: 'artifactRun'; key: string; units: RenderUnit[] } | { type: 'single'; unit: RenderUnit };

/** 过程产物判定：工具执行条、已折叠的内容卡、折叠卡组——它们是「怎么做出来的」，不是「答案本身」。 */
function isArtifactUnit(unit: RenderUnit, collapsedKeys: Set<string>): boolean {
  if (unit.type === 'cardGroup') return true;
  const entry = unit.entry;
  if (entry.kind === 'toolGroup') return true;
  if (entry.kind === 'ui' && collapsedKeys.has(entry.key)) return true;
  return false;
}

/**
 * 连续 ≥2 个过程产物并为一个视觉容器：回合的阅读结构从「十三条平铺碎行」
 * 变成「文字结论 + 过程详情块 + 结果展示卡」，组织感来自容器而非行本身。
 * 展开的结果卡、交互卡、审批与工作流不参与——它们是主内容，不是过程。
 */
function groupArtifactRuns(units: RenderUnit[], collapsedKeys: Set<string>): RenderNode[] {
  const nodes: RenderNode[] = [];
  let i = 0;
  while (i < units.length) {
    const unit = units[i]!;
    if (!isArtifactUnit(unit, collapsedKeys)) {
      nodes.push({ type: 'single', unit });
      i += 1;
      continue;
    }
    let j = i;
    while (j < units.length && isArtifactUnit(units[j]!, collapsedKeys)) j += 1;
    const runUnits = units.slice(i, j);
    if (runUnits.length >= 2) {
      const first = runUnits[0]!;
      nodes.push({ type: 'artifactRun', key: 'arun-' + (first.type === 'cardGroup' ? first.key : first.entry.key), units: runUnits });
    } else {
      for (const item of runUnits) nodes.push({ type: 'single', unit: item });
    }
    i = j;
  }
  return nodes;
}

/** 回合内渲染单元编排：连续 ≥4 张的同型已折叠卡并为一张组条，其余按原序平铺。 */
function buildRenderUnits(entries: AssistantEntry[], collapsedKeys: Set<string>): RenderUnit[] {
  const units: RenderUnit[] = [];
  let i = 0;
  while (i < entries.length) {
    const entry = entries[i]!;
    if (entry.kind === 'ui' && collapsedKeys.has(entry.key)) {
      let j = i;
      while (j < entries.length) {
        const next = entries[j]!;
        if (next.kind !== 'ui' || !collapsedKeys.has(next.key) || next.block.component !== entry.block.component) break;
        j += 1;
      }
      const run = entries.slice(i, j) as UiEntry[];
      if (run.length >= 4) {
        units.push({ type: 'cardGroup', key: 'grp-' + entry.key, component: entry.block.component, entries: run });
      } else {
        for (const item of run) units.push({ type: 'entry', entry: item });
      }
      i = j;
    } else {
      units.push({ type: 'entry', entry });
      i += 1;
    }
  }
  return units;
}

function ErrorCard({ item, onRetry }: { item: Extract<StreamItem, { kind: 'error' }>; onRetry?: () => void }) {
  // 语义分层不变量：失控防护熔断（MAX_STEPS_EXCEEDED）是设计内主动行为，不是故障——
  // 与真故障（供应商拒绝/网络中断）混用红色「执行出现问题」会让用户误读系统可靠性。
  const controlledStop = item.code === 'MAX_STEPS_EXCEEDED';
  return (
    <section
      className={controlledStop ? 'stream-error-note stream-error-note-controlled' : 'stream-error-note'}
      aria-label={controlledStop ? '已主动暂停' : '执行出现问题'}
    >
      <div className="stream-error-note-head">
        <strong title={item.code}>{controlledStop ? '已主动暂停（失控防护）' : onRetry ? '执行出现问题' : '此处执行未完成'}</strong>
      </div>
      <p>{item.message || '模型服务暂时不可用，任务没有继续执行。'}</p>
      <div className="stream-error-note-foot">
        <small>
          {controlledStop
            ? '事情比较大，一轮做不完，不是故障。可以让它从关键一步继续，或把任务拆小。'
            : onRetry
              ? '可重试这次请求，或在下方换个说法继续。'
              : '请结合后续消息确认处理进度。'}
        </small>
        {onRetry ? (
          <button type="button" className="rg-btn rg-btn-sm" onClick={onRetry}>
            {controlledStop ? '继续推进' : '重试上一条'}
          </button>
        ) : null}
      </div>
    </section>
  );
}

/**
 * 助手正文回复：
 * - 纯对话回合（无结构化 AI2UI 卡片）默认完整呈现 Markdown；
 * - 当同一回合已渲染结构化 AI2UI 卡片（指标行、数据表、键值卡、选择器等）且伴随文字较长时，
 *   默认折叠为 2 行保留格式预览 +「展开文字解读 / 收起文字解读」，避免把卡片内容再铺满一屏。
 */
/** 将多段落/带格式 Markdown 折叠为连续紧凑的单段预览文本，避免跨块级元素 margin 导致半截字裁切。 */
function buildFoldedPreviewText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/\|/g, ' ')
    .replace(/[*_`~]/g, '')
    .replace(/\s*\r?\n\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function AgentNote({ item, accompanyUi }: { item: Extract<StreamItem, { kind: 'agent' }>; accompanyUi: boolean }) {
  const [open, setOpen] = useState(false);
  const lineCount = item.content.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
  const collapsible = accompanyUi && !item.streaming && (item.content.length > 180 || lineCount > 3);
  const folded = collapsible && !open;

  return (
    <div
      className={`msg-agent-text${item.streaming ? ' msg-streaming' : ''}${collapsible ? ' msg-agent-collapsible' : ''}${folded ? ' msg-agent-folded' : ''}`}
    >
      {folded ? <p className="msg-agent-preview">{buildFoldedPreviewText(item.content)}</p> : <Markdown content={item.content} />}
      {item.streaming ? <span className="msg-cursor" /> : null}
      {collapsible ? (
        <button type="button" className="msg-agent-toggle" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          <RightOutlined className="msg-agent-toggle-icon" rotate={open ? 90 : 0} />
          <span>{open ? '收起文字解读' : '展开文字解读'}</span>
        </button>
      ) : null}
    </div>
  );
}

export type WelcomeMilestone = {
  index: string;
  label: string;
  detail: string;
  status: 'done' | 'active' | 'pending';
};

export type WelcomeStarter = {
  title: string;
  detail: string;
  tag: string;
  onSelect: () => void;
};

export type WelcomeDossierProps = {
  heading: string;
  subtitle: string;
  milestones: WelcomeMilestone[];
  starters: WelcomeStarter[];
  /** 可选：未建档/未上传资料时，提供折叠式纯文字快速录入入口，避免再叠加一层外部引导卡。 */
  inlineTextUpload?: {
    companyRequired: boolean;
    disabled?: boolean;
    onUpload: (text: string) => Promise<boolean>;
  };
};

function WelcomeTextForm({
  companyRequired,
  disabled,
  onUpload,
}: {
  companyRequired: boolean;
  disabled?: boolean;
  onUpload: (text: string) => Promise<boolean>;
}) {
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState('');
  return (
    <details className="welcome-text-form">
      <summary>手头没有文件？直接用文字填写产品介绍</summary>
      <form
        className="rg-material-confirm"
        onSubmit={async (event) => {
          event.preventDefault();
          if (pending || disabled) return;
          const form = event.currentTarget;
          const fields = new FormData(form);
          const name = String(fields.get('company') ?? '').trim();
          const product = String(fields.get('product') ?? '').trim();
          const use = String(fields.get('use') ?? '').trim();
          if ((companyRequired && name.length < 2) || product.length < 2) {
            setProblem('请填写' + (companyRequired ? '企业名称和' : '') + '至少一项主营产品或服务。');
            return;
          }
          const text = [name ? `企业名称：${name}` : '', `主营产品：${product}`, use ? `主要用途：${use}` : ''].filter(Boolean).join('\n');
          setProblem('');
          setPending(true);
          try {
            if (await onUpload(text)) form.reset();
          } finally {
            setPending(false);
          }
        }}
      >
        {companyRequired ? (
          <label>
            企业名称
            <input name="company" required minLength={2} maxLength={120} autoComplete="organization" />
          </label>
        ) : null}
        <label>
          主营产品或服务
          <input name="product" required minLength={2} maxLength={200} placeholder="例如工业循环水泵、食品包装或多语言软件服务" />
        </label>
        <label>
          卖给谁用、解决什么问题（选填）
          <textarea name="use" rows={2} maxLength={500} placeholder="例如帮助出口企业维护多语言产品目录" />
        </label>
        {problem ? <p role="alert">{problem}</p> : null}
        <div>
          <button className="rg-btn rg-btn-primary" type="submit" disabled={pending || disabled}>
            {pending ? '正在提交…' : '提交并整理画像'}
          </button>
        </div>
      </form>
    </details>
  );
}

export function MessageStream({
  items,
  threadId,
  dispatchAction,
  onApprovalDecided,
  onQuickPrompt,
  onRetryLast,
  welcome,
  hasMoreHistory,
  loadingEarlier,
  onLoadEarlier,
}: {
  items: StreamItem[];
  threadId: string;
  dispatchAction: UiActionDispatcher;
  onApprovalDecided: (approvalId: string, decision: 'approved' | 'rejected') => void;
  onQuickPrompt?: (prompt: string) => void;
  onRetryLast?: () => void;
  welcome?: WelcomeDossierProps;
  /** 服务端还有未加载的更早事件窗口。 */
  hasMoreHistory?: boolean;
  loadingEarlier?: boolean;
  onLoadEarlier?: () => void;
}) {
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);
  // 前插锚定：loadEarlier 触发时记录首条目 key 与滚动几何，prepend 生效后按增量补偿 scrollTop——
  // 用户正在阅读的条目纹丝不动（浏览器 overflow-anchor 对顶部插入不可靠，须手动补偿）。
  const prependAnchorRef = useRef<{ firstKey: string | undefined; scrollHeight: number; scrollTop: number } | null>(null);
  const [showAllHistory, setShowAllHistory] = useState(false);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);

  useEffect(() => {
    setShowAllHistory(false);
    setShowJumpToLatest(false);
  }, [threadId]);

  // 仅当用户停留在底部附近时自动跟随滚动，翻阅历史不被打断。
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const onScroll = () => {
      const distanceToBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
      pinnedRef.current = distanceToBottom < 120;
      setShowJumpToLatest(distanceToBottom > 520);
    };
    container.addEventListener('scroll', onScroll, { passive: true });
    return () => container.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    pinnedRef.current = true;
  }, [threadId]);

  // 强制跟随仅在「结构变化」（条目增删/key 序列变化）时触发：
  // 就地更新（ui 块替换、流式文本增长）不动滚动条——复核批准、草稿刷新等
  // 原地刷新场景由浏览器原生滚动锚定（overflow-anchor）接管，交互位置纹丝不动；
  // 流式增长期间的持续跟随则由下方 ResizeObserver 的增长钉底承担。
  // 前插补偿先于结构跟随执行： prepend 造成的结构变化不该触发钉底跳转（用户本就脱离底部阅读）。
  useEffect(() => {
    const anchor = prependAnchorRef.current;
    const container = containerRef.current;
    if (!anchor || !container) return;
    if (items[0]?.key === anchor.firstKey) return; // 尚未 prepend（可能是其他更新）
    prependAnchorRef.current = null;
    const delta = container.scrollHeight - anchor.scrollHeight;
    if (delta > 0) container.scrollTop = anchor.scrollTop + delta;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items]);

  const structureKey = items.map((item) => item.key).join('');
  const prevStructureRef = useRef<string | null>(null);
  useEffect(() => {
    const container = containerRef.current;
    const structureChanged = prevStructureRef.current !== structureKey;
    prevStructureRef.current = structureKey;
    if (items.length === 0) {
      if (container) container.scrollTop = 0;
      return;
    }
    if (!structureChanged) return;
    if (!pinnedRef.current) return;
    const scrollToBottom = () => {
      const current = containerRef.current;
      if (current) current.scrollTop = current.scrollHeight;
    };
    scrollToBottom();
    const frame = requestAnimationFrame(scrollToBottom);
    const timeout = window.setTimeout(scrollToBottom, 360);
    const lateTimeout = window.setTimeout(scrollToBottom, 1200);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timeout);
      window.clearTimeout(lateTimeout);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items]);

  useEffect(() => {
    if (items.length === 0) return;
    const container = containerRef.current;
    const content = container?.firstElementChild;
    if (!container || !content || typeof ResizeObserver === 'undefined') return;
    // 增长才钉底：流式输出/图片加载使内容变高时跟随是聊天语义；
    // 内容变矮（复核卡迁区、块替换收敛）时强制钉底等于把用户拽离阅读位置，
    // 收缩场景交给浏览器原生滚动锚定自然补偿。
    let lastHeight = container.scrollHeight;
    const observer = new ResizeObserver(() => {
      const height = container.scrollHeight;
      if (pinnedRef.current && height > lastHeight) container.scrollTop = height;
      lastHeight = height;
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [threadId, items.length]);

  // 开卷空态：无任何条目时呈现零门槛单证室开卷指引。
  if (items.length === 0) {
    return (
      <div className="stream-scroll" ref={containerRef}>
        {welcome ? (
          <div className="welcome-dossier">
            <header className="welcome-head">
              <span className="stream-welcome-mark" aria-hidden>
                萤
              </span>
              <div>
                <h2 className="welcome-title">{welcome.heading}</h2>
                <p className="welcome-sub">{welcome.subtitle}</p>
              </div>
            </header>

            <ol className="welcome-journey" aria-label="外贸托管四步进度">
              {welcome.milestones.map((step) => (
                <li key={step.index} className={`welcome-step welcome-step-${step.status}`}>
                  <span className="welcome-step-idx">{step.index}</span>
                  <div className="welcome-step-body">
                    <strong>
                      <span
                        className={`ap-dot${step.status === 'done' ? ' ap-dot-on' : step.status === 'active' ? ' ap-dot-active' : ''}`}
                      />
                      {step.label}
                    </strong>
                    <span>{step.detail}</span>
                  </div>
                </li>
              ))}
            </ol>

            {welcome.starters.length > 0 ? (
              <div className="welcome-starters" role="group" aria-label="直接通过对话开始">
                {welcome.starters.map((starter) => (
                  <button type="button" className="welcome-starter" key={starter.title} onClick={starter.onSelect}>
                    <span className="welcome-starter-tag">{starter.tag}</span>
                    <strong>{starter.title}</strong>
                    <p>{starter.detail}</p>
                  </button>
                ))}
              </div>
            ) : null}

            {welcome.inlineTextUpload ? (
              <WelcomeTextForm
                companyRequired={welcome.inlineTextUpload.companyRequired}
                disabled={welcome.inlineTextUpload.disabled}
                onUpload={welcome.inlineTextUpload.onUpload}
              />
            ) : null}
          </div>
        ) : (
          <div className="stream-welcome">
            <span className="stream-welcome-mark" aria-hidden>
              萤
            </span>
            <p className="stream-welcome-title">外贸托管工作台已就绪</p>
            <p className="stream-welcome-hint">
              在下方用大白话吩咐第一件事——选国家、找买家、开自动托管或录底价，
              <br />
              每一步结果与确认单都会直接呈现在对话里，无需任何外贸经验。
            </p>
          </div>
        )}
        <div ref={bottomRef} className="stream-bottom" />
      </div>
    );
  }

  // 仅合并同一处连续报错，旧回合不可重发最新请求。
  const dedupedItems: StreamItem[] = [];
  for (const item of items) {
    const prev = dedupedItems.at(-1);
    if (item.kind === 'error' && prev?.kind === 'error') {
      if (!item.message || item.message.includes('模型服务暂时不可用') || item.message === prev.message) continue;
      if (!prev.message || prev.message.includes('模型服务暂时不可用')) dedupedItems.pop();
    }
    dedupedItems.push(item);
  }
  const lastResult = [...dedupedItems].reverse().find((item) => item.kind === 'error' || item.kind === 'user' || item.kind === 'agent');
  const retryKey = lastResult?.kind === 'error' && dedupedItems.some((item) => item.kind === 'user') ? lastResult.key : undefined;

  const turns = groupIntoTurns(dedupedItems);
  let lastManualCheckpointIndex = -1;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i];
    if (turn?.kind === 'checkpoint' && turn.item.mode === 'manual') {
      lastManualCheckpointIndex = i;
      break;
    }
  }
  const hiddenTurnCount = showAllHistory
    ? 0
    : lastManualCheckpointIndex >= 4
      ? lastManualCheckpointIndex
      : turns.length > 20
        ? turns.length - 14
        : 0;
  const visibleTurns = hiddenTurnCount ? turns.slice(hiddenTurnCount) : turns;

  const loadEarlierBar =
    hasMoreHistory && onLoadEarlier ? (
      <div className="stream-history-fold stream-load-earlier">
        <button
          type="button"
          disabled={loadingEarlier}
          onClick={() => {
            const container = containerRef.current;
            if (container) {
              prependAnchorRef.current = { firstKey: items[0]?.key, scrollHeight: container.scrollHeight, scrollTop: container.scrollTop };
            }
            onLoadEarlier();
          }}
        >
          {loadingEarlier ? '正在加载更早记录…' : '加载更早的记录'}
        </button>
        <span>{loadingEarlier ? '正在从卷宗取回更早回合' : '更早的对话记录尚未载入，按需取回'}</span>
      </div>
    ) : null;

  const historyFold = hiddenTurnCount ? (
    <div className="stream-history-fold">
      <button type="button" onClick={() => setShowAllHistory(true)}>
        展开更早的 {hiddenTurnCount} 轮对话
      </button>
      <span>
        {lastManualCheckpointIndex >= 4 ? '已从最近一次「新话题起点」展示，可随时回翻更早记录' : '先展示最近 14 轮，避免长对话影响浏览'}
      </span>
    </div>
  ) : null;

  const renderAssistantEntry = (entry: AssistantEntry, accompanyUi: boolean, spotlightKey: string | null) => {
    if (entry.kind === 'toolGroup') {
      return <ToolGroup items={entry.items} />;
    }
    switch (entry.kind) {
      case 'agent':
        return <AgentNote item={entry} accompanyUi={accompanyUi} />;
      case 'ui':
        if (!COLLAPSE_EXEMPT.has(entry.block.component)) {
          return (
            <CollapsibleUiBlock
              entry={entry}
              defaultExpanded={entry.key === spotlightKey}
              threadId={threadId}
              dispatchAction={dispatchAction}
            />
          );
        }
        return (
          <div className="stream-ui-block" id={'conversation-task-' + entry.block.id} tabIndex={-1}>
            <ComponentRenderer block={entry.block} threadId={threadId} dispatchAction={dispatchAction} />
          </div>
        );
      case 'approval':
        return (
          <div className="stream-approval" id={'conversation-task-' + entry.approvalId} data-focus-id={entry.approvalId} tabIndex={-1}>
            <ApprovalCardView
              approvalId={entry.approvalId}
              tool={entry.tool}
              description={entry.description}
              args={entry.args}
              riskLevel={entry.riskLevel}
              decision={entry.decision}
              onDecided={(decision) => onApprovalDecided(entry.approvalId, decision)}
            />
          </div>
        );
      case 'workflow':
        return (
          <div className="stream-workflow" id={'conversation-task-workflow-' + entry.runId} tabIndex={-1}>
            <WorkflowProgressBlock
              workflow={entry.workflow}
              runId={entry.runId}
              status={entry.status as never}
              currentStep={entry.step}
              detail={entry.detail}
            />
          </div>
        );
      case 'error':
        return <ErrorCard item={entry} onRetry={entry.key === retryKey ? onRetryLast : undefined} />;
      default:
        return null;
    }
  };

  const jumpToLatest = showJumpToLatest ? (
    <button
      type="button"
      className="stream-jump-latest"
      onClick={() => {
        pinnedRef.current = true;
        containerRef.current?.scrollTo({ top: containerRef.current.scrollHeight, behavior: 'smooth' });
      }}
    >
      回到最新
    </button>
  ) : null;

  return (
    <div className="stream-viewport">
      <div className="stream-scroll" ref={containerRef}>
        <div className="stream-column">
          {loadEarlierBar}
          {historyFold}
          {visibleTurns.map((turn) => {
            const time = formatEntryTime(turn.time);
            if (turn.kind === 'user') {
              return (
                <article className="turn-user" key={turn.key} data-stream-key={turn.key}>
                  <div className="turn-user-col">
                    <div className="msg-bubble msg-bubble-user">
                      {turn.item.steer ? <span className="msg-steer-mark">插话</span> : null}
                      <p>{turn.item.content}</p>
                    </div>
                    {time ? <time className="turn-time turn-time-user">{time}</time> : null}
                  </div>
                </article>
              );
            }
            if (turn.kind === 'checkpoint') {
              return <CheckpointDivider key={turn.key} item={turn.item} time={time} />;
            }
            if (turn.kind === 'announce') {
              return <AnnounceCard key={turn.key} item={turn.item} time={time} onQuickPrompt={onQuickPrompt} />;
            }
            const turnHasRichUi = turn.entries.some(
              (entry) => entry.kind === 'ui' && !['Notice', 'MarkdownText'].includes(entry.block.component),
            );
            // 过程卡收敛：回合内可折叠内容卡只有最后一张占据「结果展示位」默认展开，
            // 更早的收敛为单行摘要；连续 ≥4 张同型折叠卡再并为一条组行。
            const collapsibleUi = turn.entries.filter(
              (entry): entry is UiEntry => entry.kind === 'ui' && !COLLAPSE_EXEMPT.has(entry.block.component),
            );
            const spotlightKey = collapsibleUi.length ? collapsibleUi[collapsibleUi.length - 1]!.key : null;
            const collapsedKeys = new Set(collapsibleUi.filter((entry) => entry.key !== spotlightKey).map((entry) => entry.key));
            const renderUnits = buildRenderUnits(turn.entries, collapsedKeys);
            const renderNodes = groupArtifactRuns(renderUnits, collapsedKeys);
            const renderUnit = (unit: RenderUnit) => {
              if (unit.type === 'cardGroup') {
                return (
                  <div className="turn-entry turn-entry-ui" key={unit.key} data-stream-key={unit.key}>
                    <CollapsedCardGroup
                      component={unit.component}
                      entries={unit.entries}
                      threadId={threadId}
                      dispatchAction={dispatchAction}
                    />
                  </div>
                );
              }
              const entry = unit.entry;
              return (
                <div className={`turn-entry turn-entry-${entry.kind}`} key={entry.key} data-stream-key={entry.key}>
                  {renderAssistantEntry(entry, turnHasRichUi, spotlightKey)}
                </div>
              );
            };
            return (
              <article className="turn-assistant" key={turn.key} data-stream-key={turn.key}>
                <header className="turn-assistant-head">
                  <span className="msg-avatar" aria-hidden>
                    萤
                  </span>
                  <span className="turn-assistant-name">萤火 AI</span>
                  {time ? <time className="turn-time">{time}</time> : null}
                </header>
                <div className="turn-assistant-body">
                  {renderNodes.map((node) =>
                    node.type === 'artifactRun' ? (
                      <div className="turn-artifacts" key={node.key}>
                        <div className="turn-artifacts-caption">执行过程与详情</div>
                        {node.units.map((unit) => renderUnit(unit))}
                      </div>
                    ) : (
                      renderUnit(node.unit)
                    ),
                  )}
                </div>
              </article>
            );
          })}
          <div ref={bottomRef} className="stream-bottom" />
        </div>
      </div>
      {jumpToLatest}
    </div>
  );
}
