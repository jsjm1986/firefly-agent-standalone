import { z } from 'zod';
import type { AwardLink, AwardQuery, AwardReader } from './award-types.js';

// Compras.gov.br 公开的 PNCP 数据。按采购、采购项、授标结果逐级连接，避免把同一批次的其他中标人算给目标产品。
const root = 'https://dadosabertos.compras.gov.br';
const base = root + '/modulo-contratacoes/';
const search = base + '1_consultarContratacoes_PNCP_14133';
const byNumber = base + '1.1_consultarContratacoes_PNCP_14133_Id';
const items = base + '2.1_consultarItensContratacoes_PNCP_14133_Id';
const results = base + '3.1_consultarResultadoItensContratacoes_PNCP_14133_Id';
const register = root + '/modulo-fornecedor/1_consultarFornecedor';
const control = /^(\d{14})-1-(\d{1,10})\/(\d{4})$/;
type Row = Record<string, unknown>;
const str = (s: unknown) => (typeof s === 'string' ? s.trim().replace(/\s+/g, ' ') : '');
const fold = (s: unknown) => str(s).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
const key = (s: unknown) =>
  fold(s)
    .replace(/[^\p{L}\d]+/gu, ' ')
    .trim();
const day = (value: unknown) => z.iso.date().safeParse(str(value).slice(0, 10)).data;
const url = (endpoint: string, params: Record<string, string>) => endpoint + '?' + new URLSearchParams(params);
const row = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);
const validCnpj = (value: string) => /^\d{14}$/.test(value) && !/^(\d)\1+$/.test(value);

function profile(input: AwardQuery) {
  const product = fold(input.product);
  const insulator = /绝缘子|insulator|isolador|aislador/.test(product);
  const pump = /水泵|离心泵|工业泵|循环泵|water pumps?|industrial pumps?|centrifugal pumps?|bombas? (?:de agua|centrifuga)/.test(product);
  const water = /水泵|water pumps?|de agua/.test(product);
  const term = str(input.keyword || input.product)
    .replace(/[^\p{L}\d .-]/gu, ' ')
    .trim()
    .slice(0, 96);
  const query = insulator ? 'isolador' : pump ? (water ? 'bomba de água' : 'bomba') : term;
  const specs = [...product.matchAll(/(\d+(?:[.,]\d+)?)\s*(kv|kn|mm|hz|mpa|kw|hp|cv|v|千伏|千牛|毫米)(?![a-z])/g)].map((m) =>
    (m[1]! + m[2]!).replace(',', '.').replace('千伏', 'kv').replace('千牛', 'kn').replace('毫米', 'mm'),
  );
  const terms = (value: string) =>
    key(value)
      .split(' ')
      .filter((t) => t && !/^(de|da|do|das|dos|para|em|com|e)$/.test(t))
      .map((t) => (t.length > 4 ? t.replace(/s$/, '') : t));
  const wanted = terms(query);
  const classify = (text: string, item = false): AwardLink['match'] | null => {
    const value = fold(text);
    const subject = key(text);
    if (item && /^(?:servico|locacao|manutencao|conserto|reparo|pecas? para)\b/.test(subject) && (insulator || pump)) return null;
    const observed = new Set(
      value
        .replace(/(\d),(\d)/g, '$1.$2')
        .replace(/(\d)\s+(?=[a-z])/g, '$1')
        .match(/\d+(?:\.\d+)?[a-z]+/g),
    );
    const exact = specs.every((spec) => observed.has(spec)) ? 'PRODUCT' : 'CATEGORY';
    if (insulator) {
      if (
        !/\bisolador(?:es)?\b/.test(value) ||
        /transformador|pressao|arterial|dialis|odonto|no.?break|bivolt|modulo isolador|cabo optico|termic|acustic|suporte para|parafuso para/.test(
          value,
        )
      )
        return null;
      if (item && !/^(?:(?:conjunto|kit|cadeia) (?:de )?)?isolador(?:es)?\b/.test(subject)) return null;
      if (/玻璃|glass|vidro|vidrio/.test(product) && (!/\bvidro\b/.test(value) || /porcelana|ceramic|polimer/.test(value)))
        return 'CATEGORY';
      if (/钢化|temper|toughen/.test(product) && !/temperad/.test(value)) return 'CATEGORY';
      if (/复合|composite|polymer|polimer/.test(product) && !/polimer|composto/.test(value)) return 'CATEGORY';
      if (/瓷|porcelain|porcelana/.test(product) && !/porcelana/.test(value)) return 'CATEGORY';
      return exact;
    }
    if (pump) {
      if (
        !/\b(?:moto)?bombas?\b/.test(value) ||
        /infus|sangue|seringa|medic|cardiac|combustivel|gasolina|manutencao|conserto|reparo|peca para|motor para/.test(value)
      )
        return null;
      // 例如喷泉、发电机等设备也会在附件清单中提到水泵。
      if (item && !/^(?:conjunto (?:de )?)?(?:moto ?|motor |eletro ?)?bombas?\b/.test(subject)) return null;
      if (!/agua|centrifug|drenagem|hidraulic|submers|recalque|saneamento|efluente|irrigacao|industrial/.test(value)) return null;
      if (
        (water && !/\bagua\b/.test(value)) ||
        (/离心|centrifug/.test(product) && !/centrifug/.test(value)) ||
        (/循环/.test(product) && !/circulacao/.test(value)) ||
        (/工业|industrial/.test(product) && !/industrial/.test(value))
      )
        return 'CATEGORY';
      return exact;
    }
    const seen = new Set(terms(text));
    if (!wanted.length || !wanted.every((t) => seen.has(t))) return null;
    return key(input.product) === key(query) || key(text).includes(key(input.product)) ? exact : 'CATEGORY';
  };
  return { query, classify };
}

