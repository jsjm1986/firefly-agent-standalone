import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inspectBuyerTransactions } from '../src/intelligence/buyer-transactions.js';

const buyer = { cnpj: '83551549000100', razaoSocial: 'BALNEARIO CAMBORIU CAMARA DE VEREADORES' };
const input = {
  country: 'BR',
  company: buyer.razaoSocial,
  companyId: buyer.cnpj,
  product: 'computadores',
  keyword: '',
  signal: new AbortController().signal,
};
const contract = {
  numeroControlePNCP: '83551549000100-2-000175/2026',
  anoContrato: 2026,
  sequencialContrato: 175,
  tipoContrato: { id: 1 },
  orgaoEntidade: buyer,
  receita: false,
  niFornecedor: '81243735000903',
  tipoPessoa: 'PJ',
  nomeRazaoSocialFornecedor: 'POSITIVO TECNOLOGIA S.A.',
  dataAssinatura: '2026-12-01',
  objetoContrato: 'COMPUTADORES CORPORATIVOS E SERVIDORES',
  valorGlobal: 92800,
};
const query = { ...input, country: 'IN', company: 'University Consortium', companyId: undefined, product: 'laboratory equipment' };
function bank(options: { signature?: boolean; consortium?: boolean; timeout?: boolean; wrongBuyer?: boolean } = {}): typeof fetch {
  const shared = {
    project_ctry_name: 'India',
    project_id: 'P123456',
    notice_status: 'Published',
    bid_reference_no: 'SUP-9.2',
    bid_description: 'Supply of laboratory equipment',
  };
  const award = {
    ...shared,
    id: 'OP00123456',
    notice_type: 'Contract Award',
    submission_date: '2026-12-04',
    notice_text:
      '<b>Date Notification of Award Issued</b><br/>(YYYY/MM/DD)<br/>2026/12/01<br/>' +
      (options.signature ? '<b>Contract Signature Date</b><br/>(YYYY/MM/DD)<br/>2026/12/03<br/>' : '') +
      '<b>Awarded Bidder(s):</b><div><b>LAB COMPANY LIMITED (1234567)</b><br/>Country: India<br/></div>' +
      (options.consortium ? '<div><b>SECOND COMPANY LIMITED (1234568)</b><br/>Country: India<br/></div>' : '') +
      '<div>Evaluated Bid Price<br/>INR 42000</div><div>Signed Contract price<br/>INR 43120.50</div>',
  };
  const invitation = {
    ...shared,
    id: 'OP00111111',
    notice_type: 'Invitation for Bids',
    submission_date: '2026-08-08',
    contact_organization: options.wrongBuyer ? 'Another University' : query.company,
  };
  return async (address) => {
    const params = new URL(String(address)).searchParams;
    if (params.has('id') && options.timeout) throw new Error('timeout');
    return Response.json({ procnotices: [params.has('id') || params.has('notice_type') ? award : invitation] });
  };
}

