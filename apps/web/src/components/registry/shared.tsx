/**
 * 注册表组件共享元素：统一的块外壳、密度克制的表格、阶段/分数等小件。
 * 视觉对齐 DESIGN.md：连续表面 + 分隔线而非重卡片，单强调色，不用重阴影。
 */
import { CheckOutlined, CloseOutlined, DownOutlined, MinusOutlined, UpOutlined, WarningOutlined } from '@ant-design/icons';
import { useState, type ReactNode } from 'react';
import { CUSTOMER_STAGE_ZH } from '../../utils/zh';

/** 块外壳：对话流内嵌 UI 块的统一容器。 */
export function BlockShell({
  title,
  note,
  extra,
  children,
  tone,
}: {
  title?: ReactNode;
  note?: ReactNode;
  extra?: ReactNode;
  children: ReactNode;
  tone?: 'default' | 'error' | 'plain';
}) {
  return (
    <section className={`rg-block${tone === 'error' ? ' rg-block-error' : ''}${tone === 'plain' ? ' rg-block-plain' : ''}`}>
      {title || note || extra ? (
        <header className="rg-block-head">
          <div className="rg-block-head-main">
            {title ? <h5>{title}</h5> : null}
            {note ? <p className="rg-block-note">{note}</p> : null}
          </div>
          {extra ? <div className="rg-block-extra">{extra}</div> : null}
        </header>
      ) : null}
      <div className="rg-block-body">{children}</div>
    </section>
  );
}

/** 客户阶段 Chip。 */
export function StageChip({ stage }: { stage: string }) {
  return <span className={`rg-stage rg-stage-${stage.toLowerCase()}`}>{CUSTOMER_STAGE_ZH[stage] ?? stage}</span>;
}

/** 0-100 匹配度分数条。 */
export function ScoreBar({ score }: { score: number }) {
  const clamped = Math.max(0, Math.min(100, Math.round(score)));
  return (
    <span className="rg-score" title={`匹配度 ${clamped} 分`}>
      <span className="rg-score-track">
        <span
          className="rg-score-fill"
          style={{ width: `${clamped}%` }}
          data-level={clamped >= 70 ? 'high' : clamped >= 40 ? 'mid' : 'low'}
        />
      </span>
      <span className="rg-score-num">{clamped}</span>
    </span>
  );
}

type MiniColumn = { key: string; title: string; width?: number | string };
type MiniColumnKind = 'index' | 'status' | 'date' | 'prose' | 'text';

function miniColumnKind(column: MiniColumn): MiniColumnKind {
  const key = column.key.toLowerCase();
  const title = column.title;
  if (/^(index|no|seq|order)$/.test(key) || title.includes('序号')) return 'index';
  if (key.includes('status') || key.includes('state') || title.includes('状态')) return 'status';
  if (key.includes('date') || key.endsWith('at') || title.includes('日期') || title.includes('时间')) return 'date';
  if (
    ['why', 'basis', 'next', 'event', 'record', 'reason', 'detail', 'summary', 'note'].some((part) => key.includes(part)) ||
    ['依据', '下一步', '记录', '原因', '说明', '摘要'].some((part) => title.includes(part))
  )
    return 'prose';
  return 'text';
}

