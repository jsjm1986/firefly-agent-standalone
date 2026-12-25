/** 工作流中文名唯一出处——完成任务播报（workflow-completion）与中央任务清单（tasks 路由）共用。 */
export const WORKFLOW_ZH: Record<string, string> = {
  profile_analysis: '企业画像分析',
  market_research: '全球市场研究',
  buyer_discovery: '精准获客',
  outreach_generate: '触达草稿生成',
  buyer_development: '目标市场客户开发',
  buyer_enrichment: '买家补查',
  mailbox_triage: '来信处理',
  prepare_rfq: '询盘处理',
  outreach_batch: '批量触达拟稿',
  profile_gap_reminder: '企业画像补资料提醒',
  conversation_reply: '会话回复拟稿',
  followup_refresh: '跟进计划刷新',
  opportunity_assess: '商机评估',
  review_generate: '经营复盘生成',
  content_generate: '内容生成',
  source_extraction: '资料解析',
  screenshot_parse: '截图解析',
  email_sync: '邮箱同步',
  autopilot_cycle_once: '手动托管巡检',
  autopilot_cycle: '托管巡检守护',
  frontier_explore_round: '公开渠道买家探索',
  profile_clarification: '企业资料核对',
  procurement_watch: '采购线索监测',
  relationship_care: '客户关系养护',
};

export function workflowLabel(workflow: string): string {
  return WORKFLOW_ZH[workflow] ?? workflow;
}
