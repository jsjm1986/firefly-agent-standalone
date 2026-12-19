/**
 * BE-10 · 模型槽位登记簿。
 *
 * 系统真实的模型拓扑是「车道（lane）」结构：情报车道/执行车道（工作流网关内）、
 * 多模态车道（资料解析+截图）、主对话车道。槽位（slot）是文档定的能力分组呈现层，
 * 每个能力标注其实际承载车道——不虚构「逐槽位独立配置」的假象。
 *
 * 登记内容全部从装配事实推导（env + 实例状态），与运行时同源，无漂移可能；
 * 单价登记在 model_price_book 表（BE-12 计量以本表折算成本）。
 */

export type ModelSlotDef = {
  key: string;
  label: string;
  laneKey: 'intelligence' | 'execution' | 'multimodal' | 'chat';
  capabilities: Array<{ key: string; label: string }>;
};

/** 槽位目录——文档七槽位（找客/背调/触达/深挖/多模态/翻译/兜底）加内容生成与主对话两槽如实增补。 */
export const MODEL_SLOTS: ModelSlotDef[] = [
  {
    key: 'discovery',
    label: '找客',
    laneKey: 'intelligence',
    capabilities: [
      { key: 'discoverBuyers', label: '客户发现' },
      { key: 'searchSupply', label: '供应链联网研究' },
    ],
  },
  {
    key: 'profile',
    label: '背调',
    laneKey: 'intelligence',
    capabilities: [
      { key: 'generateEnterpriseProfile', label: '企业画像' },
      { key: 'generateMarketAnalysis', label: '市场分析' },
    ],
  },
  {
    key: 'outreach',
    label: '触达',
    laneKey: 'execution',
    capabilities: [{ key: 'generateOutreachDraft', label: '开发信起草' }],
  },
  {
    key: 'engagement',
    label: '深挖',
    laneKey: 'execution',
    capabilities: [
      { key: 'generateConversationReply', label: '客户回复起草' },
      { key: 'generateFollowUpAnalysis', label: '跟进分析' },
      { key: 'assessOpportunity', label: '商机评估' },
      { key: 'suggestMemory', label: '客户记忆建议' },
      { key: 'analyzeReview', label: '复盘分析' },
    ],
  },
  {
    key: 'content',
    label: '内容生成',
    laneKey: 'execution',
    capabilities: [{ key: 'generateContent', label: '社媒内容生成' }],
  },
  {
    key: 'translation',
    label: '翻译',
    laneKey: 'execution',
    capabilities: [
      { key: 'localizeOutreachDraft', label: '开发信本地化' },
      { key: 'localizeContent', label: '内容本地化' },
      { key: 'translateProcurementTerms', label: '采购词翻译' },
    ],
  },
  {
    key: 'multimodal',
    label: '多模态',
    laneKey: 'multimodal',
    capabilities: [
      { key: 'sourceExtraction', label: '资料视觉解析与转写' },
      { key: 'parseConversationScreenshot', label: '会话截图解析' },
    ],
  },
  {
    key: 'chat',
    label: '主对话',
    laneKey: 'chat',
    capabilities: [{ key: 'agentChat', label: '大脑会话主循环' }],
  },
];

export type LaneModel = { provider: string; model: string; endpoint: string };

export type LaneView = {
  key: string;
  label: string;
  primary: LaneModel | null;
  secondary: LaneModel | null;
  /** 降级活跃状态（来自实例 getStatus，实时事实）。 */
  inFallback: boolean;
  fallbackUntil: string | null;
  lastReason: string | null;
  note?: string;
};

export type EnvShape = {
  MODEL_PROVIDER?: string;
  OPENAI_API_KEY?: string;
  OPENAI_MODEL?: string;
  OPENAI_MODEL_VISION?: string;
  OPENAI_BASE_URL?: string;
  DEEPSEEK_API_KEY?: string;
  DEEPSEEK_MODEL?: string;
  DEEPSEEK_MODEL_VISION?: string;
  DEEPSEEK_BASE_URL?: string;
  AGENT_MAX_STEPS?: number;
  [key: string]: unknown;
};

