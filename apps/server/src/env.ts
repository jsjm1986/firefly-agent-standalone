/**
 * 服务配置（zod 校验）。
 *
 * 所有启动配置在进入装配前先在这里失败显式化；错误消息使用中文。
 * production 环境禁止 MODEL_PROVIDER=fake，避免模拟模型被误上线。
 */
import { z } from 'zod';

const boolish = z
  .union([z.boolean(), z.string()])
  .optional()
  .transform((value) => value === true || value === 'true' || value === '1' || value === 'yes');

const optionalNonEmpty = z
  .string()
  .optional()
  .transform((value) => (value && value.trim().length > 0 ? value.trim() : undefined));

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    DATABASE_URL: optionalNonEmpty,
    // 平台跨租户运维通道（firefly_service/BYPASSRLS）：生产显式配置后 platform* 操作
    // 走独立角色池，业务流量池（firefly_app/NOBYPASSRLS）的 RLS 才真正收束（迁移 20261271）。
    // 缺省回退 DATABASE_URL 同池——dev 便利，生产部署工序负责注入。
    DATABASE_SERVICE_URL: optionalNonEmpty,
    // 启动时自动跑迁移：dev 便利默认开；受限角色 hardened 部署必须关——
    // 迁移是运维动作（npm run migrate 以高权限身份执行），不是运行时职责。
    RUN_MIGRATIONS_ON_BOOT: optionalNonEmpty,
    JWT_SECRET: z.string().min(16, 'JWT_SECRET 至少 16 位'),
    MODEL_PROVIDER: z.enum(['fake', 'openai', 'deepseek', 'hybrid']).default('fake'),
    WHATSAPP_CLOUD_CONFIG: optionalNonEmpty,
    HUNTER_API_KEY: optionalNonEmpty,
    APOLLO_API_KEY: optionalNonEmpty,
    PANJIVA_API_KEY: optionalNonEmpty,
    PANJIVA_CLIENT_ID: optionalNonEmpty,
    PANJIVA_CLIENT_SECRET: optionalNonEmpty,
    PANJIVA_TENANT_ID: optionalNonEmpty,
    COMPANIES_HOUSE_API_KEY: optionalNonEmpty,
    SAM_GOV_API_KEY: optionalNonEmpty,
    OPENCORPORATES_API_KEY: optionalNonEmpty,
    OPENAI_API_KEY: optionalNonEmpty,
    OPENAI_BASE_URL: optionalNonEmpty,
    OPENAI_MODEL: optionalNonEmpty,
    OPENAI_MODEL_VISION: optionalNonEmpty,
    OPENAI_REASONING_EFFORT: optionalNonEmpty,
    DEEPSEEK_API_KEY: optionalNonEmpty,
    DEEPSEEK_BASE_URL: optionalNonEmpty,
    DEEPSEEK_MODEL: optionalNonEmpty,
    DEEPSEEK_MODEL_VISION: optionalNonEmpty,
    DEMO_LOGIN_PASSWORD: z
      .string()
      .min(10, 'DEMO_LOGIN_PASSWORD 至少 10 位')
      .optional()
      .or(z.literal('').transform(() => undefined)),
    DEV_LOGIN_ENABLED: boolish,
    SELF_REGISTRATION_ENABLED: boolish,
    BILLING_ENFORCEMENT_ENABLED: boolish,
    // 平台操作员名册（逗号分隔邮箱，大小写不敏感）：部署级配置（单价簿/平台拓扑）的写权限闸。
    // 自助注册开放下任何租户 OWNER 都不应染指全局计费事实源——空名册=写禁用（纯运维注入）。
    PLATFORM_OPERATOR_EMAILS: z.string().default(''),
    NEW_TENANT_CREDIT_CENTS: z.coerce.number().int().min(0).max(1_000_000).default(5000),
    // 速率限制（安全终审 Wave 1）：此前全平台零限流——登录可在线爆破、AI 端点无成本放大防护。
    // 键维度见 server.ts rateLimitKey：cloudflared 隧道拓扑下真实客户端 IP 在 cf-connecting-ip。
    RATE_LIMIT_LOGIN_MAX: z.coerce.number().int().min(1).max(100_000).default(10),
    RATE_LIMIT_REGISTER_MAX: z.coerce.number().int().min(1).max(100_000).default(8),
    RATE_LIMIT_MESSAGES_MAX: z.coerce.number().int().min(1).max(100_000).default(20),
    PORT: z.coerce.number().int().min(1).max(65535).default(8787),
    HOST: z.string().default('127.0.0.1'),
    UPLOAD_DIR: z.string().default('.local/uploads'),
    EMAIL_TOKEN_ENCRYPTION_KEY: optionalNonEmpty,
    FIREFLY_PRIVATE_TENANT_ID: optionalNonEmpty,
    ZOHO_CLIENT_ID: optionalNonEmpty,
    ZOHO_CLIENT_SECRET: optionalNonEmpty,
    ZOHO_REDIRECT_URI: optionalNonEmpty,
    ZOHO_ACCOUNTS_BASE_URL: z.string().default('https://accounts.zoho.com'),
    ZOHO_MAIL_BASE_URL: z.string().default('https://mail.zoho.com'),
    PUBLIC_APP_URL: optionalNonEmpty,
    MAX_UPLOAD_BYTES: z.coerce
      .number()
      .int()
      .min(1024)
      .default(25 * 1024 * 1024),
    /** 对话上下文与压缩参数（适配 1M 上下文模型，支持通过 .env 随时微调） */
    AGENT_MAX_STEPS: z.coerce.number().int().min(4).max(60).default(20),
    /** 调查运行（后台 harness 循环）的模型步数预算——1.4 精细化前的基础配额。 */
    AGENT_INVESTIGATION_MAX_STEPS: z.coerce.number().int().min(8).max(200).default(50),
    /** 调查级动作预算（1.4 成本刹车）：查询类动作（搜索/采购/供应链）与抓取类动作（抓页/深挖）的确定性硬顶。 */
    AGENT_INVESTIGATION_MAX_QUERIES: z.coerce.number().int().min(3).max(100).default(15),
    AGENT_INVESTIGATION_MAX_FETCHES: z.coerce.number().int().min(5).max(200).default(30),
    AGENT_MAX_TRANSCRIPT_MESSAGES: z.coerce.number().int().min(40).max(2000).default(300),
    AGENT_COMPACTION_TRIGGER_MESSAGES: z.coerce.number().int().min(16).max(1000).default(140),
    AGENT_COMPACTION_TRIGGER_CHARS: z.coerce.number().int().min(8_000).max(2_000_000).default(160_000),
    AGENT_COMPACTION_KEEP_RECENT_TURNS: z.coerce.number().int().min(2).max(100).default(16),
    AGENT_SLIM_TOOL_AFTER_TURNS: z.coerce.number().int().min(2).max(100).default(12),
    AGENT_SLIM_TOOL_MAX_CHARS: z.coerce.number().int().min(300).max(20_000).default(2_000),
  })
  .superRefine((value, ctx) => {
    if (value.NODE_ENV === 'production' && value.MODEL_PROVIDER === 'fake') {
      ctx.addIssue({ code: 'custom', path: ['MODEL_PROVIDER'], message: '生产环境禁止使用 fake 模型供应商' });
    }
    if (value.MODEL_PROVIDER === 'openai' && !value.OPENAI_API_KEY) {
      ctx.addIssue({ code: 'custom', path: ['OPENAI_API_KEY'], message: 'MODEL_PROVIDER=openai 时必须配置 OPENAI_API_KEY' });
    }
    if (value.MODEL_PROVIDER === 'deepseek' && !value.DEEPSEEK_API_KEY) {
      ctx.addIssue({ code: 'custom', path: ['DEEPSEEK_API_KEY'], message: 'MODEL_PROVIDER=deepseek 时必须配置 DEEPSEEK_API_KEY' });
    }
    if (value.MODEL_PROVIDER === 'hybrid' && (!value.OPENAI_API_KEY || !value.DEEPSEEK_API_KEY)) {
      ctx.addIssue({
        code: 'custom',
        path: ['MODEL_PROVIDER'],
        message: 'MODEL_PROVIDER=hybrid 时必须同时配置 OPENAI_API_KEY 与 DEEPSEEK_API_KEY',
      });
    }
  });

