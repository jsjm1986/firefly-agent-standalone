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
      if (!email.endsWith('@' + domain) || NOISE_PREFIX.test(email)) continue;
      if (
        p.email_status?.toLowerCase() !== 'verified' ||
        !p.title ||
        !DECISION_ROLE_RE.test(p.title) ||
        /\b(?:former|retired|resigned|ex[- ])\b/i.test(p.title)
      )
        continue;
      const isRole = ROLE_COMM_PREFIX.test(email);
      contacts.push({
        fullName: (p.name || (isRole ? '企业公共邮箱' : '企业联系人')).trim(),
        jobTitle: (p.title || (isRole ? '企业公共邮箱' : '职位待核实')).trim(),
        email,
        source: 'APOLLO',
        // 名录状态没有独立的近期 SMTP 证据，候选只进入待核实流程。
        verified: false,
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

      // 1. 名录候选只作补充，不能单独确认邮箱。
      if (env.APOLLO_API_KEY) {
        for (const item of await queryApollo(env.APOLLO_API_KEY, cleanDomain, fetchFn)) {
          collected.set(item.email, item);
        }
      }

      // 2. Hunter 补充采购岗位 + 可投递核验
      if (directory) {
        try {
          const found = await directory(cleanDomain);
          for (const row of found.rows ?? []) {
            const email = row.email.trim().toLowerCase();
            if (!email.endsWith('@' + cleanDomain) || NOISE_PREFIX.test(email) || collected.get(email)?.verified) continue;
            const isRole = ROLE_COMM_PREFIX.test(email);
            if (!isRole && !DECISION_ROLE_RE.test(row.role || '')) continue;
            let verified = false;
            if (verifier) {
              try {
                const check = await verifier(email);
                if (check.status === 'INVALID') {
                  collected.delete(email);
                  continue;
                }
                verified = check.status === 'VALID';
              } catch {
                verified = false;
              }
            }
            const old = collected.get(email);
            if (old && old.fullName.trim().toLowerCase() !== row.name.trim().toLowerCase()) {
              collected.delete(email);
              continue;
            }
            collected.set(email, {
              fullName: row.name || (isRole ? '企业公共邮箱' : '企业联系人'),
              jobTitle: row.role || (isRole ? '企业公共邮箱' : '职位待核实'),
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

      // 3. 公开官网通道（头注释承诺的第三通道落地）：直接抓取官网首页与联系页，
      // 正则+反混淆提取同域公开邮箱。无密钥环境下这是唯一兜底通道；有密钥时作为补充源。
      // 越南/中东/拉美中小 B2B 往往只有 info/sales 公共邮箱公开在官网——抓到一个算一个。
      if (collected.size < 3) {
        const publicEmails = await scrapePublicWebsiteEmails(cleanDomain, fetchFn).catch(() => []);
        for (const item of publicEmails) {
          if (!collected.has(item.email)) collected.set(item.email, item);
        }
      }

      // 排序：已核验个人决策人优先，其次已核验采购/业务角色邮箱，避免丢失东南亚/中东/拉美中小 B2B 真实入口
      return [...collected.values()].sort(
        (a, b) => Number(b.verified) - Number(a.verified) || Number(Boolean(a.isRoleEmail)) - Number(Boolean(b.isRoleEmail)),
      );
    },
  };
}

/** 公开官网邮箱直抓：首页+联系页候选路径，同域限定、噪声过滤、反混淆。 */
async function scrapePublicWebsiteEmails(domain: string, fetchFn: typeof fetch): Promise<EnrichedContact[]> {
  const candidates = [`https://${domain}/`, `https://${domain}/contact`, `https://${domain}/contact-us`, `https://${domain}/lien-he`];
  const found = new Map<string, EnrichedContact>();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    // 首页先行——从首页 HTML 发现真实联系页路径（适配多语站点），再补抓
    const home = await fetchFn(candidates[0]!, {
      signal: controller.signal,
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; FireflyBot/1.0; contact-discovery)', accept: 'text/html' },
      redirect: 'follow',
    }).catch(() => null);
    const homeHtml = home?.ok ? await home.text().catch(() => '') : '';
    for (const m of homeHtml.matchAll(/href=["']([^"']*(?:contact|lien-he|lienhe)[^"']*)["']/gi)) {
      try {
        const u = new URL(m[1]!, `https://${domain}/`);
        if (u.hostname === domain || u.hostname === 'www.' + domain || u.hostname.endsWith('.' + domain)) {
          const clean = u.origin + u.pathname;
          if (!candidates.includes(clean) && candidates.length < 6) candidates.splice(1, 0, clean);
        }
      } catch {
        /* 非法链接跳过 */
      }
    }

    const mine = (html: string) => {
      const normalized = html
        .replace(/\s*\[\s*at\s*\]\s*|\s*\(\s*at\s*\)\s*/gi, '@')
        .replace(/\s*\[\s*dot\s*\]\s*|\s*\(\s*dot\s*\)\s*/gi, '.')
        .replace(/&#64;|&#x40;/gi, '@')
        .replace(/&#46;|&#x2e;/gi, '.');
      for (const m of normalized.matchAll(/\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,63}\b/gi)) {
        const email = m[0].toLowerCase().replace(/^[./-]+|[./-]+$/g, '');
        const [local = '', host = ''] = email.split('@');
        if (local.length < 2 || (host !== domain && !host.endsWith('.' + domain))) continue;
        if (NOISE_PREFIX.test(email) || found.has(email)) continue;
        // 剔除图片/样式资产文件名误命中（x@2x.png 之类）
        if (/\.(?:png|jpe?g|gif|svg|webp|css|js|woff2?)$/i.test(email)) continue;
        const isRole = ROLE_COMM_PREFIX.test(email);
        found.set(email, {
          fullName: isRole ? '企业公共邮箱' : '官网公开联系人',
          jobTitle: isRole ? '企业公共邮箱' : '职位待核实',
          email,
          source: 'PUBLIC',
          verified: false,
          ...(isRole ? { isRoleEmail: true } : {}),
          sourceUrl: `https://${domain}/`,
        });
        if (found.size >= 4) return;
      }
    };
    if (homeHtml) mine(homeHtml);

    // 联系页补抓（最多 2 个，抓到 2 个邮箱即收工）
    if (found.size < 2) {
      for (const url of candidates.slice(1, 3)) {
        const res = await fetchFn(url, {
          signal: controller.signal,
          headers: { 'user-agent': 'Mozilla/5.0 (compatible; FireflyBot/1.0; contact-discovery)', accept: 'text/html' },
          redirect: 'follow',
        }).catch(() => null);
        if (res?.ok) mine(await res.text().catch(() => ''));
        if (found.size >= 2) break;
      }
    }
  } finally {
    clearTimeout(timer);
  }
  return [...found.values()];
}
