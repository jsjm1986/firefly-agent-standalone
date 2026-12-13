/**
 * 业务 UI 组件注册表条目（契约 5.1，v1）。
 *
 * 业务语义对齐萤火 AI 闭环：企业画像 → 全球市场 → 精准获客 → 客户经营 → 统一会话 → 内容/复盘。
 * 每个 description 是给模型看的决策性中文描述。
 */
import { z } from 'zod';
import type { ComponentDef } from '../ui.js';

/** 客户经营阶段（对齐旧系统 account-queue）。 */
const customerStage = z
  .enum(['VERIFY', 'FIRST_TOUCH', 'REPLY', 'FOLLOW', 'OPPORTUNITY', 'ENGAGED', 'CLOSED'])
  .describe(
    '客户阶段：VERIFY 待核实 / FIRST_TOUCH 待首触 / REPLY 有回复 / FOLLOW 跟进中 / OPPORTUNITY 商机 / ENGAGED 已成交 / CLOSED 已关闭',
  );

/** CompanyProfileSummary：企业画像摘要。 */
const companyProfileSummary: ComponentDef = {
  name: 'CompanyProfileSummary',
  description:
    '展示本企业的画像摘要：主营产品、行业、规模、优势等。画像分析完成后用它呈现结论；需要复核具体断言时用 ClaimReviewList，需要展示证据用 EvidenceList。',
  propsSchema: z.object({
    /** 企业名称。 */
    companyName: z.string().describe('企业名称'),
    /** 所属行业（中文），如「玻璃绝缘子制造」。 */
    industry: z.string().optional().describe('所属行业（中文）'),
    /** 企业规模描述，如「员工 200-500 人」。 */
    scale: z.string().optional().describe('企业规模描述'),
    /** 主营产品列表。 */
    mainProducts: z.array(z.string()).optional().describe('主营产品列表'),
    /** 核心优势列表。 */
    strengths: z.array(z.string()).optional().describe('核心优势列表'),
    /** 画像完整度评分 0-100。 */
    completenessScore: z.number().min(0).max(100).optional().describe('画像完整度评分 0-100'),
    /** 一句话画像总结（中文）。 */
    summary: z.string().optional().describe('一句话画像总结'),
  }),
  interactive: false,
};

/** ClaimReviewList：画像断言复核列表（interactive）。 */
const claimReviewList: ComponentDef = {
  name: 'ClaimReviewList',
  description:
    '展示企业画像中待人工复核的断言列表，用户可逐条批准或驳回（发出 approve-claim / reject-claim 动作）。画像分析生成断言后必须用它引导复核；全部复核完后不要重复展示。',
  propsSchema: z.object({
    /** 断言列表。 */
    claims: z
      .array(
        z.object({
          /** 断言 id，复核动作回传用。 */
          claimId: z.string().describe('断言 id'),
          /** 断言所属字段（中文），如「主营产品」。 */
          field: z.string().describe('断言所属字段（中文）'),
          /** 断言内容（中文），如「主营产品为玻璃绝缘子」。 */
          value: z.string().describe('断言内容（中文）'),
          /** 模型置信度。 */
          confidence: z.enum(['high', 'medium', 'low']).describe('模型置信度'),
          /** 复核状态。 */
          status: z.enum(['pending', 'approved', 'rejected', 'superseded', 'expired']).describe('复核状态'),
          /** 证据来源说明（可选），如「官网首页」。 */
          source: z.string().optional().describe('证据来源说明'),
          sourceId: z.string().uuid().optional(),
          companyId: z.string().uuid().optional(),
          product: z.string().optional(),
          evidenceExcerpt: z.string().optional(),
          evidenceOrdinal: z.number().int().nonnegative().optional(),
          expiresOn: z.string().optional(),
          inherited: z.boolean().optional(),
          sensitive: z.boolean().optional(),
          publicSearchEligible: z.boolean().optional(),
          publicSearchTerm: z.string().optional(),
        }),
      )
      .min(1),
  }),
  interactive: true,
};

/** EvidenceList：证据列表。 */
const evidenceList: ComponentDef = {
  name: 'EvidenceList',
  description: '展示支撑画像断言或市场结论的证据列表（来源摘录）。需要向用户证明结论有据可依时使用；单纯展示结论不需要它。',
  propsSchema: z.object({
    /** 证据条目列表。 */
    evidence: z
      .array(
        z.object({
          /** 证据标题（中文），如「官网关于我们页面」。 */
          title: z.string().describe('证据标题（中文）'),
          /** 来源 URL（可选）。 */
          url: z.string().optional().describe('来源 URL'),
          /** 摘录原文。 */
          excerpt: z.string().describe('摘录原文'),
          /** 来源类型，如 website / document / screenshot。 */
          sourceType: z.string().optional().describe('来源类型'),
          /** 采集时间 ISO（可选）。 */
          capturedAt: z.string().optional().describe('采集时间 ISO'),
        }),
      )
      .min(1),
  }),
  interactive: false,
};

