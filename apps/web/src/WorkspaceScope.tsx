import { createContext, useContext, useEffect, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { Link, Navigate, useLocation } from 'react-router-dom';
import { apiRequest } from './api/client';

type ResearchTask = { key: string; company: string; text: string; created: number };
type Scope = {
  research?: MutableRefObject<ResearchTask | null>;
  companies: { id: string; name: string }[];
  role: string;
  platformOperator?: boolean;
};
const Workspace = createContext<Scope>({ companies: [], role: '' });
export const useWorkspace = () => useContext(Workspace);
export function quotationUrl(companyId: string, versionId = '', extra: Record<string, string> = {}) {
  const thread = new URLSearchParams(window.location.search).get('thread');
  const query = new URLSearchParams({ ...(companyId ? { company: companyId } : {}), ...(thread ? { thread } : {}), ...extra });
  return '/quotation' + (versionId ? '/' + encodeURIComponent(versionId) : '') + (query.size ? '?' + query : '');
}

export function conversationUrl(company?: string | null, thread?: string | null) {
  const current = new URLSearchParams(window.location.search);
  const id = company ?? current.get('company');
  const origin = thread ?? current.get('thread');
  return '/?' + new URLSearchParams({ guide: '1', ...(id ? { company: id } : {}), ...(origin ? { thread: origin } : {}) });
}

export function WorkspaceScope({ children }: { children: ReactNode }) {
  const { pathname, search } = useLocation();
  const params = new URLSearchParams(search);
  const id = params.get('company');
  // Keep the one-click task above the keyed company/chat subtree. It is
  // intentionally absent from storage and is destroyed on logout.
  const research = useRef<ResearchTask | null>(null);
  const [scope, setScope] = useState<Scope>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const refresh = () =>
      void apiRequest<Scope>('/workspace/companies', { signal: controller.signal })
        .then(setScope)
        .catch((e) => {
          if (!controller.signal.aborted) setError(e.message);
        });
    refresh();
    window.addEventListener('firefly:company-created', refresh);
    return () => {
      controller.abort();
      window.removeEventListener('firefly:company-created', refresh);
    };
  }, [id]);
  if (!scope)
    return (
      <main className="boot-screen">
        {error || '正在确认工作区…'}
        {error && <button onClick={() => location.reload()}>重新加载</button>}
      </main>
    );
  // company 参数失效自癒：URL 滞留他租户/已删除企业 id 时不得把用户困死在错误屏——
  // 单企业用户直接改派其真实企业，多企业用户摘除失效参数交由企业选择器接管。
  const stale = id && scope.companies.length > 0 && !scope.companies.some((company) => company.id === id);
  if (stale) {
    const next = new URLSearchParams(search);
    if (scope.companies.length === 1) {
      next.set('company', scope.companies[0]!.id);
    } else {
      next.delete('company');
    }
    next.delete('thread');
    return <Navigate to={pathname + '?' + next} replace />;
  }
  const unscoped = !id && scope.companies.length > 1 && !['/', '/settings', '/platform-admin'].includes(pathname);
  if (unscoped)
    return (
      <main className="boot-screen">
        <section className="boot-inner">
          <h2>为哪家企业处理业务？</h2>
          {scope.companies.map((company) => {
            const next = new URLSearchParams(search);
            next.set('company', company.id);
            next.delete('thread');
            return (
              <Link key={company.id} className="rg-btn" to={pathname + '?' + next}>
                {company.name}
              </Link>
            );
          })}
        </section>
      </main>
    );
  return (
    <Workspace.Provider key={pathname === '/' ? 'chat' : id} value={{ ...scope, research }}>
      {children}
    </Workspace.Provider>
  );
}
