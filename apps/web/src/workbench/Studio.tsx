import { CommercialEvidence } from '../components/CommercialEvidence';
import { DecisionChainEvidence } from '../components/DecisionChainEvidence';
import { FocusPicker } from '../pages/inbox/FocusPicker';
import { type OutreachFocus, describeProcurement } from '@firefly/shared';
import { CloudReply } from './WhatsAppAccounts';
import { useEffect, useState } from 'react';
import { App, Drawer } from 'antd';
import { Mail, MessageCircle, Building2, ExternalLink } from 'lucide-react';
import { type Buyer, country, useBench, verified, type Snapshot } from './state';
import { getMailCenterStatus, type MailCenterStatus } from '../api/mail-center';
import { MailComposer } from '../pages/inbox/MailComposer';
import { BuyerAiBriefPanel } from '../components/BuyerAiBriefPanel';
import { InboxReplyDrafts, type ComposerDraftPayload } from '../pages/inbox/InboxEmail';
import { postUiAction, registerChannel, updateCustomer } from '../api/inbox';
import { apiRequest } from '../api/client';

// 掩码/格式文档邮箱判别——与域层 isMaskedOrFormatDocEmail 同一纪律的展示侧镜像
//（web 包不依赖 domain，逻辑须与 packages/domain/src/intelligence/contact-extraction.ts 逐字同义）：
// xxxxxxxx@ 系官网防抓遮蔽串、first.last@ 系数据中介格式文档——永非真实商务邮箱，
// 无论数据层污染如何，永不呈报为可触达渠道（与 .invalid 保留域守卫同一哲学）。
const MASKED_LOCAL_RE = /^x{3,}$/i;
const FORMAT_DOC_LOCAL_RE =
  /^(?:first[._-]last|last[._-]first|firstlast|first[._-]l(?:ast)?|l[._-]first|firstname[._-]?(?:last|lastname)|your[._-]?(?:name|email))$/i;
export function isNoiseEmailPlaceholder(address: string): boolean {
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) return false;
  const local = address.split('@')[0] ?? '';
  return MASKED_LOCAL_RE.test(local) || FORMAT_DOC_LOCAL_RE.test(local);
}

