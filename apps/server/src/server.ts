import { commercialShipments } from '@firefly/domain';
import { licensedConfigured, licensedFor } from './env.js';
import { hunterDirectory } from './workflows/commercial-contact.js';
import { createDeepSeekContactExtractor } from './lib/contact-extractor.js';
import type { WebsiteSourceFetcherLike } from './routes/sources.js';
import { CLARIFICATION_WORKFLOW, PROFILE_REMINDER_WORKFLOW } from './workflows/profile-clarification.js';
/**
 * Fastify 装配入口。
 *
 * 测试可注入 MemoryRepository / MemoryHarnessStore / FakeChatProvider / MemoryWorkflowRunner；
 * 生产缺省从 DATABASE_URL 装配 PostgresRepository、PostgresHarnessStore、DurableEngine。
 */
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import jwt from '@fastify/jwt';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fastifyCompress from '@fastify/compress';
import fastifyStatic from '@fastify/static';
import { Pool } from 'pg';
import { ZodError } from 'zod';
import { enterpriseBrief } from './workflows/enterprise-brief.js';
import { withBuyerFileRead } from './tools/buyer-file-read.js';
import {
  AgentRuntime,
  FakeChatProvider,
  FallbackChatProvider,
  MemoryHarnessStore,
  OpenAiCompatibleChatProvider,
  OpenAiResponsesProvider,
  buildSystemPrompt,
  extractLatestCheckpoint,
  type ChatFallbackNotice,
  type ChatProvider,
  type HarnessStore,
  type Thread,
} from '@firefly/harness';
import { hunterVerifier } from './workflows/mailbox-check.js';
import {
  ConversationScreenshotParser,
  DisabledSourceContentExtractor,
  FakeModelGateway,
  FallbackSourceContentExtractor,
  HybridModelGateway,
  OpenAISourceContentExtractor,
  OpenAiModelGateway,
  SafeWebsiteSourceFetcher,
  createDeepSeekWebTools,
  createPublicProcurement,
  siteLookup,
  seedAnboDemo,
  type BuyerDnsResolver,
  type BuyerContactExtractor,
  type DeepSeekWebTools,
  type FallbackNotice,
  type ModelGateway,
  type SourceContentExtractor,
} from '@firefly/domain';
import { registerQuotationRoutes } from './routes/quotations.js';
import { registerTradeDocumentRoutes } from './routes/trade-documents.js';
import { registerTradeOrderRoutes } from './routes/trade-orders.js';
import {
  registerEmailConnectionRoutes,
  scheduleCompanyInbox,
  sendReviewedCompanyEmail,
  syncCompanyInbox,
  type EmailDnsResolver,
} from './routes/email-connections.js';
import { LocalUploadStorage, registerSourceRoutes, type UploadStorage } from './routes/sources.js';
import { registerSourceIntakeRoutes } from './routes/source-intake.js';
import { AppError, toErrorEnvelope, type Principal, type ToolInvocation } from '@firefly/shared';
import { AUTONOMY_LEVEL_ZH, resolveAutonomyLevel } from '@firefly/shared';
import { DurableEngine } from '@firefly/durable';
import type { ServerEnv } from './env.js';
import type { Repository } from './db/types.js';
import { MemoryRepository } from './db/memory-repository.js';
import { PostgresRepository } from './db/postgres-repository.js';
import { listMigrationFiles, runMigrations } from './db/migrate.js';
import { PostgresHarnessStore } from './harness/postgres-store.js';
import type { ProcurementReader } from './workflows/procurement-evidence.js';
import { createWorkflowDefinitions } from './workflows/definitions.js';
import { DurableWorkflowRunner, MemoryWorkflowRunner, type WorkflowRunner } from './workflows/runner.js';
import { soleWorkspaceCompany } from './tools/company-scope.js';
import { createServerTools, type ServerToolContext } from './tools/index.js';
import { WorkflowCompletionUiBinder } from './tools/workflow-completion.js';
import { cancelDeferredWorkflow, resolveDeferredWorkflow } from './tools/deferred.js';
import { registerAuthRoutes } from './auth/routes.js';
import { injectAccountStatusLookup } from './auth/index.js';
import { registerAuditRoutes } from './routes/audit.js';
import { registerThreadRoutes } from './routes/threads.js';
import { registerWorkspaceRoutes } from './routes/workspace.js';
import { registerContentAssetRoutes } from './routes/content-assets.js';
import { registerConversationRoutes } from './routes/conversations.js';
import { registerMailCenterRoutes } from './routes/mail-center.js';
import { registerOperationRoutes } from './routes/operations.js';
import { registerTaskRoutes } from './routes/tasks.js';
import { registerSocialRoutes } from './routes/social.js';
import { scanDueSocialPosts } from './social/publish-chain.js';
import { registerSystemHealthRoutes } from './routes/system-health.js';
import { registerPlatformAdminRoutes } from './routes/platform-admin.js';
import { registerWhatsApp } from './routes/whatsapp-cloud.js';
import { registerIntegrationRoutes } from './routes/integrations.js';
import { registerMarketRoutes } from './routes/market.js';
import { registerCustomerPortfolioRoutes } from './routes/customer-portfolio.js';
import { registerCompanyMediaRoutes } from './routes/company-media.js';
import { registerOutreachRoutes } from './routes/outreach.js';
import { registerAutopilotRoutes } from './routes/autopilot.js';
import { registerTradeAssessmentRoutes } from './routes/trade-assessment.js';
import { registerCompanyMemoryRoutes } from './routes/company-memory.js';
import { registerProductSpecRoutes } from './routes/product-specs.js';
import { registerAiDossierRoutes } from './routes/ai-dossiers.js';
import { createMemoryDataSourceHealthStore, createPostgresDataSourceHealthStore } from './workflows/data-source-probes.js';
import { createMemoryModelFallbackEventStore, createPostgresModelFallbackEventStore } from './model/fallback-events.js';
import { createMemoryModelPriceBook, createPostgresModelPriceBook } from './model/price-book.js';
import {
  createMemoryMeteringStore,
  createPostgresMeteringStore,
  runWithMeteringContext,
  wrapWorkflowForMetering,
} from './model/metering.js';
import { registerBillingHooks } from './model/billing-hooks.js';
import { registerModelSlotsRoutes } from './routes/model-slots.js';
import { registerBillingRoutes } from './routes/billing.js';
import { startBalanceWatch } from './model/balance-watch.js';
import { startWhatsAppHealthWatch } from './routes/whatsapp-health-watch.js';
import { startFailureEscalation } from './workflows/escalation.js';
import { flushMemoryFromEvents, formatCompanyMemoryForPrompt, getCompanyMemory } from './workflows/company-memory.js';
import { formatProductSpecsForAiPrompt, listProductAiSpecs } from './workflows/product-ai-spec.js';
import { formatCompanyAiProfileCompact, getCompanyAiProfile } from './workflows/company-ai-profile.js';
import { formatMarketPlaybooksForPrompt, listMarketAiPlaybooks } from './workflows/market-ai-playbook.js';
import { formatAssessmentDirectivesCompact, getAssessmentAiDirectives } from './workflows/assessment-ai-directives.js';
import { evaluateFullAutoReadiness } from './workflows/autonomy-readiness.js';
import { announceToMainThread } from './workflows/announce.js';
import { scanCompletedInvestigations } from './workflows/investigation-announce.js';
import type { ImapTransport, SmtpTransport } from './mail/smtp-imap.js';
import type { EnrichmentClient } from './workflows/enrichment-pipeline.js';
import {
  AUTOPILOT_WORKFLOW,
  getAutopilotPolicy,
  getPriceCatalog,
  listApprovalItems,
  startAutopilotWatchdog,
  type AutopilotDeps,
} from './workflows/autopilot.js';
import type { DiscoveryFrontierDeps } from './workflows/discovery-frontier.js';
import {
  buildInvestigationSystemPrompt,
  loadInvestigationForThread,
  startInvestigationLoop,
  recoverInterruptedInvestigations,
  resolveInvestigationAllowedToolNames,
} from './workflows/investigation-launch.js';
import { loadBusinessClaims } from './db/profile-facts.js';
import { isProductFact, isUseFact } from './workflows/profile-readiness.js';

export type BuildServerOptions = {
  env: ServerEnv;
  repository?: Repository;
  harnessStore?: HarnessStore;
  chatProvider?: ChatProvider;
  modelGateway?: ModelGateway;
  workflowRunner?: WorkflowRunner;
  pool?: Pool;
  runMigrations?: boolean;
  seedAnboDemo?: boolean;
  emailDns?: unknown;
  dnsResolver?: BuyerDnsResolver;
  fetchFn?: typeof fetch;
  uploadStorage?: unknown;
  sourceContentExtractorOverride?: unknown;
  websiteSourceFetcherOverride?: unknown;
  publicProcurement?: ProcurementReader;
  smtpTransport?: SmtpTransport;
  imapTransport?: ImapTransport;
  enrichmentClient?: EnrichmentClient;
  pauseBetweenSends?: (ms: number) => Promise<void>;
  deepseekWebTools?: DeepSeekWebTools;
  contactExtractor?: BuyerContactExtractor;
};

export type BuiltServer = FastifyInstance & {
  repository: Repository;
  workflowRunner: WorkflowRunner;
  runtime: AgentRuntime<ServerToolContext>;
};

type ErrorLike = { statusCode?: unknown; code?: unknown; message?: unknown; details?: unknown };
const isStructuredAppError = (error: unknown): error is ErrorLike & { statusCode: number; code: string; message: string } => {
  const row = error as ErrorLike;
  return typeof row?.statusCode === 'number' && typeof row.code === 'string' && typeof row.message === 'string';
};

