import type { DiscoveryLeadInput } from '../db/types.js';
import { buyerIdentity } from './buyer-feedback.js';

function combineRecords(previous: unknown[], added: unknown[]): unknown[] {
  return [...new Map([...previous, ...added].map((item) => [JSON.stringify(item), item])).values()];
}

export function mergeBuyerResearch(prior: DiscoveryLeadInput[], added: DiscoveryLeadInput[]): DiscoveryLeadInput[] {
  const entries = new Map<string, DiscoveryLeadInput>();
  for (const lead of [...prior, ...added]) {
    const key = buyerIdentity(lead.countryCode, lead.legalName);
    const existing = entries.get(key);
    if (!existing) {
      entries.set(key, lead);
      continue;
    }
    const original = existing.profile;
    const supplement = lead.profile;
    const priorQuality = original['sourceQuality'] as Record<string, unknown> | undefined;
    const newQuality = supplement['sourceQuality'] as Record<string, unknown> | undefined;
    const profile = {
      ...supplement,
      ...original,
      sourceQuality: {
        ...newQuality,
        ...priorQuality,
        identity:
          priorQuality?.['identity'] === 'SOURCE_CHECKED' ? 'SOURCE_CHECKED' : (newQuality?.['identity'] ?? priorQuality?.['identity']),
        procurement:
          priorQuality?.['procurement'] === 'RECENT' || newQuality?.['procurement'] === 'RECENT'
            ? 'RECENT'
            : priorQuality?.['procurement'] === 'HISTORICAL_OR_UNDATED'
              ? priorQuality['procurement']
              : (newQuality?.['procurement'] ?? priorQuality?.['procurement']),
      },
    };
    for (const field of Object.keys(supplement)) {
      const next = supplement[field];
      const before = original[field];
      if (Array.isArray(next) && Array.isArray(before)) {
        Object.assign(profile, { [field]: combineRecords(before, next) });
      }
    }
    const findings = [
      ...(Array.isArray(original['procurementResearch']) ? original['procurementResearch'] : []),
      ...(Array.isArray(supplement['procurementResearch']) ? supplement['procurementResearch'] : []),
    ];
    if (findings.length)
      Object.assign(profile, {
        procurementResearch: [
          ...new Map(findings.map((f) => [JSON.stringify([f.kind, f.sourceUrl, f.email, f.role, f.name, f.deadline]), f])).values(),
        ],
      });
    const evidence = new Map(existing.evidence.map((item) => [JSON.stringify([item.sourceUrl, item.evidenceType, item.claim]), item]));
    for (const item of lead.evidence) {
      const fingerprint = JSON.stringify([item.sourceUrl, item.evidenceType, item.claim]);
      if (!evidence.has(fingerprint) || item.verifiedAt) evidence.set(fingerprint, item);
    }
    const contacts = new Map(
      existing.contacts.map((item) => [
        JSON.stringify([item.fullName, item.email, item.linkedinUrl, item.facebookUrl, item.whatsapp]),
        item,
      ]),
    );
    for (const item of lead.contacts) {
      const fingerprint = JSON.stringify([item.fullName, item.email, item.linkedinUrl, item.facebookUrl, item.whatsapp]);
      if (!contacts.has(fingerprint)) contacts.set(fingerprint, item);
    }
    entries.set(key, {
      ...existing,
      profile,
      domain: existing.domain ?? lead.domain,
      evidence: [...evidence.values()],
      contacts: [...contacts.values()],
      intentScore: Math.max(existing.intentScore, lead.intentScore),
      reachabilityScore: Math.max(existing.reachabilityScore, lead.reachabilityScore),
    });
  }
  return [...entries.values()];
}
