import {
  currentPurchasingHead,
  type BuyerArchetype,
  type DecisionMakerLead,
  type DemandSnapshot,
  type FollowUpMilestone,
  type OpportunityStage,
  type OutreachStrategy,
  type PriorityTier,
  type VerifiedContactChannel,
} from '@firefly/shared';
import type { purchaseAgenda, Trail } from './purchase-trails.js';
import type { DatedCandidate } from './purchase-check.js';

type Agenda = ReturnType<typeof purchaseAgenda>[number];

const shiftDay = (day: string, offsetDays: number) => new Date(Date.parse(day) + offsetDays * 86_400_000).toISOString().slice(0, 10);

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const PHONE_RE = /(?:\+\d{1,3}\s*|\(\+\d{1,3}\)\s*|0)\d[\d.\-\s()]{7,15}\d/g;

function detectArchetype(a: Agenda): BuyerArchetype {
  const isOwner = a.rows.some((r) => r.kind === 'NOTICE' || r.kind === 'AWARD');
  if (isOwner) return 'TENDER_OWNER';
  const hasBidOrAward = a.out.length > 0 || a.rows.some((r) => r.kind === 'BID');
  if (hasBidOrAward) return 'TIER1_BIDDER_WINNER';
  const hasIntegrator = a.rows.some(
    (r) => Boolean(r.capabilityNote) && /成套|集成|配套|工厂|车间|组装|integrat|assembl|epc/iu.test(r.capabilityNote!),
  );
  if (hasIntegrator) return 'LOCAL_INTEGRATOR';
  const hasImport = a.rows.some((r) => r.kind === 'PREVIEW' || r.kind === 'SHIPMENT' || r.kind === 'CONTRACT');
  if (hasImport) return 'COMPONENT_IMPORTER';
  return 'DIRECT_BUYER';
}

function collectDecisionMakers(a: Agenda, current: DatedCandidate[], today: string): DecisionMakerLead[] {
  const items: DecisionMakerLead[] = [];
  const seen = new Set<string>();
  const add = (entry: DecisionMakerLead) => {
    const k = `${entry.name.toLowerCase()}|${entry.role.toLowerCase()}`;
    if (seen.has(k)) return;
    seen.add(k);
    items.push(entry);
  };

  for (const { c } of current) {
    for (const f of c.findings) {
      if (!currentPurchasingHead(f, today) || !f.name) continue;
      add({
        name: f.name,
        role: f.role || '采购负责人',
        tier: 'PROCUREMENT',
        authorityStatus: '官网采购目录列名，本项目签批权限待核',
        ...(f.email ? { contact: f.email } : {}),
        sourceUrl: f.sourceUrl,
      });
    }
  }

  for (const r of a.rows) {
    if (r.date < shiftDay(today, -30)) continue;
    if (r.contactName) {
      const tier = r.contactTier ?? (r.kind === 'PROJECT_ROLE' ? 'TECHNICAL' : r.kind === 'DIRECTORY' ? 'EXECUTIVE' : 'DEPARTMENT');
      const authorityStatus =
        tier === 'SIGNER'
          ? '公开文件注明签批职责，额度与在任待核'
          : tier === 'EXECUTIVE'
            ? '公开法定代表人/高管，外采与分项决策权待核'
            : tier === 'PROCUREMENT'
              ? '采购/供应岗位列名，本项目授权待核'
              : tier === 'TECHNICAL'
                ? '项目经办/技术验收职责，最终签批权待核'
                : '企业对外职能部门入口，需转接具体采购负责人';
      add({
        name: r.contactName,
        role: r.contactRole || r.department || '公开联系人',
        tier,
        authorityStatus,
        ...(r.contactEmail || r.contactPhone ? { contact: [r.contactEmail, r.contactPhone].filter(Boolean).join(' · ') } : {}),
        sourceUrl: r.url,
      });
    } else if (r.kind === 'DIRECTORY' && r.department) {
      const [name, role] = r.department.split(/\s*·\s*/);
      add({
        name: name || r.department,
        role: role || '公开目录岗位',
        tier: 'DEPARTMENT',
        authorityStatus: '官网目录列名，本项目采购权限待核',
        sourceUrl: r.url,
      });
    }
  }

  return items.slice(0, 8);
}

