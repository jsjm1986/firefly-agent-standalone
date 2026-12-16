/**
 * 集成资产登记 —— 逐行对齐旧系统 `sales-workspace.js` 的 `PUT integrations/:provider`。
 *
 * 校验矩阵（与旧端点一致，错误码细分）：
 * - 形状约束（zod strict，未知键 → 400）：prepared 必填；accountId /^[\w. -]*$/ 最长 80；
 *   resourceId 最长 64；pageUrl 最长 320；coverage 目录内国家码最多 40 个（trim+大写归一）。
 * - PROVIDER_FIELD：schema 内合法但本接口不使用的字段 → 422；
 * - PAGE_URL：非 HTTPS/非本渠道企业主页或公开号码链接 → 422（两种中文文案）；
 * - RESOURCE_ID：资源 ID 非数字 → 422（旧系统并入 zod 泛错，此处按契约细分为独立错误码）；
 * - ACCOUNT_ID：渠道类资产 ID 非数字 → 422；
 * - ASSET_REQUIRED：渠道类标记 prepared 但无任何资产 → 422。
 *
 * 同一套校验同时服务确定性 REST 端点与 ui-action `register-integration`。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '@firefly/shared';
import { directory, providerDefinition, type ProviderDef } from '@firefly/domain';
import type { Repository } from '../db/types.js';
import type { ServerEnv } from '../env.js';
import { authenticate, requireRole, adminRoles } from '../auth/index.js';

const notFound = (entity: string): AppError => new AppError(404, 'NOT_FOUND', `${entity}不存在`);

const knownCountries = new Set(directory.map((place) => place.code));
const countryCode = z
  .string()
  .trim()
  .toUpperCase()
  .refine((code) => knownCountries.has(code), '请选择目录中的国家或地区');

/**
 * 登记字段 schema（严格模式，对齐旧 registration.strict()）：
 * 未知键在 zod 层直接拒绝；schema 内但本接口不用的键走 PROVIDER_FIELD。
 * 注意 resourceId 的数字约束不在此处——按契约细分到 RESOURCE_ID 错误码的代码级检查。
 */
export const registrationSchema = z.strictObject({
  prepared: z.boolean(),
  accountId: z
    .string()
    .trim()
    .max(80)
    .regex(/^[\w. -]*$/)
    .optional(),
  resourceId: z.string().trim().max(64).optional(),
  pageUrl: z.string().trim().max(320).optional(),
  coverage: z.array(countryCode).max(40).optional(),
});

export type RegistrationInput = z.infer<typeof registrationSchema>;

/** 企业公开主页/号码链接校验（旧 publicPage 逐行移植，文案原样）。 */
export function publicPage(provider: string, value: string | undefined): string {
  if (!value) return '';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AppError(422, 'PAGE_URL', '请输入完整的官方主页 HTTPS 地址');
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const safe = url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash;
  const page =
    (provider === 'linkedin' && host === 'linkedin.com' && /^\/company\/[\w%-]+\/?$/.test(url.pathname) && !url.search) ||
    (provider === 'facebook' &&
      host === 'facebook.com' &&
      ((/^\/[\w.%-]+\/?$/.test(url.pathname) && !url.search) || (url.pathname === '/profile.php' && /^\?id=\d+$/.test(url.search)))) ||
    (provider === 'whatsapp' &&
      ((host === 'wa.me' && /^\/\d{7,15}\/?$/.test(url.pathname) && !url.search) ||
        (host === 'api.whatsapp.com' && url.pathname === '/send' && /^\?phone=\d{7,15}$/.test(url.search))));
  if (!safe || !page) throw new AppError(422, 'PAGE_URL', '请填写本渠道的企业主页或公开号码链接');
  return url.href;
}

/**
 * 登记数据装配与细分校验（旧 PUT 处理器循环逐行移植）。
 * 入参必须先通过 registrationSchema 解析；返回写入 workspace record 的 data。
 */