/** 从装配事实推导车道视图。实例状态可选注入（getStatus），缺省按未降级呈现。 */
export function deriveLanes(
  env: EnvShape,
  live?: {
    gateway?: { lanes?: Record<string, { inFallback: boolean; fallbackUntil: string | null; lastReason: string | null }> };
    chat?: { inFallback: boolean; fallbackUntil: string | null; lastReason: string | null };
  },
): LaneView[] {
  const provider = env.MODEL_PROVIDER ?? 'fake';
  const openaiModel = env.OPENAI_MODEL ?? 'gpt-4o-mini';
  const deepseekModel = env.DEEPSEEK_MODEL ?? 'deepseek-flash';
  const openaiEndpoint = env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1';
  const deepseekEndpoint = env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com/v1';
  const hasOpenAi = Boolean(env.OPENAI_API_KEY);
  const hasDeepSeek = Boolean(env.DEEPSEEK_API_KEY);
  const openai: LaneModel | null = hasOpenAi ? { provider: 'openai', model: openaiModel, endpoint: openaiEndpoint } : null;
  const deepseek: LaneModel | null = hasDeepSeek ? { provider: 'deepseek', model: deepseekModel, endpoint: deepseekEndpoint } : null;

  const fakeNote = provider === 'fake' ? '演示模式：本地模拟模型，无真实外呼' : undefined;
  const laneStatus = (lane: 'openai' | 'deepseek') => {
    const state = live?.gateway?.lanes?.[lane];
    return {
      inFallback: state?.inFallback ?? false,
      fallbackUntil: state?.fallbackUntil ?? null,
      lastReason: state?.lastReason ?? null,
    };
  };

  // 情报车道：hybrid 模式 OpenAI 主 DeepSeek 备；openai-first 同；deepseek-only 仅 DeepSeek。
  const intelPrimary = provider === 'deepseek' ? deepseek : (openai ?? deepseek);
  const intelSecondary = provider === 'deepseek' ? null : intelPrimary === openai ? deepseek : openai;
  const intelStatus = laneStatus(intelPrimary?.provider === 'deepseek' ? 'deepseek' : 'openai');

  // 执行车道：hybrid 模式 DeepSeek 主 OpenAI 备；openai-first 全 OpenAI 主；deepseek-only 仅 DeepSeek。
  const execPrimary = provider === 'deepseek' ? deepseek : provider === 'openai' ? (openai ?? deepseek) : (deepseek ?? openai);
  const execSecondary = provider === 'deepseek' ? null : execPrimary === deepseek ? openai : deepseek;
  const execStatus = laneStatus(execPrimary?.provider === 'deepseek' ? 'deepseek' : 'openai');

  // 多模态车道：OpenAI 视觉/转写主，DeepSeek 视觉备（音视频转写无备选——如实标注）。
  const multimodalNote = '音视频转写仅 OpenAI 具备，无降级备选；视觉解析可降级 DeepSeek';
  // 主对话车道。
  const chatStatus = live?.chat ?? { inFallback: false, fallbackUntil: null, lastReason: null };

  const bothKeys = hasOpenAi && hasDeepSeek;
  return [
    {
      key: 'intelligence',
      label: '情报车道（画像/市场/找客）',
      primary: intelPrimary,
      secondary: bothKeys || provider === 'fake' ? intelSecondary : null,
      ...intelStatus,
      ...(fakeNote ? { note: fakeNote } : {}),
    },
    {
      key: 'execution',
      label: '执行车道（触达/深挖/内容/翻译）',
      primary: execPrimary,
      secondary: bothKeys || provider === 'fake' ? execSecondary : null,
      ...execStatus,
      ...(fakeNote ? { note: fakeNote } : {}),
    },
    {
      key: 'multimodal',
      label: '多模态车道（资料解析/截图）',
      primary: openai ? { provider: 'openai', model: env.OPENAI_MODEL_VISION ?? 'gpt-4.1-mini', endpoint: openaiEndpoint } : deepseek,
      secondary: bothKeys ? (deepseek ? { ...deepseek, model: env.DEEPSEEK_MODEL_VISION ?? deepseek.model } : null) : null,
      inFallback: false,
      fallbackUntil: null,
      lastReason: null,
      note: multimodalNote,
    },
    {
      key: 'chat',
      label: '主对话车道（大脑会话）',
      primary: provider === 'deepseek' ? deepseek : (openai ?? deepseek),
      secondary: bothKeys ? (provider === 'deepseek' ? null : deepseek) : null,
      inFallback: chatStatus.inFallback,
      fallbackUntil: chatStatus.fallbackUntil,
      lastReason: chatStatus.lastReason,
      ...(fakeNote ? { note: fakeNote } : {}),
    },
  ];
}

/** 能力上限登记——机制真实存在于各层，此处聚合作呈现事实源（不改行为）。 */
export type CapabilityLimitsView = {
  laneKey: string;
  entries: Array<{ limit: string; value: string; enforcement: string }>;
};

export function deriveCapabilityLimits(env: EnvShape): CapabilityLimitsView[] {
  return [
    {
      laneKey: 'chat',
      entries: [
        { limit: '模型调用步数', value: `单回合 ≤${env.AGENT_MAX_STEPS ?? 12} 步`, enforcement: '超限终止回合并如实告知，不外发' },
        { limit: '单次调用超时', value: '120–180 秒', enforcement: '超时判失败，可重试' },
        { limit: '上下文规模', value: '压缩阈值 140 条/16 万字符', enforcement: '超限自动前情压缩，不中断会话' },
      ],
    },
    {
      laneKey: 'intelligence',
      entries: [
        { limit: '单次调用超时', value: '300 秒（画像）/ 120 秒（其余）', enforcement: '超时判失败进步骤重试' },
        { limit: '步骤重试', value: '按工作流定义，耗尽转死信', enforcement: '重试耗尽任务转死信并升级主对话，不外发' },
      ],
    },
    {
      laneKey: 'execution',
      entries: [
        { limit: '单次调用超时', value: '120 秒', enforcement: '超时判失败进步骤重试' },
        {
          limit: '步骤重试',
          value: '按工作流定义，耗尽转死信',
          enforcement: '重试耗尽任务转死信并升级主对话；外发另受审批链硬约束——任何未过审批的触达不出系统',
        },
      ],
    },
    {
      laneKey: 'multimodal',
      entries: [
        { limit: '单次解析超时', value: '120 秒', enforcement: '超时判失败，资料保持待解析状态可重试' },
        { limit: '提取文本上限', value: '50 万字符', enforcement: '超限截断并留警示记录' },
      ],
    },
  ];
}