function registration(entries: Row[], award: AwardLink, source: string, buyerEmails: Set<string>): AwardLink['registry'] {
  // 登记资料只读企业项，忽略股东、个人税号、采购公告联系人及任何由域名推断的网址。
  const found = entries.filter(
    (r) => r.ativo === true && str(r.cnpj) === award.companyId && key(r.nomeRazaoSocialFornecedor) === key(award.company),
  );
  if (found.length !== 1) return;
  const company = found[0]!;
  const address = str(company.email).toLowerCase();
  const email =
    z.email().safeParse(address).success &&
    !buyerEmails.has(address) &&
    !/^(?:no[-_.]?reply|donotreply|privacidade|denuncia|ouvidoria|lgpd|dpo|postmaster|abuse)@|\.gov\.br$/i.test(address)
      ? address
      : undefined;
  const excerpt = [company.nomeRazaoSocialFornecedor, company.cnpj, company.nomeMunicipio, company.ufSigla, company.nomeCnae, email]
    .map(str)
    .filter(Boolean)
    .join(' · ');
  return { url: source, excerpt, ...(email ? { email } : {}) };
}

export const inspectBrazilAwards: AwardReader = async (input, fetcher = fetch) => {
  const { query, classify } = profile(input);
  if (input.country !== 'BR') return { links: [], partial: false, gap: '仅适用于巴西采购记录' };
  if (query.length < 3 || !/[a-z]/.test(fold(query)) || /\p{Script=Han}/u.test(query))
    return { links: [], partial: false, gap: '请补充产品的葡萄牙语采购关键词' };
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const from = new Date(now - 364 * 86400000).toISOString().slice(0, 10);
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(17_500)]);
  let partial = false;
  const consulted = new Set<string>();
  async function read(source: string) {
    try {
      if (signal.aborted) throw new Error();
      const response = await fetcher(source, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_400)]),
        headers: { accept: 'application/json' },
        redirect: 'error',
      });
      if (!response.ok || Number(response.headers.get('content-length')) > 4_000_000) {
        await response.body?.cancel();
        throw new Error();
      }
      const payload: unknown = await response.json();
      if (!row(payload) || !Array.isArray(payload.resultado)) throw new Error();
      consulted.add(source);
      const rows = payload.resultado.slice(0, 1000).filter(row);
      if (rows.length !== payload.resultado.length || Number(payload.paginasRestantes) > 0 || Number(payload.totalRegistros) > rows.length)
        partial = true;
      return rows;
    } catch {
      partial = true;
      return [];
    }
  }

  const notice = str(input.noticeId);
  const cnpj = control.exec(notice)?.[1];
  const registrationId = str(input.buyerRegistration);
  if (registrationId && (!validCnpj(registrationId) || !key(input.buyer) || (cnpj && cnpj !== registrationId)))
    return { links: [], partial: true, gap: '请复核采购主体和登记编号' };
  const sources = (registrationId ? [registrationId] : cnpj ? [cnpj, ''] : ['']).flatMap((orgaoEntidadeCnpj) =>
    ['5', '6'].map((codigoModalidade) =>
      url(search, {
        pagina: '1',
        tamanhoPagina: '100',
        codigoModalidade,
        dataPublicacaoPncpInicial: from,
        dataPublicacaoPncpFinal: today,
        objetoCompra: query,
        ...(orgaoEntidadeCnpj ? { orgaoEntidadeCnpj } : {}),
      }),
    ),
  );
  if (cnpj) sources.unshift(url(byNumber, { tipo: 'numeroControlePNCPCompra', codigo: notice }));
  const pages = await Promise.all(sources.map(read));
  const buyerEmails = new Set<string>();
  const purchases = new Map<string, { buyer: string; noticeId: string; id: string; same: boolean; published: string; score: number }>();
  for (const [index, entries] of pages.entries())
    for (const entry of entries) {
      const id = str(entry.idCompra);
      const noticeId = str(entry.numeroControlePNCP);
      const parts = control.exec(noticeId);
      const buyer = str(entry.orgaoEntidadeRazaoSocial);
      const title = str(entry.objetoCompra);
      const published = day(entry.dataPublicacaoPncp);
      const direct = cnpj && index === 0;
      for (const addr of (title + ' ' + str(entry.informacaoComplementar)).toLowerCase().match(/[\w.+-]+@[\w.-]+\.[a-z]{2,63}\b/g) ?? [])
        buyerEmails.add(addr);
      if (
        !parts ||
        (registrationId && (registrationId !== parts[1] || key(buyer) !== key(input.buyer))) ||
        !/^\d{12,22}$/.test(id) ||
        str(entry.orgaoEntidadeCnpj) !== parts[1] ||
        Number(parts[2]) !== Number(entry.sequencialCompraPncp) ||
        parts[3] !== String(entry.anoCompraPncp) ||
        !buyer ||
        !title ||
        !published ||
        published > today ||
        (!direct && published < from) ||
        (direct && notice !== noticeId) ||
        (cnpj && index <= 2 && cnpj !== parts[1])
      )
        continue;
      const same = (!cnpj || parts[1] === cnpj) && (!key(input.buyer) || key(input.buyer) === key(buyer));
      if (!same && (notice === noticeId || cnpj === parts[1] || key(buyer) === key(input.buyer))) continue;
      if (
        entry.existeResultado !== true ||
        entry.contratacaoExcluida === true ||
        /cancelad|revogad|anulad/.test(fold(entry.situacaoCompraNomePncp))
      )
        continue;
      const rank = classify(title);
      const score = noticeId === notice ? 10 : (same ? 4 : 0) + (rank === 'PRODUCT' ? 3 : rank === 'CATEGORY' ? 2 : 1);
      purchases.set(id, { buyer, noticeId, id, same, published, score });
    }
  const ordered = [...purchases.values()].sort((a, b) => b.score - a.score || b.published.localeCompare(a.published));
  if (ordered.length > 4) partial = true;
  const batches = await Promise.all(
    ordered.slice(0, 4).map(async (purchase) => {
      const { id, buyer, noticeId } = purchase;
      const params = { tipo: 'idCompra', codigo: id };
      const itemUrl = url(items, params);
      const resultUrl = url(results, params);
      const [lines, outcomes] = await Promise.all([read(itemUrl), read(resultUrl)]);
      const belongs = (r: Row) =>
        str(r.idCompra) === id &&
        str(r.numeroControlePNCPCompra) === noticeId &&
        str(r.orgaoEntidadeCnpj) === noticeId.slice(0, 14) &&
        (!r.idContratacaoPNCP || r.idContratacaoPNCP === noticeId) &&
        /^\d{12,30}$/.test(str(r.idCompraItem)) &&
        str(r.idCompraItem).startsWith(id) &&
        Number(r.numeroItemPncp) > 0;
      const relevant = new Map(
        lines
          .filter(
            (r) =>
              belongs(r) &&
              r.temResultado === true &&
              String(r.situacaoCompraItem) === '2' &&
              fold(r.situacaoCompraItemNome) === 'homologado',
          )
          .map((r) => [str(r.idCompraItem), r]),
      );
      const winners: AwardLink[] = [];
      for (const result of outcomes) {
        const line = relevant.get(str(result.idCompraItem));
        if (
          !line ||
          !belongs(result) ||
          line.numeroItemPncp !== result.numeroItemPncp ||
          result.situacaoCompraItemResultadoId !== 1 ||
          fold(result.situacaoCompraItemResultadoNome) !== 'informado' ||
          result.dataCancelamentoPncp ||
          result.motivoCancelamento ||
          result.tipoPessoa !== 'PJ' ||
          !(Number(result.quantidadeHomologada) > 0) ||
          !(Number(result.valorTotalHomologado) > 0)
        )
          continue;
        const company = str(result.nomeRazaoSocialFornecedor);
        const companyId = str(result.niFornecedor);
        const date = day(result.dataResultadoPncp);
        if (
          !company ||
          key(company) === key(buyer) ||
          !validCnpj(companyId) ||
          companyId === result.orgaoEntidadeCnpj ||
          !date ||
          date > today ||
          (result.codigoPais && result.codigoPais !== 'BRA') ||
          (line.codFornecedor && str(line.codFornecedor) !== companyId) ||
          (line.nomeFornecedor && key(line.nomeFornecedor) !== key(company))
        )
          continue;
        const detail = [str(line.descricaoResumida), str(line.descricaodetalhada)].filter(Boolean).join(' · ');
        const match = classify(detail, true);
        if (!match || (match === 'CATEGORY' && !purchase.same) || /@/.test(company + buyer + detail)) continue;
        const excerpt = [company, companyId, noticeId, 'Item ' + line.numeroItemPncp, line.situacaoCompraItemNome, date, detail]
          .join(' · ')
          .slice(0, 680);
        const proof = url(line.codFornecedor && line.nomeFornecedor ? items : results, { ...params, idCompraItem: str(line.idCompraItem) });
        winners.push({
          company,
          companyId,
          companyCountry: 'BR',
          role: 'WINNER',
          buyer,
          title: detail.slice(0, 240),
          noticeId,
          date,
          url: proof,
          excerpt,
          match,
        });
      }
      return winners;
    }),
  );
  const rank = (a: AwardLink) =>
    (a.noticeId === notice ? 4 : 0) + (key(a.buyer) === key(input.buyer) ? 2 : 0) + (a.match === 'PRODUCT' ? 1 : 0);
  const all = [...new Map(batches.flat().map((link) => [link.url + '|' + link.companyId, link])).values()];
  if (all.length > 16) partial = true;
  const links = all.sort((a, b) => rank(b) - rank(a) || b.date.localeCompare(a.date)).slice(0, 16);
  const distinct = [...new Set(links.map((l) => l.companyId!))];
  if (distinct.length > 4) partial = true;
  await Promise.all(
    distinct.slice(0, 4).map(async (companyId) => {
      const source = url(register, { cnpj: companyId, ativo: 'true', pagina: '1', tamanhoPagina: '10' });
      const records = await read(source);
      for (const award of links.filter((l) => l.companyId === companyId)) {
        const registry = registration(records, award, source, buyerEmails);
        if (registry) award.registry = registry;
      }
    }),
  );
  return {
    links,
    partial,
    sources: sources.filter((source) => consulted.has(source)).map((url) => ({ url, title: '巴西 Compras.gov.br 公开采购记录' })),
    ...(!links.length
      ? { gap: partial ? '巴西公开采购记录仅完成部分查询，未核实匹配的企业中标人' : '当前检索范围内未核实匹配的企业中标人' }
      : {}),
  };
};