export type ServerEnv = z.infer<typeof envSchema>;

/** 解析进程环境；测试可传入覆盖对象。 */
export function loadEnv(source: Record<string, string | undefined> = process.env): ServerEnv {
  const picked: Record<string, unknown> = {};
  for (const key of [
    'NODE_ENV',
    'DATABASE_URL',
    'DATABASE_SERVICE_URL',
    'RUN_MIGRATIONS_ON_BOOT',
    'JWT_SECRET',
    'MODEL_PROVIDER',
    'WHATSAPP_CLOUD_CONFIG',
    'HUNTER_API_KEY',
    'APOLLO_API_KEY',
    'PANJIVA_API_KEY',
    'PANJIVA_CLIENT_ID',
    'PANJIVA_CLIENT_SECRET',
    'PANJIVA_TENANT_ID',
    'COMPANIES_HOUSE_API_KEY',
    'SAM_GOV_API_KEY',
    'OPENCORPORATES_API_KEY',
    'OPENAI_API_KEY',
    'OPENAI_BASE_URL',
    'OPENAI_MODEL',
    'OPENAI_MODEL_VISION',
    'OPENAI_REASONING_EFFORT',
    'DEEPSEEK_API_KEY',
    'DEEPSEEK_BASE_URL',
    'DEEPSEEK_MODEL',
    'DEEPSEEK_MODEL_VISION',
    'DEMO_LOGIN_PASSWORD',
    'DEV_LOGIN_ENABLED',
    'SELF_REGISTRATION_ENABLED',
    'BILLING_ENFORCEMENT_ENABLED',
    'PLATFORM_OPERATOR_EMAILS',
    'NEW_TENANT_CREDIT_CENTS',
    'RATE_LIMIT_LOGIN_MAX',
    'RATE_LIMIT_REGISTER_MAX',
    'RATE_LIMIT_MESSAGES_MAX',
    'PORT',
    'HOST',
    'UPLOAD_DIR',
    'EMAIL_TOKEN_ENCRYPTION_KEY',
    'FIREFLY_PRIVATE_TENANT_ID',
    'ZOHO_CLIENT_ID',
    'ZOHO_CLIENT_SECRET',
    'ZOHO_REDIRECT_URI',
    'ZOHO_ACCOUNTS_BASE_URL',
    'ZOHO_MAIL_BASE_URL',
    'PUBLIC_APP_URL',
    'MAX_UPLOAD_BYTES',
    'AGENT_MAX_STEPS',
    'AGENT_INVESTIGATION_MAX_STEPS',
    'AGENT_INVESTIGATION_MAX_QUERIES',
    'AGENT_INVESTIGATION_MAX_FETCHES',
    'AGENT_MAX_TRANSCRIPT_MESSAGES',
    'AGENT_COMPACTION_TRIGGER_MESSAGES',
    'AGENT_COMPACTION_TRIGGER_CHARS',
    'AGENT_COMPACTION_KEEP_RECENT_TURNS',
    'AGENT_SLIM_TOOL_AFTER_TURNS',
    'AGENT_SLIM_TOOL_MAX_CHARS',
  ]) {
    if (source[key] !== undefined) picked[key] = source[key];
  }
  const result = envSchema.safeParse(picked);
  if (!result.success) {
    const first = result.error.issues[0];
    const path = first && first.path.length > 0 ? first.path.join('.') : '配置';
    throw new Error(`服务配置无效：${path} ${first?.message ?? '校验失败'}`);
  }
  return result.data;
}

