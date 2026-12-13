/**
 * 确定性页面共用外壳：顶部返回对话入口 + 页面标题。
 * 确定性场景（集成配置/成员账单/报价构建）从对话中深链打开（契约第 9 节）。
 * wide 用于报价构建器等信息密度高的页面（内容区加宽，移动端不变）。
 */
import type { PageReference } from '@firefly/shared';
import { PageAssistant } from '../conversation/PageAssistant';
import { ArrowLeftOutlined } from '@ant-design/icons';
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { conversationUrl, useWorkspace } from '../WorkspaceScope';
import { Link, useLocation } from 'react-router-dom';

export function PageShell({
  title,
  subtitle,
  children,
  actions,
  page,
  wide,
  fixedViewport,
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
  actions?: ReactNode;
  page?: PageReference | undefined;
  wide?: boolean;
  fixedViewport?: boolean;
}) {
  const { companies } = useWorkspace();
  const { search } = useLocation();
  const id = new URLSearchParams(search).get('company');
  const current = id ? companies.find((c) => c.id === id) : companies.length === 1 ? companies[0] : undefined;
  const headerRef = useRef<HTMLElement | null>(null);
  const [headerHeight, setHeaderHeight] = useState(112);

  useEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const sync = () => {
      const h = Math.round(el.getBoundingClientRect().height);
      if (h > 40) setHeaderHeight(h);
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const shellStyle = { '--page-header-h': `${headerHeight}px` } as CSSProperties;

  return (
    <div className={`page-shell${wide ? ' page-shell-wide' : ''}${fixedViewport ? ' page-shell-fixed' : ''}`} style={shellStyle}>
      <header ref={headerRef} className="page-header">
        <div className="page-header-inner">
          <Link to={conversationUrl(current?.id)} className="page-back">
            <ArrowLeftOutlined /> 返回对话
          </Link>
          <div className="page-title-row">
            <div className="page-title-copy">
              <h1>
                {current?.name && <small>{current.name} · </small>}
                {title}
              </h1>
              {subtitle ? <p>{subtitle}</p> : null}
            </div>
            {actions || page ? (
              <div className="page-actions">
                {page && current && <PageAssistant key={current.id} companyId={current.id} page={page} title={title} />}
                {actions}
              </div>
            ) : null}
          </div>
        </div>
      </header>
      <div className="page-body">{children}</div>
    </div>
  );
}