function collectVerifiedChannels(
  a: Agenda,
  current: DatedCandidate[],
  risky: boolean,
  conflict: boolean,
  today: string,
): VerifiedContactChannel[] {
  const channels: VerifiedContactChannel[] = [];
  const seen = new Set<string>();
  const add = (ch: VerifiedContactChannel) => {
    const k = `${ch.kind}|${ch.value.toLowerCase()}`;
    if (seen.has(k)) return;
    seen.add(k);
    channels.push(ch);
  };

  for (const r of a.rows) {
    if (!['ENTRY', 'DIRECTORY', 'PROJECT_ROLE'].includes(r.kind)) continue;
    const isRestrictedRow = r.kind === 'PROJECT_ROLE' || r.channelScope === 'PROJECT_RESTRICTED';
    const fresh = r.date >= shiftDay(today, r.kind === 'ENTRY' ? -7 : -30);
    const usable = fresh && !risky && !conflict && !isRestrictedRow && r.channelScope !== 'PORTAL';

    if (r.contactEmail) {
      const email = r.contactEmail.toLowerCase();
      const domain = email.split('@')[1] ?? '';
      const isWebmail = /^(?:gmail|yahoo|hotmail|outlook|live|163|126|qq)\./i.test(domain);
      const kind: VerifiedContactChannel['kind'] = isRestrictedRow
        ? 'PROJECT_RESTRICTED'
        : isWebmail
          ? 'WEBMAIL_PUBLIC'
          : (r.channelScope ??
            (/^(?:info|contact|office|admin|hello|enquir)/i.test(email)
              ? 'CORPORATE_EMAIL'
              : /^(?:sales|pkd|phc|kinhdoanh|pro\.ma|project|procurement|purchasing|supply|tmdt|export|import|biz)/i.test(email)
                ? 'DEPARTMENT_EMAIL'
                : 'NAMED_EMAIL'));
      const host = new URL(r.url).hostname.toLowerCase();
      const aligned = domain.includes('.') && (host === domain || host.endsWith('.' + domain));
      const permitted =
        usable && aligned && r.mxStatus === 'FOUND' && ['NAMED_EMAIL', 'DEPARTMENT_EMAIL', 'CORPORATE_EMAIL'].includes(kind);
      add({
        kind,
        value: email,
        mx: r.mxStatus ?? 'UNKNOWN',
        permittedForOutreach: permitted,
        note:
          kind === 'PROJECT_RESTRICTED'
            ? '项目程序/异议专用邮箱，禁止营销开发'
            : !permitted
              ? '仅作联络线索，需复核时效、企业域名、用途和收件状态'
              : kind === 'NAMED_EMAIL'
                ? '官网公开具名/业务工作邮箱，待审批首联核实权限'
                : kind === 'DEPARTMENT_EMAIL'
                  ? '官网公开部门邮箱，可审批发信请转接核心部件采购负责人'
                  : kind === 'CORPORATE_EMAIL'
                    ? '企业官网同域总邮，可审批发信建联并请求转交采购/项目部'
                    : '官网公示公共邮箱（非企业域），建议配合电话复核收件主体',
        sourceUrl: r.url,
      });
    }

    if (r.contactPhone) {
      add({
        kind: isRestrictedRow ? 'PROJECT_RESTRICTED' : 'PHONE',
        value: r.contactPhone,
        permittedForOutreach: usable,
        note: isRestrictedRow
          ? '项目程序电话，仅限公告约定事项'
          : usable
            ? '先复核号码和电话联系许可，再请求转接采购'
            : '暂不联系，先核对来源、时效及使用限制',
        sourceUrl: r.url,
      });
    }

    if (r.channelScope === 'PORTAL') {
      add({
        kind: 'PORTAL',
        value: r.url,
        permittedForOutreach: false,
        note: '官方供应商准入/注册门户，需按资质清单提交预审，非直发营销渠道',
        sourceUrl: r.url,
      });
    }

    // Backward compatibility: parse explicit emails/phones printed in legacy ENTRY/PROJECT_ROLE details
    if (!r.contactEmail && !r.contactPhone && r.channelScope !== 'PORTAL') {
      const foundEmails = [...new Set(r.detail.match(EMAIL_RE) ?? [])];
      for (const emailRaw of foundEmails) {
        const email = emailRaw.toLowerCase();
        const domain = email.split('@')[1] ?? '';
        const isWebmail = /^(?:gmail|yahoo|hotmail|outlook|live)\./i.test(domain);
        const kind: VerifiedContactChannel['kind'] = isRestrictedRow
          ? 'PROJECT_RESTRICTED'
          : isWebmail
            ? 'WEBMAIL_PUBLIC'
            : 'CORPORATE_EMAIL';
        add({
          kind,
          value: email,
          mx: r.mxStatus ?? 'UNKNOWN',
          permittedForOutreach: false,
          note: isRestrictedRow ? '项目专用渠道，不可转为营销联系' : '公开页面留存邮箱，发信前核对域名与收件主体',
          sourceUrl: r.url,
        });
      }
      const foundPhones = [...new Set((r.detail.match(PHONE_RE) ?? []).map((p) => p.trim()))];
      for (const phone of foundPhones) {
        add({
          kind: isRestrictedRow ? 'PROJECT_RESTRICTED' : 'PHONE',
          value: phone,
          permittedForOutreach: false,
          note: isRestrictedRow ? '项目程序电话' : '文本提及号码，需核对归属和用途',
          sourceUrl: r.url,
        });
      }
    }
  }

  // 采购目录与供应商登记可用于核对，但不自行授予建联许可。
  for (const { c } of current) {
    if (c.priority === 'HOLD') continue;
    for (const f of c.findings) {
      if (
        !f.email ||
        f.purpose ||
        f.countryCode !== a.country ||
        f.checkedAt.slice(0, 10) < shiftDay(today, -7) ||
        f.checkedAt.slice(0, 10) > today
      )
        continue;
      const registry =
        f.kind === 'PUBLIC_INBOX' &&
        (c.evidence ?? []).some(
          (e) =>
            e.origin === 'PUBLIC' &&
            e.companyId &&
            e.companyId === c.companyId &&
            e.registry?.url === f.sourceUrl &&
            e.registry.email === f.email,
        );
      const head = c.identityChecked && f.kind === 'PERSON_EMAIL' && currentPurchasingHead(f, today);
      if (!registry && !head) continue;
      add({
        kind: registry ? 'WEBMAIL_PUBLIC' : 'NAMED_EMAIL',
        value: f.email,
        mx: f.mx === 'FOUND' ? 'FOUND' : f.mx === 'NONE' ? 'MISSING' : 'UNKNOWN',
        sourceUrl: f.sourceUrl,
        permittedForOutreach: false,
        note: registry ? '同登记号公开联系地址，采购用途、收件人及送达待核' : '采购目录列名，具体项目权限、联系许可及送达待核',
      });
    }
  }
  // 同一电话或邮箱同时出现在程序专用栏时，限制优先，顺序不影响结果。
  const key = (v: string) => (v.includes('@') ? v.toLowerCase() : v.replace(/\D/g, ''));
  const blocked = new Set(channels.filter((c) => c.kind === 'PROJECT_RESTRICTED').map((c) => key(c.value)));
  for (const c of channels)
    if (blocked.has(key(c.value))) {
      c.permittedForOutreach = false;
      c.note = '该渠道涉及项目专用用途，暂停营销联系';
    }
  return channels.slice(0, 10);
}