describe('采购方公开交易', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T10:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());
  it('按法定全名反查 CNPJ，仅用采购方过滤，核实签约日与合同总金额', async () => {
    const urls: URL[] = [];
    const result = await inspectBuyerTransactions({ ...input, companyId: undefined }, async (address) => {
      const url = new URL(String(address));
      urls.push(url);
      return Response.json(urls.length === 1 ? [{ ...buyer, statusAtivo: true, validado: true }] : { data: [contract, contract] });
    });
    expect(urls[0]?.searchParams.get('razaoSocial')).toBe(input.company);
    expect(urls[1]?.searchParams.get('cnpjOrgao')).toBe(buyer.cnpj);
    expect(result.rows).toEqual([
      {
        kind: 'CONTRACT',
        buyerId: buyer.cnpj,
        supplierId: contract.niFornecedor,
        ref: contract.numeroControlePNCP,
        date: '2026-12-01',
        buyer: input.company,
        supplier: contract.nomeRazaoSocialFornecedor,
        product: contract.objetoContrato,
        country: 'BR',
        origin: 'PUBLIC',
        scope: 'PRODUCT',
        amount: 92800,
        currency: 'BRL',
        url: 'https://pncp.gov.br/app/contratos/83551549000100/2026/175',
      },
    ]);
  });
  it('按真实采购编号追查合同，不串用另一供货方的授标', async () => {
    const award = {
      country: 'BR',
      kind: 'AWARD',
      origin: 'PUBLIC',
      buyerId: buyer.cnpj,
      buyer: input.company,
      supplierId: contract.niFornecedor,
      supplier: contract.nomeRazaoSocialFornecedor,
      date: '2026-10-10',
      ref: buyer.cnpj + '-1-000027/2026 #2',
      url: 'https://dadosabertos.compras.gov.br/modulo-contratacoes/3.1',
    } as const;
    const lookup = (r: object) =>
      inspectBuyerTransactions({ ...input, awards: [r as never] }, async (u) =>
        String(u).endsWith('/contratos/contratacao/2026/27') ? Response.json([contract]) : new Response(null, { status: 503 }),
      );
    expect((await lookup(award)).rows).toHaveLength(1);
    expect((await lookup({ ...award, supplierId: '12345678901234' })).rows).toEqual([]);
    expect((await lookup({ ...award, origin: 'DOCUMENT' })).rows).toEqual([]);
  });
  it('拒绝买卖倒置、同集团异主体、其他文书、自然人、收入、无效日期及不符标的', async () => {
    const invalid = [
      { orgaoEntidade: { ...buyer, cnpj: contract.niFornecedor }, niFornecedor: buyer.cnpj },
      { orgaoEntidade: { ...buyer, razaoSocial: buyer.razaoSocial + ' B' } },
      { sequencialContrato: 1 },
      { tipoContrato: { id: 8 } },
      { tipoPessoa: 'PF' },
      { receita: true },
      { dataAssinatura: '2026-12-31' },
      { dataAssinatura: '2026-11-31' },
      { objetoContrato: 'microcomputadores' },
      { orgaoSubRogado: buyer },
      { valorGlobal: -3 },
    ];
    const result = await inspectBuyerTransactions(input, async () => Response.json({ data: invalid.map((v) => ({ ...contract, ...v })) }));
    expect(result.rows).toEqual([]);
    expect(result.gaps.join('')).toContain('未查到');
  });
  it('登记号有歧义就停止，外语关键词仅能佐证大类', async () => {
    const fetcher = vi.fn(async () =>
      Response.json([buyer, { ...buyer, cnpj: contract.niFornecedor }].map((v) => ({ ...v, statusAtivo: true, validado: true }))),
    );
    expect((await inspectBuyerTransactions({ ...input, companyId: undefined }, fetcher)).rows).toEqual([]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const result = await inspectBuyerTransactions({ ...input, product: '电脑', keyword: 'computadores' }, async () =>
      Response.json({ data: [contract] }),
    );
    expect(result.rows[0]?.scope).toBe('CATEGORY');
  });
  it('世行有签约价时仍按实际日期区分授标与签约，不取评标价格', async () => {
    expect((await inspectBuyerTransactions(query, bank())).rows).toMatchObject([
      { kind: 'AWARD', amount: 43120.5, currency: 'INR', date: '2026-12-01' },
    ]);
    expect((await inspectBuyerTransactions(query, bank({ signature: true }))).rows).toMatchObject([
      { kind: 'CONTRACT', date: '2026-12-03' },
    ]);
    expect((await inspectBuyerTransactions(query, bank({ wrongBuyer: true }))).rows).toEqual([]);
  });
  it('不对联合体重复计价，详情失败仍保留授标', async () => {
    const consortium = await inspectBuyerTransactions(query, bank({ consortium: true }));
    expect(consortium.rows).toHaveLength(2);
    expect(consortium.rows.every((row) => !row.amount && row.kind === 'AWARD')).toBe(true);
    const timedOut = await inspectBuyerTransactions(query, bank({ timeout: true }));
    expect(timedOut.rows).toMatchObject([{ kind: 'AWARD' }]);
    expect(timedOut.rows[0]?.amount).toBeUndefined();
  });
  it('来源不可用时保留信息缺口，取消后停止发起请求', async () => {
    const failed = vi.fn(async () => new Response('Unavailable', { status: 503 }));
    expect((await inspectBuyerTransactions(input, failed)).gaps.join('')).toContain('无法判断');
    await inspectBuyerTransactions({ ...input, signal: AbortSignal.abort() }, failed);
    expect(failed).toHaveBeenCalledTimes(1);
  });
  it('按授标后的历史公布期补查，单期失败保留已读合同与到期日', async () => {
    const requests: URL[] = [];
    const result = await inspectBuyerTransactions({ ...input, historyEnd: '2026-09-30' }, async (url) => {
      requests.push(new URL(String(url)));
      return requests.length === 1
        ? Response.json({ data: [{ ...contract, dataVigenciaFim: '2027-12-01' }] })
        : new Response('busy', { status: 429 });
    });
    expect(result.rows[0]?.contractEnd).toBe('2027-12-01');
    expect(requests[1]?.searchParams.get('dataInicial')).toBe('20260917');
    expect(result.gaps.join('')).toContain('读取失败');
  });
});
