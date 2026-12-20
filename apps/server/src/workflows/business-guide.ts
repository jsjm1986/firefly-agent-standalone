import { workConversations } from './customer-queue.js';
import { contactPolicies } from '../db/contact-policy.js';
import { profileGaps, dueOpportunities, researchState } from '../workflows/business-state.js';
import { AppError, type BusinessGuide, type BusinessGuideAction, type Principal } from '@firefly/shared';
import { directory } from '@firefly/domain';
import { writeRoles } from '../auth/index.js';
import type { Company, Repository } from '../db/types.js';
import { listTradeOrders, pendingOrderActions } from '../routes/trade-orders.js';
import { buyerReviewOf, claimReviewListBlock, leadTableBlock, targetMarketSelectorBlock } from '../tools/ui-blocks.js';
import { matchingTarget, scopeText } from './market-selection.js';
import { salesContext, decideSales } from './sales-decision.js';
import { hasFactSource, isProductFact, isUseFact, profileReadiness, publicUseProposal, useFactsForProduct } from './profile-readiness.js';

type Action = BusinessGuideAction & { label: string };
type Scope = {
  company: Company | null;
  companyOptions?: Company[];
  threadId?: string;
  intent?: 'prepare-reply' | 'prepare-outreach';
  customerId?: string;
  later?: boolean;
};