/** MarketComparisonTable：市场对比表。 */
const marketComparisonTable: ComponentDef = {
  name: 'MarketComparisonTable',
  description:
    '对比多个目标国家/地区市场的关键指标（进口规模、增长率、竞争度、匹配度）。市场研究完成后用它呈现对比结论；需要用户选定目标市场时配合 TargetMarketSelector。',
  propsSchema: z.object({
    /** 市场对比行。 */
    markets: z
      .array(
        z.object({
          /** 国家/地区代码，如 DE、US。 */
          countryCode: z.string().describe('国家/地区代码'),
          /** 国家/地区中文名。 */
          countryName: z.string().describe('国家/地区中文名'),
          /** 进口规模展示文本（可选），如「3.2 亿美元/年」。 */
          importScale: z.string().optional().describe('进口规模展示文本'),
          /** 增长率展示文本（可选），如「+8.5%」。 */
          growthRate: z.string().optional().describe('增长率展示文本'),
          /** 竞争度描述（可选），如「高（中国供应商密集）」。 */
          competition: z.string().optional().describe('竞争度描述'),
          /** 匹配度评分 0-100。 */
          matchScore: z.number().min(0).max(100).optional().describe('有评分依据时提供匹配度'),
          /** 推荐理由（中文，可选）。 */
          reason: z.string().optional().describe('推荐理由（中文）'),
          /** 风险提示（中文，可选）。 */
          risk: z.string().optional().describe('风险提示（中文）'),
        }),
      )
      .min(1),
    /** 数据统计周期说明（可选），如「2023 全年」。 */
    period: z.string().optional().describe('数据统计周期说明'),
  }),
  interactive: false,
};

/** TargetMarketSelector：目标市场选择器与已保存目标管理（interactive）。 */
const targetMarketSelector: ComponentDef = {
  name: 'TargetMarketSelector',
  description:
    '让用户从候选市场中勾选目标市场（发出 select-markets 动作，payload 含选中的 countryCode 列表），并展示已保存目标市场清单。已保存市场带 ACTIVE/PAUSED 状态；暂停/恢复按钮发出 set-target-market-status 动作，payload 为 { targetMarketId, status }。市场对比完成、需要用户拍板或管理目标市场时使用。',
  propsSchema: z.object({
    /** 候选市场列表。 */
    markets: z
      .array(
        z.object({
          /** 国家/地区代码。 */
          countryCode: z.string().describe('国家/地区代码'),
          /** 国家/地区中文名。 */
          countryName: z.string().describe('国家/地区中文名'),
          /** 匹配度评分 0-100。 */
          matchScore: z.number().min(0).max(100).optional().describe('有评分依据时提供匹配度'),
          /** 推荐理由（中文）。 */
          reason: z.string().optional().describe('推荐理由（中文）'),
          /** 是否默认勾选。 */
          selected: z.boolean().optional().describe('是否默认勾选'),
          /** 已保存目标市场 id（该候选已被圈定时提供）。 */
          targetMarketId: z.string().optional().describe('已保存目标市场 id'),
          /** 已保存目标市场状态。 */
          status: z.enum(['ACTIVE', 'PAUSED']).optional().describe('目标市场状态：ACTIVE 开发中 / PAUSED 已暂停'),
        }),
      )
      .min(1),
    /** 已保存目标市场清单（含暂停项），用于管理视图。 */
    targetMarkets: z
      .array(
        z.object({
          /** 目标市场 id，set-target-market-status 回传用。 */
          targetMarketId: z.string().describe('目标市场 id'),
          /** 国家/地区代码。 */
          countryCode: z.string().describe('国家/地区代码'),
          /** 国家/地区中文名。 */
          countryName: z.string().describe('国家/地区中文名'),
          /** 目标市场状态。 */
          status: z.enum(['ACTIVE', 'PAUSED']).describe('目标市场状态：ACTIVE 开发中 / PAUSED 已暂停'),
          /** 圈定时使用的产品。 */
          product: z.string().optional().describe('圈定时使用的产品'),
          /** HS 编码（可选）。 */
          hsCode: z.string().optional().describe('HS 编码'),
          /** 买方类型列表（可选）。 */
          buyerSegments: z.array(z.string()).optional().describe('买方类型列表'),
          /** 来源市场报告 id（可选）。 */
          reportId: z.string().optional().describe('来源市场报告 id'),
          /** 来源市场报告版本（可选）。 */
          reportVersion: z.number().optional().describe('来源市场报告版本'),
        }),
      )
      .optional()
      .describe('已保存目标市场清单'),
    /** 候选市场来源研究版本 id；select-markets 动作应原样回传，缺少版本须重新打开报告。 */
    companyId: z.string().optional().describe('报告所属企业 id'),
    buyerSegments: z.array(z.string()).optional().describe('报告中的目标买家类型'),
    archiveAvailable: z.boolean().optional().describe('此报告可使用企业归档买家资料'),
    reportId: z.string().optional().describe('候选市场来源研究版本 id'),
    /** 候选市场来源研究版本号（可选）。 */
    reportVersion: z.number().optional().describe('候选市场来源研究版本号'),
  }),
  interactive: true,
};

