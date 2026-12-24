import { useState, useEffect, useMemo, useRef, useCallback, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  Cpu,
  Radar,
  Users,
  MessagesSquare,
  FileSpreadsheet,
  Building2,
  SlidersHorizontal,
  Menu,
  X,
  Share2,
  LogOut,
  BookOpen,
} from 'lucide-react';
import type { AutopilotDashboard } from '@firefly/shared';
import { AUTONOMY_LEVEL_ZH, resolveAutonomyLevel } from '@firefly/shared';
import { apiRequest } from '../api/client';
import { loadSessionUser } from '../auth/session';
import { useWorkspace } from '../WorkspaceScope';
import { Context, candidates, buyerCount, type Snapshot, type Buyer } from './state';
import { activeTab, channelOf } from './channels';
import { Studio } from './Studio';
import { HealthBanner } from './HealthBanner';
// FE-02 导航定版：一级固定项——社媒运营升一级（BE-08 发布链已落地），
// 托管与通道配置降二级，经顶部常驻托管状态标识到达（不出现在一级导航）。
// /guide 使用说明为纯静态手册页，殿后第八项。
const pages = [
  ['/', Cpu, 'AI 外贸大脑', '自然语言指挥中枢 · 统一编排找客、多维画像分析、全渠道话术与审批'],
  ['/discovery', Radar, '精准获客', '按目标市场、HS 编码品类、买方角色、高意向与规模信号及联系方式精准筛选海外买方'],
  ['/crm', Users, '客户池 CRM', '精准获客入池沉淀 · 支持单客/批量多渠道触达 · 待拍板发信审批'],
  ['/inbox', MessagesSquare, '全渠道沟通中心', '多域名邮箱收发 · WhatsApp 业务号接入 · LinkedIn / FB 截图归档 · 双语译文与 AI 回复'],
  ['/content', Share2, '社媒运营', 'Facebook / LinkedIn 主页内容拟稿 · 审核 · 排期发布 · 曝光互动与评论回流'],
  ['/trade', FileSpreadsheet, '报价与外贸单证', '在线智能制作报价单、形式发票 (PI)、商业发票 (CI)、装箱单与外贸合同 · 订单履约跟踪'],
  ['/knowledge', Building2, '企业画像', '企业核心资质与 HS 编码归类 · 交付能力与贸易红线 · 出海六力诊断与产品库'],
  ['/guide', BookOpen, '使用说明', '大白话操作手册 · 开张准备 · 做一单生意的全过程 · 常见问题'],
] as const;
// 二级页元信息（不进一级导航，但页头标题/副题仍需正确解析）。
const hiddenPages: Record<string, readonly [typeof SlidersHorizontal, string, string]> = {
  '/hosting': [SlidersHorizontal, '托管与通道配置', 'AI 自治模式 · 已接入域名邮箱与 WhatsApp 业务号 · 企业长期经营记忆'],
};
const aliases: Record<string, string> = {
  market: '/discovery',
  portfolio: '/crm',
  quotation: '/trade',
  library: '/knowledge',
  assessment: '/knowledge',
  settings: '/hosting',
  integrations: '/hosting',
  'email-settings': '/hosting',
};
export function Workbench({ children, onLogout }: { children: ReactNode; onLogout?: () => void }) {
  const { companies, role, research } = useWorkspace();
  const { pathname, search } = useLocation();
  const params = new URLSearchParams(search);
  const company =
    companies.find((c) => c.id === params.get('company')) ?? (!params.has('company') && companies.length === 1 ? companies[0] : undefined);
  const id = company?.id ?? '';
  const active = aliases[pathname.split('/')[1]!] ?? channelOf(pathname)?.key ?? pathname;
  const hidden = hiddenPages[active];
  const page = pages.find((p) => p[0] === active) ?? (hidden ? ([active, ...hidden] as const) : pages[0]);
  const nav = useNavigate();
  const menu = useRef<HTMLDialogElement>(null);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [pilot, setPilot] = useState<AutopilotDashboard | null>(null);
  const [error, setError] = useState('');
  const [selected, select] = useState<Buyer>();
  const [studioTab, setStudioTab] = useState<string | undefined>(undefined);
  useEffect(() => select(undefined), [id, pathname]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [tick, reload] = useState(0);
  const refresh = useCallback(() => reload((n) => n + 1), []);
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    setError('');
    if (!id) return;
    const url = '/companies/' + encodeURIComponent(id);
    void apiRequest<Snapshot>(url + '/workbench', { signal })
      .then(async (res) => {
        if (signal.aborted) return;
        setLoadFailed(false);
        setSnapshot(res);
        if (pathname !== '/' && pathname !== '/discovery') return;
        const leads = [...res.leads];
        const key = (l: Buyer) => JSON.stringify([l.jobId, l.id]);
        const seen = new Set(leads.map(key));
        try {
          while (!signal.aborted && leads.length < res.leadTotal) {
            const page = await apiRequest<Pick<Snapshot, 'leads' | 'leadTotal'>>(url + '/workbench/leads?offset=' + leads.length, {
              signal,
            });
            if (signal.aborted) return;
            if (page.leadTotal !== res.leadTotal || !page.leads.length) throw Error();
            for (const lead of page.leads) {
              if (seen.has(key(lead))) throw Error();
              seen.add(key(lead));
              leads.push(lead);
            }
          }
          if (!signal.aborted && leads.length > res.leads.length) setSnapshot({ ...res, leads });
        } catch {
          if (!signal.aborted) setLoadFailed(true);
        }
      })
      .catch((e) => {
        if (!signal.aborted) {
          setSnapshot(undefined);
          setError(e.message);
        }
      });
    void apiRequest<AutopilotDashboard>(url + '/autopilot/dashboard', { signal })
      .then((res) => {
        if (!signal.aborted) setPilot(res);
      })
      .catch(() => {
        if (!signal.aborted) setPilot(null);
      });
    return () => controller.abort();
  }, [id, tick, pathname]);
  useEffect(() => {
    const media = matchMedia('(min-width:1024px)');
    const close = () => menu.current?.close();
    media.addEventListener('change', close);
    return () => media.removeEventListener('change', close);
  }, []);
  const data = snapshot?.company.id === id ? snapshot : undefined;
  const dashboard = pilot?.companyId === id ? pilot : undefined;
  const prospects = useMemo(() => (data ? candidates(data) : []), [data]);
  const prospectCount = buyerCount(prospects);
  const inbox = data?.conversations.filter((c) => c.state === 'NEEDS_REPLY').length;
  const takeResearch = useCallback(
    (key: string, company: string, text: string) => {
      if (!research) return false;
      const request = research.current;
      if (!request || Date.now() - request.created > 30000 || request.key !== key || request.company !== company || request.text !== text)
        return false;
      research.current = null;
      return true;
    },
    [research],
  );
  const go = (to: string, prefill?: string, runResearch = false) => {
    menu.current?.close();
    select(undefined);
    const url = new URL(to, location.origin);
    if (id) url.searchParams.set('company', id);
    if (params.get('thread')) url.searchParams.set('thread', params.get('thread')!);
    if (research)
      research.current =
        runResearch && id && prefill && to === '/' ? { company: id, key: crypto.randomUUID(), text: prefill, created: Date.now() } : null;
    if (research?.current) url.searchParams.delete('thread');
    nav(url.pathname + url.search, { state: prefill ? { prefill, researchKey: research?.current?.key } : null });
  };
  const status = dashboard?.circuitOpen
    ? '发信已暂停'
    : !dashboard
      ? '托管配置'
      : !dashboard.policy.enabled
        ? '托管未开启'
        : AUTONOMY_LEVEL_ZH[resolveAutonomyLevel(dashboard.policy)];
  const side = (mobile = false) => (
    <>
      <div className="h-14 px-4 flex items-center justify-between border-b border-slate-200/80">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-7 h-7 rounded-md bg-[var(--accent)] text-white flex items-center justify-center font-bold text-[14px] shrink-0">
            萤
          </div>
          <div className="min-w-0">
            <div className="text-[14px] font-bold text-slate-900 leading-tight truncate">萤火 AI 外贸部</div>
            <div className="text-[11px] text-slate-400 leading-tight truncate">全渠道智能获客工作台</div>
          </div>
        </div>
        {mobile && (
          <button aria-label="关闭导航" onClick={() => menu.current?.close()}>
            <X size={16} />
          </button>
        )}
      </div>
      <nav aria-label="业务导航" className="flex-1 overflow-y-auto px-2.5 py-3 space-y-4">
        {[
          [0, 1, ''],
          [1, 3, '获客与客户池'],
          [3, 5, '沟通与社媒'],
          [5, 7, '单证 · 履约 · 企业资产'],
          [7, 8, '帮助'],
        ].map(([a, b, title]) => (
          <div key={a}>
            {title && <div className="px-3 mb-1 text-[11px] font-semibold text-slate-400">{title}</div>}
            <div className="space-y-0.5">
              {pages.slice(+a!, +b!).map(([route, Icon, label]) => (
                <button
                  key={route}
                  className={'nav-btn ' + (active === route ? 'active' : '')}
                  aria-current={active === route ? 'page' : undefined}
                  onClick={() => go(route)}
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  <span className="flex-1">{label}</span>
                  {route === '/' ? (
                    <span className="text-[10.5px] font-semibold px-1.5 py-0.5 rounded bg-[var(--accent-soft)] text-[var(--accent)]">
                      中枢
                    </span>
                  ) : route === '/inbox' && inbox ? (
                    <span className="tag tag-red">{inbox}</span>
                  ) : (
                    <span className="text-[11px] num text-slate-400">
                      {route === '/crm'
                        ? data?.customers.length
                        : route === '/discovery' && data
                          ? data.leads.length < data.leadTotal
                            ? '…'
                            : prospectCount
                          : null}
                    </span>
                  )}
                </button>
              ))}
            </div>
          </div>
        ))}
      </nav>
      <div className="border-t border-slate-200 bg-slate-50/70 flex items-stretch">
        <button
          className="p-3 hover:bg-[var(--accent-faint)]/60 flex items-center gap-2.5 text-left flex-1 min-w-0"
          onClick={() => go('/knowledge')}
        >
          <span className="w-7 h-7 rounded-full bg-[var(--accent-soft)] text-[var(--accent)] flex items-center justify-center text-xs font-bold shrink-0">
            {company?.name.slice(0, 1) || '企'}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[12.5px] font-semibold text-slate-900 truncate">{company?.name || '建立企业画像'}</span>
            <span className="block text-[11px] text-slate-500 truncate num">{loadSessionUser()?.email}</span>
          </span>
        </button>
        {onLogout ? (
          <button
            type="button"
            aria-label="退出登录"
            title="退出登录"
            className="px-3 text-slate-400 hover:text-slate-700 hover:bg-slate-200/60 flex items-center"
            onClick={onLogout}
          >
            <LogOut className="w-4 h-4" />
          </button>
        ) : null}
      </div>
    </>
  );
  return (
    <Context.Provider
      value={{
        id,
        data,
        dashboard,
        updateDashboard: setPilot,
        go,
        takeResearch,
        open: (buyer, tab) => {
          setStudioTab(tab);
          select(buyer);
        },
        error,
        refresh,
        prospects,
        prospectCount,
        loadFailed,
        write: ['OWNER', 'ADMIN', 'OPERATOR'].includes(role),
      }}
    >
      <div className="workbench">
        <aside className="wb-ui hidden lg:flex w-[236px] bg-white border-r border-slate-200 flex-col shrink-0 select-none">{side()}</aside>
        <dialog
          ref={menu}
          className="wb-ui mobile-nav"
          aria-label="业务导航"
          onClick={(e) => {
            if (e.target === e.currentTarget && e.clientX > e.currentTarget.offsetWidth) e.currentTarget.close();
          }}
        >
          {side(true)}
        </dialog>
        <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
          <header className="wb-ui h-14 bg-white border-b border-slate-200 px-4 lg:px-6 flex items-center justify-between gap-4 shrink-0 z-20">
            <div className="flex items-center gap-3 min-w-0">
              <button
                aria-label="打开导航"
                className="lg:hidden p-1.5 rounded border border-slate-200 text-slate-600"
                onClick={() => menu.current?.showModal()}
              >
                <Menu size={16} />
              </button>
              <h1 className="text-[15px] font-bold text-slate-900 truncate shrink-0">{page[2]}</h1>
              <span className="hidden sm:inline-block text-slate-300">|</span>
              <span className="hidden sm:inline-block text-[12.5px] text-slate-500 truncate">{page[3]}</span>
            </div>
            <div className="flex items-center gap-2.5 shrink-0">
              <button
                onClick={() => go('/hosting')}
                className={
                  'hidden md:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[12px] font-medium ' +
                  (dashboard?.policy.enabled && !dashboard.circuitOpen
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                    : 'bg-slate-50 text-slate-600 border-slate-200')
                }
              >
                <span className="w-1.5 h-1.5 rounded-full bg-current" />
                {status}
                {typeof dashboard?.channelsOnline === 'number' && typeof dashboard?.channelsTotal === 'number'
                  ? ' · 通道 ' + dashboard.channelsOnline + '/' + dashboard.channelsTotal
                  : dashboard?.mailReady
                    ? ' · ' + dashboard.mailTransport
                    : ''}
              </button>
              <button
                className="btn-outline wb-quick-discover hidden sm:inline-flex"
                aria-label="精准获客"
                onClick={() => go('/discovery')}
              >
                <Radar size={14} color="var(--accent)" />
                精准获客
              </button>
              {!!dashboard?.pendingApprovals.length && (
                <button className="btn-outline md:hidden" onClick={() => go('/crm?tab=approvals')}>
                  审批 {dashboard.pendingApprovals.length}
                </button>
              )}
              <button className="btn-primary" onClick={() => go('/')}>
                <Cpu size={14} />
                指挥大脑
              </button>
            </div>
          </header>
          {id ? <HealthBanner companyId={id} onGo={go} /> : null}
          {(() => {
            const channel = channelOf(pathname);
            if (!channel) return null;
            const current = activeTab(channel, pathname, search);
            return (
              <nav aria-label="频道子导航" className="wb-ui wb-channel-tabs">
                {channel.tabs.map((tab) => (
                  <button
                    key={tab.to}
                    className={'sub-tab ' + (current === tab ? 'active' : '')}
                    aria-current={current === tab ? 'page' : undefined}
                    onClick={() => go(tab.to)}
                  >
                    {tab.label}
                  </button>
                ))}
              </nav>
            );
          })()}
          <div className="flex-1 overflow-y-auto min-h-0" key={pathname + '|' + id}>
            {children}
          </div>
        </div>
        {selected && data && (
          <Studio
            key={id + selected.id + (studioTab ?? '')}
            buyer={selected}
            initialTab={studioTab}
            close={() => {
              setStudioTab(undefined);
              select(undefined);
            }}
          />
        )}
      </div>
    </Context.Provider>
  );
}
