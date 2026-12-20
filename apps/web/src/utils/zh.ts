/**
 * 中文文案映射：状态机、阶段、角色、工作流、工具名等机器码 → 中文。
 * 所有用户可见文案一律中文（契约第 1 节）。
 */

/** 客户经营阶段（对齐 account-queue）。 */
export const CUSTOMER_STAGE_ZH: Record<string, string> = {
  VERIFY: '待核实',
  FIRST_TOUCH: '待首触',
  REPLY: '有回复',
  FOLLOW: '跟进中',
  OPPORTUNITY: '商机',
  ENGAGED: '已成交',
  CLOSED: '已关闭',
};

/** 商机阶段（对齐 opportunities.stage）。 */
export const OPPORTUNITY_STAGE_ZH: Record<string, string> = {
  NEED_DISCOVERY: '需求探明',
  NEED_CLARIFICATION: '需求澄清',
  TECHNICAL_VALIDATION: '技术确认',
  SOLUTION_COORDINATION: '方案协同',
  MUTUAL_ACTION: '双向推进',
};

/** 客户阶段颜色（克制：仅商机/成交用强调色，其余中性）。 */
export const CUSTOMER_STAGE_TONE: Record<string, string> = {
  VERIFY: 'default',
  FIRST_TOUCH: '#315f91',
  REPLY: '#96621c',
  FOLLOW: '#2f3e8f',
  OPPORTUNITY: '#96621c',
  ENGAGED: '#33704e',
  CLOSED: 'default',
};

/** run 状态机中文。 */
export const RUN_STATUS_ZH: Record<string, string> = {
  running: '正在执行',
  waiting_approval: '等待审批',
  waiting_input: '等待输入',
  waiting_tool: '等待后台结果',
  completed: '已完成',
  failed: '执行失败',
  cancelled: '已取消',
};

/** 工作流名中文（契约第 6 节 v1 工作流清单）。 */
export const WORKFLOW_ZH: Record<string, string> = {
  profile_analysis: '企业画像分析',
  frontier_explore_round: '公开渠道勘探',
  market_research: '市场研究',
  buyer_discovery: '精准获客',
  buyer_development: '市场研究与获客',
  buyer_enrichment: '买家与联系人补查',
  mailbox_triage: '来信处理',
  prepare_rfq: '询盘处理',
  outreach_generate: '触达草稿生成',
  conversation_reply: '会话回复生成',
  followup_refresh: '跟进计划刷新',
  opportunity_assess: '商机评估',
  review_generate: '经营复盘',
  content_generate: '内容生成',
  source_extraction: '资料提取',
  screenshot_parse: '截图解析',
  email_sync: '邮箱同步',
  autopilot_cycle: '自动托管巡检',
  outreach_batch: '批量触达准备',
  profile_clarification: '企业画像补充澄清',
  profile_gap_reminder: '企业资料待补提醒',
};

/** 工作流步骤 ID → 中文。步骤 ID 常带动态后缀（如 inspect-buyer-001、persist-draft-x），
 * 解析时先精确匹配，再按前缀递减匹配——见 resolveStepZh。 */