/** LeadTable：获客线索表（interactive）。 */
const leadTable: ComponentDef = {
  name: 'LeadTable',
  description:
    '展示获客发现的潜在客户线索列表，用户可勾选导入工作台（发出 import-leads 动作）。每条线索可带筛选状态；行内暂缓/恢复按钮发出 upsert-buyer-review 动作，payload 为 { jobId, leadId, status, reason? }，reason 只能选「产品不匹配 / 主体待核实 / 已有合作方 / 时机未到」。获客任务完成后用它呈现结果；已导入工作台的客户用 CustomerTable。',
  propsSchema: z.object({
    title: z.string().optional().describe('历史匹配时展示产品和原批次日期'),
    /** 线索列表。 */
    leads: z
      .array(
        z.object({
          /** 线索 id，导入动作回传用。 */
          leadId: z.string().describe('线索 id'),
          /** 获客批次 id，买家复核动作回传用。 */
          jobId: z.string().optional().describe('获客批次 id'),
          /** 公司名。 */
          companyName: z.string().describe('公司名'),
          /** 国家/地区（中文）。 */
          country: z.string().describe('国家/地区（中文）'),
          /** 官网（可选）。 */
          website: z.string().optional().describe('官网'),
          /** 匹配理由（中文），如「玻璃绝缘子进口商，年进口额 X」。 */
          matchReason: z.string().optional().describe('匹配理由（中文）'),
          /** 匹配评分 0-100（可选）。 */
          score: z.number().min(0).max(100).optional().describe('匹配评分 0-100'),
          /** 画像匹配分 0-100（可选，与获客研究字段 fitScore 对齐）。 */
          fitScore: z.number().min(0).max(100).optional().describe('画像匹配分 0-100'),
          /** 近期采购/项目意向分 0-100（可选）。 */
          intentScore: z.number().min(0).max(100).optional().describe('近期意向分 0-100'),
          /** 公开触达入口可达分 0-100（可选）。 */
          reachabilityScore: z.number().min(0).max(100).optional().describe('可触达分 0-100'),
          /** 买家类型/供应链角色（可选）。 */
          buyerType: z.string().optional().describe('买家类型或供应链角色'),
          /** 支撑该买家研究结论的证据条数（可选）。 */
          evidenceCount: z.number().int().min(0).optional().describe('买家研究证据条数'),
          identityPending: z.boolean().optional().describe('企业主体待核实，需要补查后才可导入'),
          evidence: z.array(z.object({ title: z.string(), url: z.string(), excerpt: z.string() })).optional(),
          verifiedContacts: z.array(z.object({ name: z.string(), role: z.string(), source: z.string(), excerpt: z.string() })).optional(),
          outcome: z.enum(['NO_FIT', 'BAD_CONTACT', 'NOT_NOW', 'QUALIFIED', 'RFQ']).optional(),
          /** 是否默认勾选。 */
          selected: z.boolean().optional().describe('是否默认勾选'),
          /** 买家筛选状态。 */
          reviewStatus: z.enum(['OPEN', 'DEFERRED']).optional().describe('买家筛选状态：OPEN 待筛选 / DEFERRED 已暂缓'),
          /** 暂缓原因。 */
          reviewReason: z.enum(['产品不匹配', '主体待核实', '已有合作方', '时机未到']).optional().describe('买家暂缓原因'),
        }),
      )
      .min(1),
  }),
  interactive: true,
};

/** CustomerCard：单个客户摘要卡片。 */
const customerCard: ComponentDef = {
  name: 'CustomerCard',
  description:
    '展示单个客户的摘要卡片：公司名、国家、阶段、最近动态。对话中提及某个具体客户时用它快速呈现；多个客户用 CustomerTable，完整详情用 CustomerDetailPanel。',
  propsSchema: z.object({
    /** 客户 id。 */
    customerId: z.string().describe('客户 id'),
    /** 公司名。 */
    companyName: z.string().describe('公司名'),
    /** 国家/地区（中文）。 */
    country: z.string().optional().describe('国家/地区（中文）'),
    /** 客户阶段。 */
    stage: customerStage,
    /** 最近动态摘要（中文，可选）。 */
    lastActivity: z.string().optional().describe('最近动态摘要'),
    /** 下一步建议（中文，可选）。 */
    nextAction: z.string().optional().describe('下一步建议（中文）'),
  }),
  interactive: false,
};

