/**
 * 客户导入去重合并 + 沟通记忆乐观并发 —— 逐行语义移植自旧系统
 * `系统文件/apps/api/dist/src/domain/customer-intake.js`。
 *
 * - 去重键：规范化域名优先；否则 legalName（NFKC/去后缀括号/小写）+ countryCode；
 * - 已存在客户追加 intakeReferences 与联系人（按邮箱或姓名匹配去重）；
 * - MEMORY_CHANGED / MEMORY_REPLACED 为乐观并发控制：调用方必须携带读取时的记忆条数。
 */
import { randomUUID } from 'node:crypto';
import { AppError } from '../errors.js';

/** 规范化域名为注册主体键（去协议/www/末尾点，小写）。 */
export function domainKey(value: unknown): string {
  if (!value || !String(value).trim()) return '';
  try {
    const u = new URL(/^https?:\/\//i.test(String(value)) ? String(value) : 'https://' + value);
    return u.hostname
      .toLowerCase()
      .replace(/^www\./, '')
      .replace(/\.$/, '');
  } catch {
    return '';
  }
}

const norm = (s: unknown): string =>
  String(s || '')
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
const companyName = (value: unknown): string => norm(String(value || '').replace(/\s*\([A-Z][A-Z0-9& -]{1,11}\)\s*$/u, ''));

export interface IntakeRow {
  legalName: string;
  domain?: string | null;
  countryCode: string;
  buyerType?: string;
  ownerUserId?: string;
  source?: string;
  note?: string;
  marketScope?: string;
  contact?: string;
  role?: string;
  email?: string;
}

export interface IntakeContact {
  id: string;
  tenantId: string;
  customerId: string;
  fullName: string;
  jobTitle: string;
  email: string | null;
  linkedinUrl: string | null;
  facebookUrl: string | null;
  whatsapp: string | null;
  verificationStatus: string;
}

export interface IntakeCustomer {
  id: string;
  tenantId: string;
  companyId: string;
  sourceLeadId: string | null;
  legalName: string;
  domain: string | null;
  countryCode: string;
  buyerType: string;
  status: string;
  ownerUserId: string;
  nextAction: string;
  nextActionAt: string | null;
  tags: string[];
  profile: {
    sourceType?: string;
    sourceLabel?: string;
    businessSummary?: string;
    marketScope?: string;
    intakeReferences?: Array<{ source: string; website: string; marketScope: string; note: string }>;
    [key: string]: unknown;
  };
  contacts: IntakeContact[];
  createdAt: string;
  updatedAt: string;
  [key: string]: unknown;
}

export interface IntakePrincipal {
  tenantId: string;
  userId: string;
}

export interface IntakeResult {
  changes: IntakeCustomer[];
  items: Array<{ row: number; customerId: string; legalName: string; action: 'CREATE' | 'ADD_CONTACT' | 'EXISTING' }>;
}

/**
 * 逐行合并导入客户。`current` 为当前工作库全量客户（不会被修改——
 * 与旧系统一致：existing 通过展开复制，contacts 重新建数组）。
 */
export function intakeRows(principal: IntakePrincipal, companyId: string, current: IntakeCustomer[], rows: IntakeRow[]): IntakeResult {
  const known = [...current];
  const changes = new Map<string, IntakeCustomer>();
  const results: IntakeResult['items'] = [];
  for (const [index, row] of rows.entries()) {
    const domain = domainKey(row.domain);
    const existing = known.find(
      (c) =>
        (domain && domainKey(c.domain) === domain) ||
        (companyName(c.legalName) === companyName(row.legalName) && c.countryCode === row.countryCode),
    );
    const stamp = new Date().toISOString();
    const customer: IntakeCustomer = existing
      ? { ...existing, contacts: [...existing.contacts] }
      : {
          id: randomUUID(),
          tenantId: principal.tenantId,
          companyId,
          sourceLeadId: null,
          legalName: row.legalName,
          domain: domain || null,
          countryCode: row.countryCode,
          buyerType: row.buyerType || '待核实',
          status: 'VERIFYING',
          ownerUserId: row.ownerUserId || principal.userId,
          nextAction: '核实业务与联系渠道',
          nextActionAt: null,
          tags: [],
          profile: {
            sourceType: 'OWN',
            sourceLabel: row.source || '自有客户',
            businessSummary: row.note || '',
            marketScope: row.marketScope || '',
          },
          contacts: [],
          createdAt: stamp,
          updatedAt: stamp,
        };
    const references = Array.isArray(customer.profile?.intakeReferences) ? customer.profile.intakeReferences : [];
    const website = domain ? (/^https?:\/\//i.test(row.domain ?? '') ? (row.domain as string) : 'https://' + domain) : '';
    const reference = { source: row.source || '自有客户', website, marketScope: row.marketScope || '', note: row.note || '' };
    const newReference = !references.some(
      (item) =>
        item.source === reference.source &&
        item.website === website &&
        item.marketScope === reference.marketScope &&
        item.note === reference.note,
    );
    if (newReference) customer.profile = { ...customer.profile, intakeReferences: [...references, reference] };
    const hasContact = !!(row.contact || row.email);
    const match =
      hasContact &&
      customer.contacts.some(
        (c) =>
          (row.email && norm(c.email) === norm(row.email)) ||
          (row.contact && norm(c.fullName) === norm(row.contact) && (!row.email || !c.email)),
      );
    if (hasContact && !match) {
      customer.contacts.push({
        id: randomUUID(),
        tenantId: principal.tenantId,
        customerId: customer.id,
        fullName: row.contact || '企业公开联络',
        jobTitle: row.role || '',
        email: row.email || null,
        linkedinUrl: null,
        facebookUrl: null,
        whatsapp: null,
        verificationStatus: 'UNVERIFIED',
      });
    }
    if (!existing || (hasContact && !match) || newReference) {
      customer.updatedAt = stamp;
      changes.set(customer.id, customer);
      if (existing) known[known.indexOf(existing)] = customer;
      else known.push(customer);
    }
    results.push({
      row: index + 1,
      customerId: customer.id,
      legalName: customer.legalName,
      action: !existing ? 'CREATE' : hasContact && !match ? 'ADD_CONTACT' : 'EXISTING',
    });
  }
  return { changes: [...changes.values()], items: results };
}

export interface MemoryEntry {
  key?: string;
  replaces?: string;
  [key: string]: unknown;
}

/**
 * 追加客户沟通记忆（乐观并发）。
 * - key 重复：静默忽略，返回原列表；
 * - expected !== 当前条数：409 MEMORY_CHANGED；
 * - replaces 指向不存在或已被替代的记忆：409 MEMORY_REPLACED。
 */
export function addMemory(
  customer: { profile?: { communicationMemory?: MemoryEntry[] } },
  entry: MemoryEntry,
  expected: number,
): MemoryEntry[] {
  const previous = customer.profile?.communicationMemory || [];
  const duplicate = previous.find((v) => v.key === entry.key);
  if (duplicate) return previous;
  if (expected !== previous.length) throw new AppError(409, 'MEMORY_CHANGED', '客户记忆已更新，请重新读取后确认');
  if (entry.replaces && !previous.some((v) => v['id'] === entry.replaces && !previous.some((n) => n['replaces'] === v['id']))) {
    throw new AppError(409, 'MEMORY_REPLACED', '原记忆已有新版本');
  }
  return [...previous, { ...entry, id: randomUUID(), createdAt: new Date().toISOString() }];
}