export const STEP_ZH: Record<string, string> = {
  'call-model': 'AI 正在思考撰写',
  'load-context': '读取企业资料与往来背景',
  'load-company-facts': '核对已批准的企业事实',
  'load-buyer-assessment': '读取买家评估结论',
  'load-connection': '检查邮箱与通道连通状态',
  'load-inquiry': '读取客户来信内容',
  'validate-persist': '校验并保存结果',
  validate: '校验生成内容',
  persist: '保存结果',
  'persist-if-create': '保存结果',
  audit: '留存操作审计记录',
  'audit-materials': '留存素材操作审计',
  'audit-outreach-batch': '留存触达批次审计',
  'audit-followup-refresh': '留存跟进刷新审计',
  'archive-data': '归档数据',
  'archive-persist': '保存归档',
  'unpack-archive': '解包数据归档',
  'analyze-followup': '分析跟进时机',
  'check-approved-claims': '核对已批准事实',
  'check-materials-permission': '核对素材使用授权',
  'check-outreach-writer': '核对开发信撰写人',
  'check-profile-writer': '核对画像填写人',
  'check-uploader': '核对上传人',
  'check-answer-writer': '核对答复人',
  'complete-pending-buyer-match': '完成待匹配买家',
  'exclude-known-buyers': '排除已触达买家',
  'explore-round': '探索新买家',
  'fetch-messages': '收取新邮件',
  'finalize-sync': '完成同步收尾',
  'find-followups-to-prepare': '筛选待跟进客户',
  'find-mail-needing-reply': '筛选待回复来信',
  'generate-draft': '生成邮件草稿',
  inspect: '查验买家背景',
  localize: '翻译与本地化',
  'market-statistics-fallback': '市场数据兜底估算',
  'match-import': '匹配导入买家',
  'offer-profile-clarification': '发起画像澄清提问',
  'official-data': '查询官方公开数据',
  'parse-file': '解析文件内容',
  'parse-visual': '识别图片与截图内容',
  'prepare-profile-clarification': '准备画像澄清问题',
  'procurement-market': '分析采购市场',
  'read-company-website': '阅读企业官网',
  record: '记录进展',
  'record-profile-response': '记录画像澄清答复',
  'refresh-all': '刷新全部跟进计划',
  'replace-file': '替换文件',
  'reserve-clarification-profile': '预留澄清画像位',
  'reserve-materials-profile': '预留素材画像位',
  'reserve-profile-question': '预留画像问题位',
  'resolve-selected-market': '确认目标市场',
  'retry-generation': '重试内容生成',
  'reuse-matched-buyers': '复用已匹配买家',
  'run-cycle': '执行巡检周期',
  'save-clarification-source': '保存澄清资料',
  'save-draft': '保存草稿',
  'save-followup': '保存跟进计划',
  'save-materials-company': '保存企业素材',
  'save-pending-buyer-match': '保存待匹配买家',
  'save-source': '保存资料来源',
  schedule: '安排后续计划',
  'schedule-inbox-check': '安排收件箱检查',
  'schedule-profile-reminder': '安排资料补充提醒',
  'select-channel': '选择触达通道',
  'stage-file': '暂存文件',
  'supplement-buyer-evidence': '补充买家证据',
  'sync-inbox': '同步收件箱',
  'verify-category-directories': '核验类别目录',
  'care-persist': '保存关怀动作',
  'care-review': '复核关怀动作',
  'care-schedule': '安排关怀计划',
  authorize: '校验授权',
  block: '整理阻断原因',
  'block-plan': '整理计划阻断原因',
};

/** 步骤 ID 解析为中文：先精确匹配，再逐级削尾匹配动态后缀（inspect-buyer-007 → inspect-buyer → inspect）。 */
export function resolveStepZh(stepId: string): string {
  const exact = STEP_ZH[stepId] as string | undefined;
  if (exact) return exact;
  let cursor = stepId;
  while (cursor.includes('-')) {
    cursor = cursor.slice(0, cursor.lastIndexOf('-'));
    const hit = STEP_ZH[cursor] as string | undefined;
    if (hit) return hit;
  }
  return stepId;
}

/** 工作流运行状态中文。 */
export const WORKFLOW_STATUS_ZH: Record<string, string> = {
  queued: '排队中',
  running: '运行中',
  sleeping: '等待中',
  waiting: '等待信号',
  completed: '已完成',
  failed: '已失败',
  cancelled: '已取消',
};