export function addresses(c: Buyer, data: Snapshot) {
  const byKey = new Map<string, { type: string; address: string; confirmed: boolean }>();
  const add = (type: string, address?: string, confirmed = false) => {
    if (!address) return;
    if (type === 'EMAIL' && isNoiseEmailPlaceholder(address)) return;
    // 不变量：RFC2606 保留域（.invalid/.example/.test/.localhost）是占位地址，
    // 不可能存在核验证据——无论数据层状态如何，永不呈报「已核验」（与 inbox/OpsPanel 同一纪律）。
    const reservedTld = /\.(invalid|example|test|localhost)(\/|$|:)/i.test(address);
    const norm = type === 'WHATSAPP' ? address.replace(/[^0-9]/g, '') || address : address.toLowerCase().replace(/\/$/, '');
    byKey.set(type + ':' + norm, { type, address, confirmed: confirmed && !reservedTld });
  };
  for (const p of c.contacts) {
    add('EMAIL', p.email);
    add('WHATSAPP', p.whatsapp);
    add('LINKEDIN', p.linkedinUrl);
    add('FACEBOOK', p.facebookUrl);
  }
  for (const phone of c.discoveredPhones ?? []) add('PHONE', phone);
  for (const p of data.channels) if (p.customerId === (c.customerId || c.id)) add(p.type, p.address, verified(p.verificationStatus));
  // 格式文档簇后置过滤（域层 filterFormatDocClusterEmails 的展示侧镜像）：
  // first.last 族字面 token 在集内出现即格式枚举实锤——f.last/last/first 裸 token
  // 单独看与真人不可区分（姓氏 Last 真实存在），共现才构成签名，一并剔除。
  const emails = [...byKey.values()].filter((v) => v.type === 'EMAIL');
  const emailPool = [...emails.map((v) => v.address), ...(c.contacts.map((p) => p.email).filter(Boolean) as string[])];
  const clusterEvidence = emailPool.some((em) => /^(?:first[._-]last|last[._-]first|firstlast)@/i.test(em));
  if (!clusterEvidence) return [...byKey.values()];
  return [...byKey.values()].filter((v) => {
    if (v.type !== 'EMAIL') return true;
    const local = v.address.split('@')[0] ?? '';
    return !/^(?:f[._-]?last|l[._-]?first|first|last)$/i.test(local);
  });
}
export function useCollect() {
  const { id, refresh } = useBench();
  const [busy, setBusy] = useState(false);
  const { message } = App.useApp();
  return {
    busy,
    collect: async (rows: Buyer[]) => {
      if (busy || !rows.length) return;
      setBusy(true);
      // 入池即深抓（F1 设计）：每家企业官网深抓约需半分钟——批量操作以常驻进度播报
      // 如实呈报时长，杜绝「五分钟空转圈、不知是否卡死」的零反馈黑洞（12-29 实测实证）。
      const hideProgress = message.loading(
        rows.length > 1
          ? `正在逐家深入核查官网并入池（共 ${rows.length} 家，每家约需半分钟）…`
          : '正在深入核查该企业官网并入池，约需半分钟…',
        0,
      );
      try {
        const groups = new Map<string, Buyer[]>();
        for (const b of rows) {
          const key = b.frontierKey || b.jobId;
          if (!key || b.customerId) continue;
          groups.set(key, [...(groups.get(key) || []), b]);
        }
        for (const group of groups.values()) {
          const b = group[0]!;
          if (b.frontierKey) {
            const result = await apiRequest<{ failed: number; message: string }>(
              '/companies/' + id + '/discovery/frontier/prospects/batch',
              { method: 'POST', body: { action: 'promote', frontierKey: b.frontierKey, prospectIds: group.map((v) => v.id) } },
            );
            if (result.failed) throw new Error(result.message || '部分客户入池失败，请检查结果');
          } else await postUiAction('import-leads', { companyId: id, jobId: b.jobId, leadIds: group.map((v) => v.id) });
        }
        message.success('已完成入池处理，请到客户池查看核验状态');
      } catch (e) {
        message.error((e as Error).message);
      } finally {
        hideProgress?.();
        setBusy(false);
        refresh();
      }
    },
  };
}
export function WebLink({ url, title }: { url?: string; title?: string }) {
  return url && /^https?:\/\//i.test(url) ? (
    <a className="inline-flex gap-1 items-center text-[var(--accent)]" href={url} rel="noopener noreferrer" target="_blank">
      {title || '查看来源'}
      <ExternalLink size={12} />
    </a>
  ) : null;
}

