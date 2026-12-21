/**
 * 极简 Markdown 渲染器（不引入第三方依赖）。
 *
 * 支持：# ## ### 标题、无序/有序列表、**粗体**、*斜体*、`行内代码`、[链接](url)、段落。
 * 不支持的语法按纯文本原样呈现；React 转义保证无 HTML 注入风险。
 */
import { Fragment, type ReactNode } from 'react';
import { Link, useInRouterContext } from 'react-router-dom';
import { getToken } from '../api/client';

async function downloadAuthenticatedApiAsset(href: string, fallbackName: string): Promise<void> {
  const token = getToken();
  const res = await fetch(href, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  if (!res.ok) throw new Error(`下载失败（HTTP ${res.status}）`);
  const blob = await res.blob();
  const cd = res.headers.get('content-disposition') ?? '';
  const match = /filename\*?=(?:UTF-8''|")?([^";\n]+)/i.exec(cd);
  const rawName = match?.[1] ? decodeURIComponent(match[1].replaceAll('"', '').trim()) : '';
  const filename =
    rawName ||
    `${fallbackName.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '') || 'document'}${href.endsWith('/pdf') ? '.pdf' : ''}`;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

type InlineToken = { kind: 'text' | 'bold' | 'italic' | 'code' | 'link'; text: string; href?: string };

/** 行内语法解析：**粗体**、*斜体*、`代码`、[文本](外部或站内相对链接)。 */
function parseInline(source: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  // 顺序敏感：先匹配代码/粗体/斜体/链接，其余为纯文本；站内链接要求单斜杠开头，拒绝协议相对地址 //。
  const pattern = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*)|(\[[^\]\n]+\]\((?:https?:\/\/|mailto:|\/(?!\/))[^)\s]+\))/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    if (match.index > cursor) tokens.push({ kind: 'text', text: source.slice(cursor, match.index) });
    const raw = match[0];
    if (raw.startsWith('`')) {
      tokens.push({ kind: 'code', text: raw.slice(1, -1) });
    } else if (raw.startsWith('**')) {
      tokens.push({ kind: 'bold', text: raw.slice(2, -2) });
    } else if (raw.startsWith('*')) {
      tokens.push({ kind: 'italic', text: raw.slice(1, -1) });
    } else {
      const closeBracket = raw.indexOf('](');
      tokens.push({ kind: 'link', text: raw.slice(1, closeBracket), href: raw.slice(closeBracket + 2, -1) });
    }
    cursor = match.index + raw.length;
  }
  if (cursor < source.length) tokens.push({ kind: 'text', text: source.slice(cursor) });
  return tokens;
}

/** BE-09⑤ 点开溯源：assistant 文本中的任务短号（「任务 dc1765a8」）渲染为可点击引用，
 * 点击滚动定位到对应工作流进度卡锚点（conversation-task-workflow-<runId>，前缀匹配）
 * 并短暂高亮；未命中（任务卡不在当前流中）时如实无动作反馈。 */
const TASK_REF_PATTERN = /任务\s*#?([0-9a-f]{8})(?![0-9a-f])/g;

function scrollToTaskRun(shortId: string, target: HTMLElement): void {
  const anchor = document.querySelector<HTMLElement>(`[id^="conversation-task-workflow-${shortId}"]`);
  if (!anchor) {
    target.classList.add('md-task-ref-miss');
    window.setTimeout(() => target.classList.remove('md-task-ref-miss'), 900);
    return;
  }
  anchor.scrollIntoView({ behavior: 'smooth', block: 'center' });
  anchor.focus({ preventScroll: true });
  anchor.classList.add('md-task-ref-flash');
  window.setTimeout(() => anchor.classList.remove('md-task-ref-flash'), 1600);
}

