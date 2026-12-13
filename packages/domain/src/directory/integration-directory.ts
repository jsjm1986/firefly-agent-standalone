/**
 * 集成目录 —— 逐行语义移植自旧系统 `系统文件/apps/api/dist/src/domain/integration-directory.js`。
 * 供应商清单、能力状态推导与 workflow/provider 输入约束；中文说明文案原样保留。
 */

export interface ProviderDef {
  id: string;
  name: string;
  group: 'model' | 'data' | 'channel';
  purpose: string;
  operations: string[];
  docs?: string;
  fields?: string[];
  accountLabel?: string;
  resourceLabel?: string;
  managed?: boolean;
}

const providers: ProviderDef[] = [
  {
    id: 'openai',
    name: 'OpenAI',
    group: 'model',
    purpose: '企业画像、公开资料研究、回复草稿',
    operations: ['market.research', 'buyer.research'],
    managed: true,
  },
  { id: 'deepseek', name: 'DeepSeek', group: 'model', purpose: '按系统路由处理分析与草稿任务', operations: [], managed: true },
  {
    id: 'comtrade',
    name: 'UN Comtrade',
    group: 'data',
    purpose: '按 HS 税号、报告国、伙伴与年度比较进口需求',
    operations: ['market.statistics'],
    docs: 'https://comtradeplus.un.org/en/',
    managed: true,
  },
  {
    id: 'ted',
    name: '欧盟公开采购 TED',
    group: 'data',
    purpose: '按买方所在国和采购分类查招标及结果',
    operations: ['market.evidence', 'buyer.research'],
    docs: 'https://docs.ted.europa.eu/api/latest/search.html',
    managed: true,
  },
  {
    id: 'pncp',
    name: '巴西公开采购 PNCP',
    group: 'data',
    purpose: '查巴西公开采购公告和具体采购项',
    operations: ['market.evidence', 'buyer.research'],
    docs: 'https://www.gov.br/pncp/',
    managed: true,
  },
  {
    id: 'wits',
    name: '世界银行 WITS',
    group: 'data',
    purpose: '贸易与关税指标比较，安玻历史报告保留已收录快照',
    operations: [],
    docs: 'https://wits.worldbank.org/witsapiintro.aspx',
    fields: ['coverage'],
  },
  {
    id: 'tendata',
    name: '腾道',
    group: 'data',
    purpose: '在授权覆盖内按品类和日期识别进出口企业与交易记录',
    operations: [],
    docs: 'https://www.tendata.cn/service/consult/',
    fields: ['accountId', 'coverage'],
  },
  {
    id: 'panjiva',
    name: 'S&P Global Panjiva',
    group: 'data',
    purpose: '按货运单据研究供应商、收货方及其交易关系',
    operations: [],
    docs: 'https://panjiva.com/api-guide/',
    fields: ['accountId', 'coverage'],
  },
  {
    id: 'apollo',
    name: 'Apollo',
    group: 'data',
    purpose: '企业筛选、目标岗位检索与联系人补全',
    operations: [],
    docs: 'https://docs.apollo.io/reference/organization-search',
    fields: ['accountId', 'coverage'],
  },
  { id: 'zoho', name: '企业邮箱 · Zoho', group: 'channel', purpose: '企业域名、邮箱授权与邮件会话', operations: [], managed: true },
  {
    id: 'whatsapp',
    name: 'WhatsApp Business',
    group: 'channel',
    purpose: '企业号码的客户消息与回执',
    operations: [],
    docs: 'https://developers.facebook.com/docs/whatsapp/cloud-api/',
    fields: ['pageUrl', 'accountId', 'resourceId'],
    accountLabel: 'WhatsApp Business Account ID',
    resourceLabel: 'Phone Number ID',
  },
  {
    id: 'facebook',
    name: 'Facebook Messenger',
    group: 'channel',
    purpose: 'Facebook 企业主页的 Messenger 会话',
    operations: [],
    docs: 'https://developers.facebook.com/docs/messenger-platform/',
    fields: ['pageUrl', 'accountId'],
    accountLabel: 'Facebook Page ID',
  },
  {
    id: 'linkedin',
    name: 'LinkedIn',
    group: 'channel',
    purpose: '企业主页登记，消息能力取决于获批的产品权限',
    operations: [],
    docs: 'https://learn.microsoft.com/en-us/linkedin/shared/integrations/communications/overview',
    fields: ['pageUrl', 'accountId'],
    accountLabel: 'LinkedIn 组织 ID',
  },
];

export const providerDefinition = (id: string): ProviderDef | undefined => providers.find((p) => p.id === id);

export interface IntegrationEnv {
  MODEL_PROVIDER?: string;
  OPENAI_API_KEY?: string;
  DEEPSEEK_API_KEY?: string;
}

export interface IntegrationSettingRecord {
  recordKey: string;
  data: { prepared?: boolean; [key: string]: unknown };
  updatedAt?: string | null;
}

export interface IntegrationEmailStatus {
  status?: string;
  lastSyncAt?: string | null;
}

