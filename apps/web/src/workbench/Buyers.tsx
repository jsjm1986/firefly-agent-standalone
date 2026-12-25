import { FocusPicker } from '../pages/inbox/FocusPicker';
import { CUSTOMER_STAGES, normalizeCustomerStage } from '@firefly/shared';
import type { OutreachFocus } from '@firefly/shared';
import { App, Modal } from 'antd';
import { evidenceSignals, evidenceFilters } from './insights';
import { Check, Radar, Upload, Send, Mail, MessageCircle } from 'lucide-react';
import type { ProductAiSpec } from '@firefly/shared';
import { useMemo, useState, useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import { geoDirectory } from '../utils/geography';
import { useWorkspace } from '../WorkspaceScope';
import { AutopilotBar } from '../conversation/AutopilotBar';
import { apiRequest } from '../api/client';
import { stage, country, useBench, buyerKey, buyerCount, type Buyer } from './state';
import { addresses, useCollect } from './Studio';
import { Procurement } from './Procurement';
import { CustomerImport } from './CustomerImport';

// FE-06：筛选 chips 引用共享五段枚举（首项为全部入口），与导入词表/阶段推导同源。
const stages = ['全部', ...CUSTOMER_STAGES];
/** 渠道类型直链触达台对应页签——原型神韵：点渠道胶囊即达该渠道拟稿台。 */
const studioTabFor: Record<string, string> = { EMAIL: '邮件', WHATSAPP: 'WhatsApp', LINKEDIN: 'LinkedIn', FACEBOOK: 'Facebook' };
const channelNames: Record<string, string> = {
  EMAIL: '直邮',
  WHATSAPP: 'WhatsApp',
  FACEBOOK: 'FB',
  LINKEDIN: 'LinkedIn',
  WEBSITE: '官网',
  PHONE: '电话',
};
export function Buyers({ crm }: { crm: boolean }) {
  const {
    data: bundle,
    id,
    prospectCount,
    prospects,
    loadFailed: failed,
    open,
    go,
    write,
    refresh,
    dashboard,
    updateDashboard,
  } = useBench();
  const data = bundle!;
  const { role } = useWorkspace();
  const { modal, message } = App.useApp();
  const [params, setParams] = useSearchParams();
  const procurement = !crm && params.get('tab') === 'procurement';
  const approvals = crm && params.get('tab') === 'approvals';
  const [search, query] = useState('');
  const [prompt, ask] = useState('');
  const [filter, choose] = useState<string[]>([]);
  const [step, change] = useState(stages[0]);
  const [selected, setSelected] = useState<string[]>([]);
  const [importing, showImport] = useState(false);
  const { collect, busy } = useCollect();
  const [enrichingId, setEnrichingId] = useState<string | null>(null);
  /** F5 行内深抓补全：调 Stage-2 深抓端点，完成后刷新工作台快照呈现新渠道。 */
  const enrichOne = async (c: Buyer) => {
    if (enrichingId || !c.frontierKey) return;
    setEnrichingId(c.id);
    try {
      const res = await apiRequest<{ message?: string }>(
        '/companies/' + id + '/discovery/frontier/prospects/' + encodeURIComponent(c.id) + '/enrich',
        { method: 'POST', body: { frontierKey: c.frontierKey } },
      );
      message.success(res.message || '联系方式补全完成');
      refresh();
    } catch (err) {
      message.warning('补全联系方式失败：' + (err instanceof Error ? err.message : '网络或服务异常'));
    } finally {
      setEnrichingId(null);
    }
  };
  const [specs, setSpecs] = useState<ProductAiSpec[]>([]);
  useEffect(() => {
    if (crm) return;
    const controller = new AbortController();
    const { signal } = controller;
    void apiRequest<{ specs: ProductAiSpec[] }>('/companies/' + id + '/product-specs', { signal })
      .then((v) => {
        if (!signal.aborted) setSpecs(v.specs);
      })
      .catch(() => {
        if (!signal.aborted) message.warning('产品编码读取失败，可按采购品类筛选。');
      });
    return () => controller.abort();
  }, [crm, id, message]);
  const [page, setPage] = useState(1);
  useEffect(() => {
    setPage(1);
    setSelected([]);
  }, [crm, id, filter, search, step]);
  const all = crm ? data.customers : prospects;
  const indexed = useMemo(
    () =>
      all.map((c) => {
        const list = addresses(c, data);
        const spec = specs.find((s) => s.productName === c.product);
        const codes = spec
          ? [
              ...(spec.offeringMode === 'SOFTWARE_SERVICE' ? [] : spec.searchPack.hsCodes.map((code) => 'HS ' + code)),
              ...spec.searchPack.cpvCodes.map((code) => 'CPV ' + code),
            ]
          : [];
        const signal = evidenceSignals(c);
        return {
          c,
          key: buyerKey(c),
          step: crm ? stage(c, data) : '',
          list,
          signal,
          values: [
            [
              country(c.countryCode),
              geoDirectory.find((g) => g.code === c.countryCode)?.region || '',
              geoDirectory.find((g) => g.code === c.countryCode)?.continent || '',
            ],
            [c.product || '', ...codes],
            [c.buyerType],
            signal,
            list.flatMap((ch) => [
              channelNames[ch.type] || ch.type,
              ...(ch.confirmed && ch.type === 'EMAIL' ? ['企业邮箱归属已确认'] : []),
            ]),
          ],
        };
      }),
    [data, all, crm, specs],
  );
  const rows = indexed.filter((row) =>
    crm
      ? (step === stages[0] || row.step === step) &&
        [row.c.legalName, row.c.domain, row.c.countryCode, country(row.c.countryCode), row.c.contacts.map((p) => p.email).join(' ')]
          .join(' ')
          .toLowerCase()
          .includes(search.trim().toLowerCase())
      : filter.every((v, i) => !v || row.values[i]?.includes(v)) &&
        (!search.trim() ||
          [row.c.legalName, row.c.domain, row.c.countryCode, country(row.c.countryCode)]
            .join(' ')
            .toLowerCase()
            .includes(search.trim().toLowerCase())),
  );
  const canSelect = (c: Buyer) =>
    write &&
    (crm
      ? !c.restriction && c.status !== 'DISQUALIFIED'
      : !c.identityPending && !c.customerId && !['COLLECTED', 'PROMOTED'].includes(c.status));
  const pages = Math.max(1, Math.ceil(rows.length / 30));
  const current = Math.min(pages, page);
  const visible = rows.slice((current - 1) * 30, current * 30);
  const keys = visible.filter((r) => canSelect(r.c)).map((r) => r.key);
  const picked = rows.filter((r) => selected.includes(r.key) && canSelect(r.c)).map((r) => r.c);
  const limit = crm ? 10 : 30;
  const onPage = keys.filter((k) => selected.includes(k));
  const togglePage = (enabled: boolean) => {
    const other = selected.filter((k) => !keys.includes(k));
    setSelected(enabled ? [...other, ...keys.slice(0, Math.max(0, limit - other.length))] : other);
  };
  const [batch, setBatch] = useState(false);
  const [focus, setFocus] = useState<OutreachFocus[]>([]);
  const [channel, setChannel] = useState('AUTO');
  const [generating, setGenerating] = useState(false);
  async function draft() {
    if (generating) return;
    setGenerating(true);
    try {
      const res = await apiRequest<{ summary: { generated: number }; skipped: { legalName: string; reason: string }[] }>(
        '/companies/' + id + '/outreach-batches',
        { method: 'POST', body: { customerIds: picked.map((c) => c.id), focus, channelStrategy: channel } },
      );
      modal.info({
        title: '已生成 ' + res.summary.generated + ' 份待复核草稿',
        content: (
          <>
            {res.skipped.map((s, i) => (
              <p key={i}>
                {s.legalName} · {s.reason}
              </p>
            ))}
            <p>请在沟通中心查看草稿。未自动发出。</p>
          </>
        ),
        okText: '知道了',
      });
      setSelected([]);
      setBatch(false);
      refresh();
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setGenerating(false);
    }
  }
  function confirmImport(list: Buyer[]) {
    modal.confirm({
      title: '确认存入客户池？',
      content:
        list.map((v) => [v.legalName, v.product].filter(Boolean).join(' · ')).join('、') +
        (list.length > 1
          ? `。入池时系统将逐家访问官网补全联系方式（${list.length} 家约需 ${Math.ceil((list.length * 35) / 60)} 分钟），后台执行、完成时播报——你可以继续其他操作`
          : '。入池时系统将访问该企业官网补全联系方式，约需半分钟'),
      okText: '确认入池',
      cancelText: '取消',
      onOk: () => {
        // 后台执行：弹窗即刻关闭，进度由常驻播报呈报——await 会把用户钉在数分钟的转圈前
        void collect(list);
        setSelected([]);
      },
    });
  }
  const labels = ['目标市场区域', 'HS 编码 / 采购品类', '买方企业类型', '高意向与规模信号', '必备联系方式'];
  const showTab = (tab: string) => {
    const next = new URLSearchParams(params);
    next.set('tab', tab);
    next.delete('review');
    setParams(next);
  };
  if (procurement) return <Procurement key={id} back={() => showTab('buyers')} />;
  return (
    <main className="wb-page space-y-4">
      {crm ? (
        <div className="wb-ui flex flex-wrap justify-end items-center gap-2">
          <div className="flex gap-2 pb-2">
            <button className="btn-outline" disabled={!write} onClick={() => showImport(true)}>
              <Upload size={14} />
              导入外部客户
            </button>
            <button className="btn-primary" onClick={() => go('/discovery')}>
              <Radar size={14} />
              精准获客
            </button>
          </div>
        </div>
      ) : (
        <div className="wb-ui panel p-4 space-y-3">
          <div className="flex gap-2 flex-wrap">
            <input
              aria-label="描述目标客户"
              value={prompt}
              onChange={(e) => ask(e.target.value)}
              className="input-box flex-1 min-w-[180px]"
              placeholder="用自然语言描述理想客户、采购需求或目标市场…"
            />
            <button
              className="btn-primary"
              onClick={() => {
                const criteria = filter
                  .map((v, i) => (v ? labels[i] + ' ' + v : ''))
                  .filter(Boolean)
                  .join('，');
                if (!prompt.trim() && !criteria) {
                  go('/market');
                  return;
                }
                go(
                  '/',
                  '请根据当前企业画像查找潜在采购方。' +
                    prompt +
                    ' ' +
                    criteria +
                    '。先核对产品与已选目标市场，未确认的请让我选择。仅研究和展示候选，不入池、不外发。',
                  true,
                );
              }}
            >
              <Radar size={15} />
              AI 深度挖掘买方
            </button>
            <button className="btn-outline" onClick={() => go('/market')}>
              选择目标市场
            </button>
            <button className="btn-outline" onClick={() => showTab('procurement')}>
              采购机会与监测
            </button>
          </div>
          <div className="pt-2.5 border-t border-slate-100 grid grid-cols-1 md:grid-cols-2 xl:grid-cols-5 gap-3 text-[12px]">
            {labels.map((label, i) => (
              <label key={label}>
                <span className="text-slate-500 font-semibold block mb-1">{label}</span>
                <select
                  className="input-box"
                  value={filter[i] || ''}
                  onChange={(e) => {
                    const arr = [...filter];
                    arr[i] = e.target.value;
                    choose(arr);
                    setSelected([]);
                  }}
                >
                  <option value="">
                    {['全球重点市场', '全部出口品类', '全部目标买方类型', '全部高意向与资质信号', '全部联系方式'][i]}
                  </option>
                  {[...new Set([...(i === 3 ? evidenceFilters : []), ...indexed.flatMap((r) => r.values[i] || [])])]
                    .filter(Boolean)
                    .map((v) => (
                      <option key={v}>{v}</option>
                    ))}
                </select>
              </label>
            ))}
          </div>
        </div>
      )}
      {approvals ? (
        <div className="panel p-4 space-y-3">
          {dashboard ? (
            <>
              <AutopilotBar
                companyId={id}
                data={dashboard}
                canWrite={write}
                isAdmin={['OWNER', 'ADMIN'].includes(role)}
                onDataChange={(v) => {
                  updateDashboard(v);
                  refresh();
                }}
                initialReview={params.get('review') ?? ''}
              />
              {dashboard.pendingApprovals.map((a) => (
                <div key={a.id} className="wb-ui p-4 panel flex flex-wrap gap-3 items-center">
                  <span className={'tag ' + (a.riskTier === 'L3_REDLINE' ? 'tag-red' : 'tag-blue')}>
                    {a.riskTier === 'L3_REDLINE' ? '需单独确认' : '常规项'}
                  </span>
                  <button
                    className="buyer-link font-bold"
                    onClick={() => {
                      const c = data.customers.find((c) => c.id === a.customerId);
                      if (c) open(c);
                    }}
                  >
                    {a.customerName}
                  </button>
                  <span className="flex-1">{a.subject}</span>
                  <button className="btn-outline" onClick={() => go('/inbox?customerId=' + a.customerId)}>
                    核对完整邮件
                  </button>
                </div>
              ))}
              {!dashboard.pendingApprovals.length && (
                <div className="text-center py-6 space-y-3">
                  <p className="text-slate-500">审批队列已清空——已批准的操作正在会话中继续执行</p>
                  <button className="btn-outline" onClick={() => go('/')}>
                    返回指挥大脑查看执行进展
                  </button>
                </div>
              )}
            </>
          ) : (
            <button className="btn-outline" onClick={refresh}>
              读取托管队列
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="wb-ui flex flex-wrap gap-3 items-center justify-between">
            {crm ? (
              <div className="flex gap-1.5 flex-wrap">
                {stages.map((s, i) => (
                  <button
                    key={s}
                    onClick={() => {
                      change(s);
                      setSelected([]);
                    }}
                    className={
                      'px-3 py-1.5 rounded-md text-[12px] border ' +
                      (step === s
                        ? 'bg-[var(--accent-faint)] text-[var(--accent)] font-semibold border-[var(--accent-soft)]'
                        : 'bg-white border-slate-200 text-slate-600')
                    }
                  >
                    {s} {i ? indexed.filter((r) => r.step === s).length : all.length}
                  </button>
                ))}
              </div>
            ) : (
              <div className="text-slate-600">
                已载入 <strong>{prospectCount}</strong> 家买方 · 匹配 {buyerCount(rows.map((r) => r.c))} 家，按产品分列 {rows.length} 条
                {data.leads.length < data.leadTotal &&
                  (failed ? (
                    <button
                      className="btn-outline"
                      onClick={() => {
                        refresh();
                      }}
                    >
                      列表变动或读取失败，重新加载
                    </button>
                  ) : (
                    <span role="status">
                      {' '}
                      · 正在载入 {data.leads.length}/{data.leadTotal}，筛选结果将更新
                    </span>
                  ))}
              </div>
            )}
            <div className="flex flex-wrap gap-2 items-center">
              {picked.length > 0 && (
                <>
                  <span className="wb-muted">
                    跨页已选 {picked.length}/{limit} · 本页 {onPage.length}
                  </span>
                  <button className="btn-outline" onClick={() => setSelected([])}>
                    清空选择
                  </button>
                </>
              )}
              {picked.length > 0 && (
                <button className="btn-primary" disabled={busy} onClick={() => (crm ? setBatch(true) : confirmImport(picked))}>
                  <Send size={14} />
                  {crm ? '批量个性化触达' : '批量存入客户池 CRM'} ({picked.length})
                </button>
              )}
              <input
                aria-label={crm ? '搜索客户' : '搜索买方'}
                className="input-box max-w-[210px]"
                placeholder={crm ? '搜索客户名或国家…' : '搜索买方名、域名或国家…'}
                value={search}
                onChange={(e) => {
                  query(e.target.value);
                  setSelected([]);
                }}
              />
              {!crm && (
                <button
                  className="btn-outline"
                  onClick={() => {
                    choose([]);
                    ask('');
                    query('');
                    setSelected([]);
                  }}
                >
                  重置筛选条件
                </button>
              )}
            </div>
          </div>
          <div className="wb-ui panel overflow-x-auto">
            <table className="ent-table min-w-[800px]">
              <thead>
                <tr>
                  <th className="w-9">
                    <input
                      type="checkbox"
                      aria-label={'选择本页前 ' + limit + ' 家'}
                      disabled={!keys.length}
                      checked={onPage.length > 0 && (onPage.length === keys.length || picked.length === limit)}
                      onChange={(e) => togglePage(e.target.checked)}
                    />
                  </th>
                  {(crm
                    ? ['客户企业与来源', '跟进阶段与 AI 下一步判定', '多渠道触达', '报价金额', '操作']
                    : ['买方企业与核心痛点', '高意向信号与 HS 品类', '多渠道联系方式', '匹配度', '操作']
                  ).map((t) => (
                    <th key={t}>{t}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {visible.map(({ c, key, step, list, signal }) => {
                  const quote = data.quotes.find((q) => q.customerId === c.id && !q.simulation);
                  return (
                    <tr key={key}>
                      <td>
                        <input
                          type="checkbox"
                          aria-label={'选择 ' + c.legalName}
                          checked={selected.includes(key)}
                          disabled={!canSelect(c) || (!selected.includes(key) && picked.length >= limit)}
                          onChange={(e) => setSelected(e.target.checked ? [...selected, key] : selected.filter((v) => v !== key))}
                        />
                      </td>
                      <td className="max-w-[265px]">
                        <button className="font-bold text-left buyer-link text-[var(--accent)]" onClick={() => open(c)}>
                          {c.legalName}
                        </button>
                        <div className="wb-muted">
                          {country(c.countryCode)} · {c.source || c.buyerType || c.domain}
                          {c.isExercise || c.modelMode === 'fake' || c.modelMode === 'simulated' ? ' · 演示' : ''}
                        </div>
                        <div className="text-[12px] mt-1 line-clamp-2">
                          {c.sourceCount ? '合并 ' + c.sourceCount + ' 条来源 · ' : ''}
                          {c.aiDemandReason ? (
                            <>
                              {c.aiDemandReason}
                              {c.aiEvidenceQuote ? <span className="wb-muted">「{c.aiEvidenceQuote}」</span> : null}
                            </>
                          ) : c.evidence?.[0]?.claim ? (
                            c.evidence[0].sourceUrl ? (
                              <a
                                className="buyer-link"
                                href={c.evidence[0].sourceUrl}
                                target="_blank"
                                rel="noreferrer noopener"
                                title={c.evidence[0].sourceTitle || c.evidence[0].sourceUrl}
                              >
                                {c.evidence[0].claim}
                              </a>
                            ) : (
                              c.evidence[0].claim
                            )
                          ) : null}
                        </div>
                      </td>
                      <td className="max-w-[235px]">
                        <span className="tag tag-blue">
                          {crm
                            ? step + (normalizeCustomerStage(c.importStage) === step && step !== '待首次触达' ? ' · 历史导入' : '')
                            : c.product || '产品待确认'}
                        </span>
                        <div className="wb-muted mt-1">{crm ? c.restriction || c.nextAction : signal.join(' · ') || '采购意向待核实'}</div>
                      </td>
                      <td className="max-w-[240px]">
                        {c.contacts.length > 0 && (
                          <div
                            className="text-[12px] font-medium text-slate-800 mb-1 wb-contact-name"
                            title={c.contacts[0]!.fullName + (c.contacts[0]!.jobTitle ? ' · ' + c.contacts[0]!.jobTitle : '')}
                          >
                            {c.contacts[0]!.fullName}
                            {c.contacts[0]!.jobTitle ? <span className="block wb-muted font-normal">{c.contacts[0]!.jobTitle}</span> : null}
                            {c.contacts.length > 1 ? <span className="tag tag-blue ml-1">+{c.contacts.length - 1}位决策人</span> : null}
                          </div>
                        )}
                        <div className="flex gap-1 flex-wrap">
                          {[
                            ...list
                              .reduce((acc, cur) => acc.set(cur.type, [...(acc.get(cur.type) || []), cur]), new Map<string, typeof list>())
                              .values(),
                          ]
                            .map((group) => {
                              // 核验口径不变量：核验是按地址逐条的，组内任一确认不等于全组确认——
                              // 12-29 实证 LTK 组内 4 邮箱仅 1 条已核验，整组冒称「已核验」误导用户
                              // 对未核实地址发信。confirmed 仅在全组确认时成立；混合组在 tooltip 逐条分列。
                              const confirmedAddresses = group.filter((g) => g.confirmed).map((g) => g.address);
                              const pendingAddresses = group.filter((g) => !g.confirmed).map((g) => g.address);
                              return {
                                ...group[0]!,
                                confirmed: confirmedAddresses.length > 0 && pendingAddresses.length === 0,
                                partial: confirmedAddresses.length > 0 && pendingAddresses.length > 0,
                                confirmedAddresses,
                                pendingAddresses,
                                addresses: group.map((g) => g.address),
                              };
                            })
                            .map((v) => (
                              <button
                                key={v.type}
                                title={
                                  (v.confirmed
                                    ? v.addresses.join('、') + '（渠道归属已核验）'
                                    : v.partial
                                      ? '已核验：' + v.confirmedAddresses.join('、') + '；待核实：' + v.pendingAddresses.join('、')
                                      : v.addresses.join('、') + '（渠道归属待核实）') + '·点击直达触达台'
                                }
                                onClick={() => open(c, studioTabFor[v.type] || '客户全景画像')}
                                className={
                                  'ch-pill ' +
                                  (v.confirmed || v.partial
                                    ? v.type === 'WHATSAPP'
                                      ? 'ch-wa'
                                      : v.type === 'LINKEDIN'
                                        ? 'ch-li'
                                        : v.type === 'EMAIL'
                                          ? 'ch-email'
                                          : 'ch-tel'
                                    : 'ch-pending')
                                }
                              >
                                {v.type === 'EMAIL' ? <Mail size={12} /> : <MessageCircle size={12} />}
                                {channelNames[v.type] || v.type}
                                {v.confirmed ? <Check size={11} strokeWidth={3} /> : null}
                                {v.partial ? (
                                  <span className="ch-partial-badge">
                                    {v.confirmedAddresses.length}/{v.addresses.length}
                                  </span>
                                ) : null}
                              </button>
                            ))}
                          {!list.length &&
                            (crm ? (
                              '待补充'
                            ) : c.enrichedAt ? (
                              <span
                                className="text-[12px] text-slate-400"
                                title={'已于 ' + c.enrichedAt.slice(0, 10) + ' 完成官网联系方式补全'}
                              >
                                已深查·官网未公开
                              </span>
                            ) : c.frontierKey ? (
                              <button
                                className="ch-pill ch-pending ch-enrich-btn"
                                disabled={enrichingId === c.id}
                                title="一键访问该企业官网，自动提取公开邮箱/电话/联系页"
                                onClick={() => void enrichOne(c)}
                              >
                                {enrichingId === c.id ? '补全中…' : '补全联系方式'}
                              </button>
                            ) : (
                              '待补充'
                            ))}
                        </div>
                      </td>
                      <td className="num font-semibold">
                        {crm ? (quote ? quote.currency + ' ' + quote.total : '—') : c.score == null ? '—' : c.score + '%'}
                      </td>
                      <td>
                        <div className="flex gap-2 flex-wrap">
                          <button className="btn-outline" onClick={() => open(c)}>
                            全景画像
                          </button>
                          {crm ? (
                            <button className="btn-primary" onClick={() => go('/inbox?customerId=' + c.id)}>
                              沟通
                            </button>
                          ) : canSelect(c) ? (
                            <button className="btn-primary" disabled={busy} onClick={() => confirmImport([c])}>
                              存入客户池
                            </button>
                          ) : c.customerId || c.status === 'COLLECTED' ? (
                            <span className="tag tag-green">已在客户池</span>
                          ) : c.identityPending ? (
                            <span className="tag">主体待核实</span>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {!rows.length && (
                  <tr>
                    <td colSpan={6}>
                      <div className="text-center py-8 space-y-3">
                        <p>
                          {all.length
                            ? '没有符合筛选条件的客户'
                            : crm
                              ? '从精准获客加入客户，或导入已有名单。'
                              : '确认企业产品和目标市场后，开始匹配采购方。'}
                        </p>
                        <button className="btn-outline" onClick={() => go(crm ? '/discovery' : '/market')}>
                          {crm ? '精准获客' : '查看市场与采购机会'}
                        </button>
                      </div>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          {pages > 1 && (
            <nav aria-label={crm ? '客户分页' : '线索分页'} className="wb-ui flex items-center justify-center gap-3 py-3">
              <button
                className="btn-outline"
                disabled={current <= 1}
                onClick={() => {
                  setPage(current - 1);
                }}
              >
                上一页
              </button>
              <span>
                {current} / {pages} · 共 {rows.length} 条
              </span>
              <button
                className="btn-outline"
                disabled={current >= pages}
                onClick={() => {
                  setPage(current + 1);
                }}
              >
                下一页
              </button>
            </nav>
          )}
        </>
      )}
      {importing && <CustomerImport close={() => showImport(false)} />}
      <Modal
        title={'批量个性化触达 · ' + picked.length + ' 家'}
        open={batch}
        okText="生成待复核草稿"
        cancelText="取消"
        confirmLoading={generating}
        onOk={draft}
        onCancel={() => setBatch(false)}
      >
        <p>{picked.map((c) => c.legalName).join('、')}</p>
        <p>仅为核验通过且无历史往来的客户拟稿，不会发送。</p>
        {picked
          .filter((c) => data.conversations.some((r) => r.customerId === c.id && r.lastMessageAt))
          .map((c) => (
            <button key={c.id} className="btn-outline" onClick={() => go('/inbox?customerId=' + c.id)}>
              {c.legalName} · 继续原会话
            </button>
          ))}
        <FocusPicker value={focus} onChange={setFocus} disabled={generating} />
        <select aria-label="拟稿渠道" value={channel} onChange={(e) => setChannel(e.target.value)}>
          {['AUTO', 'EMAIL', 'WHATSAPP', 'LINKEDIN', 'FACEBOOK'].map((v) => (
            <option key={v} value={v}>
              {v === 'AUTO' ? '按已确认渠道推荐' : v}
            </option>
          ))}
        </select>
      </Modal>
    </main>
  );
}
