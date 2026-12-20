import { z } from 'zod';
import { unzipSync } from 'fflate';
import { getDomain } from 'tldts';
import type { PurchaseRecord } from '@firefly/shared';
import { parseDocument } from '../source/document-parser.js';

type Query = { previousAwards?: PurchaseRecord[]; country: string; product: string; keyword: string; signal: AbortSignal };
type Row = Record<string, unknown>;
const root = 'https://dadosabertos.compras.gov.br/modulo-contratacoes/';
const search = root + '1_consultarContratacoes_PNCP_14133';
const items = root + '2.1_consultarItensContratacoes_PNCP_14133_Id';
const results = root + '3.1_consultarResultadoItensContratacoes_PNCP_14133_Id';
const text = (v: unknown) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '');
const fold = (v: unknown) => text(v).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
const key = (v: unknown) =>
  fold(v)
    .replace(/[^\p{L}\d]+/gu, ' ')
    .trim();
const day = (v: unknown) => z.iso.date().safeParse(text(v).slice(0, 10)).data;
const cnpj = (v: string) => /^(?!([0-9])\1{13}$)\d{14}$/.test(v);
const excluded = (v: string) =>
  /\b(?:comando|marinha|exercito|defesa|militar|aeronautica|policia|armamento|municao|seguranca publica)\b/.test(key(v));
const positive = (v: unknown): v is number => typeof v === 'number' && v > 0 && v <= Number.MAX_SAFE_INTEGER;

// 官方招标文件最多取一份，仅在内存里解开至多两层且每层只选一份 Edital，忽略技术附件。
async function boundedBody(response: Response, limit: number, signal: AbortSignal) {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new Error('文件不可用');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks);
      size += value.byteLength;
      if (size > limit) throw new Error('文件过大');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function editalPdf(bytes: Buffer, signal: AbortSignal) {
  let remaining = 6_000_000;
  for (let depth = 0; depth < 2 && bytes.subarray(0, 2).toString() === 'PK'; depth++) {
    signal.throwIfAborted();
    let count = 0,
      selected = 0;
    const extracted = unzipSync(bytes, {
      filter: (entry) => {
        if (++count > 96) throw new Error('附件过多');
        if (!/^(?:[^/]+\/)*edital\b[^/]*\.(pdf|zip)$/i.test(entry.name) || selected) return false;
        if (
          !entry.originalSize ||
          entry.originalSize > Math.min(remaining, 4_000_000) ||
          entry.originalSize > 40 * entry.size ||
          entry.name.includes('..')
        )
          throw new Error('附件异常');
        selected = entry.originalSize;
        return true;
      },
    });
    const data = Object.values(extracted)[0];
    if (!data || data.length !== selected) return;
    remaining -= selected;
    bytes = Buffer.from(data);
  }
  if (bytes.subarray(0, 5).toString() === '%PDF-') return bytes;
}