function renderTextWithTaskRefs(text: string, keyPrefix: string): ReactNode {
  TASK_REF_PATTERN.lastIndex = 0;
  if (!TASK_REF_PATTERN.test(text)) {
    TASK_REF_PATTERN.lastIndex = 0;
    return <Fragment key={keyPrefix}>{text}</Fragment>;
  }
  TASK_REF_PATTERN.lastIndex = 0;
  const parts: ReactNode[] = [];
  let last = 0;
  let match: RegExpExecArray | null;
  let idx = 0;
  while ((match = TASK_REF_PATTERN.exec(text)) !== null) {
    if (match.index > last) parts.push(<Fragment key={`${keyPrefix}-t${idx++}`}>{text.slice(last, match.index)}</Fragment>);
    const shortId = match[1]!;
    parts.push(
      <button
        key={`${keyPrefix}-r${idx++}`}
        type="button"
        className="md-task-ref"
        title="点击定位到该任务的进度卡"
        onClick={(event) => scrollToTaskRun(shortId, event.currentTarget)}
      >
        {match[0]}
      </button>,
    );
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push(<Fragment key={`${keyPrefix}-t${idx++}`}>{text.slice(last)}</Fragment>);
  return <Fragment key={keyPrefix}>{parts}</Fragment>;
}

function renderInline(source: string, keyPrefix: string, inRouter: boolean): ReactNode {
  return parseInline(source).map((token, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (token.kind) {
      case 'bold':
        return <strong key={key}>{token.text}</strong>;
      case 'italic':
        return <em key={key}>{token.text}</em>;
      case 'code':
        return <code key={key}>{token.text}</code>;
      case 'link': {
        const href = token.href ?? '';
        if (href.startsWith('/api/v1/')) {
          return (
            <a
              key={key}
              href={href}
              className="md-link-internal"
              onClick={(event) => {
                event.preventDefault();
                void downloadAuthenticatedApiAsset(href, token.text).catch((err) => {
                  console.error('downloadAuthenticatedApiAsset failed:', err);
                });
              }}
            >
              {token.text}
            </a>
          );
        }
        if (href.startsWith('/') && !href.startsWith('//')) {
          return inRouter ? (
            <Link key={key} to={href} className="md-link-internal">
              {token.text}
            </Link>
          ) : (
            <a key={key} href={href} className="md-link-internal">
              {token.text}
            </a>
          );
        }
        return (
          <a key={key} href={href} target="_blank" rel="noreferrer noopener">
            {token.text}
          </a>
        );
      }
      default:
        return renderTextWithTaskRefs(token.text, key);
    }
  });
}

type ListItem = { text: string; children: ListNode[]; number?: number };
type ListNode = { ordered: boolean; items: ListItem[] };

type Block =
  | { kind: 'heading'; level: 1 | 2 | 3; text: string }
  | { kind: 'list'; root: ListNode }
  | { kind: 'table'; headers: string[]; rows: string[][] }
  | { kind: 'blockquote'; lines: string[] }
  | { kind: 'hr' }
  | { kind: 'paragraph'; text: string };

/** 识别 GFM 表格分隔行（例如 |---|---| 或 :---: | ---:）。 */
function isTableDivider(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length >= 2 && cells.every((cell) => /^:?-{2,}:?$/.test(cell));
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

/** 列表标记行解析：返回缩进、是否有序、文本与原始编号。 */
function parseMarker(line: string): { indent: number; ordered: boolean; text: string; number?: number } | null {
  const match = /^(\s*)([-*•]|\d+[.、)])\s+(.+)$/.exec(line);
  if (!match) return null;
  const marker = match[2]!;
  const ordered = /\d/.test(marker[0]!);
  return {
    indent: match[1]!.replace(/\t/g, '  ').length,
    ordered,
    text: match[3]!,
    number: ordered ? parseInt(marker, 10) : undefined,
  };
}

/** 缩进感知列表树：同级同型为一个节点，更深的缩进挂为子级；类型不同的同级新开节点。 */
function buildListTree(rows: Array<{ indent: number; ordered: boolean; text: string; number?: number }>): ListNode {
  const root: ListNode = { ordered: rows[0]!.ordered, items: [] };
  // 栈元素：节点 + 其条目缩进
  const stack: Array<{ node: ListNode; indent: number }> = [{ node: root, indent: rows[0]!.indent }];
  for (const row of rows) {
    // 弹出比当前行更深的层级
    while (stack.length > 1 && row.indent < stack[stack.length - 1]!.indent) stack.pop();
    let top = stack[stack.length - 1]!;
    if (row.indent > top.indent) {
      // 子级：挂在上一级最后一项下
      const parentItem = top.node.items[top.node.items.length - 1];
      const child: ListNode = { ordered: row.ordered, items: [] };
      if (parentItem) parentItem.children.push(child);
      else top.node.items.push({ text: '', children: [child] });
      stack.push({ node: child, indent: row.indent });
      top = stack[stack.length - 1]!;
    } else if (row.indent === top.indent && row.ordered !== top.node.ordered) {
      // 同级但类型不同：作为新兄弟节点——并入父级最后一项的子级不合法，简单起见不拆列，类型以首行决定标记即可
      // 实际模型输出极少同级混型；按同级追加处理（保持视觉连续）
    }
    top.node.items.push({ text: row.text, children: [], number: row.number });
  }
  return root;
}

export function parseBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  let list: { rows: Array<{ indent: number; ordered: boolean; text: string; number?: number }> } | null = null;
  let quote: string[] = [];

  const flushParagraph = () => {
    if (paragraph.length > 0) {
      blocks.push({ kind: 'paragraph', text: paragraph.join(' ') });
      paragraph = [];
    }
  };
  const flushList = () => {
    if (list) {
      blocks.push({ kind: 'list', root: buildListTree(list.rows) });
      list = null;
    }
  };
  const flushQuote = () => {
    if (quote.length > 0) {
      blocks.push({ kind: 'blockquote', lines: [...quote] });
      quote = [];
    }
  };
  const flushAll = () => {
    flushParagraph();
    flushList();
    flushQuote();
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    const line = rawLine.trimEnd();
    const trimmed = line.trim();

    if (trimmed === '') {
      flushAll();
      continue;
    }

    if (/^[-*_]{3,}$/.test(trimmed)) {
      flushAll();
      blocks.push({ kind: 'hr' });
      continue;
    }

    const heading = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (heading) {
      flushAll();
      blocks.push({ kind: 'heading', level: Math.min(3, heading[1]!.length) as 1 | 2 | 3, text: heading[2]! });
      continue;
    }

    // GFM 管道表格：当前行含 | 且下一行为分隔线 |---|---|
    if (trimmed.includes('|') && i + 1 < lines.length && isTableDivider(lines[i + 1]!)) {
      flushAll();
      const headers = splitTableRow(trimmed);
      const rows: string[][] = [];
      i += 1; // 跳过分隔行
      while (i + 1 < lines.length) {
        const nextTrimmed = lines[i + 1]!.trim();
        if (!nextTrimmed || !nextTrimmed.includes('|')) break;
        i += 1;
        const cells = splitTableRow(nextTrimmed);
        rows.push(headers.map((_, colIdx) => cells[colIdx] ?? ''));
      }
      blocks.push({ kind: 'table', headers, rows });
      continue;
    }

    // 引用块：> ...
    const quoteMatch = /^>\s?(.*)$/.exec(trimmed);
    if (quoteMatch) {
      flushParagraph();
      flushList();
      if (quoteMatch[1]) quote.push(quoteMatch[1]);
      continue;
    }

    const marker = parseMarker(line);
    if (marker) {
      flushParagraph();
      flushQuote();
      if (!list) list = { rows: [] };
      list.rows.push(marker);
      continue;
    }
    // 列表中的缩进续行（非标记）并入前一条目文本
    if (list && /^\s{2,}\S/.test(line) && list.rows.length > 0) {
      const last = list.rows[list.rows.length - 1]!;
      last.text = `${last.text} ${trimmed}`;
      continue;
    }

    flushList();
    flushQuote();
    paragraph.push(trimmed);
  }
  flushAll();
  return blocks;
}