/** 工具名 → 中文短标签（契约第 8 节 Agent 工具集 v1）。 */
export const TOOL_ZH: Record<string, string> = {
  enterprise_brief: '读取企业业务简报',
  enterprise_search_sources: '查找企业资料原文',
  buyer_plan_change: '调整每日获客计划',
  buyer_plan_list: '查询每日获客计划',
  workspace_get_overview: '查看工作区概览',
  workspace_list_companies: '查询企业列表',
  buyer_files: '读取买家档案',
  buyer_file_review: '复核买家档案',
  buyer_review_list: '查询买家复核',
  buyer_review_upsert: '填写买家复核',
  buyer_strategy_get: '读取获客策略',
  content_asset_list: '查询内容资产',
  content_asset_register: '登记内容资产',
  conversation_import_messages: '导入历史会话',
  customer_contact_preference: '读取联系偏好',
  customer_development: '读取客户培育',
  customer_import: '导入客户',
  customer_register_channel: '登记客户渠道',
  customer_search: '搜索客户',
  customer_task_decide: '裁决客户任务',
  customer_update: '更新客户资料',
  draft_mark_executed: '标记草稿已执行',
  integration_register: '登记集成',
  market_list_versions: '查询市场研究版本',
  memory_suggest: '生成记忆建议',
  opportunity_task_create: '创建商机任务',
  opportunity_task_decide: '裁决商机任务',
  opportunity_update: '更新商机',
  outreach_batch_prepare: '准备批量触达',
  procurement_buyer_history: '读取采购买家史',
  procurement_opportunities: '查询采购机会',
  procurement_reference_add: '登记采购参照',
  procurement_supply_chain: '分析供应链',
  procurement_watch_change: '调整采购监测',
  procurement_watch_list: '读取采购监测',
  profile_answer_clarification: '回复画像追问',
  profile_continue_clarification: '继续画像澄清',
  relationship_care_change: '调整关系养护',
  relationship_care_get: '读取关系养护',
  resume_market_buyers: '继续买家研究',
  review_action_decide: '裁决复盘行动',
  target_market_list: '查询目标市场',
  target_market_select: '选定目标市场',
  target_market_set_status: '更新市场状态',
  trade_orders_list: '查询订单',
  business_next_step: '查看建议下一步',
  business_pending_list: '查看待办',
  customer_list: '查询客户列表',
  customer_get_detail: '查看客户详情',
  customer_get_queue: '计算客户队列',
  conversation_get: '读取会话记录',
  followup_list: '查询跟进任务',
  opportunity_list: '查询商机',
  market_get_latest: '读取市场研究',
  discovery_get_latest: '读取获客结果',
  profile_get: '读取企业画像',
  profile_add_note: '保存本方企业介绍',
  profile_add_website: '读取本方官网',
  claims_list: '查看企业信息和依据',
  quote_list: '查询报价单',
  review_get_latest: '读取复盘报告',
  content_list: '查询内容项目',
  integration_list: '查询集成状态',
  billing_get_summary: '查询账单用量',
  profile_start_analysis: '启动画像分析',
  market_start_research: '启动市场研究',
  discovery_start: '启动获客任务',
  prepare_market_buyers: '准备目标市场买家',
  enrich_buyer: '补查买家与联系人',
  record_buyer_outcome: '记录客户经营结果',
  apply_buyer_strategy: '应用获客复盘策略',
  sync_company_inbox: '同步邮箱并拟稿',
  prepare_customer_rfq: '核对询盘并拟稿',
  send_reviewed_email: '发送已复核邮件',
  trade_order_register: '登记订单',
  trade_order_update: '登记订单履约',
  lead_import_to_workbench: '导入线索到工作台',
  outreach_generate_draft: '生成触达草稿',
  outreach_mark_copied: '标记草稿已复制',
  reply_generate_draft: '生成回复草稿',
  followup_refresh: '刷新跟进计划',
  opportunity_assess: '评估商机门槛',
  opportunity_create: '创建商机',
  review_generate: '生成经营复盘',
  content_generate: '生成内容',
  claim_decide: '复核画像断言',
  customer_update_memory: '更新客户记忆',
  quote_create_or_update: '生成正式报价单',
  quote_send_email: '发送报价与单证 PDF 邮件',
  trade_document_list: '查询外贸单证清单',
  trade_document_create: '生成外贸单证 PDF',
  email_send: '发送邮件',
  autopilot_get_status: '查看自动托管状态',
  autopilot_configure: '设置自动托管',
  autopilot_run_cycle: '执行托管巡检',
  autopilot_decide_approvals: '批量放行待发邮件',
  profile_quick_confirm: '一键确认企业资料',
  price_catalog_list: '查看基础出厂价目表',
  price_catalog_upsert: '保存产品出厂底价',
  trade_assessment_get: '查看外贸能力评估报告',
  trade_assessment_run: '执行企业外贸能力评估',
  trade_assessment_update_supplement: '补充外贸能力评估信息',
  thread_list: '查看企业全部对话记录',
  thread_search: '跨对话检索历史原话',
  thread_read_history: '读取关联对话详情',
  company_memory_list: '读取企业长期经营记忆',
  company_memory_save: '写入企业长期经营记忆',
  company_memory_delete: '删除企业长期经营记忆',
  product_spec_get: '读取 AI 产品作业说明书',
  product_spec_compile: '编译 AI 产品作业说明书',
  product_spec_update: '修订 AI 产品作业说明书',
  company_profile_contract_get: '读取企业画像 AI 作业契约',
  company_profile_contract_update: '修订并锁定企业画像 AI 契约',
  market_playbook_get: '读取全球市场分国 AI 作业打法',
  market_playbook_update: '修订并锁定分国 AI 作业打法',
  buyer_brief_get: '读取单客 AI 作业档案',
  buyer_brief_update: '修订并锁定单客 AI 作业档案',
  assessment_directives_get: '读取外贸评估 AI 执行护栏',
  assessment_directives_update: '修订并锁定评估 AI 执行护栏',
  customer_intelligence_get: '读取客户深度背景档案',
  customer_intelligence_refresh: '联网核查客户权威背景',
  global_buyer_scan: '扫描全球权威买家种子与动态',
  global_buyer_discovery_scan: '扫描全球权威买家种子与动态',
  ai_demand_recommend_markets: 'AI 跨行业推导推荐市场与买方',
  frontier_explore_next: 'AI 需求推演与非重复全球勘探',
  frontier_prospect_action: '处理候选池潜在客户（验真/入库/排重）',
  global_market_portfolio_manage: '管理全球目标市场与自动拓展策略',
  present_interactive_ui: '生成跨行业结构化交互卡片',
};