async function buyerWebsite(row: PurchaseRecord, fetcher: typeof fetch, signal: AbortSignal) {
  const parts = /^(\d{14})-1-(\d+)\/(\d{4}) #\d+$/.exec(row.ref);
  if (!parts || parts[1] !== row.buyerId) return;
  const url = 'https://pncp.gov.br/api/pncp/v1/orgaos/' + row.buyerId + '/compras/' + parts[3] + '/' + Number(parts[2]) + '/arquivos';
  signal.throwIfAborted();
  const listing = JSON.parse((await boundedBody(await fetcher(url, { signal, redirect: 'error' }), 200_000, signal)).toString());
  if (!Array.isArray(listing)) return;
  const files = listing.filter(
    (f) =>
      f?.cnpj === row.buyerId &&
      f.anoCompra === Number(parts[3]) &&
      f.sequencialCompra === Number(parts[2]) &&
      f.statusAtivo === true &&
      f.tipoDocumentoId === 2 &&
      fold(f.tipoDocumentoNome) === 'edital' &&
      Number.isSafeInteger(f.sequencialDocumento) &&
      f.sequencialDocumento > 0,
  );
  if (files.length !== 1) return;
  signal.throwIfAborted();
  const r = await fetcher(url + '/' + files[0].sequencialDocumento, { signal, redirect: 'error' });
  const data = editalPdf(await boundedBody(r, 4_000_000, signal), signal);
  if (!data) return;
  const parsed = await parseDocument({ data, mimeType: 'application/pdf', filename: 'edital.pdf', signal });
  signal.throwIfAborted();
  const body = fold(parsed.text),
    header = body.slice(0, 5000);
  const idMatches = [...header.matchAll(/\bcnpj\b.{0,24}?(\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2})\b/g)];
  const name = key(row.buyer);
  if (
    !idMatches.some(
      (m) =>
        m[1]!.replace(/\D/g, '') === row.buyerId &&
        (' ' + key(header.slice(Math.max(0, m.index - 240), m.index)) + ' ').includes(' ' + name + ' '),
    )
  )
    return;
  const brands = name
    .split(' ')
    .filter(
      (w) =>
        w.length >= 3 && !/^(municipio|municipal|camara|empresa|universidade|cidade|estado|prefeitura|companhia|dos|das|ltda)$/.test(w),
    );
  const hosts = new Set<string>();
  for (const m of body.matchAll(
    /\b(?:site|portal|sitio|pagina)(?: oficial)? d(?:a|o|as|os) ([a-z0-9 ]{3,80})[ (:,-]+(?:https:\/\/|(?=www\.))([a-z0-9.-]+\.br)(?=[\s,)/]|$)/g,
  )) {
    const host = m[2]!,
      domain = getDomain(host, { allowPrivateDomains: true });
    if (
      !domain ||
      /compras|licitac|transparencia|pregao|pncp|\.gov\.br$/.test(host) ||
      !brands.some((b) => (' ' + m[1]!.trim() + ' ').includes(' ' + b + ' ') && domain.split('.')[0]!.includes(b))
    )
      continue;
    hosts.add(host);
  }
  if (hosts.size === 1) return 'https://' + [...hosts][0];
}

function profile(input: Query) {
  const original = key(input.product);
  const insulator = /绝缘子|insulator|isolador/.test(original);
  const water = /水泵|water pump|bomba de agua/.test(original);
  const computer = /^(?:电脑|计算机|computador(?:es)?|computers?)$/.test(original);
  const term = insulator ? 'isolador' : water ? 'bomba de água' : text(input.keyword) || (computer ? 'computadores' : text(input.product));
  const scope = (line: string, subject: string): PurchaseRecord['scope'] | undefined => {
    const item = key(line),
      title = key(subject);
    if (!item || excluded(line)) return;
    if (insulator) {
      if (
        !/^(?:(?:conjunto|kit|cadeia) (?:de )?)?isolador(?:es)?\b/.test(item) ||
        /pressao|arterial|dialis|odontolog|termic|acustic|transformador|optico/.test(item)
      )
        return;
      // 单一标的的公告有时明确限定材质，目录品名只写“盘形绝缘子”。混合采购不能把其他项的材质给此项。
      const glass = /玻璃|glass|vidro/.test(original);
      const tempered = /钢化|temper|toughen/.test(original);
      const specific = /^(?:aquisicao|compra|fornecimento) de isolador(?:es)? de vidro temperado(?: conforme\b|$)/.test(title);
      const conflict = /porcelana|ceramic|polimer|composto/.test(item);
      const proof = specific && !conflict ? item + ' ' + title : item;
      if (
        (glass && (conflict || !/\bvidro\b/.test(proof))) ||
        (tempered && !/temperad/.test(proof)) ||
        (/瓷|porcelain/.test(original) && !/porcelana/.test(item)) ||
        (/复合|composite|polymer/.test(original) && !/polimer|composto/.test(item)) ||
        /\d/.test(original)
      )
        return 'CATEGORY';
      return 'PRODUCT';
    }
    if (water) {
      if (
        !/^(?:conjunto (?:de )?)?(?:moto ?|motor |eletro ?)?bombas?\b/.test(item) ||
        /sangue|medic|infus|seringa|combustivel|gasolina/.test(item) ||
        !/agua|centrifug|hidraulic|drenagem|submers|saneamento/.test(item)
      )
        return;
      const hydraulic = /\bagua\b/.test(item) || /^(?:aquisicao|compra) de bomba de agua(?: para\b|$)/.test(title);
      return hydraulic && /^(水泵|water pumps?|bomba de agua)$/.test(original) ? 'PRODUCT' : 'CATEGORY';
    }
    if (computer && /^(?:micro)?computador(?:es)?\b/.test(item)) return 'PRODUCT';
    const has = (v: string) => (' ' + item + ' ').includes(' ' + key(v) + ' ');
    if (has(original)) return 'PRODUCT';
    if (has(term)) return 'CATEGORY';
  };
  return { term, scope, computer };
}