/** CustomerTable：客户列表（interactive）。 */
const customerTable: ComponentDef = {
  name: 'CustomerTable',
  description:
    '展示工作台客户列表（按阶段/优先级），用户点击行可查看详情（发出 open-customer 动作）。回答「今天该做什么」「客户队列」类问题时用它呈现队列。',
  propsSchema: z.object({
    /** 客户行列表。 */
    customers: z
      .array(
        z.object({
          /** 客户 id，行点击动作回传用。 */
          customerId: z.string().describe('客户 id'),
          /** 公司名。 */
          companyName: z.string().describe('公司名'),
          /** 国家/地区（中文）。 */
          country: z.string().optional().describe('国家/地区（中文）'),
          /** 客户阶段。 */
          stage: customerStage,
          /** 优先级或排序分（可选，越大越靠前）。 */
          priority: z.number().optional().describe('优先级分值'),
          /** 最近动态摘要（中文，可选）。 */
          lastActivity: z.string().optional().describe('最近动态摘要'),
          /** 下一步建议（中文，可选）。 */
          nextAction: z.string().optional().describe('下一步建议'),
        }),
      )
      .min(1),
    /** 列表标题（可选），如「今日优先队列」。 */
    title: z.string().optional().describe('列表标题'),
  }),
  interactive: true,
};

/** CustomerDetailPanel：客户详情面板。 */
const customerDetailPanel: ComponentDef = {
  name: 'CustomerDetailPanel',
  description:
    '展示单个客户的完整详情：基本信息、结构化客户记忆（类别/key/内容/来源/时间）、阶段、历史互动要点。用户深入了解某个客户时使用；注意它不含编辑能力，编辑通过对话或确定性界面完成。',
  propsSchema: z.object({
    /** 客户 id。 */
    customerId: z.string().describe('客户 id'),
    /** 公司名。 */
    companyName: z.string().describe('公司名'),
    /** 国家/地区（中文）。 */
    country: z.string().optional().describe('国家/地区（中文）'),
    /** 官网（可选）。 */
    website: z.string().optional().describe('官网'),
    /** 客户阶段。 */
    stage: customerStage,
    /** 联系人列表（可选）。 */
    contacts: z
      .array(
        z.object({
          name: z.string().describe('联系人姓名'),
          role: z.string().optional().describe('职务'),
          email: z.string().optional().describe('邮箱'),
        }),
      )
      .optional()
      .describe('联系人列表'),
    /** 客户触达渠道列表（可选）：来自客户档案的已登记渠道，value 为邮箱/网址/号码。 */
    channels: z
      .array(
        z.object({
          /** 渠道类型，如 EMAIL / LINKEDIN / FACEBOOK / WHATSAPP / WEBSITE。 */
          type: z.string().describe('渠道类型'),
          /** 渠道值：邮箱地址、社媒链接、WhatsApp 号码或官网地址。 */
          value: z.string().describe('渠道值'),
          /** 核验状态，如 UNVERIFIED / OPERATOR_CONFIRMED / VERIFIED。 */
          verificationStatus: z.string().describe('渠道核验状态'),
          /** 确认人用户 id 或展示名（可选；只有系统记录确认人时提供）。 */
          confirmedBy: z.string().optional().describe('渠道确认人'),
        }),
      )
      .optional()
      .describe('客户触达渠道列表'),
    /** 客户记忆/备注要点（中文列表，可选）。 */
    memoryNotes: z.array(z.string()).optional().describe('客户记忆要点'),
    /** 结构化客户记忆条目（可选）：kind 已中文化，content 为确认内容，source 指向来源消息或摘录。 */
    memories: z
      .array(
        z.object({
          /** 记忆条目 key（幂等键）。 */
          key: z.string().describe('记忆条目 key'),
          /** 记忆类别（中文），如「需求」「异议」「采购周期」。 */
          kind: z.string().describe('记忆类别（中文）'),
          /** 记忆内容。 */
          content: z.string().describe('记忆内容'),
          /** 来源消息或证据摘录（可选）。 */
          source: z.string().optional().describe('来源消息或证据摘录'),
          /** 记录时间展示文本或 ISO（可选）。 */
          createdAt: z.string().optional().describe('记录时间'),
          /** 到期时间展示文本或 ISO（可选）。 */
          dueAt: z.string().optional().describe('到期时间'),
        }),
      )
      .optional()
      .describe('结构化客户记忆条目'),
    /** 历史互动（可选）。兼容中文摘要字符串；结构化条目优先使用 direction/channelType/summary/at。 */
    interactions: z
      .array(
        z.union([
          z.string().describe('历史互动中文摘要'),
          z.object({
            /** 往来方向：INBOUND 客户发来；OUTBOUND 我方发出。 */
            direction: z.enum(['INBOUND', 'OUTBOUND']).describe('往来方向'),
            /** 渠道类型，如 EMAIL / LINKEDIN / WHATSAPP。 */
            channelType: z.string().optional().describe('互动渠道类型'),
            /** 本次互动摘要（中文）。 */
            summary: z.string().describe('互动摘要'),
            /** 发生时间 ISO 或展示文本。 */
            at: z.string().describe('互动发生时间'),
          }),
        ]),
      )
      .optional()
      .describe('历史互动摘要或结构化互动列表'),
  }),
  interactive: false,
};