function buildDemandSummary(a: Agenda, archetype: BuyerArchetype): DemandSnapshot | undefined {
  const notices = archetype === 'TENDER_OWNER' ? a.marketNotices.filter((r) => a.rows.includes(r)) : a.relatedNotices;
  const uniqueNotices = [...new Map(notices.map((n) => [n.ref, n])).values()];
  const linkedTerms = a.terms.filter((t) => t.project && uniqueNotices.some((n) => n.ref === t.project && n.buyer === t.buyer));
  const conditionVolumes = [...linkedTerms, ...uniqueNotices].map((t) => t.volumeSummary).filter((v): v is string => Boolean(v));
  const bundled =
    uniqueNotices.some((n) => n.bundledPackage) ||
    linkedTerms.some((t) => t.bundledPackage) ||
    uniqueNotices.some((n) => /含金具|配套|成套|kèm phụ kiện|turnkey|epc/iu.test(n.detail));
  const domestic = uniqueNotices.every((n) => n.domestic);

  if (!uniqueNotices.length && !conditionVolumes.length) return undefined;
  const deadlines = uniqueNotices
    .map((n) => n.deadline)
    .filter((d): d is string => Boolean(d))
    .sort();
  return {
    openTenderCount: uniqueNotices.length,
    ...(deadlines[0] ? { nearestDeadline: deadlines[0] } : {}),
    ...(conditionVolumes.length ? { estimatedVolume: [...new Set(conditionVolumes)].join('；') } : {}),
    bundledPackage: bundled,
    domesticOnly: domestic,
    linkedMarketNoticeRefs: uniqueNotices.map((n) => n.ref),
  };
}

