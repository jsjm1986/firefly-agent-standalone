import { describe, expect, it, vi } from 'vitest';
import { inspectBrazilAwards } from '../src/intelligence/brazil-awards.js';
import type { AwardQuery } from '../src/intelligence/award-types.js';

const date = new Date(Date.now() - 8 * 86400_000).toISOString().slice(0, 10);
const input: AwardQuery = {
  country: 'BR',
  product: '玻璃绝缘子',
  keyword: 'isolador de vidro',
  buyer: 'Município de Teste',
  signal: new AbortController().signal,
};
const buyerId = '56024581000156';
const company = 'INDÚSTRIA TESTE LTDA';
const companyId = '51482776000126';
const numeroControlePNCP = buyerId + '-1-000509/2025';
const sale = {
  idCompra: '98696905901962025',
  numeroControlePNCP,
  anoCompraPncp: 2025,
  sequencialCompraPncp: 509,
  orgaoEntidadeCnpj: buyerId,
  orgaoEntidadeRazaoSocial: 'MUNICIPIO DE TESTE',
  dataPublicacaoPncp: date,
  existeResultado: true,
  contratacaoExcluida: false,
  situacaoCompraIdPncp: 1,
  situacaoCompraNomePncp: 'Divulgada no PNCP',
  objetoCompra: 'Aquisição em lotes de isolador de vidro e cabos',
  informacaoComplementar: 'Contato da licitação: compras@buyer.example',
};
const identity = {
  idCompra: sale.idCompra,
  numeroControlePNCPCompra: numeroControlePNCP,
  idContratacaoPNCP: numeroControlePNCP,
  idCompraItem: sale.idCompra + '00001',
  orgaoEntidadeCnpj: buyerId,
  numeroItemPncp: 1,
};
const item = {
  ...identity,
  descricaoResumida: 'Isolador elétrico de vidro temperado 15 kV',
  temResultado: true,
  situacaoCompraItem: '2',
  situacaoCompraItemNome: 'Homologado',
  codFornecedor: companyId,
  nomeFornecedor: company,
  dataResultado: date,
};
const award = {
  ...identity,
  niFornecedor: companyId,
  nomeRazaoSocialFornecedor: company,
  tipoPessoa: 'PJ',
  codigoPais: 'BRA',
  situacaoCompraItemResultadoId: 1,
  situacaoCompraItemResultadoNome: 'Informado',
  quantidadeHomologada: 3,
  valorTotalHomologado: 278,
  dataResultadoPncp: date + 'T00:00:00',
};
const supplier = {
  ativo: true,
  cnpj: companyId,
  nomeRazaoSocialFornecedor: company,
  nomeMunicipio: 'Itapira',
  ufSigla: 'SP',
  nomeCnae: 'Fabricação de material elétrico',
  email: 'CONTATO@supplier.example',
  socios: [{ email: 'owner@private.example' }],
};

async function check(
  mods: {
    input?: Partial<AwardQuery>;
    sales?: unknown[];
    items?: unknown[];
    results?: unknown[];
    register?: unknown[];
    fail?: string;
  } = {},
) {
  const fetcher = vi.fn(async (target: Parameters<typeof fetch>[0], options?: RequestInit) => {
    const url = new URL(String(target));
    expect(url.origin).toBe('https://dadosabertos.compras.gov.br');
    expect(options?.method ?? 'GET').toBe('GET');
    expect(options?.redirect).toBe('error');
    if (mods.fail && url.pathname.includes(mods.fail)) throw new Error('timeout');
    const resultado = url.pathname.includes('modulo-fornecedor')
      ? (mods.register ?? [supplier])
      : url.pathname.includes('3.1_')
        ? (mods.results ?? [award])
        : url.pathname.includes('2.1_')
          ? (mods.items ?? [item])
          : url.searchParams.get('codigoModalidade') === '5'
            ? []
            : (mods.sales ?? [sale]);
    return Response.json({ resultado, totalRegistros: resultado.length, paginasRestantes: 0 });
  });
  const out = await inspectBrazilAwards({ ...input, ...mods.input }, fetcher);
  return { ...out, urls: fetcher.mock.calls.map(([target]) => String(target)) };
}