/** ConversationTimeline：会话时间线。 */
const conversationTimeline: ComponentDef = {
  name: 'ConversationTimeline',
  description:
    '展示与某个客户的历史会话时间线（邮件/社媒等渠道的来回复）。消息应同时携带 originalText 原文与 chineseText 中文理解（若都存在），主展示文本 content 通常为中文；用户问「和 X 聊到哪了」时用它呈现；不要把当前对话本身放进去。',
  propsSchema: z.object({
    /** 客户公司名（可选，用于标题）。 */
    customerName: z.string().optional().describe('客户公司名'),
    /** 消息列表，按时间顺序。 */
    messages: z
      .array(
        z.object({
          /** 方向：inbound 客户发来；outbound 我方发出。 */
          direction: z.enum(['inbound', 'outbound']).describe('消息方向'),
          /** 消息正文（主展示文本，通常为中文理解）。 */
          content: z.string().describe('消息正文（主展示文本）'),
          /** 往来原文（可选）。 */
          originalText: z.string().optional().describe('往来原文'),
          /** 中文理解/翻译（可选）。 */
          chineseText: z.string().optional().describe('中文理解或翻译'),
          /** 时间 ISO 或展示文本。 */
          at: z.string().describe('时间'),
          /** 渠道（可选），如 email / whatsapp。 */
          channel: z.string().optional().describe('渠道'),
          /** 状态（可选），如 已送达 / 已读。 */
          status: z.string().optional().describe('状态'),
        }),
      )
      .min(1),
  }),
  interactive: false,
};

/** OutreachDraftEditor：触达草稿卡片（interactive）。 */
const outreachDraftEditor: ComponentDef = {
  name: 'OutreachDraftEditor',
  description:
    '展示一封触达/回复草稿（首次触达或会话回复），用户可批准、编辑、标记已复制（发出 review-draft / edit-draft / mark-copied 动作）。草稿状态机为 DRAFT→REVIEWED→COPIED→EXECUTED。生成草稿后必须用它呈现，并尽量携带 rationale 生成依据、warnings 复核警告与 basis 通信摘要/下一步/缺失信息等草稿依据。',
  propsSchema: z.object({
    /** 草稿 id，动作回传用。 */
    draftId: z.string().describe('草稿 id'),
    /** 目标客户公司名。 */
    customerName: z.string().optional().describe('目标客户公司名'),
    /** 邮件主题（可选）。 */
    subject: z.string().optional().describe('邮件主题'),
    /** 草稿正文。 */
    body: z.string().describe('草稿正文'),
    /** 正文语言代码，如 en / de / zh。 */
    language: z.string().describe('正文语言代码'),
    /** 草稿状态。 */
    status: z
      .enum(['DRAFT', 'REVIEWED', 'COPIED', 'SENDING', 'EXECUTED', 'EXPIRED'])
      .describe('草稿状态：DRAFT 待复核 / REVIEWED 已复核 / COPIED 已复制 / EXECUTED 已执行 / EXPIRED 已过期'),
    /** 草稿用途说明（可选），如「首次触达」「会话回复」。 */
    purpose: z.string().optional().describe('草稿用途说明'),
    /** 生成依据列表（中文）。 */
    rationale: z.array(z.string()).optional().describe('生成依据列表'),
    /** 复核警告列表（中文）。 */
    warnings: z.array(z.string()).optional().describe('复核警告列表'),
    /** 草稿依据详情。 */
    basis: z
      .object({
        /** 会话/通信摘要（回复草稿）。 */
        communicationSummary: z.string().optional().describe('通信摘要'),
        /** 仍缺失的信息列表。 */
        missingInformation: z.array(z.string()).optional().describe('缺失信息列表'),
        /** 模型建议的下一步动作。 */
        recommendedNextAction: z.string().optional().describe('建议下一步动作'),
        /** 引用的企业事实主张 id 列表。 */
        evidenceClaimIds: z.array(z.string()).optional().describe('引用事实主张 id 列表'),
      })
      .optional()
      .describe('草稿依据详情'),
    /** 草稿版本号（可选）。 */
    version: z.number().optional().describe('草稿版本号'),
    /** 渠道类型（可选），如 EMAIL / LINKEDIN。 */
    channelType: z.string().optional().describe('渠道类型'),
    /** 创建时间展示文本或 ISO（可选）。 */
    createdAt: z.string().optional().describe('创建时间'),
    emailKind: z.enum(['outreach', 'reply']).optional(),
  }),
  interactive: true,
};

