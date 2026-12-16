import { publicSubpage } from '../source/website-fetcher.js';
import { getDomain } from 'tldts';

// Only organisation URLs supplied for the buyer. Never derive a site from a mailbox or submission portal.
export function buyerSite(values: unknown[]): string | undefined {
  const sites = new Map<string, string>();
  for (const value of values) {
    if (typeof value !== 'string' || !value.trim()) continue;
    try {
      const url = new URL(value);
      const host = url.hostname.toLowerCase().replace(/^www\./, '');
      if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.port ||
        url.search ||
        url.hash ||
        !getDomain(host) ||
        /(?:^|\.)(?:ted\.europa\.eu|find-tender\.service\.gov\.uk|publiccontractss?cotland\.gov\.uk|facebook\.com|linkedin\.com|x\.com|twitter\.com|youtube\.com|bit\.ly)$/.test(
          host,
        ) ||
        /(?:^|[.-])(?:e?vergabe|e?procurement|e?tenders?|bidportal)(?:[.-]|$)/.test(host) ||
        /\.(?:local|internal|invalid|localhost)$/.test(host) ||
        value.length > 600
      )
        return;
      url.protocol = 'https:';
      if (!publicSubpage(url.href, url)) return;
      if (!sites.has(host)) sites.set(host, url.href);
    } catch {
      return;
    }
  }
  return sites.size === 1 ? [...sites.values()][0] : undefined;
}
export function cpvInScope(requested: string, code: string) {
  if (!/^\d{8}$/.test(requested) || !/^\d{8}$/.test(code)) return false;
  return code.startsWith(requested.slice(0, Math.max(2, requested.replace(/0+$/, '').length)));
}

export function procurementChecks(text: string) {
  const reasons: string[] = [];
  if (
    /\b(?:renewals?|renewing|extension of (?:existing|current)|enterprise[ -]?agreement|rahmenvereinbarung|framework agreement|accord.cadre|verlängerung|reconduction|renouvellement|renovação|prorrogação|maintenance of existing|bestandslizenz\w*)\b|续约|续费|原有系统维护/iu.test(
      text,
    )
  )
    reasons.push('涉及续约、框架协议或既有系统，请核对是否接受新供应商');
  if (
    /\b(?:sole source|single source|proprietary|manufacturer.only|authori[sz]ed (?:reseller|dealer|distributor|partner)s?|exclusive rights|herstellergebunden|autorisierte[rns]? (?:händler|partner)|revendeur agréé)\b|指定品牌|原厂授权|独家代理|单一来源/iu.test(
      text,
    )
  )
    reasons.push('核对指定品牌、授权或独家供应要求');
  return reasons;
}

export function portalRequired(text: string) {
  return /(?:\b(?:communication|questions?|enquiries|queries|clarifications?|kommunikation|bieterfragen|rückfragen|correspondance|échanges)\b.{0,110}\b(?:only|exclusively|solely|ausschließlich|nur|uniquement|exclusivement)\b.{0,100}(?:portal|platform|plattform|vergabe|plateforme|messagerie)|no direct contact|do not (?:email|contact)|仅限平台沟通|禁止直接联系)/iu.test(
    text,
  );
}
