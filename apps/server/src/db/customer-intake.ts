/**
 * 客户录入 / 客户记忆 / 研究溯源纯逻辑 —— 1:1 移植自旧系统
 * `domain/customer-intake.js` 与 `domain/research-origin.js`。
 *
 * 架构契约中这些函数归属 @firefly/domain；该包尚未就绪，而 repository
 * 语义（去重合并、MEMORY_CHANGED/MEMORY_REPLACED 乐观并发、researchOrigins 追加）
 * 依赖它们，故在此桥接。domain 包就绪后应删除本文件并改从 @firefly/domain 导入。
 *
 * 语义逐行对齐旧实现，包括其在对象上原地可变/不可变的细微差异。
 */
import { randomUUID } from 'node:crypto';
import { AppError } from './errors.js';
import type {
  Customer,
  CustomerContact,
  CustomerMemoryEntry,
  CustomerMemoryEntryInput,
  IntakeResultItem,
  IntakeRowInput,
  JsonObject,
  LeadCompany,
  Principal,
  ResearchOrigin,
} from './types.js';

export function domainKey(value: string | null | undefined): string {
  if (!value || !String(value).trim()) return '';
  try {
    const u = new URL(/^https?:\/\//i.test(value) ? value : 'https://' + value);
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

/**
 * 名称兼容判定（三重去重语义裁决）：归一化后相等或一方包含另一方即视为同一实体的名称变体
 * （「Siemens」vs「Siemens Energy」兼容；「Siemens Energy」vs「Siemens Healthineers」不兼容——
 * 集团不同法人共用官网时绝不误并，对齐 collectLeads 刻意不按域名的既有决策）。
 */
export const intakeNamesCompatible = (a: string, b: string): boolean => {
  const na = companyName(a);
  const nb = companyName(b);
  if (!na || !nb) return false;
  return na === nb || na.includes(nb) || nb.includes(na);
};

/**
 * 新客核验任务清单（单一事实来源）——collectLeads 线索入池与 createCustomerIntake
 * 勘探/手工/来信录入共用：任何路径创建的 VERIFYING 客户都必须带同一份核对清单，
 * 否则核验面板无事项可点、用户找不到放行路径（Groschopp 零任务死端事故）。
 */
export function verificationTaskInputs(hasContacts: boolean): Array<{ type: string; title: string }> {
  return [
    { type: 'COMPANY_REVIEW', title: '复核企业真实性、业务匹配与证据来源' },
    ...(hasContacts ? [] : [{ type: 'CONTACT_ENRICH', title: '补充采购、技术或项目决策人' }]),
    { type: 'CHANNEL_VERIFY', title: '核验邮箱、LinkedIn、Facebook或WhatsApp入口' },
  ];
}

export function intakeRows(
  principal: Principal,
  companyId: string,
  current: Customer[],
  rows: IntakeRowInput[],
): { changes: Customer[]; items: IntakeResultItem[] } {
  const known = [...current];
  const changes = new Map<string, Customer>();
  const results: IntakeResultItem[] = [];
  for (const [index, row] of rows.entries()) {
    const domain = domainKey(row.domain);
    // 三重去重语义统一裁决（2026-12-19）：公司名归一化+国家为主键；域名仅在名称兼容时作佐证，
    // 绝不单独构成合并依据——此前 intake 仅凭域名即并，集团不同法人共用官网会被错误并户
    // （如 Siemens Energy 并入 Siemens Healthineers）。域名命中但名称不兼容时按独立实体入池
    // 并在 profile 留 sharedDomainNote 供人工复核，宁可保留疑似重复也不制造不可逆错误合并。
    const domainClash = domain ? known.find((c) => domainKey(c.domain) === domain) : undefined;
    const existing = known.find(
      (c) =>
        (domain && domainKey(c.domain) === domain && intakeNamesCompatible(c.legalName, row.legalName)) ||
        (companyName(c.legalName) === companyName(row.legalName) && c.countryCode === row.countryCode),
    );
    const stamp = new Date().toISOString();
    const customer: Customer = existing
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
            sourceType: row.sourceType || 'OWN',
            sourceLabel: row.source || '自有客户',
            businessSummary: row.note || '',
            // 集团例外复核标注：域名与他户相同但名称不兼容（如集团不同法人共用官网）——
            // 按裁决不合并但如实留痕，人工复核时可甄别是否真为重复。
            ...(domainClash && !intakeNamesCompatible(domainClash.legalName, row.legalName)
              ? {
                  sharedDomainNote: `域名与「${domainClash.legalName}」相同但企业名不兼容，按去重裁决未自动合并——若实为同一企业请人工归并。`,
                  sharedDomainWithCustomerId: domainClash.id,
                }
              : {}),
            ...(row.importStage ? { importStage: row.importStage } : {}),
            marketScope: row.marketScope || '',
            ...(row.linkedProducts?.length ? { linkedProducts: [...new Set(row.linkedProducts.filter(Boolean))] } : {}),
            ...(row.aiDemandReason
              ? { aiDemandReason: row.aiDemandReason, ...(row.aiEvidenceQuote ? { aiEvidenceQuote: row.aiEvidenceQuote } : {}) }
              : {}),
            ...(row.aiOutreachAngle ? { aiOutreachAngle: row.aiOutreachAngle } : {}),
            ...(typeof row.matchScore === 'number' ? { matchScore: row.matchScore } : {}),
            ...(row.aiQualificationStage ? { aiQualificationStage: row.aiQualificationStage } : {}),
          },
          contacts: [],
          createdAt: stamp,
          updatedAt: stamp,
        };
    let profileUpdated = false;
    if (existing) {
      const nextProf: JsonObject = { ...customer.profile };
      if (row.linkedProducts?.length) {
        const prevProds = Array.isArray(nextProf.linkedProducts) ? (nextProf.linkedProducts as string[]) : [];
        const merged = [...new Set([...prevProds, ...row.linkedProducts.filter(Boolean)])];
        if (merged.length !== prevProds.length) {
          nextProf.linkedProducts = merged;
          profileUpdated = true;
        }
      }
      if (row.aiDemandReason && (nextProf.aiDemandReason !== row.aiDemandReason || nextProf.aiEvidenceQuote !== row.aiEvidenceQuote)) {
        if (row.aiEvidenceQuote) nextProf.aiEvidenceQuote = row.aiEvidenceQuote;
        else delete nextProf.aiEvidenceQuote;
        nextProf.aiDemandReason = row.aiDemandReason;
        profileUpdated = true;
      }
      if (row.aiOutreachAngle && nextProf.aiOutreachAngle !== row.aiOutreachAngle) {
        nextProf.aiOutreachAngle = row.aiOutreachAngle;
        profileUpdated = true;
      }
      if (typeof row.matchScore === 'number' && nextProf.matchScore !== row.matchScore) {
        nextProf.matchScore = row.matchScore;
        profileUpdated = true;
      }
      if (row.aiQualificationStage && nextProf.aiQualificationStage !== row.aiQualificationStage) {
        nextProf.aiQualificationStage = row.aiQualificationStage;
        profileUpdated = true;
      }
      if (row.note && !nextProf.businessSummary) {
        nextProf.businessSummary = row.note;
        profileUpdated = true;
      }
      if (profileUpdated) customer.profile = nextProf;
    }
    const references = Array.isArray(customer.profile?.intakeReferences) ? (customer.profile.intakeReferences as JsonObject[]) : [];
    const website = domain ? (/^https?:\/\//i.test(row.domain ?? '') ? row.domain! : 'https://' + domain) : '';
    const reference = { source: row.source || '自有客户', website, marketScope: row.marketScope || '', note: row.note || '' };
    const newReference = !references.some(
      (item) =>
        item.source === reference.source &&
        item.website === website &&
        item.marketScope === reference.marketScope &&
        item.note === reference.note,
    );
    if (newReference) customer.profile = { ...customer.profile, intakeReferences: [...references, reference] };
    // 结构化批次血缘：与 collectLeads 的 researchOrigins 同构，portfolio 批次过滤直接可用（幂等按 jobId+leadId 去重）
    if (row.researchOrigin && typeof row.researchOrigin['jobId'] === 'string') {
      const origins = records(customer.profile['researchOrigins']);
      const dedupeKey = String(row.researchOrigin['leadId'] ?? '');
      const exists = origins.some((o) => o['jobId'] === row.researchOrigin!['jobId'] && String(o['leadId'] ?? '') === dedupeKey);
      if (!exists) {
        customer.profile = { ...customer.profile, researchOrigins: [...origins, { ...row.researchOrigin }] };
      }
    }
    // 复数联系人优先生效：rich extras（树名树姓的决策人）先落，单数 contact/email 槽位殿后兜底——
    // 同邮箱时富联系人先入列，兜底的「企业公开联络」被去重吸收，人的维度不再被覆盖丢失。
    // 去重对 customer.contacts 原数组就地判定，同批内部互重也自然吸收。
    const persons: { name?: string; role?: string; email?: string; whatsapp?: string; sourceUrl?: string }[] = [
      ...(row.extraContacts ?? []).filter((c) => c && (c.name || c.email)).slice(0, 8),
      ...(row.contact || row.email ? [{ name: row.contact, role: row.role, email: row.email }] : []),
    ];
    let addedContact = false;
    for (const person of persons) {
      const emailN = person.email ? norm(person.email) : '';
      const nameN = person.name ? norm(person.name) : '';
      const dupe = customer.contacts.some(
        (c) => (emailN && norm(c.email) === emailN) || (nameN && norm(c.fullName) === nameN && (!emailN || !norm(c.email))),
      );
      if (dupe) continue;
      customer.contacts.push({
        id: randomUUID(),
        tenantId: principal.tenantId,
        customerId: customer.id,
        fullName: person.name || '企业公开联络',
        jobTitle: person.role || '',
        email: person.email || null,
        linkedinUrl: null,
        facebookUrl: null,
        whatsapp: person.whatsapp || null,
        verificationStatus: 'UNVERIFIED',
        ...(person.sourceUrl ? { sourceUrl: person.sourceUrl } : {}),
      });
      addedContact = true;
    }
    const hasContact = persons.length > 0;
    if (!existing || addedContact || newReference || profileUpdated) {
      customer.updatedAt = stamp;
      changes.set(customer.id, customer);
      if (existing) known[known.indexOf(existing)] = customer;
      else known.push(customer);
    }
    results.push({
      row: index + 1,
      customerId: customer.id,
      legalName: customer.legalName,
      action: !existing ? 'CREATE' : addedContact ? 'ADD_CONTACT' : 'EXISTING',
    });
  }
  return { changes: [...changes.values()], items: results };
}

/**
 * 客户记忆追加（乐观并发）。
 * 语义 1:1：
 * - key 重复 → 幂等返回原数组；
 * - expected 与当前长度不一致 → 409 MEMORY_CHANGED「客户记忆已更新，请重新读取后确认」；
 * - replaces 指向的记忆已被更新版本取代 → 409 MEMORY_REPLACED「原记忆已有新版本」。
 */
export function addMemory(customer: { profile?: JsonObject }, entry: CustomerMemoryEntryInput, expected: number): CustomerMemoryEntry[] {
  const previous = (customer.profile?.communicationMemory as CustomerMemoryEntry[] | undefined) || [];
  const duplicate = previous.find((v) => v.key === entry.key);
  if (duplicate) return previous;
  if (expected !== previous.length) throw new AppError(409, 'MEMORY_CHANGED', '客户记忆已更新，请重新读取后确认');
  if (entry.replaces && !previous.some((v) => v.id === entry.replaces && !previous.some((n) => n.replaces === v.id)))
    throw new AppError(409, 'MEMORY_REPLACED', '原记忆已有新版本');
  return [...previous, { ...entry, id: randomUUID(), createdAt: new Date().toISOString() }];
}

type Person = Pick<CustomerContact, 'fullName' | 'jobTitle' | 'email' | 'linkedinUrl' | 'facebookUrl' | 'whatsapp'>;
const contactKey = (c: Person) => JSON.stringify([c.fullName, c.jobTitle, c.email, c.linkedinUrl, c.facebookUrl, c.whatsapp].map(norm));
const records = (input: unknown): JsonObject[] => (Array.isArray(input) ? input.filter((r) => r && typeof r === 'object') : []);

/** 新线索保留原联系人。补查已有客户时只新增带出处的联系人，不覆盖人工维护的记录和渠道。 */
export function contactsToCollect(lead: LeadCompany, customerId: string, existing?: CustomerContact[]): CustomerContact[] {
  const seen = new Set(existing?.map(contactKey));
  return lead.contacts.flatMap((c) => {
    const key = contactKey(c);
    const cited = c.sourceUrl && c.sourceExcerpt;
    if (seen.has(key) || (existing && !cited)) return [];
    seen.add(key);
    return [
      {
        id: randomUUID(),
        customerId,
        tenantId: lead.tenantId,
        fullName: c.fullName,
        jobTitle: c.jobTitle,
        email: c.email,
        linkedinUrl: c.linkedinUrl,
        facebookUrl: c.facebookUrl,
        whatsapp: c.whatsapp,
        verificationStatus: 'UNVERIFIED',
        ...(cited ? { sourceUrl: c.sourceUrl!, sourceExcerpt: c.sourceExcerpt! } : {}),
      },
    ];
  });
}

/** 联系人表没有来源列，按本次入库的联系人 ID 还原批次出处，避免给同名人套用别人的邮箱。 */
export function attachContactSources(profile: JsonObject, contacts: CustomerContact[]): CustomerContact[] {
  if (!contacts.length) return contacts;
  const sources = new Map<string, JsonObject>();
  const rows = records(profile['sourceContacts']);
  for (const batch of records(profile['researchOrigins'])) {
    const info = batch['assessment'] as JsonObject | undefined;
    rows.push(...records(info?.['citedContacts']));
  }
  for (const c of rows) if (typeof c['contactId'] === 'string') sources.set(c['contactId'], c);
  return contacts.map((c) => {
    const ref = sources.get(c.id);
    return ref && typeof ref['sourceUrl'] === 'string' && typeof ref['excerpt'] === 'string'
      ? { ...c, sourceUrl: ref['sourceUrl'], sourceExcerpt: ref['excerpt'] }
      : c;
  });
}

/** 研究溯源：将获客出处并入客户 profile.researchOrigins（幂等，重复返回原对象）。 */
export function withOrigin(profile: JsonObject, origin: ResearchOrigin, lead: LeadCompany, contacts: CustomerContact[]): JsonObject {
  const ids = new Map(contacts.map((c) => [contactKey(c), c.id]));
  const citedContacts = lead.contacts.flatMap((c) =>
    c.sourceUrl && c.sourceExcerpt
      ? [
          {
            contactId: ids.get(contactKey(c)),
            name: c.fullName,
            role: c.jobTitle,
            email: c.email,
            linkedinUrl: c.linkedinUrl,
            facebookUrl: c.facebookUrl,
            whatsapp: c.whatsapp,
            sourceUrl: c.sourceUrl,
            excerpt: c.sourceExcerpt,
            verificationStatus: 'UNVERIFIED',
          },
        ]
      : [],
  );
  if (!origin) {
    const previous = records(profile['sourceContacts']);
    const added = citedContacts.filter(
      (c) => !previous.some((p) => p['contactId'] === c.contactId && p['sourceUrl'] === c.sourceUrl && p['excerpt'] === c.excerpt),
    );
    return added.length ? { ...profile, sourceContacts: [...previous, ...added] } : profile;
  }
  const list = records(profile['researchOrigins']);
  const previous = list.find((r) => r['jobId'] === origin.jobId && r['leadId'] === lead.id);
  if (previous?.['evidenceVersion'] === 2) return profile;
  return {
    ...profile,
    researchOrigins: [
      ...list.filter((row) => row !== previous),
      {
        ...origin,
        ...previous,
        evidenceVersion: 2,
        leadId: lead.id,
        countryCode: lead.countryCode,
        assessment: {
          fitScore: lead.fitScore,
          intentScore: lead.intentScore,
          reachabilityScore: lead.reachabilityScore,
          fitAnalysis: lead.profile['fitAnalysis'],
          purchaseSignals: lead.profile['projectAndPurchaseSignals'],
          procurementResearch: lead.profile['procurementResearch'],
          sourceQuality: lead.profile['sourceQuality'],
          citedContacts,
        },
        evidence: lead.evidence,
      },
    ],
  };
}
