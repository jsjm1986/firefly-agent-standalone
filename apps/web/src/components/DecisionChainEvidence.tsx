import type { DecisionChain } from '@firefly/shared';

function source(url: string, title: string) {
  return URL.parse(url)?.protocol === 'https:' ? (
    <a href={url} target="_blank" rel="noreferrer">
      {title}
    </a>
  ) : (
    title
  );
}
export function DecisionChainEvidence({ chain }: { chain?: DecisionChain }) {
  if (!chain) return null;
  const { activity, routes, liaisons, questions } = chain;
  const primary = activity[0];
  const { officers, desk, authority, replyLink, preview } = chain;
  return (
    <details className="break-words">
      <summary>
        采购决策链与待核事项{primary ? ' · ' + primary.code + ' 活跃 ' + primary.months.length + ' 个月' : ''}
        {liaisons.length ? ' · 有部门联系人' : ''}
      </summary>
      {chain.audit && (
        <>
          <strong>{chain.audit.matched ? '询价、签批人与历史收件已匹配，核对本单金额后人工复审' : '尚待核对'}</strong>
          {chain.audit.transaction && <p>买方披露与另一网站的同单信息相符。签约、出运和实际收货须分开核对。</p>}
          {chain.audit.approval && <p>买方授权原文、询价编号与在任负责人已匹配。还需核实本次采购金额及授权变化。</p>}
          {chain.audit.gaps.map((g) => (
            <p key={g}>{g}</p>
          ))}
        </>
      )}
      {chain.disclosures?.map((d) => (
        <p key={d.url}>
          {source(d.url, '买方披露')} ·{' '}
          {d.kind === 'SIGNER' ? (
            <>
              询价 {d.project} · {d.person} · 审批上限 {d.limit} · {d.from} 至 {d.until}
            </>
          ) : (
            <>
              {d.kind === 'SHIPMENT' ? '出运' : '合同'} {d.ref} · {d.date} · {d.supplier} ·{' '}
              {d.kind === 'SHIPMENT' ? d.quantity + ' ' + d.unit : d.amount + ' ' + d.currency}
            </>
          )}{' '}
          · {d.product}（按原文列示，适用范围另核）
        </p>
      ))}
      {chain.samples?.map((s) => (
        <p key={s.date + s.hsCode + s.source}>
          同名收货样本 · {s.date} · HS {s.hsCode} · {source(s.source, '查看来源')} · 未核实原单，不计入交易。
        </p>
      ))}
      {chain.staff?.map((r) => (
        <p key={r.source + r.name}>
          {source(r.source, '官网采购岗位')} · {r.name} · {r.role} · {r.checkedAt.slice(0, 10)} 复核
          <br />
          {r.email ? (
            <>
              {r.email} · {r.method === 'MAILTO' ? '姓名链接' : '名录明示'}，域名有收件服务器。
              {r.receiptAt
                ? '该地址于 ' + r.receiptAt.slice(0, 10) + ' 有原收件人同线程回复，需核对本人及当前状态。'
                : r.verification?.status === 'VALID'
                  ? '第三方技术检查通过，仍无实际送达证明。'
                  : '个人邮箱可达性待验证。'}
            </>
          ) : (
            '未核实个人邮箱。'
          )}
          项目分工和签批权待确认。
        </p>
      ))}
      {officers && (
        <p>
          登记在任董事 · {officers.directors.join('、')} · {source(officers.url, '英国公司登记 ' + officers.number)}（
          {officers.checkedAt.slice(0, 10)}）<br />
          登记身份不能证明负责本项目采购或签批。
        </p>
      )}
      {authority && (
        <p>
          {authority.name} · {authority.at.slice(0, 10)} ·{' '}
          {authority.scope === 'DENIED' ? '本人明确不负责最终审批，请核实签批人。' : '本人自述负责该产品最终审批，项目授权及额度待核。'}
        </p>
      )}
      {replyLink && (
        <p>
          邮件往来 · {replyLink.at.slice(0, 10)} 的来信直接引用了本渠道的发信编号。
          {replyLink.recipientMatched ? '来信地址与原始收件地址相同。' : '缺少原始收件地址旁证。'}不能保证下一封送达。
        </p>
      )}
      {desk && (
        <p>
          分支机构转接 · {desk.email} · {source(desk.home, '官网')} / {source(desk.contact, '联系页')} ·
          与官网域名不同，域名有收件服务器，归属与收件待核。仅供人工核对。
        </p>
      )}
      {preview && (
        <p>
          公开进口样本 · {preview.product} · {preview.supplier} {preview.originCountry} {preview.quantity} {preview.unit} ·{' '}
          {source(preview.source, '样本出处')} {preview.corroboration && source(preview.corroboration, '供方旁证')}
          <br />
          {preview.observedOn} 查阅，交易日期及单号待查，不计入产品订单和复购周期。
        </p>
      )}
      {chain.transactions?.map((t, i) => (
        <p key={t.ref + i}>
          {t.kind === 'SHIPMENT' ? '出运' : '签约'} · {t.date} · {t.party} · {t.product} · {source(t.url, t.ref)} {t.quantity} {t.unit}{' '}
          {t.amount} {t.currency}
          <br />
          {
            {
              UNVERIFIED: '补充单据，原件待核',
              AGREEMENT: '协议，实际订单待核',
              AMENDED: '已有变更，需核对最新条款',
              RECORD: '历史明细，现供状态待核',
            }[t.status]
          }
        </p>
      ))}
      {liaisons.map((p) => (
        <p key={p.url + p.email}>
          {p.name} · {p.role} · {p.email} · {source(p.url, '官网名片')}（{p.checkedAt.slice(0, 10)}）<br />
          仅作部门转接。域名有收件服务器，任职、采购权和实际收件待核。
        </p>
      ))}
      {routes.map((r) => (
        <p key={r.url + r.label}>
          {source(r.url, r.label)} · {r.checkedAt.slice(0, 10)} 核对{r.label === '品牌与厂家目录' ? ' · 供货关系待查合同或交付记录' : ''}
        </p>
      ))}
      {chain.relationships.map((r) => (
        <p key={r.kind + r.party}>
          {r.kind === 'CONTRACT' ? '签约方' : '发货方'} · {r.party} · {source(r.url, r.date)}
          {r.end ? ' · 原定到期 ' + r.end : ''}
          {r.amended ? ' · 已有后续披露，请先核对变更' : ' · 当前供货状态待核'}
        </p>
      ))}
      {!!activity.length && <p>近 12 个已结束月份的进口名录。按税号逐月去重，未列月份可能缺数据。无法据此确定订单次数、规格或补货日。</p>}
      {activity.map((a) => (
        <details key={a.code}>
          <summary>
            {a.code} · {a.related ? '品类词匹配 · ' : ''}
            {a.months.length} 个月 · 最近 {a.months[0]}
          </summary>
          <p>
            {a.months.join('、')} · {source(a.url, '核对最近一条')}
          </p>
        </details>
      ))}
      <strong>下一步要确认</strong>
      {questions.map((q, i) => (
        <p key={q}>
          {i + 1}. {q}
        </p>
      ))}
    </details>
  );
}
