/**
 * 报价服务 —— 逐行语义移植自旧系统
 * `系统文件/apps/api/dist/src/domain/quotation-service.cjs`。
 *
 * 服务端权威规则（与旧系统一致）：
 * - 客户端提交的总价、版本号、租户 ID、审批信息一概不信任；
 * - 结构校验（shape/大小/危险键）→ 服务端自行 evaluate → ready 才允许落库；
 * - 幂等键正则 `^[A-Za-z0-9_-]{16,128}$`；同键同哈希重放返回原版本，同键异哈希冲突；
 * - 快照不可变；revision 由存储侧按 company 内最大版本 +1 分配（见 quotation-postgres 语义）。
 */
import { createHash, randomUUID } from 'node:crypto';
import * as Trade from './quote.js';
import type { QuoteEvaluation, QuoteInput, QuoteSnapshot } from './quote.js';

export interface QuotationError extends Error {
  statusCode: number;
  code: string;
  details?: unknown;
}

export function fail(status: number, code: string, message: string): QuotationError {
  return Object.assign(new Error(message), { statusCode: status, code }) as QuotationError;
}

type Canonical = null | boolean | number | string | Canonical[] | { [key: string]: Canonical };

const canonical = (value: unknown): Canonical =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.keys(value as Record<string, unknown>)
            .sort()
            .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
        )
      : (value as Canonical);

/** 规范化（键排序）JSON 的 sha256 —— 报价内容寻址。 */
export const hash = (value: unknown): string =>
  createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex');

/** 报价输入结构校验；不合法抛出带 statusCode/code 的错误。返回深拷贝。 */
export function validInput(value: unknown): QuoteInput {
  const v = value as QuoteInput | null;
  if (
    !v ||
    v.schema !== 1 ||
    !Array.isArray(v.goods) ||
    !v.goods.length ||
    v.goods.length > 100 ||
    !Array.isArray(v.costs) ||
    v.costs.length > 100 ||
    !v.route ||
    !v.conditions ||
    !v.pricing ||
    !v.insurance ||
    !v.cargo ||
    !v.fx
  )
    throw fail(422, 'QUOTE_SHAPE', '报价输入结构不完整');
  const raw = JSON.stringify(v);
  if (Buffer.byteLength(raw) > 128 * 1024) throw fail(413, 'QUOTE_SIZE', '报价数据过大');
  if (/"(?:__proto__|prototype|constructor)"\s*:/.test(raw)) throw fail(422, 'QUOTE_KEYS', '报价包含无效字段');
  return JSON.parse(raw) as QuoteInput;
}

export interface Principal {
  tenantId?: string;
  userId?: string;
  role?: string;
  email?: string;
}

/** 宿主注入的最小读取接口（身份、成员与客户归属）。 */
export interface QuotationRepository {
  getCompany(
    principal: Principal,
    companyId: string,
  ): Promise<{ id: string; name?: string; legalName?: string; foreignTradeName?: string | null } | null>;
  getCustomer(
    principal: Principal,
    customerId: string,
  ): Promise<{
    id: string;
    companyId?: string;
    legalName?: string;
    name?: string;
    countryCode?: string;
    domain?: string | null;
    profile?: { sourceType?: string } | null;
  } | null>;
}

/** 宿主注入的不可变版本存储接口（语义对齐 quotation-postgres.cjs）。 */
export interface QuotationStore {
  createImmutable(input: {
    tenantId: string;
    companyId: string;
    actorId: string;
    idempotencyKey: string;
    requestHash: string;
    candidate: QuoteSnapshot;
  }): Promise<{ version: QuoteSnapshot; replayed: boolean }>;
  get(tenantId: string, companyId: string, id: string): Promise<QuoteSnapshot | null>;
  list(tenantId: string, companyId: string): Promise<QuoteSnapshot[]>;
}

