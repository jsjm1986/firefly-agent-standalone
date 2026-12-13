/**
 * 确定性页面共用外壳：顶部返回对话入口 + 页面标题。
 * 确定性场景（集成配置/成员账单/报价构建）从对话中深链打开（契约第 9 节）。
 * wide 用于报价构建器等信息密度高的页面（内容区加宽，移动端不变）。
 */
import type { PageReference } from '@firefly/shared';
import { PageAssistant } from '../conversation/PageAssistant';
import { ArrowLeftOutlined } from '@ant-design/icons';
import type { ReactNode } from 'react';
import { conversationUrl, useWorkspace } from '../WorkspaceScope';
import { Link } from 'react-router-dom';

export function PageShell({
  title,
  subtitle,
  children,
  actions,
  page,
  wide,
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
  actions?: ReactNode;
  page?: PageReference | undefined;
  wide?: boolean;
}) {
  const { companies } = useWorkspace();
  const id = new URLSearchParams(location.search).get('company');
  const current = id ? companies.find((c) => c.id === id) : companies.length === 1 ? companies[0] : undefined;
  return (
    <div className={`page-shell${wide ? ' page-shell-wide' : ''}`}>
      <header className="page-header">
        <div className="page-header-inner">
          <Link to={conversationUrl(current?.id)} className="page-back">
            <ArrowLeftOutlined /> 返回对话
          </Link>
          <div className="page-title-row">
            <div>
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