function buildFollowUpMilestones(
  today: string,
  deadline: string | undefined,
  contractEnd: string | undefined,
  archetype: BuyerArchetype,
): FollowUpMilestone[] {
  const milestones: FollowUpMilestone[] = [];
  if (deadline && deadline > today) {
    const preBid = shiftDay(deadline, -7) > today ? shiftDay(deadline, -7) : today;
    const preLock = shiftDay(deadline, -3) > today ? shiftDay(deadline, -3) : today;
    const postOpen = shiftDay(deadline, 3);
    const postAward = shiftDay(deadline, 21);

    if (archetype === 'TENDER_OWNER') {
      milestones.push(
        { when: preBid, stage: '截止前核查补遗', objective: '核对官方最新补遗、技术规范与准入清单，严禁向异议邮箱发开发信' },
        { when: postOpen, stage: '开标名单追踪', objective: '从公开开标记录提取实际参标企业名单，转向追查参标方的核心部件采购人' },
        { when: postAward, stage: '授标中标方追踪', objective: '锁定最终中标方，核实是否外采核心部件或存在备选替换空间' },
      );
    } else {
      milestones.push(
        {
          when: preBid,
          stage: '截止前核查参标与供方提名',
          objective: '通过合规邮箱+电话确认是否参与本期项目、核心部件是否外采以及品牌锁定截止日',
        },
        {
          when: preLock,
          stage: '复查选型与技术补遗',
          objective: '根据对方回复补充对应型号参数、型式试验/合规文件清单与最快交期（不承诺未核实资质）',
        },
        {
          when: postOpen,
          stage: '开标后复核参标方',
          objective: '核对本期公开开标结果：若对方已投标/入围则重点推进报价；若未参标则切入下一轮常规备货与第二货源',
        },
        {
          when: postAward,
          stage: '授标期履约与备选跟进',
          objective: '跟踪中标公示与供货窗口，针对中标方或本地集成商推进核心部件分项报价与样件验证',
        },
      );
    }
  } else if (contractEnd && contractEnd >= today) {
    const renew = shiftDay(contractEnd, -45);
    milestones.push(
      { when: renew < today ? today : renew, stage: '合同到期前 45 天复查', objective: '核对合同续约条款、重招节奏与备选供应商入围窗口' },
      {
        when: shiftDay(contractEnd, -14) < today ? today : shiftDay(contractEnd, -14),
        stage: '临期续采确认',
        objective: '核实下一周期采购需求与新标发布动态',
      },
    );
  } else {
    milestones.push(
      { when: today, stage: '首轮资格与需求摸底', objective: '通过企业合规渠道确认核心品类采购负责部门、现有货源与准入要求' },
      { when: shiftDay(today, 14), stage: '二轮技术与第二货源跟进', objective: '复核对方反馈及准入材料，核准后再决定是否联系' },
      { when: shiftDay(today, 30), stage: '月度窗口复盘', objective: '复查对方新中标项目、进口动态及新招标窗口' },
    );
  }
  return milestones;
}