export interface QuotationServiceOptions {
  repository: QuotationRepository;
  quotes: QuotationStore;
  clock?: () => Date;
  allowSimulation?: boolean;
}

export function createQuotationService({ repository, quotes, clock = () => new Date(), allowSimulation = false }: QuotationServiceOptions) {
  if (!repository || !quotes) throw Error('Authenticated repository and quote repository are required');

  async function authorize(principal: Principal, companyId: string, write = false) {
    if (!principal?.tenantId || !principal?.userId) throw fail(401, 'AUTH_REQUIRED', '需要已认证企业成员');
    if (write && !['OWNER', 'ADMIN', 'OPERATOR'].includes(principal.role ?? '')) throw fail(403, 'QUOTE_ROLE', '当前角色无权创建报价版本');
    const company = await repository.getCompany(principal, companyId);
    if (!company) throw fail(404, 'COMPANY_NOT_FOUND', '未找到可访问的企业');
    return company;
  }

  async function calculate(principal: Principal, companyId: string, input: unknown): Promise<QuoteEvaluation> {
    await authorize(principal, companyId);
    const q = validInput(input);
    try {
      return Trade.evaluate(q, { today: clock().toISOString().slice(0, 10) });
    } catch {
      throw fail(422, 'QUOTE_INPUT', '报价参数无效，请核实数值和完整字段');
    }
  }

  async function createVersion(principal: Principal, companyId: string, input: unknown, idempotencyKey?: string) {
    const company = await authorize(principal, companyId, true);
    const q = validInput(input);
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(idempotencyKey || '')) throw fail(400, 'IDEMPOTENCY_REQUIRED', '需要有效的报价提交标识');

    const customer = await repository.getCustomer(principal, q.customerId);
    if (!customer || customer.companyId !== companyId) throw fail(404, 'QUOTE_CUSTOMER', '客户不属于当前企业');
    const exercise = customer.profile?.sourceType === 'EXERCISE' || customer.domain?.endsWith('.invalid');
    if (exercise) q.simulation = true;
    if (q.simulation && !allowSimulation && !exercise) {
      throw fail(422, 'SIMULATION_NOT_ALLOWED', '请为真实客户填写实际交易参数');
    }
    const now = clock().toISOString();
    const result = await calculate(principal, companyId, q);
    if (!result.ready) throw Object.assign(fail(422, 'QUOTE_INCOMPLETE', '报价存在未完成的核算项'), { details: result.issues });
    // 客户端提交的总价、版本号、租户 ID 与审批信息永不为权威 —— 全部由服务端重算与分配。
    const requestHash = hash({ ruleVersion: Trade.VERSION, input: q });
    const candidate = Trade.snapshot(q, {
      workspaceId: companyId,
      id: randomUUID(),
      now,
      today: now.slice(0, 10),
      // 署名优先级与拟稿签名链（threads.ts）同源：外文注册名是外贸单证的确定性事实源——
      // 报关/收汇/信用证只认注册外文名；未注册保留中文原名（绝不音译杜撰）。
      seller: { name: company.foreignTradeName || company.name || company.legalName },
      customer: { id: customer.id, name: customer.legalName || customer.name, country: customer.countryCode || '' },
    });
    return quotes.createImmutable({
      tenantId: principal.tenantId as string,
      companyId,
      actorId: principal.userId as string,
      idempotencyKey: idempotencyKey as string,
      requestHash,
      candidate,
    });
  }

  async function getVersion(principal: Principal, companyId: string, id: string) {
    await authorize(principal, companyId);
    const record = await quotes.get(principal.tenantId as string, companyId, id);
    if (!record) throw fail(404, 'QUOTE_NOT_FOUND', '未找到可访问的报价版本');
    return record;
  }

  async function listVersions(principal: Principal, companyId: string) {
    await authorize(principal, companyId);
    return quotes.list(principal.tenantId as string, companyId);
  }

  return { calculate, createVersion, getVersion, listVersions };
}