describe('巴西官方采购逐项授标追溯', () => {
  it('同一公告不同品项分别核对，保留前导零、原文和登记来源，不借用买方或股东邮箱', async () => {
    const other = { idCompraItem: sale.idCompra + '00002', numeroItemPncp: 2 };
    const out = await check({
      items: [item, { ...item, ...other, descricaoResumida: 'Cabo óptico' }],
      results: [{ ...award, ...other }, award],
    });
    expect(out.partial).toBe(false);
    expect(out.links).toMatchObject([
      {
        company,
        companyId,
        companyCountry: 'BR',
        role: 'WINNER',
        noticeId: numeroControlePNCP,
        date,
        buyer: sale.orgaoEntidadeRazaoSocial,
        match: 'PRODUCT',
        registry: { email: 'contato@supplier.example' },
      },
    ]);
    expect(out.links[0]?.url).toContain('idCompraItem=' + identity.idCompraItem);
    expect(out.links[0]?.excerpt).toContain(item.descricaoResumida);
    expect(out.links[0]?.registry?.url).toContain('cnpj=' + companyId);
    expect(out.links[0]?.registry?.excerpt).toContain(supplier.nomeCnae);
    expect(JSON.stringify(out)).not.toMatch(/buyer\.example|private\.example|website/);
  });
  it.each(['Isolador Pino material: porcelana vidrada', 'Isolador elétrico polimérico 15 kV', 'Isolador disco'])(
    '同类不作为玻璃产品成交 %s',
    async (descricaoResumida) => {
      expect((await check({ items: [{ ...item, descricaoResumida }] })).links[0]?.match).toBe('CATEGORY');
    },
  );
  it.each(['Transformador isolador', 'Isolador de pressão arterial', 'Mantas isoladoras', 'Parafuso para isolador de vidro'])(
    '排除无关商品 %s',
    async (descricaoResumida) => {
      expect((await check({ items: [{ ...item, descricaoResumida }] })).links).toEqual([]);
    },
  );
  it('核对规格和跨行业的明确采购关键词，过滤同名血泵', async () => {
    expect((await check({ input: { product: '钢化玻璃绝缘子 70 kN' } })).links[0]?.match).toBe('CATEGORY');
    const pump = { input: { product: '水泵', keyword: '' } };
    expect((await check({ ...pump, items: [{ ...item, descricaoResumida: 'Bomba centrífuga de sangue' }] })).links).toEqual([]);
    expect(
      (await check({ ...pump, items: [{ ...item, descricaoResumida: 'Fonte ornamental material: resina, com bomba de água' }] })).links,
    ).toEqual([]);
    expect((await check({ ...pump, items: [{ ...item, descricaoResumida: 'Bomba Centrífuga Água' }] })).links[0]?.match).toBe('PRODUCT');
    const other = await check({
      input: { product: 'Válvula sanitária', keyword: '' },
      items: [{ ...item, descricaoResumida: 'VÁLVULA SANITÁRIA industrial' }],
    });
    expect(other.links[0]?.match).toBe('PRODUCT');
  });
  it('其他买方只可提供同产品证据，登记邮箱也不得借用采购方的地址', async () => {
    const input = { buyer: 'Outro comprador' };
    const same = await check({ input, register: [{ ...supplier, email: 'compras@buyer.example' }] });
    expect(same.links[0]?.buyer).toBe(sale.orgaoEntidadeRazaoSocial);
    expect(same.links[0]?.registry?.email).toBeUndefined();
    expect((await check({ input, items: [{ ...item, descricaoResumida: 'Isolador de porcelana' }] })).links).toEqual([]);
    expect((await check({ input: { ...input, noticeId: numeroControlePNCP } })).links).toEqual([]);
  });
  it.each([
    { tipoPessoa: 'PF' },
    { situacaoCompraItemResultadoId: 2 },
    { dataCancelamentoPncp: date },
    { numeroItemPncp: 8 },
    { orgaoEntidadeCnpj: '00000000000000' },
    { idContratacaoPNCP: 'other' },
    { niFornecedor: buyerId },
    { dataResultadoPncp: '2099-01-01' },
    { quantidadeHomologada: 0 },
    { nomeRazaoSocialFornecedor: 'Outra Empresa' },
  ])('排除撤销、个人、跨主体、跨项或无效中标 %o', async (change) => {
    expect((await check({ results: [{ ...award, ...change }] })).links).toEqual([]);
  });
  it('按公告编号复查历史授标，核对同一采购方，已撤销的品项不沿用结果', async () => {
    const out = await check({ input: { noticeId: numeroControlePNCP }, sales: [{ ...sale, dataPublicacaoPncp: '2023-01-03' }] });
    expect(out.urls.some((v) => v.includes('tipo=numeroControlePNCPCompra&codigo=' + encodeURIComponent(numeroControlePNCP)))).toBe(true);
    expect(out.links[0]?.noticeId).toBe(numeroControlePNCP);
    expect((await check({ items: [{ ...item, situacaoCompraItem: '3' }] })).links).toEqual([]);
    expect((await check({ sales: [{ ...sale, contratacaoExcluida: true }] })).links).toEqual([]);
  });
  it('登记表不可用、税号或法定名称不符时保留原中标事实，禁止借用其他企业联络', async () => {
    const unavailable = await check({ fail: 'modulo-fornecedor' });
    expect(unavailable.partial).toBe(true);
    expect(unavailable.links[0]?.company).toBe(company);
    expect(unavailable.links[0]?.registry).toBeUndefined();
    for (const change of [{ cnpj: buyerId }, { ativo: false }, { nomeRazaoSocialFornecedor: 'OUTRA LTDA' }]) {
      expect((await check({ register: [{ ...supplier, ...change }] })).links[0]?.registry).toBeUndefined();
    }
  });
  it('区分来源未查完、无结果和请求已取消，未经翻译的产品名不发出', async () => {
    expect(await check({ fail: '3.1_' })).toMatchObject({ partial: true, links: [] });
    expect(await check({ sales: [] })).toMatchObject({ partial: false, links: [] });
    expect((await check({ input: { product: '消毒柜', keyword: '' } })).urls).toEqual([]);
    expect((await check({ input: { signal: AbortSignal.abort() } })).urls).toEqual([]);
  });
});

it('按买方登记号回查时拒绝同名分公司，检查响应主体即使服务忽略过滤参数', async () => {
  const found = await check({ input: { buyerRegistration: buyerId } });
  expect(found.links).toHaveLength(1);
  expect(
    found.urls.filter((u) => u.includes('codigoModalidade')).every((u) => new URL(u).searchParams.get('orgaoEntidadeCnpj') === buyerId),
  ).toBe(true);
  expect((await check({ input: { buyerRegistration: '56024581000256' } })).links).toEqual([]);
  expect((await check({ input: { buyerRegistration: buyerId, buyer: 'Other firm' } })).links).toEqual([]);
});