function buildStrategy(
  a: Agenda,
  archetype: BuyerArchetype,
  demand: DemandSnapshot | undefined,
  decisionMakers: DecisionMakerLead[],
  channels: VerifiedContactChannel[],
  today: string,
  hasRestriction: boolean,
): OutreachStrategy {
  const permitted = channels.filter((c) => c.permittedForOutreach);
  const restrictedChannels = channels.filter((c) => !c.permittedForOutreach);

  const primaryChannel =
    permitted.find((c) => c.kind === 'NAMED_EMAIL' && c.mx === 'FOUND') ??
    permitted.find((c) => c.kind === 'DEPARTMENT_EMAIL' && c.mx === 'FOUND') ??
    permitted.find((c) => c.kind === 'CORPORATE_EMAIL' && c.mx === 'FOUND') ??
    permitted.find((c) => c.kind === 'PHONE') ??
    permitted[0];

  const backupPhone = permitted.find((c) => c.kind === 'PHONE' && c.value !== primaryChannel?.value);
  const leadPerson = decisionMakers.find((d) => d.tier === 'PROCUREMENT');

  const recommendedChannel = primaryChannel
    ? `${primaryChannel.value}（${primaryChannel.note}）` +
      (backupPhone ? `；配合直线 ${backupPhone.value} 转接${leadPerson ? ` ${leadPerson.name}（${leadPerson.role}）` : '采购/项目部'}` : '')
    : restrictedChannels.some((c) => c.kind === 'PORTAL')
      ? `先走官方供应商门户（${restrictedChannels.find((c) => c.kind === 'PORTAL')!.value}）核对准入清单，勿冷发营销邮件`
      : '尚无合规可直联邮箱/直线，先补齐企业官网联系人或通过本地合格总包商切入';

  const avoidChannels = restrictedChannels.filter((c) => c.kind === 'PROJECT_RESTRICTED').map((c) => `${c.value}（${c.note}）`);
  if (!avoidChannels.length && archetype === 'TENDER_OWNER') {
    avoidChannels.push('禁止向招标异议/程序经办邮箱群发营销开发信');
  }

  let entryAngle: string;
  const verifyFirst: string[] = [];

  if (archetype === 'TENDER_OWNER') {
    entryAngle = demand?.domesticOnly
      ? '业主为当地公开招标采购方，海外厂商通常无法直接独投；策略是先核对业主技术准入与品牌白名单，同时追查历史中标及本期参标的本地总包商/集成商。'
      : '直接核对业主官方供应商预审/入围门户要求，准备合规资质与型式试验文件包，待完成预审后再跟进后续招标。';
    verifyFirst.push(
      '确认海外制造商预审/品牌白名单注册条件',
      '在开标后追查实际参标及中标企业名单',
      '确认目标型号的本地技术规范与试验认证缺口',
    );
  } else if (archetype === 'TIER1_BIDDER_WINNER') {
    entryAngle = demand?.bundledPackage
      ? '主项目为成套/集成标包，对方为同业主或同国活跃中标/参标方。切入「核心部件分项直供 + 配合对方本地配套/组串组装」，突出工厂直供成本与交期优势。'
      : '对方已有同类项目投标或中标实绩，切入「同规格主力/第二货源直供」，聚焦技术参数对齐、交期响应与到岸总成本优化。';
    verifyFirst.push(
      demand?.openTenderCount ? '核实是否参与当前在期项目及品牌锁定截止日' : '核实近期在跟或规划中的同类招标项目',
      '确认核心部件是自主外采还是已绑定固定品牌/代理协议',
      '核实由项目部、采购部还是总经理负责新供应商拍板及所需型式试验/认证清单',
    );
  } else if (archetype === 'LOCAL_INTEGRATOR') {
    entryAngle =
      '对方具备本地配套件制造或集成装配能力，但在核心外采部件上存在配套协同需求；切入「核心部件 OEM/分项配套 + 本地集成联合投标」模式。';
    verifyFirst.push(
      '确认对方是否自产该核心部件还是外采配套',
      '确认本地组装/集成配合的技术接口与交付节拍',
      '核实负责外采选型的技术与供应链决策人',
    );
  } else if (archetype === 'COMPONENT_IMPORTER') {
    entryAngle = hasRestriction
      ? '对方已有同品类进口或独家代理背景，不硬碰现有独家品牌；切入「备选第二货源 / 补充规格线 / 紧急交期补单」，测试换供空间与认证门槛。'
      : '对方已有同品类真实进口与本地分销渠道，直接切入「工厂一手货源 + 第二供应商比价」，聚焦目标型号规格匹配、认证文件与起订量弹性。';
    verifyFirst.push(
      '确认历史进口渠道是否受现有独家代理协议限制',
      '核对当前常备规格与在期项目目标型号的一致性及试验报告要求',
      '确认下一批补货/备库窗口及下单决策人',
    );
  } else {
    entryAngle = '通过官网公开准入与业务渠道核实实际采购品类、采购模式（直采或通过本地代理）及供应商注册流程。';
    verifyFirst.push('确认当前是否有外采需求及负责品类采购的部门', '核实供应商注册门槛与合规认证要求');
  }

  if (hasRestriction) {
    verifyFirst.push('优先核实分包/换厂是否需要业主事先书面同意或当地代表介入');
  }

  const targetTitle = leadPerson ? `${leadPerson.name}（${leadPerson.role}）` : '采购/项目负责人';
  const projectHint = demand?.openTenderCount
    ? `结合贵司所在市场近期公开项目窗口（截止 ${demand.nearestDeadline ?? '待核'}）`
    : '结合贵司在相关品类的长期业务与项目履约经验';

  const firstTouchOutline =
    archetype === 'TENDER_OWNER'
      ? `【合规预审/非营销】仅通过官方门户核对境外制造商注册与技术规范要求，不向程序邮箱发送推销信。`
      : `【审批后首联提纲｜收件方向：${targetTitle}】1) 简明说明与「${a.product}」相关的已核准能力（仅引用已核准企业事实，绝不承诺未核实认证或底价）；2) ${projectHint}，询问是否接受分项供应、联合交付或备选供应商；3) 只提 2 个轻量问题：① 贵司近期相关项目是否开放新供应商/备选品牌报价？② 负责该品类选型与询价的对接同事及所需技术/试验文件清单是什么？`;

  const followUpMilestones = buildFollowUpMilestones(today, demand?.nearestDeadline ?? a.deadline, a.end, archetype);
  if (a.cycle)
    followUpMilestones.push({
      when: a.cycle.reviewAt < today ? today : a.cycle.reviewAt,
      stage: '复查同品采购周期',
      objective: a.cycle.why + '。核对新订单和库存，勿假定已启动补货。',
    });
  if (!primaryChannel || hasRestriction)
    for (const m of followUpMilestones) {
      m.stage = '内部核查 · ' + m.stage;
      m.objective =
        (m.stage.includes('采购周期')
          ? m.objective
          : m.stage.includes('参标')
            ? '查参标名单、供应商提名截止日及项目分工。'
            : m.stage.includes('选型')
              ? '核对最新补遗、试验和交付要求。'
              : m.stage.includes('授标')
                ? '核对中标公告、锁定的品牌与变更条款。'
                : '') + '仅内部复核，暂停对外联系。';
    }
  return {
    entryAngle,
    verifyFirst: verifyFirst.slice(0, 4),
    recommendedChannel,
    avoidChannels,
    firstTouchOutline: !primaryChannel && archetype !== 'TENDER_OWNER' ? '先确认采购主体、准入和联系授权，暂不发信。' : firstTouchOutline,
    followUpMilestones: followUpMilestones.sort((x, y) => x.when.localeCompare(y.when)),
  };
}