export function registrationData(definition: ProviderDef, input: RegistrationInput): Record<string, unknown> {
  const fields = definition.fields ?? [];
  if (Object.keys(input).some((key) => key !== 'prepared' && !fields.includes(key))) {
    throw new AppError(422, 'PROVIDER_FIELD', '此接口不使用该设置');
  }
  const data: Record<string, unknown> = { prepared: input.prepared };
  for (const field of fields) {
    if (field === 'coverage') data[field] = [...new Set(input.coverage ?? [])];
    else if (field === 'pageUrl') data[field] = publicPage(definition.id, input.pageUrl);
    else if (field === 'accountId') data[field] = input.accountId ?? '';
    else if (field === 'resourceId') data[field] = input.resourceId ?? '';
    else data[field] = (input as Record<string, unknown>)[field] ?? '';
  }
  if (typeof data['resourceId'] === 'string' && data['resourceId'] && !/^\d+$/.test(data['resourceId'])) {
    throw new AppError(422, 'RESOURCE_ID', '请填写数字资源 ID');
  }
  if (definition.group === 'channel' && typeof data['accountId'] === 'string' && data['accountId'] && !/^\d+$/.test(data['accountId'])) {
    throw new AppError(422, 'ACCOUNT_ID', '请填写数字资产 ID');
  }
  if (definition.group === 'channel' && data['prepared'] === true && !data['accountId'] && !data['pageUrl'] && !data['resourceId']) {
    throw new AppError(422, 'ASSET_REQUIRED', '请先登记企业资产 ID 或主页');
  }
  return data;
}

export type IntegrationRoutesContext = {
  env: ServerEnv;
  repository: Repository;
};

export async function registerIntegrationRoutes(app: FastifyInstance, context: IntegrationRoutesContext): Promise<void> {
  const repository = context.repository;

  // 多号码只登记资产，不暗示 WhatsApp 已授权外发。保留旧的单号登记。
  const wa = '/api/v1/companies/:companyId/whatsapp-accounts';
  app.get(wa, { preHandler: authenticate }, async (request) => {
    const { companyId } = z.object({ companyId: z.string().uuid() }).parse(request.params);
    if (!(await repository.getCompany(request.user, companyId))) throw notFound('企业');
    const rows = await repository.listWorkspaceRecords(request.user, companyId, 'INTEGRATION', 'whatsapp');
    return {
      items: rows
        .filter((row) => row.recordKey === 'whatsapp' || row.recordKey.startsWith('whatsapp:'))
        .map(({ data }) => ({
          name: data['name'],
          pageUrl: data['pageUrl'],
          accountId: data['accountId'],
          resourceId: data['resourceId'],
          prepared: data['prepared'],
        })),
    };
  });
  app.put(wa, { preHandler: requireRole(...adminRoles) }, async (request) => {
    const { companyId } = z.object({ companyId: z.string().uuid() }).parse(request.params);
    if (!(await repository.getCompany(request.user, companyId))) throw notFound('企业');
    const { name, phone } = z
      .object({
        name: z.string().trim().min(1).max(80),
        phone: z
          .string()
          .trim()
          .regex(/^\+?[1-9]\d{6,14}$/, '请填写含国家码的 WhatsApp 号码'),
      })
      .strict()
      .parse(request.body);
    const digits = phone.replace('+', '');
    const pageUrl = publicPage('whatsapp', 'https://wa.me/' + digits);
    return repository.atomic(request.user, 'wa:' + companyId + ':' + digits, async () => {
      const rows = await repository.listWorkspaceRecords(request.user, companyId, 'INTEGRATION', 'whatsapp');
      const existing = rows.find(
        (row) => row.data['pageUrl'] === pageUrl || row.data['pageUrl'] === 'https://api.whatsapp.com/send?phone=' + digits,
      );
      const row = await repository.updateWorkspaceRecord(
        request.user,
        companyId,
        'INTEGRATION',
        existing?.recordKey ?? 'whatsapp:' + digits,
        { ...existing?.data, name, pageUrl, prepared: true },
      );
      await repository.appendAudit(request.user, {
        action: 'whatsapp.registered',
        entityType: 'sales_workspace',
        entityId: row.id,
        after: { companyId },
      });
      return { name, pageUrl };
    });
  });

  // 对齐旧 sales-workspace.js：非托管集成的企业资产登记（OWNER/ADMIN）。
  app.put('/api/v1/companies/:companyId/integrations/:provider', { preHandler: requireRole(...adminRoles) }, async (request) => {
    const { companyId, provider } = z.object({ companyId: z.string().uuid(), provider: z.string().min(1).max(32) }).parse(request.params);
    const company = await repository.getCompany(request.user, companyId);
    if (!company) throw notFound('企业');
    const definition = providerDefinition(provider);
    if (!definition || definition.managed) throw notFound('可登记的接口');
    const input = registrationSchema.parse(request.body ?? {});
    const data = registrationData(definition, input);
    const row = await repository.updateWorkspaceRecord(request.user, company.id, 'INTEGRATION', definition.id, data);
    await repository.appendAudit(request.user, {
      action: 'integration.registration_updated',
      entityType: 'sales_workspace',
      entityId: row.id,
      after: { companyId: company.id },
    });
    return { configuration: row.data, updatedAt: row.updatedAt };
  });
}