/** FollowUpList：跟进清单（interactive）。 */
const followUpList: ComponentDef = {
  name: 'FollowUpList',
  description:
    '展示待办跟进任务列表（到期时间、客户、建议动作），用户可标记完成（发出 complete-followup 动作）。回答「今天要跟进谁」时用它。',
  propsSchema: z.object({
    /** 跟进任务列表。 */
    followUps: z
      .array(
        z.object({
          /** 跟进任务 id，完成动作回传用。 */
          followUpId: z.string().describe('跟进任务 id'),
          /** 客户公司名。 */
          customerName: z.string().describe('客户公司名'),
          /** 到期时间（ISO 或中文展示文本）。 */
          dueAt: z.string().describe('到期时间'),
          /** 建议动作（中文），如「发送第二封跟进邮件」。 */
          suggestedAction: z.string().optional().describe('建议动作（中文）'),
          /** 状态：pending 待办；done 已完成；overdue 已逾期。 */
          status: z.enum(['pending', 'done', 'overdue']).describe('任务状态'),
          /** 备注（可选）。 */
          note: z.string().optional().describe('备注'),
        }),
      )
      .min(1),
    /** 列表标题（可选），如「本周待跟进」。 */
    title: z.string().optional().describe('列表标题'),
  }),
  interactive: true,
};

/** OpportunityChecklist：商机评估清单。 */
const opportunityChecklist: ComponentDef = {
  name: 'OpportunityChecklist',
  description:
    '展示商机门槛评估清单：哪些条件已满足、哪些未满足，以及是否达到建商机门槛。评估客户是否能立项为商机时使用；只有 eligible 才能创建商机。',
  propsSchema: z.object({
    companyId: z.string().uuid().optional(),
    customerId: z.string().uuid().optional(),
    opportunityId: z.string().uuid().optional(),
    /** 客户公司名（可选）。 */
    customerName: z.string().optional().describe('客户公司名'),
    /** 评估项列表。 */
    items: z
      .array(
        z.object({
          /** 评估项 key。 */
          key: z.string().describe('评估项 key'),
          /** 评估项名称（中文），如「有明确采购意向」。 */
          label: z.string().describe('评估项名称（中文）'),
          /** 是否满足。 */
          met: z.boolean().describe('是否满足'),
          /** 补充说明（可选）。 */
          detail: z.string().optional().describe('补充说明'),
        }),
      )
      .min(1),
    /** 是否达到商机门槛。 */
    eligible: z.boolean().describe('是否达到商机门槛'),
    /** 总体结论（中文，可选）。 */
    conclusion: z.string().optional().describe('总体结论（中文）'),
  }),
  interactive: false,
};

/** QuotationIssues：报价问题清单。 */
const quotationIssues: ComponentDef = {
  name: 'QuotationIssues',
  description:
    '展示报价校验发现的问题清单（错误/警告/提示）。报价计算与校验是确定性逻辑；用户询问报价问题时用它呈现结果，不要自己编造校验结论。',
  propsSchema: z.object({
    /** 报价单 id（可选）。 */
    quotationId: z.string().optional().describe('报价单 id'),
    /** 问题列表。 */
    issues: z
      .array(
        z.object({
          /** 严重级别：error 必须修复；warning 建议处理；info 提示。 */
          severity: z.enum(['error', 'warning', 'info']).describe('严重级别'),
          /** 问题码（可选），如 MISSING_INSURANCE。 */
          code: z.string().optional().describe('问题码'),
          /** 问题描述（中文）。 */
          message: z.string().describe('问题描述（中文）'),
          /** 关联字段（可选），如「保费率」。 */
          field: z.string().optional().describe('关联字段'),
        }),
      )
      .min(1),
  }),
  interactive: false,
};