/** PostgreSQL 错误码 22P02（invalid_text_representation）：非 UUID 等非法输入不应上浮为 500。 */
const isPgInvalidTextRepresentation = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '22P02';

// 路径基准一律用 import.meta.url（apps/server/src 或编译后 dist 到仓库根都是 3 级），不再依赖进程 cwd。
const SERVER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const MIGRATIONS_DIR = resolve(SERVER_ROOT, 'infra/migrations');
const WEB_DIST_DIR = resolve(SERVER_ROOT, 'apps/web/dist');

/**
 * 按 MODEL_PROVIDER 装配模型网关：
 * - openai：优先全能力走 OpenAI；若同时配置了 DEEPSEEK_API_KEY，则在 OpenAI 没 tokens/余额耗尽时自动切 DeepSeek；
 * - deepseek：全部能力直接走 DeepSeek；
 * - hybrid：智能类（画像/市场/获客）优先走 OpenAI（OpenAI 没 tokens 时自动切 DeepSeek），执行类走 DeepSeek；
 * - fake：本地模拟；production 拒绝启动（env 校验之外的装配层兜底，防止绕过 loadEnv 直接注入）。
 */
export function buildModelGateway(
  env: ServerEnv,
  onFallback?: (event: FallbackNotice) => void,
  onRecover?: (info: { primaryProvider: string }) => void,
): ModelGateway {
  const makeDeepSeek = () =>
    new OpenAiModelGateway(
      env.DEEPSEEK_API_KEY!,
      env.DEEPSEEK_MODEL ?? 'deepseek-flash',
      env.DEEPSEEK_MODEL ?? 'deepseek-flash',
      env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com/v1',
      env.DEEPSEEK_MODEL ?? 'deepseek-flash',
      'deepseek',
      'DeepSeek',
    );
  const makeOpenAi = () =>
    new OpenAiModelGateway(
      env.OPENAI_API_KEY!,
      env.OPENAI_MODEL ?? 'gpt-4o-mini',
      env.OPENAI_MODEL ?? 'gpt-4o-mini',
      env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
    );

  if (env.MODEL_PROVIDER === 'deepseek') {
    if (!env.DEEPSEEK_API_KEY) throw new Error('MODEL_PROVIDER=deepseek 时必须配置 DEEPSEEK_API_KEY');
    return makeDeepSeek();
  }
  if (env.MODEL_PROVIDER === 'openai') {
    if (!env.OPENAI_API_KEY) throw new Error('MODEL_PROVIDER=openai 时必须配置 OPENAI_API_KEY');
    const openai = makeOpenAi();
    if (env.DEEPSEEK_API_KEY) {
      return new HybridModelGateway(openai, makeDeepSeek(), onFallback, { routeAllOpenAiFirst: true, ...(onRecover ? { onRecover } : {}) });
    }
    return openai;
  }
  if (env.MODEL_PROVIDER === 'hybrid') {
    if (!env.OPENAI_API_KEY || !env.DEEPSEEK_API_KEY)
      throw new Error('MODEL_PROVIDER=hybrid 时必须同时配置 OPENAI_API_KEY 与 DEEPSEEK_API_KEY');
    return new HybridModelGateway(makeOpenAi(), makeDeepSeek(), onFallback, { ...(onRecover ? { onRecover } : {}) });
  }
  if (env.NODE_ENV === 'production') throw new Error('生产环境禁止使用 fake 模型供应商');
  return new FakeModelGateway();
}

/**
 * 装配主对话 Agent ChatProvider：
 * - fake → FakeChatProvider；
 * - deepseek → OpenAiCompatibleChatProvider（DeepSeek）；
 * - openai / hybrid 且同时配置 OPENAI_API_KEY 与 DEEPSEEK_API_KEY → FallbackChatProvider（主 OpenAI，没 tokens 自动切 DeepSeek）；
 * - 仅配置其一时走已配置的真实供应商。
 */
/**
 * BE-10 主对话降级判定扩面：额度耗尽、可重试的基础设施故障（超时/断网/限流/5xx）、
 * 鉴权失效（401/403，密钥级持续故障）均触发切换；请求逻辑错误（400/422 等非 retryable 4xx）
 * 不切换——同一非法请求在备用供应商必然同样失败。
 * 遮蔽风险由降级事件台账+系统自检呈现承担，不再以「直接失败」为代价换可见性。
 */
export function widenedChatShouldFallback(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const e = error as { quotaExhausted?: unknown; retryable?: unknown; upstreamStatus?: unknown };
  if (e.quotaExhausted === true) return true;
  if (e.retryable === true) return true;
  return e.upstreamStatus === 401 || e.upstreamStatus === 403;
}

export function buildChatProvider(
  env: ServerEnv,
  hooks?: {
    onFallback?: (notice: ChatFallbackNotice) => void;
    onRecover?: (info: { primaryProvider: string; fallbackProvider: string }) => void;
    shouldFallback?: (error: unknown) => boolean;
  },
): ChatProvider {
  if (env.MODEL_PROVIDER === 'fake') return new FakeChatProvider();
  const makeDeepSeekChat = () =>
    new OpenAiCompatibleChatProvider({
      baseUrl: env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com/v1',
      apiKey: env.DEEPSEEK_API_KEY!,
      model: env.DEEPSEEK_MODEL ?? 'deepseek-chat',
      providerLabel: 'DeepSeek',
    });
  if (env.MODEL_PROVIDER === 'deepseek') {
    if (!env.DEEPSEEK_API_KEY) throw new Error('MODEL_PROVIDER=deepseek 时必须配置 DEEPSEEK_API_KEY');
    return makeDeepSeekChat();
  }
  if (env.OPENAI_API_KEY) {
    const primary = new OpenAiResponsesProvider({
      baseUrl: env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
      apiKey: env.OPENAI_API_KEY,
      model: env.OPENAI_MODEL ?? 'gpt-4o-mini',
      providerLabel: 'OpenAI',
      reasoningEffort: env.OPENAI_REASONING_EFFORT || undefined,
    });
    if (env.DEEPSEEK_API_KEY) {
      return new FallbackChatProvider({
        primary,
        fallback: makeDeepSeekChat(),
        primaryLabel: 'OpenAI',
        fallbackLabel: 'DeepSeek',
        cooldownMs: 30 * 60_000,
        ...(hooks?.shouldFallback ? { shouldFallback: hooks.shouldFallback } : {}),
        ...(hooks?.onFallback ? { onFallback: hooks.onFallback } : {}),
        ...(hooks?.onRecover ? { onRecover: hooks.onRecover } : {}),
      });
    }
    return primary;
  }
  if (env.DEEPSEEK_API_KEY) return makeDeepSeekChat();
  return new FakeChatProvider();
}