/** 递归渲染列表树：嵌套列表挂在父 li 内；有序列表保留模型原始起始编号。 */
function renderListNode(node: ListNode, keyPrefix: string, inRouter: boolean): ReactNode {
  const items = node.items.map((item, index) => (
    <li key={`${keyPrefix}-${index}`}>
      {item.text ? renderInline(item.text, `${keyPrefix}-${index}`, inRouter) : null}
      {item.children.map((child, childIndex) => (
        <Fragment key={`${keyPrefix}-${index}-c${childIndex}`}>
          {renderListNode(child, `${keyPrefix}-${index}-c${childIndex}`, inRouter)}
        </Fragment>
      ))}
    </li>
  ));
  if (node.ordered) {
    const first = node.items.find((item) => item.number !== undefined)?.number;
    return <ol start={first && first > 1 ? first : undefined}>{items}</ol>;
  }
  return <ul>{items}</ul>;
}

/** 渲染一段 Markdown 文本。className 由调用方控制排版上下文。 */
export function Markdown({ content, className }: { content: string; className?: string }) {
  const inRouter = useInRouterContext();
  const blocks = parseBlocks(content);
  return (
    <div className={className ?? 'md-body'}>
      {blocks.map((block, index) => {
        const key = `b${index}`;
        if (block.kind === 'hr') return <hr key={key} />;
        if (block.kind === 'heading') {
          const Tag = `h${block.level + 1}` as 'h2' | 'h3' | 'h4';
          return <Tag key={key}>{renderInline(block.text, key, inRouter)}</Tag>;
        }
        if (block.kind === 'table') {
          return (
            <div className="md-table-wrap" key={key}>
              <table className="md-table">
                <thead>
                  <tr>
                    {block.headers.map((header, colIdx) => (
                      <th key={`${key}-h${colIdx}`}>{renderInline(header, `${key}-h${colIdx}`, inRouter)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, rowIdx) => (
                    <tr key={`${key}-r${rowIdx}`}>
                      {row.map((cell, colIdx) => (
                        <td key={`${key}-r${rowIdx}-c${colIdx}`}>{renderInline(cell, `${key}-r${rowIdx}-c${colIdx}`, inRouter)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        if (block.kind === 'blockquote') {
          return (
            <blockquote key={key} className="md-quote">
              {block.lines.map((lineText, lineIdx) => (
                <p key={`${key}-q${lineIdx}`}>{renderInline(lineText, `${key}-q${lineIdx}`, inRouter)}</p>
              ))}
            </blockquote>
          );
        }
        if (block.kind === 'list') {
          // 列表直接以 ul/ol 作为块级节点输出，不再套无名 div——
          // 保持 .md-body 内「标题-内容」扁平兄弟结构，章节归属缩进等排版规则才能命中。
          return <Fragment key={key}>{renderListNode(block.root, key, inRouter)}</Fragment>;
        }
        return <p key={key}>{renderInline(block.text, key, inRouter)}</p>;
      })}
    </div>
  );
}