/** DocumentChecklist：贸易单证清单。 */
const documentChecklist: ComponentDef = {
  name: 'DocumentChecklist',
  description:
    '展示一笔交易/报价所需的贸易单证清单及准备状态（按 Incoterm 等规则计算），每项可带前端跳转链接 url 与最近生成时间。报价版本输出时应附上该清单，帮助用户继续生成或下载单证。',
  propsSchema: z.object({
    /** 单证列表。 */
    documents: z
      .array(
        z.object({
          /** 单证名称（中文），如「商业发票」。 */
          name: z.string().describe('单证名称（中文）'),
          /** 单证类型机器码（可选），如 QUOTATION / PI / INVOICE / PACKING / CONTRACT。 */
          documentType: z.string().optional().describe('单证类型机器码'),
          /** 是否必需。 */
          required: z.boolean().describe('是否必需'),
          /** 状态：missing 缺失；pending 准备中；ready 已就绪。 */
          status: z.enum(['missing', 'pending', 'ready']).describe('准备状态'),
          /** 备注（可选）。 */
          note: z.string().optional().describe('备注'),
          /** 跳转/下载链接（可选，前端路由或绝对 URL）。 */
          url: z.string().optional().describe('跳转或下载链接'),
          /** 最近生成/更新时间（可选）。 */
          updatedAt: z.string().optional().describe('最近生成或更新时间'),
        }),
      )
      .min(1),
    /** 关联贸易术语（可选），如 CIF。 */
    incoterm: z.string().optional().describe('贸易术语'),
    /** 关联报价单或订单 id（可选）。 */
    refId: z.string().optional().describe('关联单据 id'),
  }),
  interactive: false,
};

/** ContentProjectCard：内容项目卡。 */
const contentProjectCard: ComponentDef = {
  name: 'ContentProjectCard',
  description:
    '展示一个内容营销项目（文章/社媒贴/视频脚本等）的完整卡片：类型、状态、摘要、中文正文、本地化标题与正文、CTA、复核警告、视频分镜和版本信息。内容生成完成后必须尽量全量装配这些字段；多个项目可多次输出或用 DataTable。',
  propsSchema: z.object({
    /** 内容项目 id。 */
    projectId: z.string().describe('内容项目 id'),
    /** 标题。 */
    title: z.string().describe('标题'),
    /** 内容类型（中文），如「博客文章」「LinkedIn 帖子」。 */
    contentType: z.string().describe('内容类型（中文）'),
    /** 状态（中文或机器码），如 draft / published。 */
    status: z.string().describe('状态'),
    /** 内容摘要（可选）。 */
    summary: z.string().optional().describe('内容摘要'),
    /** 最近更新时间（可选）。 */
    updatedAt: z.string().optional().describe('最近更新时间'),
    /** 本地化标题（可选）。 */
    localizedTitle: z.string().optional().describe('本地化标题'),
    /** 中文正文全文（可选）。 */
    chineseBody: z.string().optional().describe('中文正文全文'),
    /** 本地化正文全文（可选）。 */
    localizedBody: z.string().optional().describe('本地化正文全文'),
    /** 行动号召全文（可选）。 */
    callToAction: z.string().optional().describe('行动号召'),
    /** 复核警告列表（可选）。 */
    warnings: z.array(z.string()).optional().describe('复核警告列表'),
    /** 视频/视觉分镜（可选）。 */
    storyboard: z
      .array(
        z.object({
          order: z.number().int().optional().describe('分镜顺序'),
          durationSeconds: z.number().optional().describe('时长（秒）'),
          visual: z.string().optional().describe('画面说明'),
          onScreenText: z.string().optional().describe('屏幕文案'),
          voiceover: z.string().optional().describe('旁白'),
        }),
      )
      .optional()
      .describe('分镜列表'),
    /** 内容版本号（可选）。 */
    version: z.number().optional().describe('内容版本号'),
    /** 目标语言（可选）。 */
    targetLanguage: z.string().optional().describe('目标语言'),
    /** 目标受众（可选）。 */
    audience: z.string().optional().describe('目标受众'),
    /** 视觉简报（可选）。 */
    visualBrief: z.string().optional().describe('视觉简报'),
    /** 父版本项目 id（可选）。 */
    parentProjectId: z.string().nullable().optional().describe('父版本项目 id'),
  }),
  interactive: false,
};

/** ReviewReportCard：复盘报告卡（interactive）。 */
const reviewReportCard: ComponentDef = {
  name: 'ReviewReportCard',
  description:
    '展示阶段性经营复盘报告：周期、管理层结论、亮点、问题、建议与可执行改进项。改进项的采纳/驳回按钮发出 decide-review-action 动作，payload 为 { actionId, decision }，decision 为 APPLIED 或 REJECTED。生成复盘后用它呈现完整结论；阶段流失与渠道回复率等聚合指标应配合 MetricRow/KeyValueGrid 输出。',
  propsSchema: z.object({
    /** 复盘周期（中文），如「2024 年 11 月」。 */
    period: z.string().describe('复盘周期（中文）'),
    /** 亮点列表（中文）。 */
    highlights: z.array(z.string()).describe('亮点列表'),
    /** 问题列表（中文）。 */
    problems: z.array(z.string()).describe('问题列表'),
    /** 建议列表（中文）。 */
    suggestions: z.array(z.string()).describe('建议列表'),
    /** 关键指标摘要（可选），如「回复率 12%」。 */
    metricsSummary: z.string().optional().describe('关键指标摘要'),
    /** 管理层结论（可选）。 */
    executiveConclusion: z.string().optional().describe('管理层结论'),
    /** 可决策的改进行动项（可选）。 */
    actions: z
      .array(
        z.object({
          /** 行动项 id，decide-review-action 回传用。 */
          actionId: z.string().describe('行动项 id'),
          /** 行动项标题（中文）。 */
          title: z.string().describe('行动项标题'),
          /** 行动项详情（可选）。 */
          detail: z.string().optional().describe('行动项详情'),
          /** 预期效果（可选）。 */
          expectedEffect: z.string().optional().describe('预期效果'),
          /** 当前状态。 */
          status: z.enum(['PROPOSED', 'APPLIED', 'REJECTED']).optional().describe('行动项状态'),
        }),
      )
      .optional()
      .describe('可决策改进行动项'),
  }),
  interactive: true,
};

