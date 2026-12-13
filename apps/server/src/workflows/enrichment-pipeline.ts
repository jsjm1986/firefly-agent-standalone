/**
 * 自动化商业联系人补全与邮箱可投递验证管线（Apollo + Hunter + 公开官网三合一）。
 *
 * 按每日预算（dailyEnrichCap）为缺有效邮箱的高置信候选自动补全采购/工程决策人，
 * 严禁编造邮箱；商业结果必须标明来源且不覆盖已有人工确认的联系人。
 */
import type { ServerEnv } from '../env.js';
import { hunterDirectory } from './commercial-contact.js';
import { hunterVerifier } from './mailbox-check.js';

export type EnrichedContact = {
  fullName: string;
  jobTitle: string;
  email: string;
  source: 'APOLLO' | 'HUNTER' | 'PUBLIC';
  verified: boolean;
  isRoleEmail?: boolean;
  sourceUrl?: string;
};

export type EnrichmentClient = {
  enrichDomain(domain: string, companyName: string): Promise<EnrichedContact[]>;
};

const NOISE_PREFIX =
  /^(?:noreply|no-reply|donotreply|hr|careers|jobs|finance|billing|legal|privacy|admin|webmaster|postmaster|support|abuse)@/i;
const ROLE_COMM_PREFIX =
  /^(?:purchasing|procurement|import|buying|sourcing|supply|rfq|tender|export|sales|inquiry|enquiries|info|contact|trade|order|commercial|office)@/i;
const DECISION_ROLE_RE =
  /(?:purchas|procur|buy|sourc|supply\s*chain|import|material|engineer|technical|operations|director|manager|head|vp|chief|采购|供应|进口|技术|工程)/i;

/** 通过 Apollo People Search API 查找目标公司采购/工程决策人（需配置 APOLLO_API_KEY）。 */
async function queryApollo(apiKey: string, domain: string, fetchFn: typeof fetch): Promise<EnrichedContact[]> {
  try {
    const res = await fetchFn('https://api.apollo.io/v1/mixed_people/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify({
        q_organization_domains: domain,
        person_titles: [
          'Procurement Manager',
          'Purchasing Manager',
          'Head of Procurement',
          'Supply Chain Director',
          'Buyer',
          'Technical Manager',
        ],
        page: 1,
        per_page: 5,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      people?: Array<{
        name?: string;
        title?: string;
        email?: string;
        email_status?: string;
        linkedin_url?: string;
      }>;
    };
    const contacts: EnrichedContact[] = [];
    for (const p of data.people ?? []) {
      const email = typeof p.email === 'string' ? p.email.trim().toLowerCase() : '';
      if (!email || !email.includes('@') || NOISE_PREFIX.test(email)) continue;
      if (p.email_status && !['verified', 'extrapolated', 'guessed'].includes(p.email_status.toLowerCase())) continue;
      const isRole = ROLE_COMM_PREFIX.test(email);
      contacts.push({
        fullName: (p.name || (isRole ? '采购/业务部' : 'Procurement Contact')).trim(),
        jobTitle: (p.title || (isRole ? '企业采购角色邮箱' : 'Procurement')).trim(),
        email,
        source: 'APOLLO',
        verified: p.email_status?.toLowerCase() === 'verified',
        ...(isRole ? { isRoleEmail: true } : {}),
        ...(p.linkedin_url ? { sourceUrl: p.linkedin_url } : {}),
      });
    }
    return contacts;
  } catch {
    return [];
  }
}

/** 创建组合补全客户端：按配置自动串联 Apollo + Hunter（无密钥时平稳返回空列表不报错）。 */
export function createEnrichmentClient(env: ServerEnv, fetchFn: typeof fetch = fetch): EnrichmentClient {
  const directory = env.HUNTER_API_KEY ? hunterDirectory(env.HUNTER_API_KEY, fetchFn) : null;
  const verifier = env.HUNTER_API_KEY ? hunterVerifier(env.HUNTER_API_KEY, fetchFn) : null;

  return {
    async enrichDomain(domain: string, _companyName: string): Promise<EnrichedContact[]> {
      const cleanDomain = domain
        .replace(/^https?:\/\//i, '')
        .replace(/^www\./i, '')
        .split('/')[0]
        ?.trim()
        .toLowerCase();
      if (!cleanDomain || cleanDomain.endsWith('.invalid')) return [];

      const collected = new Map<string, EnrichedContact>();

      // 1. Apollo 优先（岗位和邮箱结构最全）
      if (env.APOLLO_API_KEY) {
        for (const item of await queryApollo(env.APOLLO_API_KEY, cleanDomain, fetchFn)) {
          collected.set(item.email, item);
        }
      }

      // 2. Hunter 补充采购岗位 + 可投递核验
      if (directory && collected.size < 3) {
        try {
          const found = await directory(cleanDomain);
          for (const row of found.rows ?? []) {
            const email = row.email.trim().toLowerCase();
            if (!email || NOISE_PREFIX.test(email) || collected.has(email)) continue;
            const isRole = ROLE_COMM_PREFIX.test(email);
            if (!isRole && !DECISION_ROLE_RE.test(row.role || '')) continue;
            let verified = false;
            if (verifier) {
              try {
                const check = await verifier(email);
                verified = check.status === 'VALID';
              } catch {
                verified = false;
              }
            }
            collected.set(email, {
              fullName: row.name || (isRole ? '采购/业务部' : 'Procurement Contact'),
              jobTitle: row.role || (isRole ? '企业采购角色邮箱' : 'Procurement'),
              email,
              source: 'HUNTER',
              verified,
              ...(isRole ? { isRoleEmail: true } : {}),
              ...(row.source ? { sourceUrl: row.source } : {}),
            });
          }
        } catch {
          /* 商业源临时不可用不阻断托管主循环 */
        }
      }

      // 排序：已核验个人决策人优先，其次已核验采购/业务角色邮箱，避免丢失东南亚/中东/拉美中小 B2B 真实入口
      return [...collected.values()].sort(
        (a, b) => Number(b.verified) - Number(a.verified) || Number(Boolean(a.isRoleEmail)) - Number(Boolean(b.isRoleEmail)),
      );
    },
  };
}