/** 反查近一年已出结果的公告，授标金额只取同一采购、同一品项和同一供货方的官方结果。 */
export async function reverseBrazil(input: Query, fetcher: typeof fetch = fetch): Promise<{ rows: PurchaseRecord[]; gaps: string[] }> {
  const { term, scope, computer } = profile(input);
  if (input.country !== 'BR' || !key(input.product) || !/^[\p{Script=Latin}\d .-]{3,96}$/u.test(term) || !/[a-z]/.test(fold(term)))
    return { rows: [], gaps: ['请提供巴西市场和葡萄牙语采购品名。'] };
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(25_000)]);
  const now = Date.now();
  const from = new Date(now - 364 * 86400000).toISOString().slice(0, 10);
  const today = new Date(now).toISOString().slice(0, 10);
  let partial = false;
  async function read(url: string, retry = true): Promise<Row[]> {
    try {
      signal.throwIfAborted();
      const r = await fetcher(url, {
        redirect: 'error',
        headers: { accept: 'application/json' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(9_000)]),
      });
      if (r.status === 204) return [];
      if (!r.ok || Number(r.headers.get('content-length')) > 4_000_000) {
        await r.body?.cancel();
        if (retry && [502, 503, 504].includes(r.status) && !signal.aborted) return read(url, false);
        throw new Error();
      }
      const payload = await r.json();
      if (!Array.isArray(payload?.resultado)) throw new Error();
      if (payload.paginasRestantes > 0 || payload.totalRegistros > payload.resultado.length) partial = true;
      return payload.resultado.slice(0, 1000).filter((r: unknown) => !!r && typeof r === 'object');
    } catch (e) {
      if (retry && e instanceof Error && e.name === 'TimeoutError' && !signal.aborted) return read(url, false);
      partial = true;
      return [];
    }
  }
  const terms = computer && /^computador(?:es)?$/.test(key(term)) ? [term, 'computadores corporativos'] : [term];
  const previous = [
    ...new Set(
      (input.previousAwards ?? []).flatMap((a) => {
        if (a.origin !== 'PUBLIC' || a.country !== 'BR' || a.kind !== 'AWARD' || !a.url.startsWith(results + '?')) return [];
        const code = URL.parse(a.url)?.searchParams.get('codigo');
        return code && /^\d{12,22}$/.test(code) ? [code] : [];
      }),
    ),
  ].slice(0, 3);
  const pages = await Promise.all([
    ...previous.map(async (code) =>
      (await read(root + '1.1_consultarContratacoes_PNCP_14133_Id?tipo=idCompra&codigo=' + code)).filter((r) => r.idCompra === code),
    ),
    ...terms.flatMap((objetoCompra) =>
      ['5', '6'].map((codigoModalidade) =>
        read(
          search +
            '?' +
            new URLSearchParams({
              pagina: '1',
              tamanhoPagina: '100',
              codigoModalidade,
              dataPublicacaoPncpInicial: from,
              dataPublicacaoPncpFinal: today,
              objetoCompra,
            }),
        ),
      ),
    ),
  ]);
  const pool = pages
    .flat()
    .flatMap((v) => {
      const buyer = text(v.orgaoEntidadeRazaoSocial),
        buyerId = text(v.orgaoEntidadeCnpj),
        subject = text(v.objetoCompra);
      const id = text(v.idCompra),
        notice = text(v.numeroControlePNCP),
        published = day(v.dataPublicacaoPncp);
      const parts = /^(\d{14})-1-(\d{1,10})\/(\d{4})$/.exec(notice);
      if (
        !parts ||
        !cnpj(buyerId) ||
        buyerId !== parts[1] ||
        Number(parts[2]) !== v.sequencialCompraPncp ||
        String(v.anoCompraPncp) !== parts[3] ||
        !buyer ||
        !/^\d{12,22}$/.test(id) ||
        !published ||
        published < from ||
        published > today ||
        !fold(subject).includes(fold(term)) ||
        excluded(buyer + ' ' + subject) ||
        /@/.test(buyer + subject) ||
        v.existeResultado !== true ||
        v.contratacaoExcluida === true ||
        /cancelad|revogad|anulad/.test(fold(v.situacaoCompraNomePncp))
      )
        return [];
      const score =
        Number(fold(subject).includes(fold(input.keyword)) && !!input.keyword) +
        Number(/isoladores? de vidro temperado/.test(fold(subject))) +
        Number(/^(aquisicao|compra|fornecimento) de /.test(fold(subject)));
      return [{ buyer, buyerId, subject, id, notice, published, score }];
    })
    .sort((a, b) => b.score - a.score || b.published.localeCompare(a.published));
  const selected = [...new Map(pool.map((p) => [p.id, p])).values()].slice(0, 5);
  const recheck = new Set<string>();
  const batches = await Promise.all(
    selected.map(async ({ buyer, buyerId, subject, id, notice, published }) => {
      const query = '?tipo=idCompra&codigo=' + id;
      const [lines, outcomes] = await Promise.all([read(items + query), read(results + query)]);
      const belongs = (v: Row) =>
        v.idCompra === id &&
        v.numeroControlePNCPCompra === notice &&
        v.orgaoEntidadeCnpj === buyerId &&
        (!v.idContratacaoPNCP || v.idContratacaoPNCP === notice) &&
        /^\d{13,30}$/.test(text(v.idCompraItem)) &&
        text(v.idCompraItem).startsWith(id) &&
        positive(v.numeroItemPncp);
      for (const line of lines) {
        if (
          !belongs(line) ||
          String(line.situacaoCompraItem) !== '5' ||
          fold(line.situacaoCompraItemNome) !== 'fracassado' ||
          line.temResultado === true ||
          line.codFornecedor ||
          !positive(line.quantidade) ||
          !text(line.unidadeMedida) ||
          !scope(text(line.descricaoResumida), subject) ||
          outcomes.some((o) => o.idCompraItem === line.idCompraItem) ||
          lines.some((l) => l.idCompraItem === line.idCompraItem && String(l.situacaoCompraItem) !== '5')
        )
          continue;
        recheck.add(
          notice +
            ' #' +
            line.numeroItemPncp +
            ' · ' +
            line.quantidade +
            ' ' +
            text(line.unidadeMedida).slice(0, 32) +
            ' 未成功授标，复查重招公告。不可作为订单或当前需求。',
        );
      }
      const currentLine = (v: Row) =>
        !lines.some(
          (l) =>
            l.idCompraItem === v.idCompraItem &&
            belongs(l) &&
            Date.parse(text(l.dataAtualizacaoPncp)) > Date.parse(text(v.dataAtualizacaoPncp)),
        );
      const valid = new Map(
        lines
          .filter(
            (v) =>
              belongs(v) &&
              currentLine(v) &&
              v.temResultado === true &&
              String(v.situacaoCompraItem) === '2' &&
              fold(v.situacaoCompraItemNome) === 'homologado',
          )
          .map((v) => [v.idCompraItem, v]),
      );
      const rows: PurchaseRecord[] = [];
      for (const v of outcomes) {
        const line = valid.get(v.idCompraItem),
          supplier = text(v.nomeRazaoSocialFornecedor),
          supplierId = text(v.niFornecedor);
        const date = day(v.dataResultadoPncp);
        if (
          !line ||
          !belongs(v) ||
          line.numeroItemPncp !== v.numeroItemPncp ||
          v.situacaoCompraItemResultadoId !== 1 ||
          fold(v.situacaoCompraItemResultadoNome) !== 'informado' ||
          v.dataCancelamentoPncp ||
          v.motivoCancelamento ||
          v.tipoPessoa !== 'PJ' ||
          !cnpj(supplierId) ||
          supplierId === buyerId ||
          !supplier ||
          key(supplier) === key(buyer) ||
          !date ||
          date < published ||
          date < (day(line.dataInclusaoPncp) ?? from) ||
          date > today ||
          v.moedaEstrangeiraId ||
          !positive(v.quantidadeHomologada) ||
          !positive(v.valorTotalHomologado) ||
          (line.codFornecedor && line.codFornecedor !== supplierId) ||
          (line.nomeFornecedor && key(line.nomeFornecedor) !== key(supplier))
        )
          continue;
        const detail = [text(line.descricaoResumida), text(line.descricaodetalhada)].filter(Boolean).join(' · ');
        const match = scope(detail, subject);
        if (!match || /@/.test(detail + supplier)) continue;
        const qty = v.quantidadeHomologada,
          unitPrice = v.valorUnitarioHomologado,
          unit = text(line.unidadeMedida);
        const agrees = (x: Row) =>
          x.numeroItemPncp === line.numeroItemPncp &&
          x.quantidadeResultado === qty &&
          x.valorUnitarioResultado === unitPrice &&
          x.valorTotalResultado === v.valorTotalHomologado &&
          text(x.unidadeMedida) === unit &&
          x.codFornecedor === supplierId &&
          String(x.situacaoCompraItem) === '2';
        const priced =
          positive(unitPrice) &&
          !!unit &&
          unit.length <= 40 &&
          Math.abs(qty * unitPrice - v.valorTotalHomologado) < 0.005 &&
          lines.filter((x) => x.idCompraItem === line.idCompraItem && currentLine(x)).every(agrees);
        rows.push({
          ...(priced ? { quantity: qty, unit, awardLine: { itemId: text(v.idCompraItem), unitPrice, sourceUrl: items + query } } : {}),
          kind: 'AWARD',
          buyer,
          buyerId,
          supplier,
          supplierId,
          origin: 'PUBLIC',
          country: 'BR',
          date,
          scope: match,
          product: detail.slice(0, 220) + ' · ' + subject.slice(0, 240),
          amount: v.valorTotalHomologado,
          currency: 'BRL',
          ref: notice + ' #' + v.numeroItemPncp,
          url: results + query + '&idCompraItem=' + v.idCompraItem,
          identityUrl:
            'https://pncp.gov.br/app/editais/' + buyerId + '/' + notice.slice(-4) + '/' + Number(notice.split('-')[2]!.split('/')[0]),
        });
      }
      return rows;
    }),
  );
  const rows = [...new Map(batches.flat().map((r) => [r.ref + '|' + r.supplierId, r])).values()].sort(
    (a, b) => Number(b.scope === 'PRODUCT') - Number(a.scope === 'PRODUCT') || b.date.localeCompare(a.date),
  );
  const gaps = [
    ...[...recheck].sort().slice(0, 4),
    '巴西 Compras 近一年两类采购每个关键词各查首 100 条，最多核实 5 个项目。金额为品项授标总额，签约、付款及交货仍待确认。',
  ];
  const buyers = [...new Set(rows.map((r) => r.buyerId))].slice(0, 2);
  await Promise.all(
    buyers.map(async (id) => {
      const first = rows.find((r) => r.buyerId === id)!;
      const site = await buyerWebsite(first, fetcher, AbortSignal.any([signal, AbortSignal.timeout(14_500)])).catch(() => undefined);
      if (site) for (const row of rows) if (row.buyerId === id && key(row.buyer) === key(first.buyer)) row.website = site;
    }),
  );
  if (rows.some((r) => !r.website)) gaps.push('部分买方未从官方招标文件核实网站，需继续核对。');
  if (partial) gaps.push('部分来源超时或存在后续页面，结果可能不完整。');
  if (!rows.length) gaps.push('本次未同时核实采购方、产品品项及有效授标结果。');
  return { rows: rows.slice(0, 30), gaps };
}