export function Studio({ buyer, close, initialTab }: { buyer: Buyer; close: () => void; initialTab?: string }) {
  const { id, data, write, go, refresh, prospects } = useBench();
  const { collect, busy } = useCollect();
  const { message, modal } = App.useApp();
  const [focus, setFocus] = useState<OutreachFocus[]>([]);
  const [pickedChannel, setPickedChannel] = useState('');
  const [drafting, generating] = useState(false);
  const [revision, bump] = useState(0);
  const [tab, setTab] = useState(initialTab || '客户全景画像');
  /** 草稿「载入编辑器」的种子——沟通记录页签载入时同时跳到邮件页签，跨页签接力不断链。 */
  const [mailSeed, setMailSeed] = useState<{ nonce: number; draft: ComposerDraftPayload } | null>(null);
  const [mail, setMail] = useState<MailCenterStatus>();
  const [error, setError] = useState('');
  const source =
    prospects.find(
      (v) => v.customerId === buyer.id || (v.id === buyer.id && v.frontierKey === buyer.frontierKey && v.jobId === buyer.jobId),
    ) ?? buyer;
  const customer = data?.customers.find((c) => c.id === (source.customerId || buyer.customerId || buyer.id));
  useEffect(() => {
    if (tab !== '邮件' || !customer) return;
    let ignore = false;
    void getMailCenterStatus(id)
      .then((v) => {
        if (!ignore) setMail(v);
      })
      .catch((e) => {
        if (!ignore) setError(e.message);
      });
    return () => {
      ignore = true;
    };
  }, [id, tab, customer]);
  if (!data) return null;
  const c = customer ?? buyer;
  const importAction = (label: string) =>
    source.identityPending ? (
      <p className="wb-muted">企业主体待核实。请先核对企业全称、所在国家和官网来源，再尝试入池。</p>
    ) : (
      <button className="btn-primary" disabled={!write || busy} onClick={() => collect([buyer])}>
        {label}
      </button>
    );
  const list = addresses(c, data);
  const history = data.conversations.find((h) => h.customerId === c.id);
  const next = '/inbox?customerId=' + c.id;
  const channel = tab.toUpperCase();
  const channelList = list.filter((v) => v.type === channel);
  const choices = data.channels.filter((v) => v.customerId === c.id && v.type === channel && verified(v.verificationStatus));
  const chosen = choices.length === 1 ? choices[0]?.id : choices.find((v) => v.id === pickedChannel)?.id;
  const evidence = c.procurement?.length ? c.procurement : source.procurement;
  const today = new Date().toISOString().slice(0, 10);
  const eligible = write && !c.restriction && c.status !== 'DISQUALIFIED';
  const confirmIdentity = (v?: { type: string; address: string }) => {
    modal.confirm({
      title: v ? '确认联系方式归属？' : '确认客户可以联系？',
      content:
        c.legalName +
        (v
          ? ' · ' + v.type + ' · ' + v.address + '。请确认你已核实该地址归属。'
          : '。请确认已核对企业身份及联系渠道。确认后托管策略可能安排后续联系。'),
      okText: v ? '已核实归属' : '确认可以联系',
      cancelText: '取消',
      onOk: async () => {
        try {
          if (v) await registerChannel({ customerId: c.id, type: v.type, value: v.address });
          else
            await updateCustomer(c.id, {
              status: 'READY_FOR_OUTREACH',
              nextAction: history?.lastMessageAt ? '核对客户来信并回复' : '准备首次联系草稿',
            });
          refresh();
          message.success(v ? '已登记为人工确认渠道' : '已确认可以联系');
        } catch (e) {
          message.error((e as Error).message);
          throw e;
        }
      },
    });
  };
  async function prepareSocial() {
    if (drafting || !chosen) return;
    generating(true);
    try {
      const res = await apiRequest<{ summary: { generated: number }; skipped: { reason: string }[] }>(
        '/companies/' + id + '/outreach-batches',
        { method: 'POST', body: { customerIds: [c.id], channelStrategy: channel, focus, channels: { [c.id]: chosen } } },
      );
      if (res.summary.generated) {
        bump((n) => n + 1);
        message.success('草稿已生成，复核后可复制。未外发。');
      } else message.info(res.skipped[0]?.reason || '没有可用渠道，请先核对客户资料');
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      generating(false);
    }
  }
  return (
    <Drawer
      open
      placement="right"
      onClose={close}
      size="min(960px,100vw)"
      styles={{ body: { padding: 0 }, header: { padding: '14px 20px' } }}
      title={
        <span>
          {c.legalName} · {country(c.countryCode)}
        </span>
      }
    >
      <div className="workbench" style={{ height: '100%', display: 'block', overflow: 'auto' }}>
        <div className="wb-ui bg-white flex overflow-x-auto border-b px-4">
          {['客户全景画像', '邮件', 'WhatsApp', 'LinkedIn', 'Facebook', '沟通记录'].map((t) => (
            <button key={t} onClick={() => setTab(t)} className={'sub-tab ' + (tab === t ? 'active' : '')}>
              {t}
            </button>
          ))}
        </div>
        <div className="p-5 space-y-4">
          {/* 邮件页签内 MailComposer 自带拦截横幅（贴着输入区，语义更近）——
              抽屉级横幅在该页签重复呈报同一条原因，故仅非邮件页签呈报（12-24 实测双横幅并存）。 */}
          {c.restriction && tab !== '邮件' && (
            <div role="alert" className="tag tag-red">
              暂停触达 · {c.restriction}
            </div>
          )}
          {tab === '客户全景画像' ? (
            <>
              <div className="wb-ui grid grid-cols-2 sm:grid-cols-4 gap-3">
                {[
                  ['AI 画像匹配度', source.score == null ? '待评估' : source.score + '%'],
                  ['预估年度采购潜力', '待核实'],
                  ['企业类型', c.buyerType || '待核实'],
                  // 口径如实化：计数刻意排除官网（官网是信息源不是触达直联），标签必须传达该边界——
                  // 否则与下方官网「归属已确认」章视觉矛盾，用户误读为计数错误。
                  ['已核实直联渠道', list.filter((v) => v.confirmed && v.type !== 'WEBSITE').length + ' 个'],
                ].map(([title, v]) => (
                  <div key={title} className="panel p-3.5">
                    <div className="wb-muted">{title}</div>
                    <div className="font-bold text-[15px] mt-1">{v}</div>
                  </div>
                ))}
              </div>
              <section className="wb-ui panel">
                <h3 className="px-5 py-3 border-b font-bold flex gap-2 items-center">
                  <Building2 size={16} />
                  客户四维深度画像
                </h3>
                <div className="grid sm:grid-cols-2">
                  {[
                    ['1. 主营业务与对口产品', source.product || c.buyerType],
                    ['2. 核心采购痛点与缺口', data.opportunities.find((o) => o.customerId === c.id)?.title],
                    ['3. 近期采购信号与海关表现', source.evidence?.[0]?.claim],
                    ['4. 沟通习惯与推进建议', c.nextAction || history?.preview],
                  ].map(([title, v]) => (
                    <div className="p-4 border-b border-slate-100" key={title}>
                      <div className="wb-muted mb-1">{title}</div>
                      {v || '暂无证据，待补充'}
                    </div>
                  ))}
                </div>
                {source.lei && /^[A-Z0-9]{18}\d{2}$/.test(source.lei) && (
                  <p>
                    <WebLink url={'https://search.gleif.org/#/record/' + source.lei} title={'核对 LEI ' + source.lei} />
                    {source.websiteVerifiedAt && ' · 官网访问检查 ' + source.websiteVerifiedAt.slice(0, 10)}
                  </p>
                )}
                {source.evidence?.map((e, i) => (
                  <div key={i} className="p-3">
                    <WebLink url={e.sourceUrl} title={e.sourceTitle} /> {e.publishedAt ? e.publishedAt.slice(0, 10) : ''} {e.claim}
                    {e.sourceExcerpt && e.sourceExcerpt !== e.claim && <small className="block">原文摘录 · {e.sourceExcerpt}</small>}
                    {e.sourceExcerpt && (
                      <details>
                        <summary>核对原文</summary>
                        <blockquote>{e.sourceExcerpt}</blockquote>
                      </details>
                    )}
                  </div>
                ))}
              </section>
              <section className="wb-ui panel p-4 space-y-3">
                {customer && (
                  <div className="space-y-2">
                    <strong>采购需求与负责人核验</strong>
                    {c.salesProducts?.map((row) => (
                      <div key={row.product} className="text-sm break-words">
                        <b>{row.product}</b> · {row.next}
                        {row.previous && row.previous !== row.next && <p>{row.previous}</p>}
                        {row.reviewAt && <p>建议 {row.reviewAt.slice(0, 10)} 内部复查采购窗口</p>}
                      </div>
                    ))}
                    {c.checks?.length ? (
                      c.checks.map((row, i) => (
                        <div className="p-3 border rounded-md break-words" key={row.reportId + i}>
                          <div>
                            <b>{row.product}</b> · {row.stage} · {row.checkedAt?.slice(0, 10)}
                          </div>
                          <div>
                            需求 · {row.demand} · {row.basis} <WebLink url={row.source} title="查看采购原文" />
                          </div>
                          <CommercialEvidence entry={row.commercialEntry} />
                          <DecisionChainEvidence chain={row.decisionChain} />
                          {row.switchboards?.map((entry, index) => (
                            <p key={entry.address + index}>
                              企业公共邮箱 · {entry.address} <WebLink url={entry.source} title="核对官网" /> <br />
                              {entry.usage}
                            </p>
                          ))}
                          {row.access?.map((link) => (
                            <p key={link.url}>
                              <WebLink url={link.url} title={link.label} /> · {link.checkedAt.slice(0, 10)} 核对 · 适用主体和采购范围待确认
                            </p>
                          ))}
                          {row.people.length ? (
                            row.people.map((person, j) => (
                              <div key={j}>
                                {person.name} · {person.area} · {person.role} · {person.employment ?? '任职待核实'}
                                {person.checkedAt ? '（核对于 ' + person.checkedAt.slice(0, 10) + '）' : ''} · {person.mail} ·
                                签批权需按项目核实 <WebLink url={person.source} title="查看任职依据" />
                              </div>
                            ))
                          ) : (
                            <p>在职负责人、具名邮箱均待核验</p>
                          )}
                          {row.stakeholders?.map((member, j) => (
                            <p key={j}>
                              协作线索 · {member.name} · {member.area} · {member.role} · 权限待核{' '}
                              <WebLink url={member.source} title="来源" />
                            </p>
                          ))}
                          {row.missing?.length ? <p>还需核实 · {row.missing.join('、')}</p> : null}
                          {row.strategy && <p>{row.strategy}</p>}
                          <p className="wb-muted">{row.reason}</p>
                          <button className="btn-outline" onClick={() => go('/market?report=' + encodeURIComponent(row.reportId))}>
                            查看市场及监测记录
                          </button>
                        </div>
                      ))
                    ) : (
                      <p className="wb-muted">
                        暂无关联的采购监测记录。需求、负责人任职和个人邮箱可达性待核验。确认地址归属仅用于选择联系方式。
                      </p>
                    )}
                  </div>
                )}
                {evidence?.length ? (
                  <details className="border-b pb-3">
                    <summary className="cursor-pointer font-bold text-[var(--accent)]">采购依据与联系人身份 ({evidence.length})</summary>
                    <p className="wb-muted">先核对公告状态与联络用途。项目邮箱仅供本项目咨询，不能作为营销授权。</p>
                    {evidence.map((f, i) => (
                      <div className="border-t py-2 break-words" key={i}>
                        <div>{describeProcurement(f, today)}</div>
                        {f.purpose === 'PROJECT_ONLY' && (
                          <strong>
                            {f.deadline
                              ? (f.deadline < today ? '已截止，勿用于联系' : '请核对当前公告及当地截止时间') + ' · ' + f.deadline
                              : '截止时间待核实'}
                          </strong>
                        )}
                        <div className="wb-muted">
                          {f.checkedAt.slice(0, 10)} 核对 · <WebLink url={f.sourceUrl} title="查看原始来源" />
                        </div>
                        <blockquote className="text-slate-600">{f.sourceExcerpt}</blockquote>
                      </div>
                    ))}
                  </details>
                ) : null}
                <h3 className="font-bold">联系人与全渠道触达</h3>
                {c.contacts.map((p, i) => (
                  <div key={i}>
                    {p.fullName} {p.jobTitle} · {p.email} <WebLink url={p.sourceUrl} />
                  </div>
                ))}
                <div className="flex gap-2 flex-wrap">
                  {list.map((v) => (
                    <span key={v.type + v.address} className={'tag ' + (v.confirmed ? 'tag-green' : 'tag-gray')}>
                      {v.address} · {v.confirmed ? '归属已确认' : '归属待核实'}
                      {customer && eligible && !v.confirmed && v.type !== 'WEBSITE' && (
                        <button
                          aria-label={'核实归属 ' + v.address}
                          className="text-[var(--accent)] underline ml-2"
                          onClick={() => confirmIdentity(v)}
                        >
                          核实归属
                        </button>
                      )}
                    </span>
                  ))}
                </div>
                {customer && eligible && c.status === 'VERIFYING' && (
                  <div className="flex flex-wrap items-center gap-2">
                    {list.some((a) => a.confirmed && a.type !== 'WEBSITE') ? (
                      <button className="btn-outline" onClick={() => confirmIdentity()}>
                        核对客户并确认可以联系
                      </button>
                    ) : (
                      <span>请核实地址归属，或在沟通中心登记联系方式。</span>
                    )}
                  </div>
                )}
                {customer ? (
                  <div className="flex gap-2 flex-wrap">
                    <button className="btn-primary" onClick={() => setTab('邮件')}>
                      <Mail size={15} />
                      写邮件
                    </button>
                    <button className="btn-wa" onClick={() => setTab('WhatsApp')}>
                      <MessageCircle size={15} />
                      WhatsApp
                    </button>
                    <button className="btn-li" onClick={() => setTab('LinkedIn')}>
                      LinkedIn
                    </button>
                    <button className="btn-outline" onClick={() => go(next)}>
                      沟通中心
                    </button>
                    <button className="btn-outline" onClick={() => go('/quotation?customerId=' + c.id)}>
                      创建报价
                    </button>
                  </div>
                ) : (
                  importAction('存入客户池 CRM')
                )}
              </section>
              {c.importStage && (
                <section className="wb-ui panel p-4">
                  <strong>历史导入 · {c.importStage}</strong>
                  <p>{c.importNote}</p>
                  <p className="wb-muted">以上为录入时的分类和备注，订单金额请在履约记录中核对。</p>
                </section>
              )}
              {customer && <BuyerAiBriefPanel companyId={id} customerId={c.id} canWrite={write} onIntelRefreshed={refresh} compact />}
            </>
          ) : !customer ? (
            importAction('先存入客户池并核验渠道')
          ) : tab === '邮件' ? (
            // 未入池候选无写信台（12-29 实证死链）：prospect 的 id 不是 customerId——
            // 「立即登记」曾跳向不存在的客户页；且绕过入池核验纪律写信违背防发错人铁律。
            // 如实呈报纪律路径并给入池扶手，而非一座死写信区。
            <>
              {!customer ? (
                <div className="wb-studio-gate">
                  <h3 className="font-bold">先入池核验，再写信触达</h3>
                  <p className="wb-muted">
                    该企业尚未存入客户池。萤火的外联纪律是：先入池 → 核验企业真实性与邮箱归属 → 再写信——
                    核验未完成的触达既可能发错人，也会灼伤企业邮箱信誉。
                  </p>
                  {importAction('存入客户池并补全核验')}
                </div>
              ) : mail ? (
                <MailComposer
                  companyId={id}
                  customer={{
                    ...c,
                    domain: c.domain || '',
                    ownerUserId: '',
                    nextAction: c.nextAction ?? '',
                    nextActionAt: c.nextActionAt ?? '',
                    tags: c.tags ?? [],
                    contacts: c.contacts.map((p) => ({ fullName: p.fullName, jobTitle: p.jobTitle || '', id: '', email: p.email || '' })),
                    memory: [],
                    restriction: undefined,
                  }}
                  hasHistory={!!history?.lastMessageAt}
                  emailChannels={mail.emailChannels.filter((ch) => ch.customerId === c.id)}
                  mailbox={mail.mailbox}
                  quotes={mail.quotes}
                  attachableSources={mail.attachableSources}
                  scopedSettingsUrl={'/settings?tab=mail&company=' + id}
                  blocked={!eligible}
                  blockedReason={
                    c.status === 'DISQUALIFIED'
                      ? '已排除该客户，仅保留往来记录。'
                      : c.restriction
                        ? '暂停触达 · ' + c.restriction
                        : undefined
                  }
                  isExercise={c.isExercise}
                  variant="drawer"
                  externalSeed={mailSeed}
                  onRegisterEmail={() => go(next)}
                  onSentOrSaved={() => {
                    refresh();
                    bump((n) => n + 1);
                  }}
                />
              ) : (
                <p>{error || '正在读取邮箱…'}</p>
              )}
              {customer ? (
                // 抽屉内草稿露出——没有这一节，存草稿后抽屉里再无草稿痕迹，用户只能凭记忆去沟通中心找（12-24 实测蒸发实证）。
                <InboxReplyDrafts
                  channel="EMAIL"
                  customerId={c.id}
                  companyId={id}
                  blocked={!!c.restriction || c.status === 'DISQUALIFIED'}
                  revision={revision}
                  onChanged={() => bump((n) => n + 1)}
                  onLoadIntoComposer={(draft) => setMailSeed({ nonce: Date.now(), draft })}
                />
              ) : null}
            </>
          ) : tab === '沟通记录' ? (
            <div className="panel p-5">
              <p>{history?.preview || '暂无沟通记录'}</p>
              <button className="btn-primary" onClick={() => go(next)}>
                查看完整往来 / 导入截图
              </button>
            </div>
          ) : null}
          {tab === '沟通记录' && customer ? (
            // 待复核草稿也是沟通的一部分——在此露出，「载入编辑器修改」一跳接力到邮件页签（种子+跳签同发）。
            <InboxReplyDrafts
              customerId={c.id}
              companyId={id}
              blocked={!!c.restriction || c.status === 'DISQUALIFIED'}
              revision={revision}
              onChanged={() => bump((n) => n + 1)}
              onLoadIntoComposer={(draft) => {
                setMailSeed({ nonce: Date.now(), draft });
                setTab('邮件');
              }}
            />
          ) : null}
          {tab === '沟通记录' || tab === '邮件' || tab === '客户全景画像' || !customer ? null : (
            <div className="wb-ui panel p-5 space-y-4">
              <h3 className="font-bold">{tab} · 个性化触达</h3>
              {channelList.length ? (
                channelList.map((v) => (
                  <p key={v.address}>
                    {v.address} · {v.confirmed ? '归属已确认' : '归属待核实'}
                  </p>
                ))
              ) : (
                <p>暂未登记此渠道，请先核实联系人。</p>
              )}
              {tab === 'WhatsApp' && customer && (
                <CloudReply key={id + c.id} customerId={c.id} eligible={eligible && c.status !== 'VERIFYING'} />
              )}
              {!history?.lastMessageAt && channelList.some((v) => v.confirmed) && (
                <>
                  {choices.length > 1 && (
                    <label>
                      收件人
                      <select
                        aria-label="社媒收件人"
                        className="input-box"
                        value={chosen ?? ''}
                        disabled={drafting || !eligible}
                        onChange={(e) => setPickedChannel(e.target.value)}
                      >
                        <option value="">请选择已确认的联系地址</option>
                        {choices.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.address}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  <FocusPicker value={focus} onChange={setFocus} disabled={drafting || !eligible} />
                  <button className="btn-primary" disabled={!eligible || drafting || !chosen} onClick={prepareSocial}>
                    {drafting ? '正在生成…' : '生成首联草稿'}
                  </button>
                </>
              )}
              <InboxReplyDrafts
                key={channel}
                channel={channel}
                customerId={c.id}
                blocked={!!c.restriction || c.status === 'DISQUALIFIED'}
                revision={revision}
                onChanged={() => bump((n) => n + 1)}
              />
              <button
                className="btn-primary"
                disabled={!eligible}
                onClick={() =>
                  go(
                    '/',
                    '请为客户 ' +
                      c.legalName +
                      '（客户 ID ' +
                      c.id +
                      '）准备 ' +
                      tab +
                      ' 沟通草稿，结合采购依据和历史往来，只拟稿，不外发。',
                  )
                }
              >
                通过 AI 外贸大脑拟稿
              </button>{' '}
              <button className="btn-outline" onClick={() => go(next)}>
                登记渠道与实际沟通记录
              </button>
            </div>
          )}
        </div>
      </div>
    </Drawer>
  );
}