export type SourcingEvaluation = {
  priorityTier: PriorityTier;
  priorityScore: number;
  priorityReasons: string[];
  opportunityStage: OpportunityStage;
  buyerArchetype: BuyerArchetype;
  demandSummary?: DemandSnapshot;
  decisionMakers: DecisionMakerLead[];
  verifiedChannels: VerifiedContactChannel[];
  outreachStrategy: OutreachStrategy;
};

/**
 * 跨行业 B2B 统一评估引擎：在严守「零虚报权限、零自动外发」红线前提下，
 * 输出买方角色原型、证据分层优先级（A/B/C）、4 级商机漏斗状态、核验联系人/渠道清单与针对性开发跟进策略。
 */
export function evaluateSourcingStrategy(
  a: Agenda,
  current: DatedCandidate[],
  flags: { matched: boolean; conflict: boolean; restricted: boolean; risky: boolean },
  today: string,
): SourcingEvaluation {
  const buyerArchetype = detectArchetype(a);
  const decisionMakers = collectDecisionMakers(a, current, today);
  const verifiedChannels = collectVerifiedChannels(a, current, flags.risky, flags.restricted || buyerArchetype === 'TENDER_OWNER', today);
  const demandSummary = buildDemandSummary(a, buyerArchetype);

  const permittedChannels = verifiedChannels.filter((c) => c.permittedForOutreach);
  const hasVerifiedMxEmail = permittedChannels.some(
    (c) => (c.kind === 'NAMED_EMAIL' || c.kind === 'DEPARTMENT_EMAIL' || c.kind === 'CORPORATE_EMAIL') && c.mx === 'FOUND',
  );
  const hasAnyPermittedChannel = permittedChannels.length > 0;
  const hasNamedLeader = decisionMakers.some((d) => d.tier === 'SIGNER' || d.tier === 'PROCUREMENT' || d.tier === 'EXECUTIVE');
  const hasSameOwnerOpen = Boolean(a.related || a.direct);
  const hasMarketOpen = !hasSameOwnerOpen && a.marketNotices.length > 0;
  const hasHistoricalWinOrTrade =
    a.out.some((r) => !r.researchOnly && (r.kind === 'AWARD' || r.kind === 'CONTRACT' || r.kind === 'SHIPMENT')) || a.tradeDates > 0;
  const hasBidOrImport = a.rows.some((r) => r.kind === 'BID');

  let score = 0;
  const reasons: string[] = [];

  if (hasSameOwnerOpen && buyerArchetype !== 'TENDER_OWNER') {
    score += 30;
    reasons.push(`同业主存在在期招标窗口（截止 ${a.deadline}）`);
  } else if (hasMarketOpen) {
    reasons.push(`同国同品类另有 ${a.marketNotices.length} 条公告，未关联本企业，不计分`);
  } else if (a.direct) {
    score += 18;
    reasons.push(`自有在期公开招标（截止 ${a.deadline}）`);
  }

  if (a.out.some((r) => r.researchOnly)) reasons.push('补充或品类级供货记录，原件与本期参与情况待核');
  if (hasHistoricalWinOrTrade) {
    score += 24;
    reasons.push('有历史供货或授标依据，尚需核对上游采购');
  } else if (hasBidOrImport) {
    score += 18;
    reasons.push('有同类项目投标记录，未证明中标或下单');
  }

  if (buyerArchetype === 'LOCAL_INTEGRATOR' || (demandSummary?.bundledPackage && buyerArchetype === 'TIER1_BIDDER_WINNER')) {
    score += 8;
    reasons.push('成套/本地配套协同空间明确');
  }

  if (hasNamedLeader) {
    score += 15;
    reasons.push('已核实官网/法定具名负责人或管理层');
  } else if (decisionMakers.length > 0) {
    score += 8;
    reasons.push('已定位公开职能部门/项目岗位');
  }

  if (hasVerifiedMxEmail) {
    score += 18;
    reasons.push('企业域有收信服务，具体邮箱可达性待核');
  } else if (hasAnyPermittedChannel) {
    score += 12;
    reasons.push('已核实公开业务邮箱或直线电话（可人工审批建联）');
  }

  if (buyerArchetype === 'TENDER_OWNER' && demandSummary?.domesticOnly) {
    score -= 25;
    reasons.push('当地采购业主无法直投，应转向追踪当地参标企业');
  }
  if (flags.conflict) {
    score -= 40;
    reasons.push('存在高危限制或独家/禁采冲突');
  } else if (flags.restricted) {
    score -= 10;
    reasons.push('存在分包事先同意/准入/当地代理等前置条件');
  }
  if (flags.risky) {
    score -= 30;
    reasons.push('存在退信、地址或任职冲突');
  }

  const priorityScore = Math.max(0, Math.min(100, score));

  let opportunityStage: OpportunityStage;
  if (flags.matched) {
    opportunityStage = 'QUALIFIED_REVIEW';
  } else if (
    !flags.conflict &&
    !flags.risky &&
    hasAnyPermittedChannel &&
    buyerArchetype !== 'TENDER_OWNER' &&
    !flags.restricted &&
    (hasSameOwnerOpen || a.tradeDates > 0)
  ) {
    opportunityStage = 'ACTIONABLE_OUTREACH';
  } else if (!flags.conflict && (hasSameOwnerOpen || hasHistoricalWinOrTrade || hasBidOrImport || hasNamedLeader)) {
    opportunityStage = 'ACTIVE_INVESTIGATION';
  } else {
    opportunityStage = 'WATCH_ONLY';
  }

  let priorityTier: PriorityTier;
  if (
    !flags.conflict &&
    !flags.risky &&
    (opportunityStage === 'QUALIFIED_REVIEW' ||
      (opportunityStage === 'ACTIONABLE_OUTREACH' && priorityScore >= 65 && (hasSameOwnerOpen || hasHistoricalWinOrTrade)))
  ) {
    priorityTier = 'A';
  } else if (!flags.conflict && !flags.risky && priorityScore >= 40) {
    priorityTier = 'B';
  } else {
    priorityTier = 'C';
  }

  const outreachStrategy = buildStrategy(a, buyerArchetype, demandSummary, decisionMakers, verifiedChannels, today, flags.restricted);

  return {
    priorityTier,
    priorityScore,
    priorityReasons: reasons,
    opportunityStage,
    buyerArchetype,
    ...(demandSummary ? { demandSummary } : {}),
    decisionMakers,
    verifiedChannels,
    outreachStrategy,
  };
}
