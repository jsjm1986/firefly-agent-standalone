import { describe, expect, it, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { zipSync } from 'fflate';
import { reverseBrazil } from '../src/intelligence/reverse-brazil.js';

const date = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
const buyer = '23664303000104',
  supplier = '49392317000100';
const input = { country: 'BR', product: '钢化玻璃绝缘子', keyword: 'isolador de vidro', signal: new AbortController().signal };
const id = '92668105900242026',
  notice = buyer + '-1-000027/2026';
const sale = {
  idCompra: id,
  orgaoEntidadeRazaoSocial: 'Companhia Elétrica',
  orgaoEntidadeCnpj: buyer,
  numeroControlePNCP: notice,
  anoCompraPncp: 2026,
  sequencialCompraPncp: 27,
  existeResultado: true,
  dataPublicacaoPncp: date,
  objetoCompra: 'Aquisição de ISOLADORES DE VIDRO TEMPERADO conforme especificações',
};
const identity = {
  idCompra: id,
  idCompraItem: id + '00001',
  orgaoEntidadeCnpj: buyer,
  numeroControlePNCPCompra: notice,
  numeroItemPncp: 1,
};
const item = {
  ...identity,
  temResultado: true,
  situacaoCompraItem: 2,
  situacaoCompraItemNome: 'Homologado',
  descricaoResumida: 'Isolador disco',
  codFornecedor: supplier,
};
const award = {
  ...identity,
  dataResultadoPncp: date,
  situacaoCompraItemResultadoId: 1,
  situacaoCompraItemResultadoNome: 'Informado',
  tipoPessoa: 'PJ',
  nomeRazaoSocialFornecedor: 'Fornecedor LTDA',
  niFornecedor: supplier,
  quantidadeHomologada: 3100,
  valorTotalHomologado: 313255,
};
async function run(
  query = input,
  subject = sale.objetoCompra,
  line = item.descricaoResumida,
  outcomes: unknown[] = [award],
  file?: Uint8Array,
) {
  const fetcher = vi.fn(async (address: Parameters<typeof fetch>[0]) => {
    const url = new URL(String(address));
    if (url.hostname === 'pncp.gov.br') {
      if (url.pathname.endsWith('/arquivos'))
        return Response.json([
          {
            cnpj: buyer,
            anoCompra: 2026,
            sequencialCompra: 27,
            tipoDocumentoId: 2,
            tipoDocumentoNome: 'Edital',
            sequencialDocumento: 1,
            statusAtivo: true,
            url: 'https://other.invalid/1',
          },
        ]);
      return file ? new Response(Buffer.from(file)) : new Response(null, { status: 503 });
    }
    if (url.searchParams.get('codigoModalidade') === '6') throw new Error('timeout');
    const resultado = url.pathname.includes('/1_')
      ? [{ ...sale, objetoCompra: subject }]
      : url.pathname.includes('/2.1_')
        ? [{ ...item, descricaoResumida: line }]
        : outcomes;
    return Response.json({ resultado });
  });
  return { ...(await reverseBrazil(query, fetcher)), fetcher };
}
describe('巴西按产品核实历史授标', () => {
  it('按上轮公开编号恢复逐项金额并区分流标，防止把预算或冲突单价写入结果', async () => {
    const existing = (await run()).rows;
    const previous = { ...item, dataAtualizacaoPncp: '2026-01-01', situacaoCompraItem: 1 };
    const priced = {
      ...item,
      unidadeMedida: 'Unidade',
      quantidadeResultado: 3100,
      valorUnitarioResultado: 101.05,
      valorTotalResultado: 313255,
      dataAtualizacaoPncp: '2026-02-01',
    };
    const lost = {
      ...item,
      idCompraItem: id + '00002',
      numeroItemPncp: 2,
      quantidade: 400,
      unidadeMedida: 'Unidade',
      temResultado: false,
      codFornecedor: null,
      situacaoCompraItem: 5,
      situacaoCompraItemNome: 'Fracassado',
    };
    const check = (price: number) =>
      reverseBrazil({ ...input, previousAwards: existing }, async (u) => {
        const url = String(u),
          resultado = url.includes('/1.1_')
            ? [sale]
            : url.includes('/2.1_')
              ? [priced, previous, lost]
              : url.includes('/3.1_')
                ? [{ ...award, valorUnitarioHomologado: price }]
                : [];
        return Response.json({ resultado });
      });
    const result = await check(101.05);
    expect(result.rows).toMatchObject([{ quantity: 3100, unit: 'Unidade', awardLine: { unitPrice: 101.05 } }]);
    expect(result.gaps.join('')).toContain('400 Unidade');
    expect((await check(130)).rows[0]?.awardLine).toBeUndefined();
  });
  it('不需要在招公告或已知买家，单一材质招标保留采购原文与品项、金额、供需双方登记号', async () => {
    const out = await run();
    expect(out.rows).toMatchObject([
      {
        kind: 'AWARD',
        amount: 313255,
        currency: 'BRL',
        buyerId: buyer,
        supplierId: supplier,
        product: item.descricaoResumida + ' · ' + sale.objetoCompra,
        scope: 'PRODUCT',
        date,
      },
    ]);
    expect(out.rows[0]?.url).toContain('idCompraItem=' + item.idCompraItem);
    expect(out.gaps.join('')).toContain('部分来源');
  });
  it('混合采购或材质冲突只算同类，不借用其他品项', async () => {
    expect((await run(input, 'Aquisição de isoladores de vidro temperado e de porcelana')).rows[0]?.scope).toBe('CATEGORY');
    expect((await run(input, undefined, 'Isolador de porcelana')).rows[0]?.scope).toBe('CATEGORY');
    expect((await run(input, undefined, 'Isolador de pressão arterial')).rows).toEqual([]);
  });
  it('剔除撤销、自然人、供需颠倒、非同品项和非同公告', async () => {
    const outcomes = [
      { dataCancelamentoPncp: date },
      { tipoPessoa: 'PF' },
      { niFornecedor: buyer },
      { numeroItemPncp: 2 },
      { idCompraItem: id + '00002' },
      { numeroControlePNCPCompra: 'other' },
      { valorTotalHomologado: -1 },
    ];
    expect(
      (
        await run(
          input,
          undefined,
          undefined,
          outcomes.map((v) => ({ ...award, ...v })),
        )
      ).rows,
    ).toEqual([]);
  });
  it('水泵排除医疗泵，电脑和其他行业按标的匹配', async () => {
    const pump = { ...input, product: '水泵', keyword: 'bomba de água' };
    expect((await run(pump, 'Compra de bomba de água', 'Bomba de infusão')).rows).toEqual([]);
    expect((await run(pump, 'Compra de bomba de água', 'Bomba água')).rows[0]?.scope).toBe('PRODUCT');
    expect(
      (await run({ ...input, product: '电脑', keyword: 'computadores' }, 'Compra de computadores', 'Microcomputador')).rows[0]?.scope,
    ).toBe('PRODUCT');
    expect(
      (await run({ ...input, product: 'Válvula sanitária', keyword: '' }, 'Compra de válvula sanitária', 'Válvula sanitária industrial'))
        .rows[0]?.scope,
    ).toBe('PRODUCT');
  });
  it('已取消不再查询', async () => expect((await run({ ...input, signal: AbortSignal.abort() })).fetcher).not.toHaveBeenCalled());
  async function pdf(id: string, site: string) {
    const doc = await PDFDocument.create();
    doc
      .addPage()
      .drawText('Companhia Elétrica, CNPJ nº ' + id + '\nsite da Companhia Elétrica ( ' + site + ' )', { size: 12, x: 35, y: 760 });
    return doc.save();
  }
  const withFile = (file: Uint8Array) => run(input, undefined, undefined, [award], file);
  it('从官方公告两层压缩包核实采购方登记号及明示网站，只读固定政府地址', async () => {
    const file = await pdf(buyer, 'www.eletrica.com.br');
    const out = await withFile(zipSync({ 'Edital documentos.zip': zipSync({ 'Edital 2026.pdf': file }) }));
    expect(out.rows[0]?.website).toBe('https://www.eletrica.com.br');
    expect(out.fetcher.mock.calls.map(([url]) => String(url))).toContain(
      'https://pncp.gov.br/api/pncp/v1/orgaos/' + buyer + '/compras/2026/27/arquivos/1',
    );
    expect(JSON.stringify(out.fetcher.mock.calls)).not.toContain('other.invalid');
  });
  it('错误主体、招标平台、文件过大和嵌套过深均保留授标且不推断网址', async () => {
    const valid = await pdf(buyer, 'www.eletrica.com.br');
    for (const file of [
      await pdf(supplier, 'www.eletrica.com.br'),
      await pdf(buyer, 'www.compraseletrica.com.br'),
      zipSync({ 'Edital.pdf': new Uint8Array(4_100_000) }),
      zipSync({ 'Edital.zip': zipSync({ 'Edital.zip': zipSync({ 'Edital.pdf': valid }) }) }),
    ]) {
      const out = await withFile(file);
      expect(out.rows[0]?.amount).toBe(313255);
      expect(out.rows[0]?.website).toBeUndefined();
    }
  });
});
