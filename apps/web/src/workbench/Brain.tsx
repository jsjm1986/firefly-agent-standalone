import { Radar, Flame, CircleCheck, MessageCircle } from 'lucide-react';
import type { ReactNode } from 'react';
import type { AutopilotDashboard } from '@firefly/shared';
import { useBench } from './state';
import { TaskList } from './TaskList';

export function Pulse({ pilot }: { pilot?: AutopilotDashboard | null }) {
  const { data, go, prospects, prospectCount } = useBench();
  const rfq = pilot?.pendingApprovals.filter((a) => a.kind === 'RFQ_RESPONSE') ?? [];
  const values = rfq.map((a) => a.prefillQuote).filter((q) => q?.estimatedTotal);
  const money =
    values.length === rfq.length && values.length && new Set(values.map((q) => q?.currency)).size === 1
      ? values[0]!.currency +
        ' ' +
        values.reduce((v, q) => v + Number(q!.estimatedTotal), 0).toLocaleString('zh-CN', { maximumFractionDigits: 2 })
      : '—';
  const metrics = [
    [
      '买方候选线索',
      data && data.leads.length === data.leadTotal ? prospectCount : '—',
      data
        ? data.leads.length < data.leadTotal
          ? '进入获客查看全部'
          : prospects.filter((c) => c.contacts.some((x) => x.email || x.whatsapp)).length + ' 条含邮箱或 WhatsApp'
        : '待载入',
      Radar,
      'var(--accent)',
      '/discovery',
    ],
    ['高意向询盘金额', money, rfq.length + ' 笔待核价', Flame, '#f59e0b', '/inbox'],
    [
      '待我拍板发信',
      pilot ? pilot.pendingApprovals.length + ' 项' : '—',
      rfq.length + ' 笔 RFQ',
      CircleCheck,
      '#ef4444',
      '/crm?tab=approvals',
    ],
    [
      '私海客户池转化',
      data ? data.customers.filter((c) => c.status !== 'DISQUALIFIED' && !c.isExercise).length + ' 家' : '—',
      data ? data.opportunities.filter((o) => o.status === 'ACTIVE').length + ' 笔商机跟进中' : '',
      MessageCircle,
      '#16a34a',
      '/crm',
    ],
  ] as const;
  return (
    <div className="wb-ui grid grid-cols-2 lg:grid-cols-4 gap-3 shrink-0">
      {metrics.map(([title, n, hint, Icon, color, path]) => (
        <button
          key={title}
          onClick={() => go(path)}
          className="panel px-4 py-3 text-left hover:border-[var(--accent)] transition-colors flex items-center justify-between min-w-0"
        >
          <div className="min-w-0">
            <div className="text-[11.5px] text-slate-500">{title}</div>
            <div className="text-[20px] font-bold num text-slate-900 mt-0.5 truncate">
              {n}{' '}
              <span className="text-[11.5px] font-normal" style={{ color }}>
                {hint}
              </span>
            </div>
          </div>
          <Icon className="hidden sm:block w-5 h-5 shrink-0" color={color} />
        </button>
      ))}
    </div>
  );
}

