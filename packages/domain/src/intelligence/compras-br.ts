import { z } from 'zod';
import type { ProcurementLookup, ProcurementNotice, ProcurementScope } from './public-procurement.js';
import { checkMailDomains, quotedEmails } from '../research/procurement-research.js';
import type { ProcurementFinding } from '@firefly/shared';

const endpoint = 'https://dadosabertos.compras.gov.br/modulo-contratacoes/1_consultarContratacoes_PNCP_14133';
const str = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
const date = (v: unknown) => z.iso.date().safeParse(str(v).slice(0, 10)).data;
const fold = (v: string) => v.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
function termFor(scope: ProcurementScope) {
  if (/绝缘子|insulators?|isolador/i.test(scope.product)) return 'isolador';
  if (/水泵|循环泵|water pumps?/i.test(scope.product)) return 'bomba';
  return str(scope.procurementKeyword || scope.product)
    .replace(/[^\p{L}\p{N} -]/gu, ' ')
    .trim()
    .slice(0, 96);
}

// The Compras.gov.br modality codes differ from PNCP codes. Query both electronic
// auctions and direct awards. An undated direct award is never an open invitation.
export async function inspectCompras(
  scope: ProcurementScope,
  fetcher: typeof fetch,
  now: () => number,
  relevance: (s: string) => ProcurementNotice['relevance'] | null,
): Promise<ProcurementLookup> {
  const query = termFor(scope);
  const base = { provider: 'COMPRAS_BR' as const, countryCode: scope.countryCode, query, notices: [] as ProcurementNotice[] };
  if (scope.countryCode !== 'BR') return { ...base, status: 'UNSUPPORTED_COUNTRY' };
  if (query.length < 3 || !/[a-z]/i.test(fold(query))) return { ...base, status: 'KEYWORD_REQUIRED' };
  const checkedAt = new Date(now()).toISOString();
  const to = checkedAt.slice(0, 10);
  const from = new Date(now() - 59 * 86400000).toISOString().slice(0, 10);
  const signal = AbortSignal.timeout(19_000);
  const read = async (modality: string) => {
    const params = new URLSearchParams({
      pagina: '1',
      tamanhoPagina: '100',
      dataPublicacaoPncpInicial: from,
      dataPublicacaoPncpFinal: to,
      codigoModalidade: modality,
      objetoCompra: query,
    });
    const result = await fetcher(endpoint + '?' + params, { signal, redirect: 'error', headers: { accept: 'application/json' } });
    if (!result.ok || Number(result.headers.get('content-length')) > 5_000_000) throw new Error('HTTP');
    const payload = (await result.json()) as { resultado: unknown; totalRegistros?: number; paginasRestantes?: number };
    if (!Array.isArray(payload?.resultado)) throw new Error('FORMAT');
    let partial = Number(payload.paginasRestantes) > 0 || Number(payload.totalRegistros) > payload.resultado.length;
    const notices: ProcurementNotice[] = [];
    for (const r of payload.resultado.slice(0, 100)) {
      const id = str(r?.numeroControlePNCP);
      const parts = /^(\d{14})-1-(\d{1,10})\/(\d{4})$/.exec(id);
      const buyerName = str(r?.orgaoEntidadeRazaoSocial);
      const buyerRegistration = str(r?.orgaoEntidadeCnpj);
      const publishedAt = date(r?.dataPublicacaoPncp);
      if (
        !parts ||
        parts[1] !== buyerRegistration ||
        Number(parts[2]) !== Number(r.sequencialCompraPncp) ||
        parts[3] !== String(r.anoCompraPncp) ||
        !buyerName ||
        !publishedAt ||
        publishedAt < from ||
        publishedAt > to
      ) {
        partial = true;
        continue;
      }
      const subject = str(r.objetoCompra);
      const normalized = fold(subject);
      const offset = normalized.indexOf(fold(query));
      if (offset < 0) continue;
      const line = subject.slice(Math.max(0, offset - 180), offset + 430);
      // Avoid medical pressure transducers, thermal blankets and isolation transformers.
      if (
        query === 'isolador' &&
        (!/\bisolador(?:es)?\b/.test(normalized) ||
          /dialisador|arterial|venosa|transformador isolador|odontolog|isolador de pressao|no-break/.test(normalized))
      )
        continue;
      if (query === 'bomba' && !/\b(?:moto)?bombas?\b/.test(normalized)) continue;
      if (query === 'bomba' && /水泵|循环泵|water pumps?/i.test(scope.product)) {
        // “bomba”还可能指医用注射泵、加油站等。水泵必须有水务或设备应用证据。
        if (
          /infus|seringa|injetor|hospitalar|cardiopulmonar|contraste|lanceta|combustive|gasolina|posto de abastecimento|casa de bombas/.test(
            normalized,
          )
        )
          continue;
        if (
          !/\bagua\b|centrifug|submers|refrigeracao|resfriamento|recirculacao|hidraulic|saneamento|drenagem|recalque|efluentes/.test(
            normalized,
          )
        )
          continue;
      }
      const rank = relevance(line) ?? 'CATEGORY';
      const deadline = date(r.dataEncerramentoPropostaPncp);
      const status = fold(str(r.situacaoCompraNomePncp));
      const stage =
        r.contratacaoExcluida === true || /revogad|anulad|cancelad/.test(status)
          ? 'CANCELLED'
          : deadline && deadline < to
            ? 'CLOSED'
            : r.situacaoCompraIdPncp === 1 && status === 'divulgada no pncp' && deadline
              ? 'NOTICE'
              : 'UNKNOWN';
      const sourceUrl = 'https://pncp.gov.br/app/editais/' + buyerRegistration + '/' + parts[3] + '/' + Number(parts[2]);
      const projectContacts: ProcurementFinding[] = [];
      const extra = str(r.informacaoComplementar);
      for (const email of quotedEmails(extra)) {
        if (stage !== 'NOTICE' || !deadline || deadline <= to || !/^(?:compras|licitac|pregao|suprimentos)/i.test(email)) continue;
        const at = extra.toLowerCase().indexOf(email);
        const excerpt = extra.slice(Math.max(0, at - 110), at + email.length + 40);
        if (!/contato|esclarecimento|e-?mail|informações/i.test(excerpt) || /denúncia|reclamação|ouvidoria/i.test(excerpt)) continue;
        projectContacts.push({
          kind: 'ROLE_EMAIL',
          role: '招标咨询',
          purpose: 'PROJECT_ONLY',
          authority: 'PROJECT_CONTACT',
          email,
          sourceUrl,
          anchorUrl: sourceUrl,
          sourceExcerpt: excerpt,
          countryCode: 'BR',
          checkedAt,
        });
        break;
      }
      notices.push({
        provider: 'COMPRAS_BR',
        countryCode: 'BR',
        checkedAt,
        id,
        buyerName,
        buyerRegistration,
        publishedAt,
        sourceUrl,
        sourceExcerpt: line,
        title: subject.slice(0, 200),
        relevance: rank,
        stage,
        ...(deadline ? { submissionDeadline: deadline } : {}),
        ...(projectContacts.length ? { projectContacts } : {}),
      });
    }
    return { notices, partial };
  };
  const pages = await Promise.allSettled(['5', '6'].map(read));
  const ok = pages.flatMap((p) => (p.status === 'fulfilled' ? [p.value] : []));
  if (!ok.length) return { ...base, status: 'UNAVAILABLE', issue: signal.aborted ? 'TIMEOUT' : 'CONNECTION' };
  base.notices = [...new Map(ok.flatMap((p) => p.notices).map((n) => [n.sourceUrl, n])).values()];
  await checkMailDomains(base.notices.flatMap((n) => n.projectContacts ?? []));
  return { ...base, status: ok.length !== pages.length || ok.some((p) => p.partial) ? 'PARTIAL' : base.notices.length ? 'FOUND' : 'EMPTY' };
}
