import type { DiscoveryInput, DiscoveryResult } from './model-gateway.js';
import { ModelProviderError, providerOutputError } from './model-provider-error.js';

type Pass = (request: DiscoveryInput) => Promise<DiscoveryResult>;
/** Preserve a single provider per batch. Do not retry quota, policy or authentication failures. */
export async function discoverInBatches(input: DiscoveryInput, pass: Pass): Promise<DiscoveryResult> {
  const raw = input.criteria?.['countries'];
  const countries = Array.isArray(raw)
    ? [...new Set(raw.filter((c): c is string => typeof c === 'string' && /^[a-z]{2}$/i.test(c)).map((c) => c.toUpperCase()))]
    : [];
  const split =
    countries.length > 1 &&
    countries.length <= 6 &&
    input.targetCount >= countries.length &&
    !input.criteria?.['targetCompany'] &&
    !input.supplement;
  const scopes = split ? countries : [undefined];
  async function run(country: string | undefined, index: number) {
    const limit = country
      ? Math.floor(input.targetCount / countries.length) + Number(index < input.targetCount % countries.length)
      : input.targetCount;
    const req = country
      ? {
          ...input,
          targetCount: limit,
          criteria: { ...input.criteria, countries: [country] },
          ...(input.publicEvidence
            ? { publicEvidence: input.publicEvidence.filter((e) => !e.countryCode || e.countryCode.toUpperCase() === country) }
            : {}),
        }
      : input;
    async function attempt(args: DiscoveryInput) {
      const res = await pass(args);
      if (!country) return res;
      const leads = res.leads.filter((l) => l.countryCode.toUpperCase() === country).slice(0, args.targetCount);
      if (!leads.length) throw providerOutputError(res.provider, '客户发现', '本批没有符合国家要求的企业');
      return { ...res, leads };
    }
    try {
      return await attempt(req);
    } catch (e) {
      if (
        !(e instanceof ModelProviderError) ||
        !e.retryable ||
        e.quotaExhausted ||
        !['invalid_output', 'timeout'].includes(e.failureKind) ||
        limit <= 1 ||
        input.supplement
      )
        throw e;
      const reduced = Math.min(3, Math.ceil(limit / 2));
      const res = await attempt({ ...req, targetCount: reduced });
      return {
        ...res,
        sourceWarning: ['已缩小至每批 ' + reduced + ' 家重查，未覆盖部分待补查。', res.sourceWarning].filter(Boolean).join(' '),
      };
    }
  }
  if (!split) return run(undefined, 0);
  const warnings: string[] = [];
  let first: DiscoveryResult | undefined, failure: unknown;
  const leads = new Map<string, DiscoveryResult['leads'][number]>();
  for (let i = 0; i < scopes.length; i += 3) {
    const settled = await Promise.allSettled(scopes.slice(i, i + 3).map((c, k) => run(c, i + k)));
    settled.forEach((s, k) => {
      const country = scopes[i + k]!;
      if (s.status === 'rejected') {
        if (!(s.reason instanceof ModelProviderError)) throw s.reason;
        failure ??= s.reason;
        warnings.push(country + ' 暂未完成核查。');
        return;
      }
      const result = s.value;
      first ??= result;
      if (result.sourceWarning) warnings.push(country + ' ' + result.sourceWarning);
      for (const lead of result.leads) {
        const key = country + '|' + (lead.dedupeKey || lead.legalName.normalize('NFKC').trim().toLowerCase());
        if (!leads.has(key)) leads.set(key, lead);
      }
    });
    if (failure instanceof ModelProviderError && (!failure.retryable || failure.quotaExhausted || failure.failureKind === 'rate_limit')) {
      if (scopes.length > i + 3) warnings.push('其余市场未执行。');
      break;
    }
  }
  if (!first) throw failure;
  return { ...first, leads: [...leads.values()], ...(warnings.length ? { sourceWarning: warnings.join(' ') } : {}) };
}