/** 测试便捷配置：默认 memory + fake，可被覆盖。 */
export function testEnv(overrides: Partial<ServerEnv> = {}): ServerEnv {
  return {
    NODE_ENV: 'test',
    DATABASE_URL: undefined,
    DATABASE_SERVICE_URL: undefined,
    RUN_MIGRATIONS_ON_BOOT: undefined,
    JWT_SECRET: 'test-secret-test-secret',
    MODEL_PROVIDER: 'fake',
    WHATSAPP_CLOUD_CONFIG: undefined,
    HUNTER_API_KEY: undefined,
    APOLLO_API_KEY: undefined,
    PANJIVA_API_KEY: undefined,
    PANJIVA_CLIENT_ID: undefined,
    PANJIVA_CLIENT_SECRET: undefined,
    PANJIVA_TENANT_ID: undefined,
    COMPANIES_HOUSE_API_KEY: undefined,
    SAM_GOV_API_KEY: undefined,
    OPENCORPORATES_API_KEY: undefined,
    OPENAI_API_KEY: undefined,
    OPENAI_BASE_URL: undefined,
    OPENAI_MODEL: undefined,
    OPENAI_MODEL_VISION: undefined,
    OPENAI_REASONING_EFFORT: undefined,
    DEEPSEEK_API_KEY: undefined,
    DEEPSEEK_BASE_URL: undefined,
    DEEPSEEK_MODEL: undefined,
    DEMO_LOGIN_PASSWORD: 'demo-pass-123',
    DEV_LOGIN_ENABLED: false,
    SELF_REGISTRATION_ENABLED: true,
    BILLING_ENFORCEMENT_ENABLED: false,
    // 测试名册默认含 registerUser 的默认邮箱——测试不专门覆盖平台闸时保持既有行为；
    // 专项测试用 testEnv 覆盖名册验证闸语义。
    PLATFORM_OPERATOR_EMAILS: 'owner@example.com',
    NEW_TENANT_CREDIT_CENTS: 5000,
    PORT: 8787,
    HOST: '127.0.0.1',
    DEEPSEEK_MODEL_VISION: undefined,
    ZOHO_ACCOUNTS_BASE_URL: 'https://accounts.zoho.com',
    ZOHO_MAIL_BASE_URL: 'https://mail.zoho.com',
    PUBLIC_APP_URL: undefined,
    MAX_UPLOAD_BYTES: 25 * 1024 * 1024,
    AGENT_MAX_STEPS: 20,
    AGENT_INVESTIGATION_MAX_STEPS: 50,
    AGENT_INVESTIGATION_MAX_QUERIES: 15,
    AGENT_INVESTIGATION_MAX_FETCHES: 30,
    AGENT_MAX_TRANSCRIPT_MESSAGES: 300,
    AGENT_COMPACTION_TRIGGER_MESSAGES: 140,
    AGENT_COMPACTION_TRIGGER_CHARS: 160_000,
    AGENT_COMPACTION_KEEP_RECENT_TURNS: 16,
    AGENT_SLIM_TOOL_AFTER_TURNS: 12,
    AGENT_SLIM_TOOL_MAX_CHARS: 2_000,
    // 测试默认高位宽限——既有测试在同实例上多次登录/注册/发消息不应被限流误伤；
    // 限流语义本身由专项测试以低限额覆盖验证。
    RATE_LIMIT_LOGIN_MAX: 10_000,
    RATE_LIMIT_REGISTER_MAX: 10_000,
    RATE_LIMIT_MESSAGES_MAX: 10_000,
    UPLOAD_DIR: '.local/uploads',
    EMAIL_TOKEN_ENCRYPTION_KEY: undefined,
    FIREFLY_PRIVATE_TENANT_ID: undefined,
    ZOHO_CLIENT_ID: undefined,
    ZOHO_CLIENT_SECRET: undefined,
    ZOHO_REDIRECT_URI: undefined,
    ...overrides,
  };
}

export function licensedConfigured(env: ServerEnv) {
  return (!!env.PANJIVA_API_KEY || !!(env.PANJIVA_CLIENT_ID && env.PANJIVA_CLIENT_SECRET)) && env.MODEL_PROVIDER !== 'fake';
}
export function licensedFor(env: ServerEnv, tenantId: string) {
  return licensedConfigured(env) && (!env.PANJIVA_TENANT_ID || env.PANJIVA_TENANT_ID === tenantId);
}