export async function buildServer(options: BuildServerOptions): Promise<BuiltServer> {
  const env = options.env;
  // 生产必须 Postgres：内存仓储重启即丢数据，不允许仅告警继续启动。
  if (!env.DATABASE_URL && !options.repository && env.NODE_ENV === 'production') {
    throw new Error('生产环境必须配置 DATABASE_URL（PostgreSQL 连接串）');
  }
  const pool = options.pool ?? (env.DATABASE_URL ? new Pool({ connectionString: env.DATABASE_URL }) : undefined);
  // hardened 部署（RUN_MIGRATIONS_ON_BOOT=false）跳过启动迁移：受限业务角色无 DDL
  // 权限，迁移由部署工序以高权限身份显式执行；版本对齐由健康检查 expectedMigration 把关。
  const migrateOnBoot = env.RUN_MIGRATIONS_ON_BOOT !== 'false';
  if (pool && options.runMigrations !== false && migrateOnBoot) {
    await runMigrations(pool, MIGRATIONS_DIR);
  }
  const latestMigration = (await listMigrationFiles(MIGRATIONS_DIR).catch(() => [] as string[])).at(-1);
  // 平台运维池：DATABASE_SERVICE_URL 显式配置时独立成池（firefly_service/BYPASSRLS），
  // 否则回退业务主池（dev/未整改环境语义不变——platform* 方法行为与整改前完全一致）。
  const servicePool = env.DATABASE_SERVICE_URL ? new Pool({ connectionString: env.DATABASE_SERVICE_URL }) : undefined;
  const repository = options.repository ?? (pool ? new PostgresRepository(pool, latestMigration, servicePool) : new MemoryRepository());
  const harnessStore = options.harnessStore ?? (pool ? new PostgresHarnessStore(pool) : new MemoryHarnessStore());
  // 数据源健康存取单一实例：探测记录与自检聚合共用（内存模式拆两会分裂事实）。
  const dataSourceHealth = pool ? createPostgresDataSourceHealthStore(pool) : createMemoryDataSourceHealthStore();
  const modelFallbackEvents = pool ? createPostgresModelFallbackEventStore(pool) : createMemoryModelFallbackEventStore();
  const modelPriceBook = pool ? createPostgresModelPriceBook(pool) : createMemoryModelPriceBook();
  // BE-12 余额制计量：存储单实例 + 模块级钩子注册（供应商边界断言/上报经 ALS 归属租户）。
  const meteringStore = pool ? createPostgresMeteringStore(pool) : createMemoryMeteringStore();
  const billingHooks = registerBillingHooks({
    metering: meteringStore,
    priceBook: modelPriceBook,
    enforcementEnabled: env.BILLING_ENFORCEMENT_ENABLED,
    onError: (error) => app.log.warn({ err: error }, 'billing hook error'),
  });
  // hybrid 回退告警回调闭包引用后文的 app 与双向容灾实例：回调只在运行期触发，彼时均已完成初始化。
  let chatProviderRef: ChatProvider | undefined;
  let sourceExtractorRef: SourceContentExtractor | undefined;
  const modelGateway =
    options.modelGateway ??
    buildModelGateway(
      env,
      (event) => {
        app.log.warn({ modelFallback: event }, 'model provider fallback');
        void modelFallbackEvents
          .record({
            lane: 'gateway',
            kind: 'fallback',
            operation: event.operation,
            primaryProvider: event.primaryProvider,
            fallbackProvider: event.fallbackProvider,
            errorCode: event.errorCode,
            failureKind: event.failureKind,
            upstreamStatus: event.statusCode,
            message: event.message,
          })
          .catch(() => {});
        if (event.errorCode === 'QUOTA_EXHAUSTED') {
          if (chatProviderRef instanceof FallbackChatProvider) {
            chatProviderRef.markQuotaExhausted(event.message);
          }
          if (sourceExtractorRef instanceof FallbackSourceContentExtractor) {
            sourceExtractorRef.markQuotaExhausted();
          }
        }
      },
      (info) => {
        app.log.info({ modelRecover: info }, '模型网关主供应商已恢复');
        void modelFallbackEvents
          .record({
            lane: 'gateway',
            kind: 'recovery',
            operation: '工作流结构化调用',
            primaryProvider: info.primaryProvider,
            fallbackProvider: info.primaryProvider === 'openai' ? 'deepseek' : 'openai',
            errorCode: '',
            failureKind: '',
            upstreamStatus: null,
            message: '主供应商恢复，切回主用',
          })
          .catch(() => {});
      },
    );
  const chatProvider =
    options.chatProvider ??
    buildChatProvider(env, {
      shouldFallback: widenedChatShouldFallback,
      onFallback: (notice) => {
        app.log.warn({ chatFallback: notice }, 'OpenAI 对话故障，已自动切换至 DeepSeek');
        void modelFallbackEvents
          .record({
            lane: 'chat',
            kind: 'fallback',
            operation: '主对话',
            primaryProvider: notice.primaryProvider,
            fallbackProvider: notice.fallbackProvider,
            errorCode: 'CHAT_PROVIDER_FAILURE',
            failureKind: '',
            upstreamStatus: typeof notice.upstreamStatus === 'number' ? notice.upstreamStatus : null,
            message: notice.reason,
          })
          .catch(() => {});
        const untilMs = Date.parse(notice.cooldownUntil);
        const validUntil = Number.isFinite(untilMs) ? untilMs : undefined;
        if (modelGateway instanceof HybridModelGateway) {
          modelGateway.markQuotaExhausted(notice.reason, validUntil);
        }
        if (sourceExtractorRef instanceof FallbackSourceContentExtractor) {
          sourceExtractorRef.markQuotaExhausted(validUntil);
        }
      },
      onRecover: (info) => {
        app.log.info({ chatRecover: info }, 'OpenAI 对话已恢复，切回主供应商');
        void modelFallbackEvents
          .record({
            lane: 'chat',
            kind: 'recovery',
            operation: '主对话',
            primaryProvider: info.primaryProvider,
            fallbackProvider: info.fallbackProvider,
            errorCode: '',
            failureKind: '',
            upstreamStatus: null,
            message: '主供应商恢复，切回主用',
          })
          .catch(() => {});
      },
    });
  chatProviderRef = chatProvider;
  const realCompactionProvider = !options.chatProvider && !(chatProvider instanceof FakeChatProvider) ? chatProvider : undefined;

  const uploadStorage = new LocalUploadStorage(env.UPLOAD_DIR);
  const sourceStorage = (options.uploadStorage as UploadStorage | undefined) ?? uploadStorage;
  const openaiSourceExtractor = env.OPENAI_API_KEY
    ? new OpenAISourceContentExtractor(
        env.OPENAI_API_KEY,
        env.OPENAI_MODEL_VISION ?? 'gpt-4.1-mini',
        'gpt-4o-mini-transcribe',
        env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
        'OpenAI',
      )
    : undefined;
  const deepseekSourceExtractor = env.DEEPSEEK_API_KEY
    ? new OpenAISourceContentExtractor(
        env.DEEPSEEK_API_KEY,
        env.DEEPSEEK_MODEL_VISION ?? env.DEEPSEEK_MODEL ?? 'deepseek-chat',
        'gpt-4o-mini-transcribe',
        env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com/v1',
        'DeepSeek',
      )
    : undefined;
  const sourceContentExtractor: SourceContentExtractor =
    (options.sourceContentExtractorOverride as SourceContentExtractor | undefined) ??
    (env.MODEL_PROVIDER === 'deepseek'
      ? (deepseekSourceExtractor ?? openaiSourceExtractor ?? new DisabledSourceContentExtractor())
      : openaiSourceExtractor && deepseekSourceExtractor
        ? new FallbackSourceContentExtractor(openaiSourceExtractor, deepseekSourceExtractor, {
            onFallback: (info) => {
              app.log.warn({ sourceExtractorFallback: info }, 'OpenAI 资料解析故障，已自动切换至 DeepSeek');
              void modelFallbackEvents
                .record({
                  lane: 'source-extractor',
                  kind: 'fallback',
                  operation: `资料解析 ${info.filename}`.slice(0, 80),
                  primaryProvider: 'openai',
                  fallbackProvider: 'deepseek',
                  errorCode: 'EXTRACTOR_PROVIDER_FAILURE',
                  failureKind: info.failureKind ?? '',
                  upstreamStatus: null,
                  message: info.reason,
                })
                .catch(() => {});
              if (chatProviderRef instanceof FallbackChatProvider) chatProviderRef.markQuotaExhausted(info.reason);
              if (modelGateway instanceof HybridModelGateway) modelGateway.markQuotaExhausted(info.reason);
            },
          })
        : (openaiSourceExtractor ?? deepseekSourceExtractor ?? new DisabledSourceContentExtractor()));
  sourceExtractorRef = sourceContentExtractor;
  const websiteSourceFetcher =
    (options.websiteSourceFetcherOverride as WebsiteSourceFetcherLike | undefined) ?? new SafeWebsiteSourceFetcher();
  const deepseekWebTools: DeepSeekWebTools | undefined =
    options.deepseekWebTools ??
    (env.DEEPSEEK_API_KEY && env.NODE_ENV !== 'test' && env.MODEL_PROVIDER !== 'fake'
      ? createDeepSeekWebTools({
          apiKey: env.DEEPSEEK_API_KEY,
          baseUrl: env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com/v1',
          model: env.DEEPSEEK_MODEL ?? 'deepseek-flash',
          ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
        })
      : undefined);
  const emailContext = {
    env,
    repository,
    ...(options.emailDns ? { emailDns: options.emailDns as EmailDnsResolver } : {}),
    ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
    // DNS 解析桩透传：缺失时测试环境真实 resolveMx 外呼——慢/离线/VPN 下无常数界，是全量负载 flake 之源。
    ...(options.dnsResolver ? { dnsResolver: options.dnsResolver } : {}),
    ...(options.pauseBetweenSends ? { pauseBetweenSends: options.pauseBetweenSends } : {}),
    ...(options.smtpTransport ? { smtpTransport: options.smtpTransport } : {}),
    ...(options.imapTransport ? { imapTransport: options.imapTransport } : {}),
    uploadStorage: sourceStorage,
  };
  // 模型原生联系方式提取器——与 deepseekWebTools 同密钥同模型，语义理解层（深抓官网时主路径）
  const contactExtractor =
    options.contactExtractor ??
    (env.DEEPSEEK_API_KEY && env.NODE_ENV !== 'test' && env.MODEL_PROVIDER !== 'fake'
      ? createDeepSeekContactExtractor({
          apiKey: env.DEEPSEEK_API_KEY,
          baseUrl: env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com/v1',
          model: env.DEEPSEEK_MODEL ?? 'deepseek-flash',
          ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
        })
      : undefined);
  let workflowRunner = options.workflowRunner;
  const autopilotDeps: AutopilotDeps = {
    env,
    repository,
    modelGateway,
    uploadStorage: sourceStorage,
    ...(pool ? { pool } : {}),
    websiteReader: websiteSourceFetcher,
    ...(contactExtractor ? { contactExtractor } : {}),
    ...(deepseekWebTools ? { deepseekWebTools } : {}),
    ...(options.smtpTransport ? { smtpTransport: options.smtpTransport } : {}),
    ...(options.imapTransport ? { imapTransport: options.imapTransport } : {}),
    ...(options.enrichmentClient ? { enrichmentClient: options.enrichmentClient } : {}),
    ...(options.emailDns ? { emailDns: options.emailDns as EmailDnsResolver } : {}),
    ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
    ...(options.pauseBetweenSends ? { pauseBetweenSends: options.pauseBetweenSends } : {}),
    scheduleNextAutopilotChunk: async (principal, nextInput) => {
      if (!workflowRunner?.persistent) return;
      await workflowRunner.startWorkflow(AUTOPILOT_WORKFLOW, nextInput, {
        tenantId: principal.tenantId,
        idempotencyKey: `autopilot:${nextInput.companyId}:${nextInput.activation}:r${nextInput.round}`,
      });
    },
    startBuyerDiscovery: async (principal, targetInput) => {
      if (!workflowRunner) return false;
      const started = await workflowRunner.startWorkflow(
        'buyer_discovery',
        {
          companyId: targetInput.companyId,
          userId: principal.userId,
          targetMarketId: targetInput.targetId,
          targetCount: 10,
          reusePrior: true,
        },
        {
          tenantId: principal.tenantId,
          idempotencyKey: `autopilot-disc:${targetInput.targetId}:${new Date().toISOString().slice(0, 10)}`,
        },
      );
      return !started.alreadyExisted;
    },
    // 批次 D 托管入口：低水位补池启动新调查循环——闭包引用运行时装配的 runtime（TDZ 安全：
    // 托管执行晚于装配完成）。investigationLoopEnabled 政策开关按企业启用，默认走旧勘探管道。
    startInvestigation: async (principal, input) => {
      const launched = await startInvestigationLoop({ repository, runtime }, principal, input.companyId, {
        goal: input.goal,
        ...(input.countryCode ? { countryCode: input.countryCode } : {}),
        ...(input.productName ? { productName: input.productName } : {}),
      });
      return { threadId: launched.threadId, ...(launched.reused ? { reused: launched.reused } : {}) };
    },
    syncZohoInbox: (principal, companyId, requestId) => syncCompanyInbox(emailContext, principal, companyId, requestId),
    sendZohoEmail: (principal, draftId, kind, companyId, expected) =>
      sendReviewedCompanyEmail(emailContext, principal, draftId, kind, undefined, companyId, expected),
  };
  // 全球勘探依赖：与原会话工具内联装配同源（网络检索/验真能力复用托管依赖），
  // 供 frontier_explore_round durable 工作流替代原同步内联执行平面。
  const discoveryFrontierDeps: DiscoveryFrontierDeps = {
    env,
    repository,
    // AI 提供商与原路由内联装配严格同源：任何非 fake 的 chatProvider（含测试注入的 mock）
    // 都要参与勘探研判——realCompactionProvider 排除了显式 override，直接用会把测试与
    // 定制部署的 AI 能力静默降级成无研判（同行/噪声全部入池）。
    ...(!(chatProvider instanceof FakeChatProvider) ? { chatProvider } : {}),
    ...(autopilotDeps.fetchFn ? { fetchFn: autopilotDeps.fetchFn } : {}),
    ...(autopilotDeps.dnsResolver ? { dnsResolver: autopilotDeps.dnsResolver } : {}),
    ...(autopilotDeps.websiteReader ? { websiteReader: autopilotDeps.websiteReader } : {}),
    ...(autopilotDeps.deepseekWebTools ? { deepseekWebTools: autopilotDeps.deepseekWebTools } : {}),
    ...(autopilotDeps.contactExtractor ? { contactExtractor: autopilotDeps.contactExtractor } : {}),
    ...(autopilotDeps.enrichmentClient ? { enrichmentClient: autopilotDeps.enrichmentClient } : {}),
  };
  const definitions = createWorkflowDefinitions({
    repository,
    modelGateway,
    uploadStorage,
    websiteSourceFetcher,
    autopilot: autopilotDeps,
    discoveryFrontier: discoveryFrontierDeps,
    enableLiveGlobalDiscovery: env.NODE_ENV !== 'test' && env.MODEL_PROVIDER !== 'fake',
    ...(deepseekWebTools ? { deepseekWebTools } : {}),
    ...(realCompactionProvider ? { chatProvider: realCompactionProvider } : {}),
    ...(options.publicProcurement
      ? { publicProcurement: options.publicProcurement }
      : env.NODE_ENV !== 'test' && env.MODEL_PROVIDER !== 'fake'
        ? {
            publicProcurement: {
              ...createPublicProcurement(),
              discoverSites: siteLookup(fetch, deepseekWebTools),
              ...(licensedConfigured(env)
                ? {
                    licensedFor: (tenantId: string) => licensedFor(env, tenantId),
                    inspectLicensed: commercialShipments({
                      url: 'https://api.panjiva.com/latest/shipments/search',
                      key: env.PANJIVA_API_KEY ?? '',
                      clientId: env.PANJIVA_CLIENT_ID,
                      clientSecret: env.PANJIVA_CLIENT_SECRET,
                    }),
                  }
                : {}),
              ...(env.HUNTER_API_KEY
                ? { verifyMailbox: hunterVerifier(env.HUNTER_API_KEY), findPurchasers: hunterDirectory(env.HUNTER_API_KEY) }
                : {}),
            },
          }
        : {}),
    materials: {
      harnessStore,
      storage: sourceStorage,
      extractor: sourceContentExtractor,
      startClarification: async (principal, input) => {
        const next = await workflowRunner!.startWorkflow(
          CLARIFICATION_WORKFLOW,
          { ...input, userId: principal.userId },
          {
            tenantId: principal.tenantId,
            idempotencyKey: [input.threadId, input.profileId, input.preferredProduct].filter(Boolean).join(':'),
          },
        );
        return next.runId;
      },
    },
    ...(pool
      ? {
          scheduleProfileReminder: async (principal, input) => {
            await workflowRunner!.startWorkflow(
              PROFILE_REMINDER_WORKFLOW,
              { ...input, userId: principal.userId },
              {
                tenantId: principal.tenantId,
                idempotencyKey: [input.previousRunId, input.gapKey, input.dueAt].join(':'),
              },
            );
          },
        }
      : {}),
    privateTenantId: env.FIREFLY_PRIVATE_TENANT_ID,
    syncInbox: (principal, companyId, requestId) => syncCompanyInbox(emailContext, principal, companyId, requestId),
    scheduleInbox: (principal, companyId, subscription, dueAt) =>
      scheduleCompanyInbox(workflowRunner!, principal, companyId, subscription, dueAt),
    // fake 模型模式（测试/本地无密钥）不装配真实视觉解析器——否则截图解析会带着空密钥
    // 打真实 DeepSeek/OpenAI 端点。缺省后工作流回退到模型网关自带能力（fake 网关有确定性实现）。
    screenshotParser:
      env.MODEL_PROVIDER === 'fake'
        ? undefined
        : env.MODEL_PROVIDER === 'deepseek' || !env.OPENAI_API_KEY
          ? new ConversationScreenshotParser(
              env.DEEPSEEK_API_KEY,
              env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com/v1',
              env.DEEPSEEK_MODEL_VISION ?? env.DEEPSEEK_MODEL ?? 'deepseek-chat',
            )
          : new ConversationScreenshotParser(
              env.OPENAI_API_KEY,
              env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
              env.OPENAI_MODEL_VISION ?? 'gpt-4.1-mini',
              env.DEEPSEEK_API_KEY
                ? {
                    apiKey: env.DEEPSEEK_API_KEY,
                    baseUrl: env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com/v1',
                    model: env.DEEPSEEK_MODEL_VISION ?? env.DEEPSEEK_MODEL ?? 'deepseek-chat',
                  }
                : undefined,
            ),
  });
  // DATABASE_URL 缺失时回落内存仓储仅限非生产环境（生产 fail-fast 见函数入口）。
  let durableEngine: DurableEngine | undefined;
  if (!workflowRunner) {
    if (pool) {
      // 测试环境节拍提速：全量串行套件共享同一 durable 库，默认 500ms 轮询+4 并发
      // 在套件负载下实测 queued→拾取可超 15s（断言装置抖动根因）。生产默认不变。
      durableEngine = new DurableEngine({
        pool,
        ...(process.env.DURABLE_POLL_MS ? { pollIntervalMs: Number(process.env.DURABLE_POLL_MS) } : {}),
        ...(process.env.DURABLE_CONCURRENCY ? { concurrency: Number(process.env.DURABLE_CONCURRENCY) } : {}),
      });
      // BE-12：注册前包裹计量上下文——工作流执行全程携带租户/任务/能力三级归属。
      for (const definition of definitions) durableEngine.register(wrapWorkflowForMetering(definition));
      workflowRunner = new DurableWorkflowRunner(durableEngine);
    } else {
      const memory = new MemoryWorkflowRunner();
      for (const definition of definitions) memory.register(wrapWorkflowForMetering(definition));
      workflowRunner = memory;
    }
  }

  const workflowUiBinder = new WorkflowCompletionUiBinder({ repository, workflowRunner, harnessStore });
  workflowUiBinder.start();

  /**
   * 按线程解析真实发起人 principal：Thread.userId 是创建会话的成员。
   * 不再回退到「租户最早活跃成员」（多成员环境下归属错误）。
   * 发起人被移出租户或账号被禁用时抛出中文错误，run 失败并如实告知用户。
   */
  const resolveThreadPrincipal = async (thread: Thread): Promise<Principal> => {
    if (!thread.tenantId) {
      throw new AppError(500, 'THREAD_CONTEXT_INVALID', '会话线程缺少租户信息，无法确定执行身份');
    }
    // listTenantMembers 需要 principal 仅用于定位租户；用仅含 tenantId 的系统主体查询。
    const system: Principal = {
      tenantId: thread.tenantId,
      userId: '00000000-0000-4000-8000-000000000000',
      email: 'system@firefly.local',
      role: 'OWNER',
    };
    const members = await repository.listTenantMembers(system);
    const member = members.find((item) => item.id === thread.userId);
    if (!member) {
      throw new AppError(404, 'THREAD_OWNER_NOT_FOUND', '会话发起人已不在当前租户中，无法继续执行任务');
    }
    if (member.status !== 'ACTIVE') {
      throw new AppError(403, 'THREAD_OWNER_DISABLED', '会话发起人账号已被禁用，无法继续执行任务');
    }
    return { tenantId: thread.tenantId, userId: member.id, email: member.email, role: member.role };
  };
  const toolContext = async (thread: Thread, invocation?: ToolInvocation): Promise<ServerToolContext> => ({
    principal: await resolveThreadPrincipal(thread),
    ...(thread.companyId ? { companyId: thread.companyId } : {}),
    threadId: thread.id,
    latestUserText: async () => {
      const event = (await harnessStore.listEvents(thread.id)).reverse().find((e) => e.type === 'user_message' || e.type === 'steer');
      return String(event?.payload['content'] ?? '');
    },
    env,
    repository,
    metering: meteringStore,
    harnessStore,
    workflowRunner,
    workflowUiBinder,
    sendReviewedEmail: (principal, draftId, kind, companyId, expected) =>
      sendReviewedCompanyEmail(emailContext, principal, draftId, kind, undefined, companyId, expected),
    autopilotDeps,
    chatProvider,
    ...(invocation ? { invocation } : {}),
    modelGateway,
    ...(deepseekWebTools ? { deepseekWebTools } : {}),
    // 调查循环启动器：闭包引用运行时装配的 runtime——工具执行晚于装配完成，TDZ 安全。
    startInvestigationLoop: async (input) => {
      const principal = await resolveThreadPrincipal(thread);
      if (!thread.companyId) throw new Error('调查须在企业作用域内执行');
      return startInvestigationLoop({ repository, runtime }, principal, thread.companyId, input);
    },
  });
  const systemPrompt = async (thread: Thread): Promise<string> => {
    const principal = await resolveThreadPrincipal(thread);
    const companyId = thread.companyId ?? (await soleWorkspaceCompany(repository, principal))?.id;
    if (!companyId)
      return buildSystemPrompt({ extra: '本方企业尚未确定。空工作区可建立企业资料，多企业工作区按用户指定的本方企业开展业务。' });
    // 调查运行分支：INVESTIGATION 记录以 thread.id 为键——命中即切换调查员人格（1.2）。
    const investigation = await loadInvestigationForThread(repository, principal, companyId, thread.id).catch(() => null);
    if (investigation) {
      const [company, claims] = await Promise.all([
        repository.getCompany(principal, companyId).catch(() => null),
        loadBusinessClaims(repository, principal, companyId, undefined, 'working').catch(() => []),
      ]);
      const digest = claims
        .filter((c) => isProductFact(c) || isUseFact(c))
        .slice(0, 10)
        .map((c) => `· ${c.claimText.replace(/[\r\n]+/g, ' ').slice(0, 110)}`)
        .join('\n');
      // 方向级理解（1.3①）：合作模式倾向答案——调查定向的最高价值输入，确定性读取自澄清记录。
      const gapRecords = await repository.listWorkspaceRecords(principal, companyId, 'PROFILE_GAP').catch(() => []);
      const directionAnswers = gapRecords
        .filter((row) => String(row.data['field'] ?? '') === 'direction' && typeof row.data['answerText'] === 'string')
        .map(
          (row) =>
            `· 合作模式倾向（业主亲口）：${String(row.data['answerText'])
              .replace(/[\r\n]+/g, ' ')
              .slice(0, 200)}`,
        )
        .join('\n');
      const scopeBits = [investigation.scope.countryCode, investigation.scope.productName, investigation.scope.industryLabel]
        .filter(Boolean)
        .join(' · ');
      return buildInvestigationSystemPrompt({
        companyName: company?.legalName ?? company?.displayName ?? '本方企业',
        goal: investigation.goal,
        investigationKey: thread.id,
        statusLine: `范围：${scopeBits || '不限'}。当前状态：${investigation.status}。已登记候选 ${investigation.counters.candidatesRegistered} / 来源 ${investigation.counters.sourcesRegistered} / 缺口 ${investigation.gaps.length}。`,
        ...(digest || directionAnswers ? { enterpriseContext: [directionAnswers, digest].filter(Boolean).join('\n') } : {}),
      });
    }
    const [
      brief,
      autopilotPolicy,
      priceCatalog,
      approvals,
      companyMemory,
      productSpecList,
      companyAiProf,
      marketPlaybookList,
      assessmentDir,
      autonomyReadiness,
    ] = await Promise.all([
      enterpriseBrief(repository, principal, companyId),
      getAutopilotPolicy(repository, principal, companyId).catch(() => null),
      getPriceCatalog(repository, principal, companyId).catch(() => []),
      listApprovalItems(repository, principal, companyId).catch(() => []),
      getCompanyMemory(repository, principal, companyId).catch(() => ({ items: [], lastDreamAt: null, updatedAt: null })),
      listProductAiSpecs(repository, principal, companyId).catch(() => ({ specs: [], companyName: '', industry: '' })),
      getCompanyAiProfile(repository, principal, companyId).catch(() => null),
      listMarketAiPlaybooks(repository, principal, companyId).catch(() => ({ playbooks: [], activeTargets: [] })),
      getAssessmentAiDirectives(repository, principal, companyId).catch(() => null),
      evaluateFullAutoReadiness(repository, principal, companyId).catch(() => null),
    ]);
    const formattedMemory = formatCompanyMemoryForPrompt(companyMemory);
    const formattedProductSpecs = formatProductSpecsForAiPrompt(productSpecList.specs);
    const formattedCompanyProfile = companyAiProf ? formatCompanyAiProfileCompact(companyAiProf.contract) : '';
    const formattedMarketPlaybooks = formatMarketPlaybooksForPrompt(marketPlaybookList.playbooks);
    const formattedAssessmentGuardrails = assessmentDir ? formatAssessmentDirectivesCompact(assessmentDir) : '';
    const label = (value: string) => value.replace(/[\r\n\t]/g, ' ').slice(0, 120);
    const selected = brief.markets.filter((m) => m.selected);
    const pendingApprovals = approvals.filter((item) => item.status === 'PENDING');
    const pendingRfqApprovals = pendingApprovals.filter((item) => item.kind === 'RFQ_RESPONSE').length;
    const autopilotStatus = autopilotPolicy
      ? [
          autopilotPolicy.enabled
            ? autopilotPolicy.circuitReason
              ? `熔断暂停（${label(autopilotPolicy.circuitReason)}）`
              : '运行中'
            : '未开启',
          `分级 ${AUTONOMY_LEVEL_ZH[resolveAutonomyLevel(autopilotPolicy)]}`,
          `每日发信上限 ${autopilotPolicy.dailySendCap} 封`,
          pendingApprovals.length > 0
            ? `待审批 ${pendingApprovals.length} 项${pendingRfqApprovals > 0 ? `（含 ${pendingRfqApprovals} 条询盘回复）` : ''}`
            : '当前无积压审批',
          ...(autonomyReadiness
            ? [
                `全自动就绪度 ${autonomyReadiness.score}%（${autonomyReadiness.eligibleForFullAuto ? '已具备全自动条件' : '建议保持半自动人工批示'}）`,
                ...(autonomyReadiness.conflicts.length > 0
                  ? [
                      `跨档案冲突 ${autonomyReadiness.conflicts.length} 项：${autonomyReadiness.conflicts
                        .slice(0, 2)
                        .map((c) => label(c.title))
                        .join('；')}`,
                    ]
                  : []),
              ]
            : []),
        ].join(' · ')
      : '尚未配置';
    const pricingSummary =
      priceCatalog.length > 0
        ? `已录入 ${priceCatalog.length} 项产品底价（${priceCatalog
            .slice(0, 4)
            .map((p) => label(p.productName))
            .join('、')}${priceCatalog.length > 4 ? '等' : ''}）`
        : '尚未录入产品出厂底价';

    let crossThreadContext: string | undefined;
    if (thread.kind === 'page_assist') {
      const pageLines: string[] = [
        `当前处于页面协助抽屉（${label(thread.title)}），专注回答用户正在查看的页面内容；如做出业务变更会同步写入企业工作区。`,
      ];
      const companyThreads = await harnessStore.listThreads({ tenantId: principal.tenantId }).catch(() => []);
      const mainThread = companyThreads.find(
        (t) => t.id !== thread.id && t.status === 'active' && t.companyId === companyId && t.kind === 'main',
      );
      if (mainThread) {
        const mainEvents = await harnessStore.listEvents(mainThread.id).catch(() => []);
        const mainCheckpoint = extractLatestCheckpoint(mainEvents);
        if (mainCheckpoint?.summary) {
          pageLines.push('【主对话已整理前情参考】\n' + mainCheckpoint.summary.slice(0, 1500));
        }
      }
      crossThreadContext = pageLines.join('\n');
    }

    return buildSystemPrompt({
      companyName: label(brief.company.name),
      ...(brief.company.industry ? { industry: label(brief.company.industry) } : {}),
      mainProducts: brief.products
        .filter((p) => p.confirmed)
        .slice(0, 12)
        .map((p) => label(p.name) + (p.ready ? (p.uses.length ? '（' + label(p.uses[0]!) + '）' : '') : '（用途待核对）')),
      targetMarkets: (() => {
        const list: string[] = [];
        if (brief.marketPortfolio) {
          if (brief.marketPortfolio.rolloutMode === 'GLOBAL_AUTO') {
            const scopeText = brief.marketPortfolio.focusRegions.length ? brief.marketPortfolio.focusRegions.join('、') : '全球不限大洲';
            list.push(`【全球自动滚动拓展 · ${scopeText}】`);
          }
          for (const c of brief.marketPortfolio.activeCountries) {
            list.push(`${c.name}（${c.code}${c.priority === 'HIGH' ? ' · 高优' : ''}）`);
          }
        }
        for (const m of selected.slice(0, 12)) {
          const item = label(m.product) + ' · ' + m.country + (m.mode === 'simulated' ? '（模拟）' : '');
          if (!list.includes(item)) list.push(item);
        }
        return list.slice(0, 14);
      })(),
      queueCounts: brief.queueCounts,
      pendingFollowUps: brief.counts.followUps,
      pendingClaims: brief.pendingCount,
      activeOpportunities: brief.counts.opportunities,
      autopilotStatus,
      pricingSummary,
      ...(formattedCompanyProfile ? { companyProfileContract: formattedCompanyProfile } : {}),
      ...(formattedProductSpecs ? { productSpecs: formattedProductSpecs } : {}),
      ...(formattedMarketPlaybooks ? { marketPlaybooks: formattedMarketPlaybooks } : {}),
      ...(formattedAssessmentGuardrails ? { assessmentGuardrails: formattedAssessmentGuardrails } : {}),
      ...(formattedMemory ? { companyMemory: formattedMemory } : {}),
      ...(crossThreadContext ? { crossThreadContext } : {}),
      extra: [
        '企业资料 ' + brief.sourceCount + ' 份，有可查原文的核准事实 ' + brief.confirmedCount + ' 条',
        '客户 ' + brief.counts.customers + ' 家，待回复 ' + brief.counts.replies + ' 家，到期商机 ' + brief.counts.dueDeals + ' 个',
        ...(brief.assessment
          ? [
              `外贸能力评估（V${brief.assessment.version}）：${brief.assessment.totalScore} 分（${brief.assessment.gradeLabel} · ${brief.assessment.cultivationTierLabel}），主要堵点 ${brief.assessment.topBottlenecks.map((b) => `${b.code} ${b.label}`).join('、')}`,
            ]
          : []),
        ...brief.questions
          .filter((q) => q.threadId === thread.id && q.status === 'OPEN')
          .slice(0, 1)
          .map((q) => '当前待补问题 ' + label(q.question) + '，仅在用户明确回复时用 profile_answer_clarification，runId=' + q.runId),
        ...brief.opportunities.slice(0, 3).map((o) => '商机 ' + label(o.customer) + ' · ' + label(o.title) + ' · ' + o.due.slice(0, 10)),
      ].join('。'),
    });
  };

  const runtime = new AgentRuntime<ServerToolContext>({
    store: harnessStore,
    provider: withBuyerFileRead(chatProvider),
    maxSteps: async (thread: Thread) => {
      // 调查运行：步数预算放大（1.4 精细化前的基础配额）；常规对话维持原上限。
      // 契约：预算探测永不抛错——run 创建前执行，发起人禁用/移除等异常须留待运行内部失败
      // （systemPrompt/toolContext 解析携带中文原因），不得在 postMessage 阶段截断。
      try {
        if (thread.companyId) {
          const principal = await resolveThreadPrincipal(thread).catch(() => null);
          if (principal) {
            const inv = await loadInvestigationForThread(repository, principal, thread.companyId, thread.id).catch(() => null);
            if (inv) return env.AGENT_INVESTIGATION_MAX_STEPS;
          }
        }
      } catch {
        // 探测失败退化默认预算——见上契约。
      }
      return env.AGENT_MAX_STEPS;
    },
    maxTranscriptMessages: env.AGENT_MAX_TRANSCRIPT_MESSAGES,
    compactionTriggerMessages: env.AGENT_COMPACTION_TRIGGER_MESSAGES,
    compactionTriggerChars: env.AGENT_COMPACTION_TRIGGER_CHARS,
    compactionKeepRecentTurns: env.AGENT_COMPACTION_KEEP_RECENT_TURNS,
    slimToolResultAfterTurns: env.AGENT_SLIM_TOOL_AFTER_TURNS,
    slimToolResultMaxChars: env.AGENT_SLIM_TOOL_MAX_CHARS,
    // 仅在真实远程模型运行时启用语义前情压缩，测试桩与 FakeChatProvider 走确定性摘要避免消耗模拟队列。
    ...(realCompactionProvider ? { compactionProvider: realCompactionProvider } : {}),
    // 压缩前静默落盘（OpenClaw Pre-Compaction Memory Flush）：在早期回合被折叠前先沉淀企业长期偏好与红线。
    beforeCompact: async (thread, eventsToCompact) => {
      if (!thread.companyId) return;
      const principal = await resolveThreadPrincipal(thread);
      await flushMemoryFromEvents(repository, principal, thread.companyId, eventsToCompact, realCompactionProvider);
    },
    tools: createServerTools(),
    // 批次 D 安全红线（方案 6.1）：调查线程（后台无人监督自主体）工具白名单——
    // 无外发/无审批决定/无嵌套调查；常规线程有人在场不限制（null）。
    resolveAllowedToolNames: async (thread) => {
      if (!thread.companyId) return null;
      const principal = await resolveThreadPrincipal(thread).catch(() => null);
      if (!principal) return null;
      return resolveInvestigationAllowedToolNames(repository, principal, thread.companyId, thread.id);
    },
    toolContext,
    systemPrompt,
    resolveDeferredTool: (thread, runId) =>
      resolveDeferredWorkflow(workflowRunner, thread, runId, (run) => workflowUiBinder.reconcile(run)),
    cancelDeferredTool: (thread, runId) => cancelDeferredWorkflow(workflowRunner, thread, runId),
    // BE-12：主对话循环计量上下文——租户归属经 run→thread 链解析（崩溃恢复路径同样覆盖）。
    instrumentRunLoop: async (runId, fn) => {
      const run = await harnessStore.getRun(runId);
      const thread = run ? await harnessStore.getThread(run.threadId) : null;
      if (!thread?.tenantId) return fn();
      // taskRunId 填 harness run id（三级归属在主对话车道补齐任务级）；
      // 显式覆盖防「工作流内触发 postMessage」未来路径继承父级 runId 的泄漏。
      return runWithMeteringContext(
        { tenantId: thread.tenantId, companyId: thread.companyId ?? undefined, taskRunId: runId, capability: 'main-chat' },
        fn,
      );
    },
  });

  // 回填托管与后台长任务的 Announce & Dreaming 依赖，使后台事件主动回传至企业唯一主对话。
  const announceDeps = { runtime, harnessStore };
  autopilotDeps.announce = announceDeps;
  discoveryFrontierDeps.announce = announceDeps;
  // 升级通道真实实现回填：深抓零产出高潜候选自动 spawn 联络专项调查。
  // forceNew 强制独立线程——同 scope 不同 prospect 的调查不得相互复用（去重闸在 prospect.contactInvestigationAt）。
  discoveryFrontierDeps.startContactInvestigation = async (input) => {
    await startInvestigationLoop({ repository, runtime }, input.principal, input.companyId, {
      goal: input.goal,
      countryCode: input.countryCode,
      productName: input.productName,
      forceNew: true,
      autoTrigger: input.autoTrigger,
    });
  };
  autopilotDeps.harnessStore = harnessStore;
  if (realCompactionProvider) autopilotDeps.compactionProvider = realCompactionProvider;

  workflowUiBinder.setOutcomeListener(async ({ snapshot, sourceThreadId, workflowLabel }) => {
    if (snapshot.status !== 'completed') return;
    if (!['market_research', 'buyer_discovery', 'buyer_development', 'buyer_enrichment', 'profile_analysis'].includes(snapshot.workflow)) {
      return;
    }
    const sourceThread = await harnessStore.getThread(sourceThreadId);
    if (!sourceThread || sourceThread.kind === 'main' || !sourceThread.companyId) return;
    const principal = await resolveThreadPrincipal(sourceThread).catch(() => null);
    if (!principal) return;
    await announceToMainThread(announceDeps, principal, sourceThread.companyId, {
      dedupeKey: `wf:${snapshot.runId}`,
      category: 'workflow',
      title: `后台任务「${workflowLabel}」已完成`,
      summary: `此前在「${sourceThread.title}」发起的${workflowLabel}已产出最新结果，已同步写入企业工作区，你可以直接在主对话继续推进下一步。`,
      actionPrompt: `帮我汇报刚才完成的「${workflowLabel}」核心结论和下一步建议`,
    });
  });

  const app = Fastify({
    // 安全终审加固（fastify GHSA-5jx6 类慢速 body DoS 的纵深防御）：
    // requestTimeout 只约束「完整接收请求」阶段——慢速发送/永不结束的 body 在 5 分钟内被切断；
    // 响应发送（含 SSE 长连接、批量拟稿的长等待响应）不受此限。
    requestTimeout: 300_000,
    // bodyLimit 显式化（默认同为 1MB）——JSON 表单上限；文件上传走 multipart 独立限额不受影响。
    bodyLimit: 1_048_576,
    logger:
      env.NODE_ENV === 'test'
        ? false
        : {
            serializers: {
              req: (req) => ({ method: req.method, url: req.url?.split('?')[0], hostname: req.hostname, remoteAddress: req.ip }),
            },
          },
  }) as unknown as BuiltServer;
  // 私有案例租户凭证约束所需环境（authenticate 读取）。
  app.fireflyEnv = env;
  // 平台吊销热路径：停用租户/成员后已签发 JWT 在 30s 缓存窗口内失效。
  injectAccountStatusLookup((userId) => repository.getAuthAccountStatus(userId));
  app.repository = repository;
  app.workflowRunner = workflowRunner;
  app.runtime = runtime;

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: '请求参数校验失败',
          details: error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
        },
        requestId: request.id,
      });
    }
    if (isStructuredAppError(error)) {
      return reply.code(error.statusCode).send({
        error: { code: error.code, message: error.message, ...(error.details !== undefined ? { details: error.details } : {}) },
        requestId: request.id,
      });
    }
    // PG 22P02（invalid_text_representation）：非 UUID/非法字面量入参穿透到 SQL 层时归一化为 400，
    // 不允许上浮 500（zod 收紧是第一道防线，本映射是存储层兜底线）。
    if (isPgInvalidTextRepresentation(error)) {
      return reply.code(400).send({ error: { code: 'VALIDATION_ERROR', message: '请求参数格式不正确' }, requestId: request.id });
    }
    const envelope = toErrorEnvelope(error, request.id);
    request.log.error(error);
    return reply.code(envelope.statusCode).send(envelope.body);
  });
  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors, { origin: true, credentials: true });
  await app.register(jwt, { secret: env.JWT_SECRET });
  await app.register(multipart);
  // 速率限制（安全终审 Wave 1）：global:false——逐路由配置，SSE 长连接与常规浏览不受影响。
  // 限流面：登录/注册/邀请接受（爆破与批量注册）+ 对话消息（AI 成本放大）。
  await app.register(rateLimit, { global: false });
  // gzip/br 全局压缩：570KB 入口与 1.1MB antd chunk 裸传的首屏代价在工厂办公弱网被放大数倍。
  // SSE 走 reply.raw 直写不经过 onSend 钩子，结构上不受压缩影响。
  await app.register(fastifyCompress, { encodings: ['br', 'gzip'] });

  app.get('/health', async () => ({ ok: true, service: 'firefly-server' }));
  // 详细健康视图属部署侦察信息（供应商拓扑/降级状态/上下文调参）——
  // 未认证调用方只得最小存活断言；持有有效会话的成员才见细节（审查 P2 整改）。
  app.get('/api/v1/health', async (request) => {
    let authenticated = false;
    try {
      await request.jwtVerify();
      authenticated = true;
    } catch {
      authenticated = false;
    }
    if (!authenticated) return { ok: true };
    return {
      ok: true,
      database: pool
        ? await repository.checkHealth().catch((error) => ({ ok: false, detail: error instanceof Error ? error.message : String(error) }))
        : { ok: true, mode: 'memory' },
      models: {
        configuredProvider: env.MODEL_PROVIDER,
        autoFallbackToDeepSeek: Boolean(env.OPENAI_API_KEY && env.DEEPSEEK_API_KEY && env.MODEL_PROVIDER !== 'fake'),
        chat:
          chatProvider instanceof FallbackChatProvider
            ? chatProvider.getStatus()
            : {
                activeProvider: env.MODEL_PROVIDER === 'deepseek' ? 'DeepSeek' : env.MODEL_PROVIDER === 'fake' ? 'Fake' : 'OpenAI',
                inFallback: false,
                fallbackUntil: null,
                lastReason: null,
              },
        gateway:
          modelGateway instanceof HybridModelGateway
            ? modelGateway.getStatus()
            : {
                mode: env.MODEL_PROVIDER,
                inFallback: false,
                fallbackUntil: null,
                lastReason: null,
              },
      },
      context: {
        maxSteps: env.AGENT_MAX_STEPS,
        investigationMaxSteps: env.AGENT_INVESTIGATION_MAX_STEPS,
        maxTranscriptMessages: env.AGENT_MAX_TRANSCRIPT_MESSAGES,
        compactionTriggerMessages: env.AGENT_COMPACTION_TRIGGER_MESSAGES,
        compactionTriggerChars: env.AGENT_COMPACTION_TRIGGER_CHARS,
        compactionKeepRecentTurns: env.AGENT_COMPACTION_KEEP_RECENT_TURNS,
        slimToolResultAfterTurns: env.AGENT_SLIM_TOOL_AFTER_TURNS,
        slimToolResultMaxChars: env.AGENT_SLIM_TOOL_MAX_CHARS,
      },
    };
  });

  await registerAuthRoutes(app, {
    env,
    repository,
    ...(meteringStore ? { metering: meteringStore } : {}),
    seedAnboDemo:
      options.seedAnboDemo === false
        ? undefined
        : async (repo, principal) => {
            await seedAnboDemo(repo as never, principal as never);
          },
  });
  await registerAuditRoutes(app, { repository });
  await registerWorkspaceRoutes(app, {
    env,
    repository,
    runtime,
    workflowRunner,
    ...(realCompactionProvider ? { chatProvider: realCompactionProvider } : {}),
  });
  await registerThreadRoutes(app, { repository, runtime, harnessStore, modelGateway, workflowUiBinder, workflowRunner, env });
  await registerContentAssetRoutes(app, { env, repository, storage: (options.uploadStorage as never) ?? uploadStorage });
  await registerConversationRoutes(app, {
    repository,
    workflowRunner,
    storage: (options.uploadStorage as never) ?? uploadStorage,
    modelGateway,
  });
  await registerOperationRoutes(app, { env, repository });
  await registerTaskRoutes(app, { workflowRunner, repository });
  await registerSocialRoutes(app, { env, repository, ...(options.fetchFn ? { fetcher: options.fetchFn as never } : {}) });
  await registerPlatformAdminRoutes(app, { env, repository, ...(meteringStore ? { metering: meteringStore } : {}) });
  await registerSystemHealthRoutes(app, {
    env,
    repository,
    workflowRunner,
    dataSourceHealth,
    modelFallbackEvents,
    modelGateway,
    chatProvider,
    ...(options.fetchFn ? { fetcher: options.fetchFn as never } : {}),
  });
  await registerModelSlotsRoutes(app, {
    invalidatePriceCache: () => billingHooks.invalidatePriceCache(),
    env,
    repository,
    modelGateway,
    chatProvider,
    modelFallbackEvents,
    modelPriceBook,
    ...(options.fetchFn ? { fetcher: options.fetchFn as never } : {}),
  });
  registerBillingRoutes(app, { metering: meteringStore, enforcementEnabled: env.BILLING_ENFORCEMENT_ENABLED, env });
  registerWhatsApp(app, repository, env, options.fetchFn);
  await registerIntegrationRoutes(app, { env, repository });
  await registerMarketRoutes(app, { repository });
  await registerCustomerPortfolioRoutes(app, { repository });
  await registerCompanyMediaRoutes(app, { env, repository });
  await registerOutreachRoutes(app, { repository, workflowRunner });
  await registerAutopilotRoutes(app, { ...autopilotDeps, workflowRunner });
  await registerTradeAssessmentRoutes(app, { env, repository, chatProvider });
  await registerCompanyMemoryRoutes(app, {
    repository,
    harnessStore,
    ...(realCompactionProvider ? { compactionProvider: realCompactionProvider } : {}),
  });
  await registerProductSpecRoutes(app, {
    repository,
    ...(realCompactionProvider ? { chatProvider: realCompactionProvider } : {}),
  });
  await registerAiDossierRoutes(app, {
    repository,
    env,
    dataSourceHealth,
    workflowRunner: workflowRunner!,
    websiteReader: websiteSourceFetcher,
    announce: announceDeps,
    ...(discoveryFrontierDeps.startContactInvestigation
      ? { startContactInvestigation: discoveryFrontierDeps.startContactInvestigation }
      : {}),
    ...(discoveryFrontierDeps.contactExtractor ? { contactExtractor: discoveryFrontierDeps.contactExtractor } : {}),
    ...(deepseekWebTools ? { deepseekWebTools } : {}),
    ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
    ...(options.dnsResolver ? { dnsResolver: options.dnsResolver } : {}),
    ...(options.enrichmentClient ? { enrichmentClient: options.enrichmentClient } : {}),
    ...(!(chatProvider instanceof FakeChatProvider) ? { chatProvider } : {}),
  });
  await registerQuotationRoutes(app, { repository });
  await registerTradeDocumentRoutes(app, { repository });
  await registerTradeOrderRoutes(app, repository);
  await registerEmailConnectionRoutes(app, {
    ...emailContext,
    runner: workflowRunner,
    recurring: Boolean(durableEngine),
  });
  await registerMailCenterRoutes(app, {
    env,
    repository,
    emailContext,
    storage: sourceStorage,
    ...(options.smtpTransport ? { smtpTransport: options.smtpTransport } : {}),
    chatProvider,
  });
  await registerSourceRoutes(app, {
    env,
    repository,
    storage: sourceStorage,
    sourceContentExtractor,
    websiteSourceFetcher,
  });
  await registerSourceIntakeRoutes(app, {
    repository,
    runtime,
    runner: workflowRunner,
    storage: sourceStorage,
    maxUploadBytes: env.MAX_UPLOAD_BYTES,
  });

  const webDist = WEB_DIST_DIR;
  const hasWebDist = existsSync(webDist);
  if (hasWebDist) {
    await app.register(fastifyStatic, {
      root: webDist,
      prefix: '/',
      setHeaders: (reply, filePath) => {
        if (filePath.endsWith('index.html')) {
          reply.header('Cache-Control', 'no-cache');
          return;
        }
        // vite 产物文件名带内容哈希，内容变则文件名变——可安全长缓存，回头客免重验证往返。
        if (/[/\\]assets[/\\]/.test(filePath)) {
          reply.header('Cache-Control', 'public, max-age=31536000, immutable');
        }
      },
    });
  }
  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/api/') || !hasWebDist) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: '接口不存在' }, requestId: request.id });
    }
    const pathname = request.url.split('?')[0] ?? '';
    if (pathname.startsWith('/assets/') || /\.(?:js|mjs|css|map|woff2?|png|jpe?g|svg|ico|webp)$/i.test(pathname)) {
      return reply.code(404).type('text/plain').send('Asset not found');
    }
    reply.header('Cache-Control', 'no-cache');
    return reply.sendFile('index.html');
  });

  let closing = false;
  workflowRunner.start?.();
  // 单进程重启时，任何遗留在数据库的 running 状态均已无内存循环，立即恢复避免对话永久卡在「执行中」
  const initialRecovery = runtime.recoverInterruptedRuns({ runningTimeoutMs: 0 }).catch((error) => {
    if (!closing) app.log.warn({ err: error }, 'harness 中断运行恢复失败');
  });
  // 批次 D 中断恢复：run 标记后扫描 RUNNING 调查——无活跃 run 的自动重驱（限次数防崩溃循环），
  // 超上限诚实标 FAILED 不假 RUNNING 泄漏。跨租户扫描对齐托管看门狗模式，异步执行不阻塞启动。
  if (env.NODE_ENV !== 'test' && pool) {
    void (async () => {
      await initialRecovery;
      try {
        // RLS FORCE 启用——workspace_business_records 裸查零行（生产实证逮到的静默失效）；
        // 对齐托管看门狗模式：tenants 无 RLS 先枚举，逐租户事务内注入 app.tenant_id 上下文再扫描。
        const tenantRows = await pool.query(`SELECT id FROM tenants WHERE COALESCE(status,'ACTIVE')='ACTIVE'`);
        for (const tenant of tenantRows.rows as Array<{ id: string }>) {
          const client = await pool.connect();
          let rows: Array<{ tenant_id: string; company_id: string }> = [];
          try {
            await client.query('BEGIN');
            await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant.id]);
            const result = await client.query(
              `SELECT DISTINCT tenant_id, company_id FROM workspace_business_records WHERE kind = 'INVESTIGATION' AND record_data->>'status' = 'RUNNING'`,
            );
            rows = result.rows as Array<{ tenant_id: string; company_id: string }>;
            await client.query('COMMIT');
          } catch {
            await client.query('ROLLBACK').catch(() => undefined);
          } finally {
            client.release();
          }
          for (const row of rows) {
            const systemPrincipal = {
              tenantId: row.tenant_id,
              userId: '00000000-0000-4000-8000-000000000000',
              email: 'watchdog@firefly.local',
              role: 'OWNER' as const,
            };
            if (await repository.getTenantEmergencyStop(systemPrincipal).then(Boolean, () => true)) continue;
            const members = await repository.listTenantMembers(systemPrincipal).catch(() => []);
            const owner =
              members.find((m) => m.status === 'ACTIVE' && m.role === 'OWNER') ??
              members.find((m) => m.status === 'ACTIVE' && ['ADMIN', 'OPERATOR'].includes(m.role));
            if (!owner) continue;
            const principal = { tenantId: row.tenant_id, userId: owner.id, email: owner.email, role: owner.role };
            const res = await recoverInterruptedInvestigations({ repository, runtime }, principal, row.company_id).catch(() => null);
            if (res && (res.resumed > 0 || res.failed > 0)) {
              app.log.info({ companyId: row.company_id, ...res }, '调查中断恢复执行');
            }
          }
        }
      } catch (error) {
        app.log.warn({ err: error }, '调查中断恢复扫描失败');
      }
    })();
  }
  // 启动幂等收尾：清理历史重复/已失效的 profile_clarification waiting 工作流（每家企业最多保留最新 1 条仍处于 OPEN 的待补追问）
  if (pool && env.NODE_ENV !== 'test') {
    void pool
      .query(
        `WITH ranked AS (
           SELECT id,
                  ROW_NUMBER() OVER (
                    PARTITION BY tenant_id, COALESCE(input->>'companyId', '')
                    ORDER BY updated_at DESC, created_at DESC
                  ) AS rn
           FROM durable_runs
           WHERE workflow = 'profile_clarification'
             AND status = 'waiting'
         ),
         open_runs AS (
           SELECT record_data->>'runId' AS run_id
           FROM workspace_business_records
           WHERE kind = 'PROFILE_GAP'
             AND record_data->>'status' = 'OPEN'
             AND record_data->>'runId' IS NOT NULL
         )
         UPDATE durable_runs
         SET status = 'cancelled',
             error = '已由启动巡检自动收敛历史重复或失效的待补追问',
             updated_at = NOW()
         WHERE id IN (
           SELECT r.id
           FROM ranked r
           WHERE r.rn > 1
              OR NOT EXISTS (SELECT 1 FROM open_runs o WHERE o.run_id = r.id::text)
         )`,
      )
      .catch((error) => {
        if (!closing) app.log.warn({ err: error }, '启动清理陈旧 profile_clarification 失败');
      });
  }
  const watchdogTimer = setInterval(() => {
    if (closing) return;
    void runtime.recoverInterruptedRuns().catch((error) => {
      if (!closing) app.log.warn({ err: error }, 'harness 超时孤儿运行巡检失败');
    });
  }, 30_000);
  watchdogTimer.unref();
  // BE-08 社媒发布守护：每分钟扫描到期 SCHEDULED 帖并逐条发布（瞬态失败留重试路径）。
  // 扫描互斥锁（安全终审 Wave 1）：60s 间隔+单帖外发数秒——到期帖积压或社媒 API 抖动时
  // 上一轮未跑完下一轮又起，双扫描器并发认领同一批帖。CAS 是最后防线，互斥锁消除常态自叠。
  let socialScanRunning = false;
  const socialScan = async () => {
    if (closing || socialScanRunning) return;
    socialScanRunning = true;
    try {
      // 守护仅在 PG 模式有意义（内存模式仅供测试直调 scanDueSocialPosts）。
      if (!pool) return;
      const rows = await pool.query<{ id: string }>("SELECT id FROM tenants WHERE COALESCE(status,'ACTIVE')='ACTIVE'");
      const tenantIds = rows.rows.map((row) => row.id);
      if (!tenantIds.length) return;
      const res = await scanDueSocialPosts(
        repository,
        tenantIds,
        env as unknown as Record<string, string | undefined>,
        (options.fetchFn as never) ?? undefined,
      );
      if (res.due > 0) app.log.info(`社媒发布扫描：到期 ${res.due} 帖，发布成功 ${res.published}、失败 ${res.failed}`);
    } catch (error) {
      if (!closing) app.log.warn({ err: error }, '社媒发布守护扫描失败');
    } finally {
      socialScanRunning = false;
    }
  };
  const socialScanTimer = setInterval(() => void socialScan(), 60_000);
  socialScanTimer.unref();
  const socialScanBoot = setTimeout(() => void socialScan(), 8_000);
  socialScanBoot.unref();
  // 调查成果送达桥：周期巡检终态调查并 announce 主对话（幂等，重启免疫）。
  let invScanRunning = false;
  const invScan = async () => {
    if (closing || invScanRunning || !pool) return;
    invScanRunning = true;
    try {
      const rows = await pool.query<{ id: string }>("SELECT id FROM tenants WHERE COALESCE(status,'ACTIVE')='ACTIVE'");
      const tenantIds = rows.rows.map((row) => row.id);
      if (!tenantIds.length) return;
      const res = await scanCompletedInvestigations(repository, announceDeps, tenantIds);
      if (res.announced > 0) app.log.info(`调查成果送达：新宣告 ${res.announced} 项终态调查`);
    } catch (error) {
      if (!closing) app.log.warn({ err: error }, '调查成果送达巡检失败');
    } finally {
      invScanRunning = false;
    }
  };
  const invScanTimer = setInterval(() => void invScan(), 60_000);
  invScanTimer.unref();
  const invScanBoot = setTimeout(() => void invScan(), 12_000);
  invScanBoot.unref();
  const resume = () => {
    if (closing) return;
    void runtime.resumeDeferredTools().catch((error) => {
      if (!closing) app.log.warn({ err: error }, '恢复后台任务结果失败');
    });
  };
  const resumeTimer = setInterval(resume, 800);
  resumeTimer.unref();
  // durable 终态运行留存清理：引擎已建成 pruneCompletedRuns 而从未接线调度——
  // durable_runs/steps 是工作流执行的操作性遥测（非业务台账），无界增长属设计断头线。
  // 每日+启动后 2 分钟各清一次，默认保留 30 天（DURABLE_PRUNE_DAYS 可调）。
  if (durableEngine && pool) {
    const pruneDays = Number(process.env.DURABLE_PRUNE_DAYS ?? 30);
    const prune = () => {
      if (closing) return;
      void durableEngine
        .pruneCompletedRuns(pruneDays)
        .then((deleted) => {
          if (deleted > 0) app.log.info(`durable 终态运行清理：删除 ${deleted} 条（保留 ${pruneDays} 天）`);
        })
        .catch((error) => {
          if (!closing) app.log.warn({ err: error }, 'durable 终态运行清理失败');
        });
    };
    const pruneBoot = setTimeout(prune, 120_000);
    pruneBoot.unref();
    const pruneTimer = setInterval(prune, 24 * 3600 * 1000);
    pruneTimer.unref();
  }
  const unsubscribeResume = workflowRunner.onEvent((event) => {
    if (['run.completed', 'run.failed', 'run.cancelled'].includes(event.type)) resume();
  });
  // BE-09 escalation：无对话归属的后台任务失败升级为主对话告警（有 threadId 的由完成回灌覆盖）。
  const unsubscribeEscalation = startFailureEscalation({
    runner: workflowRunner,
    ...(announceDeps ? { announce: announceDeps } : {}),
    onLog: (msg) => app.log.info(msg),
  });
  // BE-10 余额主动预警：周期真实探测 DeepSeek 余额，低位升级主对话（按日幂等）。
  const stopBalanceWatch =
    pool && env.NODE_ENV !== 'test'
      ? startBalanceWatch({
          pool,
          env,
          announce: announceDeps,
          ...(options.fetchFn ? { fetcher: options.fetchFn as never } : {}),
          onLog: (msg) => app.log.info(msg),
        })
      : null;
  // BE-07 收口：WhatsApp 官方通道令牌健康周期探测（配置存在时）。
  const stopWhatsAppHealthWatch = env.WHATSAPP_CLOUD_CONFIG
    ? startWhatsAppHealthWatch({
        repository,
        env,
        announce: announceDeps,
        ...(options.fetchFn ? { fetcher: options.fetchFn as never } : {}),
        onLog: (msg) => app.log.info(msg),
      })
    : null;
  const stopAutopilotWatchdog =
    pool && durableEngine && env.NODE_ENV !== 'test'
      ? startAutopilotWatchdog({
          pool,
          repository,
          workflowRunner,
          onLog: (msg) => app.log.info(msg),
        })
      : null;
  app.addHook('onClose', async () => {
    closing = true;
    stopAutopilotWatchdog?.();
    clearInterval(resumeTimer);
    clearInterval(socialScanTimer);
    clearTimeout(socialScanBoot);
    clearInterval(watchdogTimer);
    unsubscribeResume();
    unsubscribeEscalation();
    stopBalanceWatch?.();
    stopWhatsAppHealthWatch?.();
    await workflowUiBinder.stop();
    await workflowRunner.stop?.();
    await initialRecovery;
    if (!options.pool && pool) await pool.end();
  });
  return app;
}
