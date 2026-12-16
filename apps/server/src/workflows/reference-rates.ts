import { tradeCore } from '@firefly/domain';
import { AppError } from '@firefly/shared';

export const ECB_URL = 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist-90d.xml';
let cached: { xml: string; expires: number } | undefined;
let inflight: Promise<string> | undefined;
async function series() {
  if (cached && cached.expires > Date.now()) return cached.xml;
  if (!inflight)
    inflight = (async () => {
      try {
        const response = await fetch(ECB_URL, { redirect: 'error', signal: AbortSignal.timeout(9000) });
        if (!response.ok) throw new Error();
        const xml = await response.text();
        if (!xml.includes('European Central Bank') || !xml.includes('<Cube time=')) throw new Error();
        cached = { xml, expires: Date.now() + 900000 };
        return xml;
      } catch {
        throw new AppError(503, 'FX_UNAVAILABLE', '未取得欧洲央行参考汇率，请稍后重试或手工录入依据。');
      }
    })().finally(() => {
      inflight = undefined;
    });
  return inflight;
}

export async function referenceRates(target: string, quoteDate: string, xml?: string) {
  const today = new Date().toISOString().slice(0, 10);
  if (!tradeCore.dateOk(quoteDate) || !Object.hasOwn(tradeCore.currencies, target))
    throw new AppError(422, 'FX_INPUT', '请检查报价日期和币种');
  const days = [...(xml ?? (await series())).matchAll(/<Cube\s+time=['"](\d{4}-\d\d-\d\d)['"]\s*>([\s\S]*?)<\/Cube>/g)]
    .filter((m) => m[1]! <= quoteDate && m[1]! <= today && tradeCore.dateOk(m[1]))
    .sort((a, b) => b[1]!.localeCompare(a[1]!));
  const day = days[0];
  if (!day || Date.parse(quoteDate < today ? quoteDate : today) - Date.parse(day[1]!) > 7 * 86400000)
    throw new AppError(422, 'FX_DATE', '此日期附近没有可用参考价，请手工填写汇率。');
  const rates = new Map([['EUR', '1']]);
  for (const match of day[2]!.matchAll(/<Cube\s+currency=['"]([A-Z]{3})['"]\s+rate=['"]([\d.]+)['"]/g)) {
    if (tradeCore.positiveAmount(match[2])) rates.set(match[1]!, match[2]!);
  }
  const to = rates.get(target);
  if (!to || rates.size < 2) throw new AppError(422, 'FX_TARGET', '该报价币种没有可用参考价，请手工填写。');
  return {
    target,
    asOf: day[1]!,
    source: ECB_URL,
    rates: Object.fromEntries(
      [...rates]
        .filter(([code]) => code !== target && Object.hasOwn(tradeCore.currencies, code))
        .map(([code, from]) => [code, tradeCore.fixed(tradeCore.div(tradeCore.dec(to), tradeCore.dec(from)), 8)]),
    ),
  };
}
