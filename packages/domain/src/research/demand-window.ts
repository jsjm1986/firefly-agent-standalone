import { sourceDate } from './source-date.js';

type Evidence = { evidenceType: string; sourceExcerpt?: string | null; publishedAt?: string | null; claim: string; sourceUrl: string };
const closed =
  /已(?:截标|截止|授标|中标|撤销|取消)|中标结果|历史采购|采购结果|contract awarded|award notice|closed for bids|bidding closed|cancelled|đã đóng thầu|kết quả lựa chọn nhà thầu|nhà thầu trúng thầu|licitação encerrada|homologad[oa]|adjudicad[oa]/iu;
// Treat only labelled submission/closing dates as deadlines. Publication, delivery and payment dates remain distinct.
export function demandWindow(e: Evidence, now = Date.now()) {
  const excerpt = e.sourceExcerpt ?? '';
  if (closed.test(excerpt + ' ' + e.claim)) return 'HISTORY';
  const dates = new Set<string>();
  for (const m of excerpt.matchAll(
    /(?:投标截止|截止日期|开标时间|报价截止|submission deadline|closing date|bid deadline|submit by|data de abertura|fim do recebimento|thời điểm đóng thầu|fecha de cierre|آخر موعد)[^\d]{0,20}(?:\d{1,2}:\d{2}\s+)?(\d{1,4})[./-](\d{1,2})[./-](\d{1,4})(?!\d)/giu,
  )) {
    const [a, b, c] = m.slice(1) as [string, string, string];
    const local = /data de|fim do|thời điểm|fecha de/i.test(m[0]);
    if (a.length !== 4 && !local && Number(a) <= 12 && Number(b) <= 12 && a !== b) return 'CONFLICT';
    const d = sourceDate((a.length === 4 ? [a, b, c] : [c, b, a]).map((x) => x.padStart(2, '0')).join('-'));
    if (!d) return 'CONFLICT';
    dates.add(d);
  }
  const published = sourceDate(e.publishedAt);
  const end = [...dates][0];
  if (dates.size > 1 || (published && (Date.parse(published) > now || (end && published.slice(0, 10) > end.slice(0, 10)))))
    return 'CONFLICT';
  if (end) return end.slice(0, 10) <= new Date(now).toISOString().slice(0, 10) ? 'HISTORY' : 'OPEN';
  return published && now - Date.parse(published) < 365 * 86400000 ? 'RECENT' : 'UNDATED';
}

export function evidenceRank(score: number, proof: Evidence[], now = Date.now()) {
  const signals = proof.filter((e) => e.evidenceType === 'PURCHASE_SIGNAL');
  const disqualified = new Set(signals.filter((e) => ['CONFLICT', 'HISTORY'].includes(demandWindow(e, now))).map((e) => e.sourceUrl));
  const demand = signals.filter((e) => !disqualified.has(e.sourceUrl) && ['OPEN', 'RECENT'].includes(demandWindow(e, now)));
  const cap = !proof.length ? 0 : !demand.length ? 49 : 79;
  const limit = demand.some((e) => demandWindow(e, now) === 'OPEN') ? 100 : cap;
  return {
    score: Math.min(score, limit),
    demandSignals: demand.map((e) => e.claim),
    rationale:
      demand[0]?.claim ??
      (proof.length
        ? '已核对来源，但未核实近期采购窗口。' +
          (proof.find((e) => e.evidenceType !== 'PURCHASE_SIGNAL')?.claim ?? '请复核截止时间与授标状态。')
        : '该国尚无可对照原文，暂不计分。'),
  };
}