export async function businessGuide(repository: Repository, principal: Principal, scope: Scope): Promise<BusinessGuide> {
  const { company, companyOptions } = scope;
  const canWrite = writeRoles.includes(principal.role);
  const canReview = ['OWNER', 'ADMIN', 'REVIEWER'].includes(principal.role);
  const guide = (title: string, detail: string, action?: Action, canDefer = false): BusinessGuide => ({
    ...(canDefer ? { canDefer } : {}),
    title,
    detail,
    ...(company ? { companyId: company.id } : {}),
    ...(action ? { action } : {}),
  });
  if (!company && companyOptions && companyOptions.length > 1)
    return {
      ...guide('先选本方企业', '选择本次要代表的企业，资料、市场和客户会归到对应工作区。'),
      choices: companyOptions.map(({ displayName, id }) => ({
        label: displayName,
        to: '/?' + new URLSearchParams({ guide: '1', company: id }),
      })),
    };
  if (!company)
    return canWrite
      ? guide('先告诉我们，你卖什么', '上传产品目录、规格书或 ZIP 资料包。系统会整理企业名称、主营产品和用途，再请你核对。', {
          kind: 'upload',
          label: '上传企业资料',
        })
      : guide('等待企业资料', '工作区还没有企业档案，请联系能够上传资料的团队成员。');

  const companyId = company.id;
  const customerLink = (customerId: string, panel?: 'ops') =>
    '/inbox?' + new URLSearchParams({ company: companyId, customerId, ...(panel ? { panel } : {}) });
  const [customers, conversations, followUps, orders, profile, { blocked }] = await Promise.all([
    repository.listCustomers(principal, companyId),
    workConversations(repository, principal, companyId),
    repository.listFollowUpPlans(principal, companyId, 'OPEN'),
    listTradeOrders(repository, principal, companyId),
    repository.getLatestProfile(principal, companyId),
    contactPolicies(repository, principal, companyId),
  ]);
  const drafts = await repository.openDrafts(principal, companyId);
  const unresolved = drafts.find((d) => d.status === 'SENDING' && (!scope.customerId || d.customerId === scope.customerId));
  if (unresolved)
    return guide('先核对上一封邮件', '企业邮箱还没有返回明确结果。请查看已发送记录，核对后再继续，避免重复联系。', {
      kind: 'link',
      to: customerLink(unresolved.customerId),
      label: '核对发送记录',
    });
  const names = new Map(
    customers
      .filter(
        (c) =>
          c.status !== 'DISQUALIFIED' &&
          !blocked.has(c.id) &&
          (scope.customerId === c.id ||
            (c.profile['dataStatus'] !== 'CURATED_DEMO' && c.profile['sourceType'] !== 'EXERCISE' && !c.domain?.endsWith('.invalid'))),
      )
      .map((customer) => [customer.id, customer.legalName]),
  );
  let context: ReturnType<typeof salesContext> | undefined;
  const readinessGuide = async (customer: (typeof customers)[number]) => {
    const ctx = await (context ??= salesContext(repository, principal, companyId));
    const decision = decideSales(ctx, customer);
    if (decision.route === 'PROSPECT' || decision.route === 'RFQ') {
      const channels = (await repository.listCustomerChannels(principal, customer.id)).filter(
        (channel) =>
          ['EMAIL', 'WHATSAPP', 'LINKEDIN', 'FACEBOOK'].includes(channel.type) &&
          ['OPERATOR_CONFIRMED', 'VERIFIED'].includes(channel.verificationStatus) &&
          (!decision.address || (channel.type === 'EMAIL' && channel.address.trim().toLowerCase() === decision.address)),
      );
      if (channels.length === 1) return;
      return guide(
        '先核对收件渠道',
        customer.legalName + (channels.length ? ' 有多个已确认渠道，请指定本次收件地址。' : ' 暂无符合本次联系要求的已确认渠道。'),
        { kind: 'link', label: '核对联系渠道', to: customerLink(customer.id, 'ops') },
        true,
      );
    }
    const product = decision.product;
    if (product && decision.block === 'PROFILE_NOT_READY' && decision.reason === '补充可公开的应用场景') {
      const pending = profile
        ? useFactsForProduct(
            (await repository.listClaims(principal, profile.id)).filter(
              (f) => !f.sensitive && ['DRAFT', 'PENDING'].includes(f.status) && hasFactSource(f),
            ),
            product,
          )
        : [];
      if (pending.length) {
        if (!canReview) return guide('等待公开用途复核', '已有待核对的用途说明，请让有复核权限的同事处理。');
        const block = await claimReviewListBlock(
          repository,
          principal,
          companyId,
          pending,
          await repository.listSources(principal, companyId),
        );
        if (block)
          return guide(
            '核对公开用途',
            '已有用途说明，请核对原文后决定能否用于对外沟通。',
            { kind: 'review', block, label: '核对原文' },
            true,
          );
      }
      const proposal = publicUseProposal(ctx.facts, product);
      if (proposal)
        return guide(
          '确认一句可公开的用途',
          '已有内部说明，拟去掉规格参数。请核对范围是否准确，可编辑或稍后处理。原资料保持内部可见。',
          {
            kind: 'draft',
            label: '核对公开表述',
            text: '请将下面这句作为我确认可公开的用途原文加入本方资料，提交画像复核。保留原有资料的保密设置。\n' + proposal,
          },
          true,
        );
    }
    const market = decision.block?.startsWith('MARKET_') || decision.reason === '选择目标市场';
    const needsProduct = decision.block === 'PRODUCT_UNCLEAR';
    if (product && market && !profileReadiness(ctx.facts, product).hasUse)
      return guide(
        '补齐产品或用途',
        customer.legalName + ' · 当前产品的已核准用途不足，先核对原有依据，再恢复市场开发。',
        {
          kind: 'draft',
          label: '核对产品用途',
          text: '请核对「' + product + '」目前可用的用途依据。已撤回的事实不可直接恢复，缺少依据时请向我确认。',
        },
        true,
      );
    if (market)
      return guide(
        '先核对开发市场',
        customer.legalName + ' · ' + decision.reason,
        { kind: 'link', label: '查看市场和授权', to: '/market?' + new URLSearchParams({ company: companyId }) },
        true,
      );
    if (decision.block === 'PROFILE_NOT_READY')
      return guide(
        '先核对一项资料',
        customer.legalName + ' · ' + decision.reason,
        {
          kind: 'draft',
          label: '核对已有资料',
          text:
            '请先查已有资料，针对「' +
            (product ?? '本次产品或服务') +
            '」只处理这一项：' +
            decision.reason +
            '。已有依据请给我可复核的表述，找不到再问我。',
        },
        true,
      );
    return guide(
      needsProduct ? '先确认本次产品或服务' : '先核对客户安排',
      customer.legalName + ' · ' + decision.reason + (needsProduct ? '。请在客户 AI 档案里核对绑定产品。' : ''),
      { kind: 'link', to: customerLink(customer.id, 'ops'), label: needsProduct ? '核对客户和产品' : '查看客户安排' },
      true,
    );
  };
  if (scope.customerId && scope.intent && canWrite) {
    const selected = customers.find((c) => c.id === scope.customerId);
    if (selected?.status === 'DISQUALIFIED')
      return guide('客户已排除', '仍可查看历史记录。如需恢复联系，请先核对客户状态。', {
        kind: 'link',
        to: customerLink(selected.id, 'ops'),
        label: '查看客户状态',
      });
    const rule = blocked.get(scope.customerId);
    if (rule && selected)
      return guide(rule.until ? '暂停联系至 ' + rule.until.slice(0, 10) : '已停止联系', rule.reason, {
        kind: 'link',
        to: customerLink(selected.id),
        label: '查看客户记录',
      });
    if (selected?.status === 'VERIFYING')
      return guide('先完成客户核验', '请核对企业和收件渠道，完成核验后可继续拟稿。', {
        kind: 'link',
        to: customerLink(selected.id, 'ops'),
        label: '打开客户核验',
      });
    const name = names.get(scope.customerId);
    if (!name) throw new AppError(404, 'CUSTOMER_NOT_FOUND', '当前企业未找到该客户');
    const conversation = conversations.find((item) => item.customerId === scope.customerId);
    if (conversation?.state === 'CHECK_HISTORY')
      return guide('先核对最后一次沟通', name + ' 的最新消息与会话状态不一致，请检查有无重复回复。', {
        kind: 'link',
        to: customerLink(scope.customerId),
        label: '查看沟通记录',
      });
    if (scope.intent === 'prepare-reply' && conversation?.state === 'NEEDS_REPLY') {
      return guide('准备一份回复草稿', `核对「${name}」的最新来信，沿用已有草稿，列出规格或交期等还需确认的信息。`, {
        kind: 'draft',
        label: '填写回复任务',
        text: `请核对「${name}」的最新来信，优先复用已有回复草稿，并列出还需我确认的信息。只准备草稿。`,
      });
    }
    if (scope.intent === 'prepare-outreach' && drafts.some((d) => d.customerId === scope.customerId && d.kind === 'outreach'))
      return guide('继续处理联系草稿', name + ' 已有草稿，打开后可核对内容和收件人。', {
        kind: 'link',
        to: customerLink(scope.customerId),
        label: '查看已有草稿',
      });
    if (
      scope.intent === 'prepare-outreach' &&
      customers.some((item) => item.id === scope.customerId && item.status === 'READY_FOR_OUTREACH') &&
      !conversation?.lastMessageAt
    ) {
      const prerequisite = selected && (await readinessGuide(selected));
      if (prerequisite) return prerequisite;
      return guide('准备第一封联系草稿', `根据「${name}」的情况拟稿，提交给你复核，发送前还会请你确认。`, {
        kind: 'draft',
        label: '填写拟稿任务',
        text: `请为「${name}」准备首次联系草稿，沿用已确认的企业事实和渠道，交给我复核。`,
      });
    }
  }
  const replies = conversations
    .filter((row) => row.state === 'NEEDS_REPLY' && names.has(row.customerId))
    .sort((left, right) => (left.lastMessageAt ?? '').localeCompare(right.lastMessageAt ?? ''));
  if (replies[0] && customers.some((c) => c.id === replies[0]!.customerId && c.status === 'VERIFYING')) {
    return guide('来信客户待核验', names.get(replies[0].customerId) + ' 已发来消息。请先核对客户和联系方式，再准备回复。', {
      kind: 'link',
      to: customerLink(replies[0].customerId, 'ops'),
      label: '核对来信客户',
    });
  }
  if (replies[0])
    return guide(
      '先看客户来信',
      `${replies.length} 位客户在等回复。先查看 ${names.get(replies[0].customerId)} 的来信，再核对已有草稿或准备回复。`,
      { kind: 'link', to: customerLink(replies[0].customerId), label: '打开待回复客户' },
    );

  const dueOrders = orders.filter((order) => order.due.length > 0);
  const firstDue = pendingOrderActions(dueOrders)[0];
  if (firstDue)
    return guide('处理到期订单', dueOrders.length + ' 笔订单有到期事项。先核对 ' + firstDue.when + ' 的' + firstDue.label + '。', {
      kind: 'link',
      to: '/quotation?' + new URLSearchParams({ company: companyId, view: 'orders' }),
      label: '查看待办订单',
    });

  const deal = (await dueOpportunities(repository, principal, companyId)).find((o) => names.has(o.customerId));
  if (deal)
    return guide('处理到期商机', names.get(deal.customerId) + ' · ' + deal.title + ' · ' + deal.sellerNextStep, {
      kind: 'link',
      to: customerLink(deal.customerId) + '&opportunityId=' + deal.id,
      label: '查看商机和下一步',
    });
  const mismatch = conversations.find((c) => c.state === 'CHECK_HISTORY' && names.has(c.customerId));
  if (mismatch && !scope.later)
    return guide(
      '先核对最后一次沟通',
      names.get(mismatch.customerId) + ' 的最新消息与会话状态不一致，请检查有无重复回复。',
      { kind: 'link', to: customerLink(mismatch.customerId), label: '查看沟通记录' },
      true,
    );
  const dueFollowUps = followUps
    .filter((plan) => plan.reason !== 'REPLY_ACTION' && Date.parse(plan.dueAt) <= Date.now() && names.has(plan.customerId))
    .sort((left, right) => Date.parse(left.dueAt) - Date.parse(right.dueAt));
  if (dueFollowUps[0])
    return guide(
      '跟进到期客户',
      `${dueFollowUps.length} 项跟进已到期。先看 ${names.get(dueFollowUps[0].customerId)} 的上次沟通和跟进建议。`,
      { kind: 'link', to: customerLink(dueFollowUps[0].customerId), label: '查看客户沟通' },
    );

  const dueCustomer = customers
    .filter((c) => names.has(c.id) && c.nextActionAt && Date.parse(c.nextActionAt) <= Date.now())
    .sort((a, b) => Date.parse(a.nextActionAt!) - Date.parse(b.nextActionAt!))[0];
  if (dueCustomer)
    return guide('客户下一步已到期', dueCustomer.legalName + ' · ' + (dueCustomer.nextAction || '核对下一步安排'), {
      kind: 'link',
      to: customerLink(dueCustomer.id, 'ops'),
      label: '查看客户安排',
    });

  const open = drafts.find(
    (d) => d.kind === 'outreach' && names.has(d.customerId) && !conversations.some((c) => c.customerId === d.customerId && c.lastMessageAt),
  );
  if (open && !scope.later)
    return guide(
      '继续处理联系草稿',
      names.get(open.customerId) +
        ' 的首封草稿' +
        (open.status === 'COPIED'
          ? '已复制，请核对是否需要登记站外发送。'
          : open.status === 'REVIEWED'
            ? '已复核，请核对收件地址和正文。'
            : '等待复核。'),
      { kind: 'link', to: customerLink(open.customerId), label: '查看已有草稿' },
      true,
    );

  const verifying = !scope.later && customers.find((customer) => names.has(customer.id) && customer.status === 'VERIFYING');
  if (verifying)
    return guide(
      '核对一位客户',
      `先确认 ${verifying.legalName} 的企业信息和联系渠道。完成后再核对产品、市场和联系条件。`,
      { kind: 'link', to: customerLink(verifying.id, 'ops'), label: '打开客户核验' },
      true,
    );

  let prerequisite: BusinessGuide | undefined;
  if (!scope.later && canWrite)
    for (const ready of customers) {
      if (
        !names.has(ready.id) ||
        ready.status !== 'READY_FOR_OUTREACH' ||
        conversations.some((r) => r.customerId === ready.id && r.lastMessageAt)
      )
        continue;
      const check = await readinessGuide(ready);
      if (check) {
        prerequisite ??= check;
        continue;
      }
      return guide(
        '准备第一封联系草稿',
        `${ready.legalName} 可以先准备草稿。先看看适合的沟通内容，邮件仍需你复核和确认。`,
        {
          kind: 'draft',
          label: '填写拟稿任务',
          text: `请为「${ready.legalName}」准备首次联系草稿，沿用已确认的企业事实和渠道，交给我复核。`,
        },
        true,
      );
    }
  if (!profile && canWrite) {
    const sources = (await repository.listSources(principal, companyId)).filter(
      (s) => !['case-index', '客户研究', '项目与报价'].includes(s.kind) && s.status === 'READY',
    );
    if (sources.length)
      return guide('先整理已有资料', '资料库已有 ' + sources.length + ' 份资料，可从中提取产品、用途和原文依据。', {
        kind: 'draft',
        label: '用已有资料整理',
        text: '请用本方企业资料库现有的资料整理企业画像，列出产品和用途的原文依据，再逐项澄清缺失信息。',
      });
  }
  if (!profile)
    return canWrite
      ? guide('你们能为客户提供什么？', '上传目录、服务介绍或 ZIP 资料包。我会整理产品、用途和原文依据，核对后再推荐市场。', {
          kind: 'upload',
          label: '上传企业资料',
        })
      : guide('等待企业产品资料', '请联系有权限的团队成员补充产品目录或用途。');

  const {
    reports,
    targets,
    progress: { products, markets },
  } = await researchState(repository, principal, companyId);
  if (!products.length) {
    // 信任模型倒置（重构计划 4.1）：DRAFT 事实已计入内部理解——products 为空只可能是
    // 知识真空缺（用途未载/指称断裂），复核存量事实填不了真缺口，正确引导是下方澄清链。
    // 异常驱动确认（冲突/敏感/对外绑定）由独立通道浮现，不在此设闸。
    if (!canWrite) return guide('等待产品和用途确认', '企业已有资料，市场研究需要团队确认有出处的产品和用途。');
    const { remaining: gaps } = await profileGaps(repository, principal, companyId);
    const open = gaps.find(({ data }) => data['status'] === 'OPEN');
    const runId = scopeText(open?.data['runId']);
    const originalThreadId = scopeText(open?.data['threadId']);
    if (runId && originalThreadId && originalThreadId !== scope.threadId) {
      return guide('补齐产品或用途', '原对话里有一项待补问题。可以直接回答、补交资料，或将这项留到下次。', {
        kind: 'link',
        to: '/?' + new URLSearchParams({ company: companyId, guide: '1', thread: originalThreadId }),
        label: '继续补充资料',
      });
    }
    return guide(
      '补齐产品或用途',
      '当前资料还不足以做正式买家匹配。可以先补产品名称、应用场景或对应原件，资质等暂缺资料可稍后补。',
      runId
        ? { kind: 'review', block: { id: runId, component: 'ProfileClarification', props: { runId } }, label: '查看待补问题' }
        : { kind: 'draft', text: '请检查本方企业画像缺少什么产品或用途信息，每次只问我一个最重要的问题。', label: '检查待补信息' },
    );
  }

  if (prerequisite) return prerequisite;
  const jobs = canWrite ? await repository.listCompanyDiscoveryJobs(principal, companyId) : [];
  // 已确认的开发范围优先，未确认的新报告不能打断正在进行的匹配。
  const ordered = [...markets].sort((a, b) => Number(!!b.active.length) - Number(!!a.active.length));
  for (const { reportId, product, eligible: countries } of ordered) {
    if (!countries.length) continue;
    const report = reports.find((r) => r.id === reportId)!;
    const selected = targets.filter(
      ({ data }) =>
        data['reportId'] === report.id &&
        data['reportVersion'] === report.version &&
        data['state'] === 'ACTIVE' &&
        countries.includes(scopeText(data['countryCode'])),
    );
    const marketLink = '/market?' + new URLSearchParams({ company: companyId, report: report.id });
    if (canWrite) {
      const codes = selected.map((t) => scopeText(t.data['countryCode']));
      const counts = new Map(codes.map((code) => [code, 0]));
      let first: ReturnType<typeof leadTableBlock> = null;
      const seen = new Set<string>();
      for (const latest of jobs.filter((j) => j.marketAnalysisId === report.id)) {
        if (!codes.length) break;
        const leads = await repository.listDiscoveryLeads(principal, latest.id);
        const reviews = await repository.listWorkspaceRecords(principal, companyId, 'BUYER_REVIEW', latest.id + ':');
        const candidates = leads.filter(
          (lead) =>
            codes.includes(lead.countryCode) &&
            ['CANDIDATE', 'QUALIFIED'].includes(lead.status) &&
            buyerReviewOf(reviews, latest.id, lead.id).status !== 'DEFERRED' &&
            !seen.has(lead.id),
        );
        for (const lead of candidates) {
          counts.set(lead.countryCode, counts.get(lead.countryCode)! + 1);
          seen.add(lead.id);
        }
        if (!first && candidates.length) first = leadTableBlock(candidates, reviews);
      }
      const progress = codes
        .map((code) => (directory.find((place) => place.code === code)?.name ?? code) + ' ' + counts.get(code) + ' 家候选')
        .join('，');
      if (first)
        return guide('筛选候选买家', progress + '。核对身份和采购依据后，再将合适的企业加入工作台。', {
          kind: 'review',
          block: first,
          label: '查看候选买家',
        });
      if (selected.length > 1)
        return guide('在已选市场找买家', progress + '。可以分市场匹配，稍后再筛选。', {
          kind: 'draft',
          text: '请在已确认市场 ' + codes.join('、') + ' 分别为「' + product + '」匹配候选买家，优先复用已有结果。',
          label: '填写多市场匹配任务',
        });
      if (selected.length === 1) {
        const target = await matchingTarget(repository, principal, companyId, { id: selected[0]!.id }).catch((error: unknown) => {
          if (!(error instanceof AppError) || error.statusCode >= 500) throw error;
          return null;
        });
        if (target) {
          const name = directory.find((place) => place.code === target.countryCode)?.name ?? target.countryCode;
          return guide('在已选市场找买家', `已为「${product}」选定${name}。可先用已有匹配结果，再补查新的公开采购线索。`, {
            kind: 'draft',
            text: `请在已确认的${name}市场，为「${product}」准备买家候选，优先复用已有结果，只匹配当前选定范围。`,
            label: '填写找买家任务',
          });
        }
      }
      const block = targetMarketSelectorBlock(report, [], targets);
      if (block && Array.isArray(block.props['markets'])) {
        const available = block.props['markets'].filter((item) => countries.includes(item.countryCode));
        block.props['markets'] = available;
        if (available.length)
          return guide('选一个市场先试', `「${product}」的市场研究已就绪。先选一个有公开依据的国家，再找可能采购该产品的企业。`, {
            kind: 'review',
            block,
            label: '选择目标市场',
          });
      }
    }
    return guide('查看市场研究', `「${product}」已有市场报告，可查看各地需求和公开来源。`, {
      kind: 'link',
      to: marketLink,
      label: '打开市场报告',
    });
  }

  if (canWrite && reports.length) {
    const report = markets[0]!;
    const reason = report.countries.map((row) => row.code + ' ' + row.reason).join('，') || '缺少可核验的目标市场资料';
    return guide('补充市场依据', '已保留原报告。' + reason, {
      kind: 'draft',
      label: '按缺项补查',
      text: '请沿用报告 ' + report.reportId + ' 的产品和范围，核对已查询的来源，补查以下问题并保留原报告。' + reason,
    });
  }
  if (canWrite)
    return guide('研究哪里值得开发', '已具备至少一款产品和用途的依据。可以让助手先比较公开贸易和采购资料，再由你选择目标市场。', {
      kind: 'draft',
      text:
        products.length === 1
          ? `请研究「${products[0]}」适合开发哪些国家，给我有公开来源的候选市场，等我选择后再找买家。`
          : '请先列出有资料依据的产品，让我选择本次研究的产品，再比较可能的目标市场。',
      label: '填写市场研究任务',
    });
  return guide('查看客户和进展', '团队的客户记录和跟进安排可在经营看板查看。', {
    kind: 'link',
    to: '/portfolio?' + new URLSearchParams({ company: companyId }),
    label: '打开经营看板',
  });
}