export function LoopGaps() {
  const { data, go } = useBench();
  const loop = data?.salesLoop;
  if (!loop || (!loop.unlocks.length && !loop.outcomes.length)) return null;
  const top = loop.unlocks[0];
  const sent = loop.outcomes.reduce((n, o) => n + o.sent, 0);
  const replied = loop.outcomes.reduce((n, o) => n + o.replied, 0);
  return (
    <details className="panel p-3 shrink-0">
      <summary className="text-[12.5px] font-medium text-slate-900 truncate cursor-pointer">
        {'闭环卡点 ' + loop.unlocks.length + ' 项'}
        {top ? ' · 最大：' + top.action + '（影响 ' + top.count + ' 家）' : ''}
        {sent > 0 ? ' · 近180天首联 ' + sent + ' 封，回复 ' + replied : ''}
      </summary>
      <div className="space-y-3 pt-3">
        {loop.unlocks.slice(0, 6).map((u) => (
          <div key={u.block + u.action} className="flex items-center justify-between gap-2 min-w-0">
            <div className="min-w-0">
              <div className="text-[12.5px] font-medium text-slate-900 truncate">{u.action}</div>
              <div className="text-[11.5px] text-slate-500 truncate">
                影响 {u.count} 家 · 客户 {u.customers} · 研究候选 {u.candidates}
                {u.sample.length ? ' · ' + u.sample.join('、') : ''}
              </div>
            </div>
            <button className="btn-outline shrink-0" onClick={() => go(u.link)}>
              去处理
            </button>
          </div>
        ))}
        {!!loop.outcomes.length && (
          <table className="w-full text-[11.5px] table-fixed">
            <thead>
              <tr className="text-slate-500">
                {['依据', '已发', '回复', '退信', '商机', '成交'].map((h, i) => (
                  <th key={h} className={'text-left font-normal ' + (i ? 'num w-9' : '')}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {loop.outcomes.map((o) => (
                <tr key={o.basis} className="text-slate-700">
                  <td className="truncate">{o.basis}</td>
                  <td className="num">{o.sent}</td>
                  <td className="num">{o.replied}</td>
                  <td className="num">{o.bounced}</td>
                  <td className="num">{o.opportunities}</td>
                  <td className="num">{o.won}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </details>
  );
}

export function Monitor({ pilot, controls }: { pilot: AutopilotDashboard | null; controls?: ReactNode }) {
  const { data, go, open, error, refresh } = useBench();
  const last = pilot?.lastCycle;
  return (
    <aside className="wb-ui wb-monitor space-y-4 overflow-y-auto min-h-0">
      <div className="panel p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-[13.5px] font-bold text-slate-900">待我拍板 ({pilot?.pendingApprovals.length ?? '—'})</h3>
          <button className="text-[12px] font-medium text-[var(--accent)]" onClick={() => go('/crm?tab=approvals')}>
            查看审批
          </button>
        </div>
        {!pilot?.pendingApprovals.length ? (
          <div className="text-[12.5px] text-slate-500 text-center py-4">
            {error ? (
              <button onClick={refresh}>加载失败，重试</button>
            ) : !data ? (
              '先上传资料，建立企业画像'
            ) : pilot ? (
              '暂无待拍板邮件'
            ) : (
              '托管状态暂不可用'
            )}
          </div>
        ) : (
          pilot.pendingApprovals.slice(0, 4).map((a) => {
            const c = data?.customers.find((item) => item.id === a.customerId);
            return (
              <div
                key={a.id}
                className={
                  'p-3 rounded-md border space-y-1.5 ' +
                  (a.kind === 'RFQ_RESPONSE' ? 'border-red-200 bg-red-50/40' : 'border-slate-200 bg-slate-50/50')
                }
              >
                <div className="flex items-center justify-between gap-2">
                  <span className={'tag ' + (a.kind === 'RFQ_RESPONSE' ? 'tag-red' : 'tag-blue')}>
                    {
                      { RFQ_RESPONSE: '高意向询盘', OUTREACH_FIRST: '首次开发信', ROUTINE_REPLY: '常规回复', SEQUENCE_FOLLOWUP: '跟进' }[
                        a.kind
                      ]
                    }
                  </span>
                  <button
                    className="text-[12px] font-semibold text-[var(--accent)]"
                    onClick={() => go('/crm?tab=approvals&review=' + a.id)}
                  >
                    复核发送
                  </button>
                </div>
                <button
                  className="text-[13px] font-semibold truncate buyer-link max-w-full"
                  onClick={() => (c ? open(c) : go('/inbox?customerId=' + a.customerId))}
                >
                  {a.customerName}
                </button>
                <div className="text-[11.5px] text-slate-500 truncate">{a.subject}</div>
              </div>
            );
          })
        )}
      </div>
      <div className="panel p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-[13.5px] font-bold text-slate-900">大脑后台运行任务</h3>
          <button className="tag tag-blue" onClick={refresh}>
            刷新
          </button>
        </div>
        <TaskList />
        <div className="text-[11px] text-slate-400 pt-1 border-t border-slate-100">能力状态</div>
        <div className="space-y-2.5 text-[12.5px]">
          {[
            [
              '全渠道联系方式抓取引擎',
              last ? '上次巡检' : '待巡检',
              last
                ? '补全 ' + last.autoEnriched + ' 家，入池 ' + last.autoImported + ' 家 · ' + new Date(last.ranAt).toLocaleString()
                : '确认企业产品和目标市场后开始获客',
              '/discovery',
            ],
            [
              '精准多渠道触达队列',
              pilot?.circuitOpen ? '暂停' : pilot?.policy.enabled ? '已开启' : '待设置',
              pilot ? '跟进中 ' + pilot.sequences.active + ' 家 · 今日已发 ' + pilot.sentToday + ' 封' : '配置企业邮箱和托管策略',
              '/hosting',
            ],
            [
              '外贸能力护栏',
              pilot?.autonomyReadiness ? '就绪 ' + pilot.autonomyReadiness.score + '%' : '待核实',
              pilot?.circuitReason || '核对企业事实、交付和报价边界',
              '/knowledge',
            ],
          ].map(([name, state, desc, path]) => (
            <button
              key={name}
              className="block w-full text-left p-3 rounded bg-slate-50 border border-slate-200/70"
              onClick={() => go(path!)}
            >
              <span className="flex justify-between font-semibold text-slate-800">
                <span>{name}</span>
                <span className="text-[var(--accent)]">{state}</span>
              </span>
              <span className="block text-[11.5px] text-slate-500 mt-0.5">{desc}</span>
            </button>
          ))}
        </div>
      </div>
      {controls && (
        <details className="panel p-3">
          <summary className="cursor-pointer">托管策略与巡检</summary>
          {controls}
        </details>
      )}
    </aside>
  );
}