/** IntegrationStatusList：集成状态列表。 */
const integrationStatusList: ComponentDef = {
  name: 'IntegrationStatusList',
  description: '展示第三方集成（邮箱/Zoho、模型供应商等）的连接状态。用户问集成配置情况时用它概览；具体配置引导用户去集成设置页完成。',
  propsSchema: z.object({
    /** 集成项列表。 */
    integrations: z
      .array(
        z.object({
          /** 集成 key，如 zoho-mail。 */
          key: z.string().describe('集成 key'),
          /** 集成名称（中文），如「Zoho 邮箱」。 */
          name: z.string().describe('集成名称（中文）'),
          /** 状态：connected 已连接；disconnected 未连接；error 异常。 */
          status: z.enum(['connected', 'disconnected', 'error']).describe('连接状态'),
          /** 补充说明（可选），如「上次同步于 10 分钟前」。 */
          detail: z.string().optional().describe('补充说明'),
        }),
      )
      .min(1),
  }),
  interactive: false,
};

/** TaskChecklist：任务清单（interactive）。 */
const taskChecklist: ComponentDef = {
  name: 'TaskChecklist',
  description:
    '展示一组可勾选/可决策的任务清单。默认用户勾选完成发出 complete-task 动作；若 completeAction 为 decide-opportunity-task，按钮 payload 为 { taskId, decision, result? }，decision 为 DONE 或 CANCELLED。商机协同任务必须使用该动作契约；系统级跟进任务用 FollowUpList。',
  propsSchema: z.object({
    /** 清单标题（可选），如「今日建议」。 */
    title: z.string().optional().describe('清单标题'),
    /** 任务决策动作名（可选，缺省按 complete-task 处理）。 */
    completeAction: z.string().optional().describe('任务决策动作名'),
    /** 任务列表。 */
    tasks: z
      .array(
        z.object({
          /** 任务 id（可选，缺省时回传 label 索引）。 */
          id: z.string().optional().describe('任务 id'),
          /** 任务描述（中文）。 */
          label: z.string().describe('任务描述（中文）'),
          /** 是否已完成。 */
          done: z.boolean().describe('是否已完成'),
          /** 补充说明（可选）。 */
          detail: z.string().optional().describe('补充说明'),
          /** 任务状态（可选），商机协同为 TODO / DONE / CANCELLED。 */
          status: z.enum(['TODO', 'DONE', 'CANCELLED']).optional().describe('任务状态'),
          /** 任务类型机器码（可选）。 */
          type: z.string().optional().describe('任务类型'),
          /** 到期时间（可选）。 */
          dueAt: z.string().optional().describe('到期时间'),
          /** 完成结果/备注（可选）。 */
          result: z.string().optional().describe('完成结果或备注'),
        }),
      )
      .min(1),
  }),
  interactive: true,
};

const sourceIntake: ComponentDef = {
  name: 'SourceIntake',
  description: '展示由会话附件入口启动的资料任务，包括文件检查、企业归属确认与画像复核。runId 来自已启动的真实任务。',
  propsSchema: z.object({ runId: z.string().uuid(), filename: z.string().min(1) }),
  interactive: true,
};

const profileClarification: ComponentDef = {
  name: 'ProfileClarification',
  description: '展示真实的企业画像澄清任务。用户可回复、补交附件或稍后处理。',
  propsSchema: z.object({ runId: z.string().uuid() }),
  interactive: true,
};

export const businessComponents: ComponentDef[] = [
  companyProfileSummary,
  claimReviewList,
  evidenceList,
  marketComparisonTable,
  targetMarketSelector,
  leadTable,
  customerCard,
  customerTable,
  customerDetailPanel,
  conversationTimeline,
  outreachDraftEditor,
  followUpList,
  opportunityChecklist,
  quotationIssues,
  documentChecklist,
  contentProjectCard,
  reviewReportCard,
  integrationStatusList,
  taskChecklist,
  sourceIntake,
  profileClarification,
];