export interface IntegrationStatus extends ProviderDef {
  status: 'PLANNED' | 'NOT_CONFIGURED' | 'CONFIGURED' | 'AVAILABLE' | 'CONNECTED' | 'ERROR' | 'SETUP' | 'REGISTERED';
  detail: string;
  configuration: unknown;
  updatedAt: string | null;
  lastSyncAt?: string | null;
  archiveAvailable?: boolean;
}

/**
 * 推导各集成状态。settings 为租户已登记的非托管集成；email 为邮箱连接；
 * mailReady 表示平台侧邮件服务已配置；hasArchive 表示存在 WITS 历史快照。
 */
export function integrations(
  env: IntegrationEnv,
  settings: IntegrationSettingRecord[],
  email: IntegrationEmailStatus | null | undefined,
  mailReady: boolean,
  hasArchive: boolean,
): IntegrationStatus[] {
  const stored = new Map(settings.map((s) => [s.recordKey, s] as const));
  return providers.map((def) => {
    const saved = stored.get(def.id);
    let status: IntegrationStatus['status'] = 'PLANNED';
    let detail = '需取得商业接口授权并完成适配。';
    let operations: string[] = [];
    if (def.id === 'openai' || def.id === 'deepseek') {
      const openai = def.id === 'openai';
      const configured = openai
        ? ['openai', 'hybrid'].includes(env.MODEL_PROVIDER ?? '') && !!env.OPENAI_API_KEY
        : ['deepseek', 'hybrid', 'openai'].includes(env.MODEL_PROVIDER ?? '') && !!env.DEEPSEEK_API_KEY;
      status = configured ? 'CONFIGURED' : 'NOT_CONFIGURED';
      operations = configured ? def.operations : [];
      detail = configured
        ? !openai && env.MODEL_PROVIDER === 'openai'
          ? '已配置为 OpenAI 额度耗尽自动容灾备选模型。'
          : '已配置平台模型服务，按工作区业务任务调用。'
        : '平台管理员可在服务端配置模型。';
    } else if (def.id === 'comtrade') {
      status = 'AVAILABLE';
      operations = def.operations;
      detail = '已接入公共年度统计；报告显示实际数据期和最近成功提取日期。';
    } else if (def.id === 'ted' || def.id === 'pncp') {
      const enabled = ['openai', 'deepseek', 'hybrid'].includes(env.MODEL_PROVIDER ?? '');
      status = enabled ? 'AVAILABLE' : 'NOT_CONFIGURED';
      operations = enabled ? def.operations : [];
      detail = enabled ? '随市场研究和获客附加公告、采购项及原文出处。' : '当前环境使用演练数据。';
    } else if (def.id === 'zoho') {
      status = email?.status === 'CONNECTED' ? 'CONNECTED' : email?.status === 'ERROR' ? 'ERROR' : email ? 'SETUP' : 'NOT_CONFIGURED';
      operations = status === 'CONNECTED' ? ['conversation.email.sync', 'outreach.email.send'] : [];
      detail =
        email?.status === 'CONNECTED'
          ? '邮箱授权已完成。'
          : mailReady
            ? '可登记企业邮箱并办理域名核验和授权。'
            : '可登记企业域名，邮箱授权还需平台服务端配置。';
    } else if (def.id === 'wits') {
      detail = hasArchive ? '已收录 WITS 历史快照，独立 API 适配待完成。' : '开放 API 可研究贸易和关税指标，当前待适配。';
    } else if (def.id === 'whatsapp') detail = '后续需 Meta 商务资产授权、企业号码和消息回调。';
    else if (def.id === 'facebook') detail = '后续需主页授权、Messenger 权限及消息回调。';
    else if (def.id === 'linkedin') detail = '后续需获批对应的 LinkedIn 产品及消息访问权限。';
    if (saved && !def.managed) status = saved.data.prepared ? 'REGISTERED' : 'PLANNED';
    return {
      ...def,
      operations,
      status,
      detail,
      configuration: def.managed ? null : saved?.data || null,
      updatedAt: saved?.updatedAt || null,
      ...(def.id === 'zoho' ? { lastSyncAt: email?.lastSyncAt || null } : {}),
      ...(def.id === 'wits' ? { archiveAvailable: hasArchive } : {}),
    } as IntegrationStatus;
  });
}

export const selectedProviders = { official: 'comtrade', live: 'openai', archive: 'workspace', procurement: 'public-procurement' } as const;

/**
 * workflow/provider 输入约束：
 * - 未指定 provider 总是允许；
 * - workspace 仅允许 archive 模式且已有归档快照；
 * - comtrade 仅允许 market workflow 的 official 模式；
 * - 其余仅允许 openai 的 live 模式。
 */
export function permittedInput(workflow: string, sourceMode: string, provider: string | null | undefined, hasArchive: boolean): boolean {
  if (!provider) return true;
  if (provider === 'workspace') return sourceMode === 'archive' && hasArchive;
  if (provider === 'public-procurement') return ['market', 'discovery'].includes(workflow) && sourceMode === 'procurement';
  if (provider === 'comtrade') return workflow === 'market' && sourceMode === 'official';
  return provider === 'openai' && sourceMode === 'live';
}