/** 紧凑表格：columns/rows 直给，string/number/boolean/null 自动格式化。 */
export function MiniTable({
  columns,
  rows,
  emptyText = '暂无数据',
  rowKey,
  onRowClick,
  rowSelection,
}: {
  columns: MiniColumn[];
  rows: Array<Record<string, unknown>>;
  emptyText?: string;
  rowKey?: (row: Record<string, unknown>, index: number) => string;
  onRowClick?: (row: Record<string, unknown>, index: number) => void;
  rowSelection?: {
    selectedKeys: Set<string>;
    onToggle: (key: string, row: Record<string, unknown>) => void;
    keyOf: (row: Record<string, unknown>, index: number) => string;
  };
}) {
  if (rows.length === 0) {
    return <div className="rg-empty">{emptyText}</div>;
  }
  const leadIndex = Math.max(
    0,
    columns.findIndex((column) => miniColumnKind(column) !== 'index'),
  );
  return (
    <div className="rg-table-wrap" tabIndex={0} role="region" aria-label="数据表，可横向滚动">
      <table className="rg-table">
        <thead>
          <tr>
            {rowSelection ? <th className="rg-check-col" /> : null}
            {columns.map((column, columnIndex) => (
              <th
                key={column.key}
                className={`${columnIndex === leadIndex ? 'rg-cell-lead ' : ''}rg-col-${miniColumnKind(column)}`}
                style={column.width ? { width: column.width } : undefined}
              >
                {column.title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => {
            const key = rowKey ? rowKey(row, index) : `row-${index}`;
            const selectable = rowSelection !== undefined;
            const selected = selectable && rowSelection.selectedKeys.has(rowSelection.keyOf(row, index));
            return (
              <tr
                key={key}
                className={`${onRowClick ? 'rg-row-clickable' : ''}${selected ? ' rg-row-selected' : ''}`}
                onClick={onRowClick ? () => onRowClick(row, index) : undefined}
              >
                {rowSelection ? (
                  <td className="rg-check-col">
                    <input
                      type="checkbox"
                      checked={selected}
                      onChange={() => rowSelection.onToggle(rowSelection.keyOf(row, index), row)}
                      onClick={(event) => event.stopPropagation()}
                      aria-label="选择行"
                    />
                  </td>
                ) : null}
                {columns.map((column, ci) => {
                  const kind = miniColumnKind(column);
                  return (
                    <td key={column.key} className={`${ci === leadIndex ? 'rg-cell-lead ' : ''}rg-col-${kind}`} data-label={column.title}>
                      {formatCell(row[column.key], kind)}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function statusTone(text: string): 'warning' | 'success' | 'error' | 'info' | 'muted' {
  if (/失败|错误|拒绝|退回|失效|停止/.test(text)) return 'error';
  if (/到期|待复核|待确认|待回复|待处理|核验中|待定/.test(text)) return 'warning';
  if (/完成|批准|通过|符合|已复核|可以触达|已发布/.test(text)) return 'success';
  if (/暂停|推迟|归档|取消/.test(text)) return 'muted';
  if (/观察|跟进|培育|进行|等待/.test(text)) return 'info';
  return 'muted';
}

function StatusToken({ text }: { text: string }) {
  return (
    <span className={`rg-status rg-status-${statusTone(text)}`}>
      <span className="rg-status-dot" aria-hidden />
      {text}
    </span>
  );
}

function formatCell(value: unknown, kind: MiniColumnKind = 'text'): ReactNode {
  if (value === null || value === undefined || value === '') return <span className="rg-null">—</span>;
  if (typeof value === 'boolean') {
    return value ? (
      <span className="rg-bool-yes">
        <CheckOutlined /> 是
      </span>
    ) : (
      <span className="rg-bool-no">
        <CloseOutlined /> 否
      </span>
    );
  }
  if (typeof value === 'number') return <span className="rg-num">{value}</span>;
  if (typeof value === 'string') {
    if (kind === 'status') return <StatusToken text={value} />;
    // URL 出站签：域名作主读、路径截断——裸链接永不上纸面
    if (/^https?:\/\//.test(value)) {
      try {
        const url = new URL(value);
        const path = url.pathname === '/' ? '' : url.pathname;
        const tail = (path + url.search).slice(0, 24);
        return (
          <a className="rg-linkout" href={value} target="_blank" rel="noreferrer" title={value}>
            <span className="rg-linkout-host">{url.host.replace(/^www\./, '')}</span>
            {tail ? <span className="rg-linkout-tail">{tail}…</span> : null}
          </a>
        );
      } catch {
        return value;
      }
    }
    // ISO 日期/时刻：铅字不换行。带毫秒/时区尾巴的全量 ISO（.812Z）也归一——
    // 去掉 T 与尾巴截到分钟，否则 24 位原始串会在窄列里逐字符折行。
    if (/^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?\s*$/.test(value) && value.length <= 32) {
      return <time className="rg-celltime">{value.replace('T', ' ').slice(0, 16)}</time>;
    }
    return value;
  }
  return <span className="rg-null">—</span>;
}

/** 满足/未满足/部分的小型图标标记。 */
export function MetMark({ met }: { met: boolean | null }) {
  if (met === null) {
    return (
      <span className="rg-met rg-met-part">
        <MinusOutlined />
      </span>
    );
  }
  return met ? (
    <span className="rg-met rg-met-yes">
      <CheckOutlined />
    </span>
  ) : (
    <span className="rg-met rg-met-no">
      <CloseOutlined />
    </span>
  );
}

/** 置信度标记。 */
export function ConfidenceTag({ confidence }: { confidence: string }) {
  const zh = confidence === 'high' ? '高置信' : confidence === 'medium' ? '中置信' : confidence === 'low' ? '低置信' : confidence;
  return <span className={`rg-confidence rg-confidence-${confidence}`}>{zh}</span>;
}

/** 语言代码 → 中文名。 */
export function languageZh(code: string): string {
  const map: Record<string, string> = {
    zh: '中文',
    en: '英语',
    de: '德语',
    fr: '法语',
    es: '西班牙语',
    pt: '葡萄牙语',
    ru: '俄语',
    ja: '日语',
    ko: '韩语',
    ar: '阿拉伯语',
    it: '意大利语',
    tr: '土耳其语',
    vi: '越南语',
    th: '泰语',
    id: '印尼语',
  };
  return map[code.toLowerCase()] ?? code;
}

/* ---------------------------------------------------------------------------
 * 宽松字段读取与共享交互小件（schema additive optional 扩展的防御性渲染层）。
 * 服务端可能对注册表做 additive optional 扩展：新字段有则渲染、缺则跳过，
 * 形状不符时静默降级，绝不抛错（单块崩溃由 ComponentRenderer 兜底，但能不崩就不崩）。
 * ------------------------------------------------------------------------- */

/** 宽松读字符串：非空字符串才返回。 */
export function asText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** 宽松读数字。 */
export function asNumber(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

/** 宽松读字符串数组：数组逐项取非空字符串。 */
export function asTextList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => asText(item)).filter((item): item is string => Boolean(item));
}

/** 宽松读对象数组。 */
export function asRecordList(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null && !Array.isArray(item));
}

/** 复核警告块：warnings（string[]）警示色渲染，空数组不渲染。 */
export function WarningLines({ warnings }: { warnings?: unknown }) {
  const lines = asTextList(warnings);
  if (lines.length === 0) return null;
  return (
    <div className="rg-warnings" role="note">
      {lines.map((line, index) => (
        <p key={index}>
          <WarningOutlined /> {line}
        </p>
      ))}
    </div>
  );
}

/** 长文本折叠/展开：短文本直出，长文本默认收起、可展开全文。 */
export function TextFold({ text, lines = 4, className }: { text?: string; lines?: number; className?: string }) {
  const [open, setOpen] = useState(false);
  if (!text) return null;
  const long = text.length > 160 || text.split('\n').length > lines;
  if (!long) {
    return <div className={`rg-fold-text${className ? ` ${className}` : ''}`}>{text}</div>;
  }
  return (
    <div className={`rg-fold-text rg-foldable${open ? ' rg-fold-open' : ''}${className ? ` ${className}` : ''}`}>
      <div className="rg-fold-body" style={open ? undefined : { WebkitLineClamp: lines }}>
        {text}
      </div>
      <button type="button" className="rg-fold-toggle" onClick={() => setOpen((value) => !value)}>
        {open ? (
          <>
            收起 <UpOutlined />
          </>
        ) : (
          <>
            展开全文 <DownOutlined />
          </>
        )}
      </button>
    </div>
  );
}

/** 决策按钮配置（interactive 扩展：actions/decisions 数组项）。 */
export type DecisionButton = {
  decision: string;
  label: string;
  style?: 'primary' | 'default' | 'danger';
};

/** 决策码 → 默认中文文案。 */
export const DECISION_ZH: Record<string, string> = {
  DONE: '完成',
  CANCELLED: '取消',
  APPLIED: '采纳',
  REJECTED: '搁置',
  approved: '批准',
  rejected: '退回',
  ACTIVE: '恢复',
  PAUSED: '暂停',
};

/**
 * 宽松解析决策按钮配置：接受字符串数组（决策码，文案查表）或对象数组
 * （{ decision/value, label?, style? }）。形状不符返回空数组。
 */
export function normalizeDecisions(value: unknown): DecisionButton[] {
  if (!Array.isArray(value)) return [];
  const buttons: DecisionButton[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) {
      buttons.push({ decision: item.trim(), label: DECISION_ZH[item.trim()] ?? item.trim() });
      continue;
    }
    if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
      const row = item as Record<string, unknown>;
      const decision = asText(row['decision']) ?? asText(row['value']);
      if (!decision) continue;
      const style = asText(row['style']);
      buttons.push({
        decision,
        label: asText(row['label']) ?? DECISION_ZH[decision] ?? decision,
        ...(style === 'primary' || style === 'danger' || style === 'default' ? { style } : {}),
      });
    }
  }
  return buttons;
}

/**
 * 决策按钮组：busy 状态内部收敛，fire 返回 true 后该次决策高亮定格。
 * fire 返回 false（未送达）时按钮恢复可点。定格局限本次渲染——服务端通常会用新块替换。
 */
export function DecisionButtons({
  buttons,
  fire,
  disabled,
}: {
  buttons: DecisionButton[];
  fire: (decision: string) => Promise<boolean>;
  disabled?: boolean;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [settled, setSettled] = useState<string | null>(null);

  const trigger = async (decision: string) => {
    if (busy || settled || disabled) return;
    setBusy(decision);
    const ok = await fire(decision);
    setBusy(null);
    if (ok) setSettled(decision);
  };

  if (buttons.length === 0) return null;
  if (settled) {
    const chosen = buttons.find((button) => button.decision === settled);
    return <span className="rg-decision-settled">已选「{chosen?.label ?? settled}」</span>;
  }
  return (
    <span className="rg-decision-buttons">
      {buttons.map((button) => {
        const cls =
          button.style === 'primary'
            ? 'rg-btn rg-btn-sm rg-btn-primary'
            : button.style === 'danger'
              ? 'rg-btn rg-btn-sm rg-btn-ghost-danger'
              : 'rg-btn rg-btn-sm';
        return (
          <button
            key={button.decision}
            type="button"
            className={cls}
            disabled={disabled || busy !== null}
            onClick={() => void trigger(button.decision)}
          >
            {busy === button.decision ? '提交中…' : button.label}
          </button>
        );
      })}
    </span>
  );
}

/** 通用对象 → 可读文本行（basis/storyboard 等未知形状扩展字段的兜底渲染）。 */
export function looseItemText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const row = value as Record<string, unknown>;
    // 优先拼接常见叙述字段。
    const narrative = ['title', 'label', 'summary', 'text', 'content', 'description', 'detail', 'message']
      .map((key) => asText(row[key]))
      .filter((item): item is string => Boolean(item));
    if (narrative.length > 0) return narrative.join('：');
    const pairs = Object.entries(row)
      .filter(([, v]) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
      .slice(0, 6)
      .map(([k, v]) => `${k} ${String(v)}`);
    return pairs.join('；');
  }
  return '';
}