/** 草稿状态机中文。 */
export const DRAFT_STATUS_ZH: Record<string, string> = {
  DRAFT: '待复核',
  REVIEWED: '已复核',
  COPIED: '已复制',
  SENDING: '等待发送回执',
  EXECUTED: '已执行',
  EXPIRED: '已过期',
};

/** 角色中文。 */
export const ROLE_ZH: Record<string, string> = {
  OWNER: '负责人',
  ADMIN: '管理员',
  OPERATOR: '运营',
  REVIEWER: '复核',
  VIEWER: '只读',
};

/** 审批风险级别中文。 */
export const RISK_ZH: Record<string, string> = {
  write: '需要你确认',
  external: '将对外执行',
};

/** 资料分类中文。导入接口枚举（website/profile/product_catalog/price_sheet/certificate/case_study/other）
 *  之外，演练数据与历史资料存在自定义 kind（catalog/test-reports 等），未命中时回落原始值。 */
export const SOURCE_KIND_ZH: Record<string, string> = {
  website: '官网网页',
  profile: '企业介绍',
  product_catalog: '产品手册',
  price_sheet: '价格资料',
  certificate: '证书资质',
  case_study: '案例项目',
  other: '其他资料',
  catalog: '产品手册',
  'test-reports': '试验资料',
  certificates: '证书资料',
  kickoff: '项目启动',
  'commercial-boundary': '商务边界',
  'case-index': '案例索引',
};

/** 资料解析状态中文（source_documents.status：INGESTED/PROCESSING/READY/FAILED）。 */
export const SOURCE_STATUS_ZH: Record<string, string> = {
  INGESTED: '已入库',
  PROCESSING: '解析中',
  READY: '已就绪',
  FAILED: '解析失败',
};

/** 资料状态色调（对齐集成状态：ok/mid/off/err）。 */
export const SOURCE_STATUS_TONE: Record<string, string> = {
  INGESTED: 'mid',
  PROCESSING: 'mid',
  READY: 'ok',
  FAILED: 'err',
};

/** 集成状态中文（集成目录 PLANNED/AVAILABLE/CONFIGURED/CONNECTED/ERROR…）。 */
export const INTEGRATION_STATUS_ZH: Record<string, string> = {
  CONNECTED: '已连接',
  CONFIGURED: '已配置',
  AVAILABLE: '可用',
  REGISTERED: '已登记',
  SETUP: '配置中',
  PLANNED: '待接入',
  NOT_CONFIGURED: '未配置',
  ERROR: '异常',
  connected: '已连接',
  disconnected: '未连接',
  error: '异常',
};

/** 企业邮箱连接状态机中文（email-connection：DOMAIN_PENDING → DNS_READY → OAUTH_PENDING → CONNECTED）。 */
export const EMAIL_CONNECTION_STATUS_ZH: Record<string, string> = {
  DOMAIN_PENDING: '待域名检查',
  DNS_READY: '域名保护已就绪',
  OAUTH_PENDING: '等待邮箱授权',
  CONNECTED: '企业邮箱已连接',
  DISCONNECTED: '已断开连接',
  ERROR: '需要处理',
};

/** 邮箱连接状态 → int-status 色阶（ok/mid/off/err，对齐集成目录状态标识）。 */
export const EMAIL_CONNECTION_STATUS_TONE: Record<string, string> = {
  DOMAIN_PENDING: 'mid',
  DNS_READY: 'ok',
  OAUTH_PENDING: 'mid',
  CONNECTED: 'ok',
  DISCONNECTED: 'off',
  ERROR: 'err',
};

export function zhOf(map: Record<string, string>, key: string | undefined, fallback?: string): string {
  if (!key) return fallback ?? '—';
  return map[key] ?? fallback ?? key;
}
