import { profileMetrics, shipmentMarkets } from './insights';
import { DigitalAssets } from './DigitalAssets';
import { Materials } from './Materials';
import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { CloudUpload, Building2, ArrowRight, Settings2 } from 'lucide-react';
import type { EnterpriseBrief, ProductAiSpec, GlobalMarketPortfolio, TradeCapabilityAssessment, SmtpSenderPoolView } from '@firefly/shared';
import { useWorkspace } from '../WorkspaceScope';
import { apiRequest } from '../api/client';
import { getMailCenterStatus, type MailCenterStatus } from '../api/mail-center';
import { QuotationPage } from '../pages/QuotationPage';
import { AutopilotBar } from '../conversation/AutopilotBar';
import { useBench } from './state';
import { Buyers } from './Buyers';
import { WhatsAppAccounts } from './WhatsAppAccounts';
import { WebLink } from './Studio';

const colors = ['#165dff', '#14b8a6', '#f59e0b', '#8b5cf6', '#64748b', '#ec4899'];
function Profile() {
  const { id, data: bundle, go, write } = useBench();
  const [upload, showUpload] = useState(false);
  const data = bundle!;
  const [stages, setStages] = useState<EnterpriseBrief['products']>([]);
  const [specs, setSpecs] = useState<ProductAiSpec[]>([]);
  const [markets, setMarkets] = useState<GlobalMarketPortfolio>();
  const [assessment, setAssessment] = useState<TradeCapabilityAssessment | null>(null);
  const [error, setError] = useState('');
  const [region, pick] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const opts = { signal: controller.signal };
    const url = '/companies/' + id;
    const failed = (e: Error) => {
      if (!opts.signal.aborted) setError(e.message);
    };
    void apiRequest<EnterpriseBrief>('/workspace/brief?companyId=' + encodeURIComponent(id), opts)
      .then((r) => setStages(r.products))
      .catch(() => setStages([]));
    void apiRequest<{ specs: ProductAiSpec[] }>(url + '/product-specs', opts)
      .then((res) => setSpecs(res.specs))
      .catch(failed);
    void apiRequest<{ portfolio: GlobalMarketPortfolio }>(url + '/market-portfolio', opts)
      .then((res) => setMarkets(res.portfolio))
      .catch(failed);
    void apiRequest<{ latest: TradeCapabilityAssessment | null }>(url + '/trade-assessment', opts)
      .then((res) => setAssessment(res.latest))
      .catch(failed);
    return () => controller.abort();
  }, [id]);
  const [product, setProduct] = useState('');
  const [showShipments, setShipments] = useState(false);
  const spec = specs.find((s) => s.productName === product) ?? specs[0];
  const stageRow = stages.find((s) => s.name === spec?.productName) ?? (!spec ? stages[0] : undefined);
  const readiness = stageRow?.readiness;
  const metrics = profileMetrics(data, spec?.offeringMode, spec?.productName);
  const targets = markets?.entries.filter((m) => m.status === 'ACTIVE') || [];
  const active = showShipments ? shipmentMarkets(data) : targets;
  const groups = [...new Set(active.map((m) => m.continent))].map((name) => ({
    name,
    countries: active.filter((m) => m.continent === name),
  }));
  let n = 0;
  const gradient = groups
    .map((g, i) => {
      const start = n;
      n += g.countries.length;
      return colors[i % colors.length] + ' ' + (start * 100) / active.length + '% ' + (n * 100) / active.length + '%';
    })
    .join(',');
  const chosen = groups.find((g) => g.name === region) || groups[0];
  const service = !spec || ['SOFTWARE_SERVICE', 'ENGINEERING_PROJECT'].includes(spec.offeringMode);
  const dimensions: [string, RegExp][] = [
    ['主营产品与服务', /CORE_PRODUCT|主营|核心产品/i],
    ['适用客户与场景', /APPLICATION|适用|应用场景|目标客户/i],
    ['生产与供应能力', /CAPACITY|产能|生产线|厂房|月产|年产|起订|MOQ/i],
    ['交付与服务范围', /DELIVERY|交付|交期|部署|上线|服务范围|实施周期|SLA|订阅/i],
    ['资质与认证', /CERTIF|资质|认证|许可证|ISO\s?\d+/i],
    ['业务限制', /LIMITATION|不支持|不提供|限制条件|不得承诺/i],
  ];
  const capabilities = dimensions.flatMap(([name, pattern]) => {
    const fact = data.facts.find(
      (f) =>
        f.evidenceSourceId &&
        (!spec || !f.product || f.product === spec.productName) &&
        data.sources.some((s) => s.status === 'READY' && s.id === f.evidenceSourceId) &&
        pattern.test(f.category + ' ' + f.claimText),
    );
    if (!fact) return [];
    return [{ name, fact, source: data.sources.find((s) => s.id === fact.evidenceSourceId)! }];
  });
  const icp = [...new Set(spec?.buyerIcp.targetBuyerRoles ?? [])];
  const points = (scores: number[]) =>
    scores.map((v, i) => [100 + Math.sin((i * Math.PI) / 3) * v * 0.82, 100 - Math.cos((i * Math.PI) / 3) * v * 0.82].join(',')).join(' ');
  return (
    <main className="wb-page wb-ui space-y-4">
      <div className="flex items-center justify-end flex-wrap gap-2">
        <button className="btn-primary mb-2" disabled={!write} onClick={() => showUpload(true)}>
          <CloudUpload size={15} />
          导入企业资料 / 官网
        </button>
      </div>
      {upload && <Materials onClose={() => showUpload(false)} />} {error && <p role="alert">{error}</p>}
      <div className="panel p-5 space-y-4">
        <div className="flex flex-wrap justify-between gap-2 items-start">
          <div className="flex gap-3 min-w-0 items-center">
            <div className="p-3 rounded-lg text-[var(--accent)] bg-[var(--accent-faint)]">
              <Building2 size={24} />
            </div>
            <div>
              <h2 className="font-bold text-[18px]">{data.company.name}</h2>
              <p className="wb-muted">
                {data.company.industry || specs[0]?.industryLabel || '行业待补充'} ·{' '}
                <WebLink url={data.company.website} title={data.company.website} />
              </p>
            </div>
          </div>
          <button className="btn-outline" onClick={() => go('/library?tab=profile')}>
            查看与修订画像
          </button>
        </div>
        <p className="text-slate-600">
          {capabilities.find((c) => c.name === '主营产品与服务')?.fact.claimText ||
            (specs.length
              ? '产品与服务包括' + specs.map((s) => s.productName).join('、')
              : data.facts.length
                ? '查看下方已核准的企业能力与原始资料。'
                : '上传企业介绍、目录或案例，AI 将帮你整理产品、交付能力及市场。未核实的事实需先确认。')}
        </p>
        <div className="flex gap-3 items-center flex-wrap">
          {spec && (
            <label className="font-semibold">
              查看产品或服务{' '}
              <select aria-label="画像产品" className="input-box" value={spec.productName} onChange={(e) => setProduct(e.target.value)}>
                {specs.map((s) => (
                  <option key={s.productName}>{s.productName}</option>
                ))}
              </select>
            </label>
          )}
          <span className="wb-muted">
            已核准 {data.facts.length} 条事实 · 企业开发清单 {markets ? targets.length + ' 个市场' : error ? '暂不可用' : '加载中…'} ·
            已就绪 {data.sources.filter((s) => s.status === 'READY').length} 份资料
          </span>
        </div>
        <div className="grid gap-3 grid-cols-1 sm:grid-cols-2 lg:grid-cols-4">
          {readiness && (
            <div className="col-span-full text-sm flex flex-wrap gap-2 items-center" aria-label="业务准备进度">
              <b>{stageRow?.name}</b>
              {(
                [
                  ['research', '分析市场'],
                  ['matching', '匹配买方'],
                  ['outreach', '准备营销'],
                  ['quotation', '底价与条款'],
                ] as const
              ).map(([k, label]) => (
                <span key={k} className={readiness[k] ? 'text-emerald-700' : 'text-slate-500'}>
                  {readiness[k] ? '✓ ' : '○ '}
                  {label}
                </span>
              ))}
              <button
                className="text-[var(--accent)]"
                onClick={() =>
                  go('/', '请帮我核对「' + stageRow?.name + '」的下一步，' + readiness.next + '。先查看已有资料，缺少的请逐项询问。')
                }
              >
                下一步 · {readiness.next}
              </button>
            </div>
          )}
          {metrics.map(({ label, items }) => (
            <div className="rounded-md border bg-slate-50 px-4 py-3 min-w-0 break-words" key={label}>
              <div className="wb-muted">{label}</div>
              {items.length ? (
                <>
                  <div className="font-semibold mt-1 text-sm line-clamp-3">{items[0]!.claimText}</div>
                  <details>
                    <summary className="text-[var(--accent)] cursor-pointer mt-2">核对依据（{items.length}）</summary>
                    {items.map((f, i) => (
                      <p key={i}>
                        {f.claimText}{' '}
                        <button
                          className="text-[var(--accent)]"
                          onClick={() => go('/library?tab=sources&source=' + encodeURIComponent(f.source.id))}
                        >
                          {f.source.title}
                        </button>
                      </p>
                    ))}
                  </details>
                </>
              ) : (
                <>
                  <p className="text-sm mt-1">缺少已核准依据</p>
                  {write && (
                    <button
                      className="text-[var(--accent)] mt-2"
                      onClick={() =>
                        go(
                          '/',
                          '请帮我核对' +
                            (spec ? '「' + spec.productName + '」的' : '企业的') +
                            '「' +
                            label +
                            '」。先查现有企业资料和已确认官网，列出来源。仍有缺口时一次问一项，允许稍后补充，不要代我确认。',
                          true,
                        )
                      }
                    >
                      让 AI 核对与补充 →
                    </button>
                  )}
                </>
              )}
            </div>
          ))}
        </div>
        {capabilities.length > 0 && (
          <details>
            <summary className="cursor-pointer text-[var(--accent)] font-medium">查看已核准能力与原始资料 ({capabilities.length})</summary>
            <dl className="grid lg:grid-cols-2 gap-3 mt-3">
              {capabilities.map(({ name, fact, source }) => (
                <div key={name} className="border p-3 rounded-md">
                  <dt className="font-semibold">{name}</dt>
                  <dd className="my-1 break-words">{fact.claimText}</dd>
                  <dd>
                    <button
                      className="text-[var(--accent)] text-left break-all"
                      onClick={() => go('/library?tab=sources&source=' + encodeURIComponent(source.id))}
                    >
                      查阅依据 · {source.title}
                    </button>
                  </dd>
                </div>
              ))}
            </dl>
          </details>
        )}
      </div>
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        <section className="panel xl:col-span-8">
          <div className="flex justify-between p-4 border-b items-center">
            <h3 className="font-bold">全球重点出口市场分布</h3>
            <button className="text-[var(--accent)]" onClick={() => go('/market')}>
              选择目标市场 →
            </button>
          </div>
          <div className="px-4 pt-3 flex gap-3 flex-wrap items-center">
            <button
              className={'sub-tab ' + (!showShipments ? 'active' : '')}
              aria-pressed={!showShipments}
              onClick={() => {
                setShipments(false);
                pick('');
              }}
            >
              已选目标市场
            </button>
            <button
              className={'sub-tab ' + (showShipments ? 'active' : '')}
              aria-pressed={showShipments}
              onClick={() => {
                setShipments(true);
                pick('');
              }}
            >
              已出运客户市场
            </button>
            <span className="wb-muted">
              {showShipments
                ? '按已完成出运订单的客户所在国去重，实际目的地和出口额需查单证。'
                : '按已选国家或地区计数，出口实绩请查已出运订单。'}
            </span>
          </div>
          <div className="p-5 grid md:grid-cols-2 gap-5 items-center">
            <div className="flex flex-col items-center gap-4">
              <div
                role="img"
                aria-label={(showShipments ? '出运客户市场 ' : '已选市场 ') + active.length + ' 个，可用下方区域按钮切换'}
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  const dx = e.clientX - rect.left - rect.width / 2,
                    dy = e.clientY - rect.top - rect.height / 2;
                  if (Math.hypot(dx, dy) < 61 || Math.hypot(dx, dy) > 90) return;
                  let offset = ((Math.atan2(dx, -dy) / (2 * Math.PI) + 1) % 1) * active.length;
                  for (const g of groups) {
                    offset -= g.countries.length;
                    if (offset < 0) {
                      pick(g.name);
                      break;
                    }
                  }
                }}
                className="rounded-full w-[180px] h-[180px] grid place-items-center cursor-pointer"
                style={{ background: gradient ? 'conic-gradient(' + gradient + ')' : '#f1f5f9' }}
              >
                <div className="bg-white rounded-full w-[122px] h-[122px] grid place-content-center text-center">
                  <strong className="num text-[25px]">
                    {!showShipments && !markets ? '—' : chosen && region ? chosen.countries.length : active.length}
                  </strong>
                  {region && chosen ? chosen.name : showShipments ? '已出运市场' : '目标市场'}
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                {groups.map((g, i) => (
                  <button
                    key={g.name}
                    onClick={() => pick(g.name)}
                    aria-pressed={chosen === g}
                    style={{ color: colors[i % colors.length], textDecoration: chosen === g ? 'underline' : 'none' }}
                  >
                    {g.name} {g.countries.length}
                  </button>
                ))}
              </div>
            </div>
            <div className="space-y-2">
              <h4>
                {chosen ? chosen.name + ' · ' : ''}
                {showShipments ? '出运订单分布' : '国别需求与准入研判'}
              </h4>
              {chosen?.countries.map((m) => (
                <button
                  className="block w-full p-3 bg-slate-50 rounded text-left"
                  key={m.countryCode}
                  onClick={() =>
                    showShipments
                      ? go('/quotation?view=orders')
                      : go('/', '请核对 ' + m.countryNameZh + ' 的需求、准入要求和最新采购证据，区分已核实结论和待核实信息。', true)
                  }
                >
                  <b>{m.countryNameZh}</b> {m.note || '查看需求及准入依据'}
                </button>
              ))}
              {!chosen && (
                <p className="wb-muted">
                  {showShipments ? '暂无已完成出运且可核对客户国家的订单。' : '确认产品后选择要开发的国家或地区，推荐市场不会自动启用。'}
                </p>
              )}
            </div>
          </div>
        </section>
        <section className="panel xl:col-span-4">
          <div className="flex justify-between p-4 border-b">
            <h3 className="font-bold">{service ? '企业' : '制造业'}出海成熟度评估</h3>
            <button className="text-[var(--accent)]" onClick={() => go('/assessment')}>
              细分诊断
            </button>
          </div>
          <div className="p-4 text-center">
            <svg viewBox="0 0 200 200" width="180" role="img" aria-label="六维出海能力评估" className="mx-auto">
              {[25, 50, 75, 100].map((v) => (
                <polygon key={v} points={points(Array(6).fill(v))} fill="none" stroke="#CBD5E1" />
              ))}
              {assessment && (
                <polygon
                  points={points(assessment.dimensions.map((d) => d.score))}
                  fill="var(--accent-soft)"
                  stroke="var(--accent)"
                  strokeWidth={2}
                />
              )}
            </svg>
            {assessment ? (
              <>
                <b>
                  {assessment.totalScore} 分 · {assessment.gradeLabel}
                </b>
                <div className="grid grid-cols-2 gap-1 wb-muted">
                  {assessment.dimensions.map((d) => (
                    <span key={d.code}>
                      {d.label} {d.score}
                    </span>
                  ))}
                </div>
              </>
            ) : (
              <button className="btn-outline" onClick={() => go('/assessment')}>
                开始评估
              </button>
            )}
          </div>
        </section>
      </div>
      <div className="panel p-5 space-y-3">
        <h3 className="font-bold">目标客户画像 ICP</h3>
        <div className="flex gap-2 flex-wrap">
          {icp.map((role) => (
            <span className="tag tag-blue" key={role}>
              {role}
            </span>
          ))}
          {!icp.length && '请先补充典型案例和产品用途。'}
        </div>
        {specs.map((s) => {
          // 呈现归一化：同句去重（拼接重复事故根治）+ 空壳产品不出现在 ICP 区（无画像即无 ICP，语义正确）
          const seen = new Set<string>();
          const unique = [...s.buyerIcp.applications, ...s.buyerIcp.buyingSignals]
            .map((t) => t.trim().replace(/^[、，,；;。.\s]+|[、，,；;。.\s]+$/g, ''))
            .filter((t) => {
              if (!t) return false;
              const key = t.replace(/[\s、。，,；;]/g, '');
              if (seen.has(key)) return false;
              seen.add(key);
              return true;
            });
          if (!unique.length) return null;
          return (
            <p key={s.productKey}>
              <b>{s.productName}</b> · {unique.join('；')}
            </p>
          );
        })}
        <button className="btn-outline" onClick={() => go('/discovery')}>
          精准获客 <ArrowRight size={14} />
        </button>
      </div>
    </main>
  );
}
function Hosting() {
  const { id, go, dashboard, updateDashboard, write } = useBench();
  const { role } = useWorkspace();
  const admin = ['OWNER', 'ADMIN'].includes(role);
  const [pool, setPool] = useState<SmtpSenderPoolView[]>([]);
  const [mail, setMail] = useState<MailCenterStatus>();
  const [error, setError] = useState('');
  useEffect(() => {
    let stop = false;
    void Promise.all([getMailCenterStatus(id), apiRequest<{ items: SmtpSenderPoolView[] }>('/companies/' + id + '/smtp-mailbox/pool')])
      .then(([m, p]) => {
        if (!stop) {
          setPool(p.items);
          setMail(m);
        }
      })
      .catch((e) => {
        if (!stop) setError(e.message);
      });
    return () => {
      stop = true;
    };
  }, [id]);
  // FE-05：时间戳随状态上屏——主邮箱最近同步/最近异常取自邮件中心真实状态；
  // 池内邮箱暂无逐箱同步时间戳数据层，如实空缺而不编造。
  const fmtAt = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '');
  const accounts = pool.map((a) => ({
    name: a.senderEmail,
    provider: 'SMTP',
    count: a.sentToday,
    cap: a.dailyLimit,
    state: a.circuitOpen ? '已熔断' : a.enabled ? '已启用' : '停用',
    at: '',
    error: a.circuitOpen && a.circuitReason ? a.circuitReason : '',
  }));
  const primary = mail?.mailbox;
  if (primary?.senderEmail && !accounts.some((a) => a.name === primary.senderEmail))
    accounts.unshift({
      name: primary.senderEmail,
      provider: primary.provider,
      count: primary.sentToday,
      cap: primary.effectiveDailyCap,
      state: primary.circuitOpen ? '已熔断' : primary.connected ? '已连接' : '待授权',
      at: fmtAt(primary.lastSyncAt),
      error: primary.circuitOpen && primary.circuitReason ? primary.circuitReason : (primary.lastError ?? ''),
    });
  return (
    <main className="wb-page space-y-4">
      <div className="grid lg:grid-cols-12 gap-4">
        <section className="wb-ui lg:col-span-7 panel overflow-auto">
          <div className="px-5 py-3.5 border-b flex items-center justify-between">
            <h2 className="text-[14.5px] font-bold">已接入域名邮箱 ({accounts.length})</h2>
            <button className="btn-outline" onClick={() => go('/settings?tab=mail')}>
              + 接入域名邮箱
            </button>
          </div>
          {error && <p role="alert">{error}</p>}
          <table className="ent-table">
            <thead>
              <tr>
                <th>域名邮箱</th>
                <th>通道</th>
                <th>今日/上限</th>
                <th>运行状态</th>
                <th>最近动态</th>
              </tr>
            </thead>
            <tbody>
              {accounts.map((a) => (
                <tr key={a.name}>
                  <td>{a.name}</td>
                  <td>{a.provider}</td>
                  <td>
                    {a.count} / {a.cap}
                  </td>
                  <td>{a.state}</td>
                  <td className="text-[12px]">
                    {a.at ? <div>{a.at} 同步</div> : null}
                    {a.error ? (
                      <div className="text-red-600 max-w-[240px] truncate" title={a.error}>
                        {a.error}
                      </div>
                    ) : null}
                    {!a.at && !a.error ? '—' : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!accounts.length && <p className="p-4 text-slate-500">接入企业邮箱后可收取询盘、复核并发送邮件。</p>}
        </section>
        <WhatsAppAccounts />
      </div>
      <div className="panel p-4">
        <div className="wb-ui flex justify-between items-center mb-3">
          <h2 className="font-bold">AI 托管模式与风控底线</h2>
          <button className="btn-outline" onClick={() => go('/settings?tab=autopilot')}>
            <Settings2 size={14} />
            详细策略
          </button>
        </div>
        <AutopilotBar data={dashboard ?? null} companyId={id} canWrite={write} isAdmin={admin} onDataChange={updateDashboard} />
      </div>
      <div className="wb-ui panel p-5 space-y-3">
        <h2 className="font-bold">企业 AI 长期记忆与风控底线</h2>
        <div className="flex gap-3 flex-wrap">
          {[
            ['企业经营记忆', 'memory'],
            ['企业事实核准', 'profile'],
            ['推送与数据源', 'notify'],
            ['团队与套餐', 'team'],
          ].map(([name, key]) => (
            <button className="btn-outline" key={key} onClick={() => go('/settings?tab=' + key)}>
              {name}
            </button>
          ))}
          <button className="btn-outline" onClick={() => go('/integrations')}>
            集成管理
          </button>
        </div>
      </div>
    </main>
  );
}
export default function Desk() {
  const { pathname, search } = useLocation();
  const { data, go, error, refresh, id } = useBench();
  if (!id || !data)
    return (
      <div className="wb-ui wb-page">
        <div className="panel p-5 space-y-4">
          <p>{!id ? '先上传企业介绍、官网或产品目录，AI 将引导你完成画像。' : error || '正在读取企业数据…'}</p>
          {!id ? (
            <button className="btn-primary" onClick={() => go('/')}>
              回到对话上传资料
            </button>
          ) : (
            error && (
              <button className="btn-outline" onClick={refresh}>
                重试
              </button>
            )
          )}
        </div>
      </div>
    );
  if (pathname === '/discovery' || pathname === '/crm') return <Buyers key={pathname} crm={pathname === '/crm'} />;
  if (pathname === '/knowledge')
    return new URLSearchParams(search).get('tab') === 'assets' ? <DigitalAssets key={id} /> : <Profile key={id} />;
  if (pathname === '/hosting') return <Hosting />;
  return (
    <div className="wb-trade">
      <QuotationPage />
    </div>
  );
}
