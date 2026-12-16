import { describe, expect, it } from 'vitest';
import { createPublicProcurement } from '../src/intelligence/public-procurement.js';

const at = Date.parse('2026-12-11T12:00:00Z');

describe('独立公开采购来源', () => {
  it('TED 结构化联络邮箱仅限单一买方、单一邮箱和未到期的产品公告', async () => {
    const row = {
      'publication-date': '2026-12-10',
      'classification-cpv': ['48000000'],
      'form-type': 'competition',
      'notice-title': { deu: 'Software' },
      'buyer-country': ['DEU'],
      'buyer-name': { deu: ['Example GmbH'] },
      'buyer-email': ['einkauf@buyer.test'],
      'buyer-contact-point': ['Einkauf'],
      'deadline-receipt-request-date-lot': ['2027-01-12'],
    };
    const variants = [
      {},
      { 'buyer-name': { deu: ['A', 'B'] } },
      { 'buyer-email': ['info@a.test', 'info@b.test'] },
      { 'buyer-email': ['privacy@buyer.test'] },
      { 'form-type': 'result' },
      { 'deadline-receipt-request-date-lot': ['2026-12-09'] },
      { 'deadline-receipt-request-date-lot': [] },
    ];
    const reader = createPublicProcurement(
      async () => Response.json({ notices: variants.map((v, i) => ({ ...row, ...v, 'publication-number': i + 1 + '-2026' })) }),
      () => at,
      async (rows) => {
        for (const r of rows) r.mx = 'FOUND';
      },
    );
    const notices = await reader.search({ product: 'software', procurementKeyword: 'software', cpvCode: '48000000', countryCode: 'DE' });
    expect(notices).toHaveLength(7);
    expect(notices.flatMap((n) => n.projectContacts ?? [])).toEqual([
      expect.objectContaining({
        email: 'einkauf@buyer.test',
        purpose: 'PROJECT_ONLY',
        kind: 'PUBLIC_INBOX',
        mx: 'FOUND',
        deadline: '2027-01-12',
      }),
    ]);
  });
  it('TED 在同一分类下保留历史类别线索，并单列适用产品证据', async () => {
    let calls = 0;
    const reader = createPublicProcurement(
      async (input, options) => {
        calls += 1;
        expect(String(input)).toBe('https://api.ted.europa.eu/v3/notices/search');
        const payload = JSON.parse(String(options?.body));
        expect(payload.query).toContain('classification-cpv = 44111511 AND buyer-country = ESP');
        const notice = (id: string, title: string, countries = ['ESP'], date = '2026-11-01+02:00') => ({
          'publication-number': id,
          'publication-date': date,
          'notice-title': { spa: title },
          'buyer-name': { spa: ['Autoridad de prueba'] },
          'buyer-country': countries,
          'classification-cpv': ['44111511'],
          'form-type': id === '12-2026' ? 'result' : 'competition',
        });
        return Response.json({
          notices: [
            notice('11-2026', 'Suministro de aisladores eléctricos de vidrio templado'),
            notice('12-2026', 'Suministro de aisladores de vidrio sin detallar el tratamiento'),
            notice('13-2026', 'Suministro de aisladores de vidrio', ['FRA']),
            notice('14-2022', 'Suministro de aisladores de vidrio', ['ESP'], '2022-11-01'),
          ],
        });
      },
      () => at,
    );
    const scope = { product: '钢化玻璃绝缘子', countryCode: 'ES' };
    const notices = await reader.search(scope);
    expect(notices.map(({ relevance, stage, id }) => ({ relevance, stage, id }))).toEqual([
      { relevance: 'PRODUCT', stage: 'NOTICE', id: '11-2026' },
      { relevance: 'CATEGORY', stage: 'RESULT', id: '12-2026' },
    ]);
    expect(await reader.search(scope)).toEqual(notices);
    expect(calls).toBe(1);
  });

  it('PNCP 重试暂时不可用的查询，从项目明细区分电力绝缘子与配件、通信产品', async () => {
    let searches = 0;
    const reader = createPublicProcurement(
      async (input) => {
        const url = new URL(String(input));
        expect(url.hostname).toBe('pncp.gov.br');
        if (url.pathname === '/api/search/') {
          searches += 1;
          expect(url.searchParams.get('q')).toBe(searches === 1 ? '"isolador polimérico"' : 'isolador polimérico');
          if (searches === 1) return new Response(null, { status: 503 });
          return Response.json({
            items: [
              {
                item_url: '/compras/11111111000111/2026/12',
                numero_controle_pncp: 'fixture-1',
                orgao_cnpj: '11111111000111',
                orgao_nome: 'Comprador de teste',
                title: 'Edital n.º 12',
                description: 'Aquisição de materiais elétricos',
                data_publicacao_pncp: '2026-11-12T15:45:00',
              },
              {
                item_url: '/compras/22222222000122/2026/77',
                numero_controle_pncp: 'fixture-2',
                orgao_cnpj: '22222222000122',
                orgao_nome: 'Outro órgão',
                description: 'Material de escritório',
                data_publicacao_pncp: '2026-11-12',
              },
              {
                item_url: '/compras/33333333000133/2026/31',
                numero_controle_pncp: 'fixture-3',
                orgao_cnpj: '33333333000133',
                orgao_nome: 'Outro comprador',
                title: 'Acessórios',
                description: 'Acessórios',
                data_publicacao_pncp: '2026-11-12',
              },
              {
                item_url: '/compras/44444444000144/2026/9',
                numero_controle_pncp: 'fixture-4',
                orgao_cnpj: '44444444000144',
                orgao_nome: 'Comprador de telecom',
                title: 'Edital de telecom',
                description: 'Rede aérea',
                data_publicacao_pncp: '2026-11-12',
              },
            ],
          });
        }
        if (url.pathname.endsWith('/12/itens'))
          return Response.json([{ descricao: 'Fornecimento de isolador polimérico para rede elétrica' }]);
        if (url.pathname.endsWith('/31/itens'))
          return Response.json([{ descricao: 'Pino curto, aplicação: isolador polimérico de 15 kV' }]);
        if (url.pathname.endsWith('/9/itens'))
          return Response.json([{ descricao: 'Isolador polimérico de ancoragem para cabos ópticos de telecomunicações' }]);
        return Response.json([{ descricao: 'Canetas' }]);
      },
      () => at,
    );
    const notices = await reader.search({ countryCode: 'BR', product: '复合绝缘子' });
    expect(notices).toEqual([
      expect.objectContaining({
        buyerRegistration: '11111111000111',
        relevance: 'PRODUCT',
        sourceUrl: 'https://pncp.gov.br/app/editais/11111111000111/2026/12',
        sourceExcerpt: 'Fornecimento de isolador polimérico para rede elétrica',
      }),
      expect.objectContaining({ id: 'fixture-3', relevance: 'CATEGORY' }),
      expect.objectContaining({ id: 'fixture-4', relevance: 'CATEGORY' }),
    ]);
    expect(searches).toBe(2);
  });

  it('15 kV 资料仍保留，但 35 kV 查询只标同类并显示截止日期', async () => {
    const reader = createPublicProcurement(
      async (input) => {
        const url = new URL(String(input));
        if (url.pathname === '/api/search/')
          return Response.json({
            items: [
              {
                item_url: '/compras/11111111000111/2026/12',
                numero_controle_pncp: 'fixture-spec',
                orgao_cnpj: '11111111000111',
                orgao_nome: 'Comprador de teste',
                title: 'Material elétrico',
                description: 'Equipamentos',
                data_publicacao_pncp: '2026-11-01',
                data_encerramento_proposta: '2026-11-25',
              },
            ],
          });
        return Response.json([{ descricao: 'Isolador polimérico para rede de 15 kV' }]);
      },
      () => at,
    );
    const scope = { countryCode: 'BR', product: '35kV复合绝缘子' };
    const result = await reader.inspect(scope);
    expect(result).toMatchObject({
      status: 'FOUND',
      notices: [{ relevance: 'CATEGORY', stage: 'CLOSED', submissionDeadline: '2026-11-25' }],
    });
    expect(await reader.inspect({ ...scope, product: '15 kV 复合绝缘子' })).toMatchObject({
      status: 'FOUND',
      notices: [{ relevance: 'PRODUCT', stage: 'CLOSED' }],
    });
  });

  it('区分接口未覆盖、待当地词、未取得公告和来源失败', async () => {
    const reader = createPublicProcurement(
      async () => Response.json({ notices: [] }),
      () => at,
    );
    expect(await reader.inspect({ countryCode: 'MY', product: '绝缘子' })).toMatchObject({ status: 'UNSUPPORTED_COUNTRY' });
    expect(await reader.inspect({ countryCode: 'ES', product: '离心泵' })).toMatchObject({ status: 'KEYWORD_REQUIRED' });
    expect(await reader.inspect({ countryCode: 'ES', product: '离心泵', procurementKeyword: 'bomba centrífuga' })).toMatchObject({
      status: 'EMPTY',
    });
    const offline = createPublicProcurement(
      async () => new Response(null, { status: 503 }),
      () => at,
    );
    expect(await offline.inspect({ countryCode: 'BR', product: '复合绝缘子' })).toMatchObject({ status: 'UNAVAILABLE' });
  });

  it('PNCP 搜索断连再遇响应截断，恢复后读取玻璃绝缘子公告、截止日及明示的采购部门邮箱', async () => {
    const queries: Array<string | null> = [];
    const reader = createPublicProcurement(
      async (input) => {
        const url = new URL(String(input));
        if (url.pathname === '/api/search/') {
          queries.push(url.searchParams.get('q'));
          if (queries.length === 1) throw new TypeError('fetch failed');
          if (queries.length === 2) return new Response('{"items":[');
          return Response.json({
            items: [
              {
                item_url: '/compras/11111111000111/2026/12',
                numero_controle_pncp: 'fixture-12',
                orgao_cnpj: '11111111000111',
                orgao_nome: 'Comprador de teste',
                description: 'Aquisição de materiais elétricos',
                data_publicacao_pncp: '2026-11-01',
              },
            ],
          });
        }
        if (url.pathname.endsWith('/itens'))
          return Response.json([{ descricao: 'Isolador de vidro temperado para distribuição elétrica' }]);
        return Response.json({
          dataEncerramentoProposta: '2026-12-01',
          informacaoComplementar: 'Atenção\nSetor de Compras: compras@buyer.example',
        });
      },
      () => at,
    );
    const result = await reader.inspect({ countryCode: 'BR', product: '钢化玻璃绝缘子' });
    expect(queries).toEqual(['"isolador de vidro"', 'isolador de vidro', '"isolador de vidro"']);
    expect(result).toMatchObject({
      status: 'FOUND',
      notices: [
        {
          stage: 'CLOSED',
          relevance: 'PRODUCT',
          submissionDeadline: '2026-12-01',
          contact: { role: 'Setor de Compras', email: 'compras@buyer.example', excerpt: 'Setor de Compras: compras@buyer.example' },
        },
      ],
    });
    expect(result.notices[0]?.contact).not.toHaveProperty('name');
  });

  it('PNCP 保留已取得的公告，详情失败不推断截止时间，错误响应不会冒充空结果或缓存', async () => {
    let searches = 0;
    const reader = createPublicProcurement(
      async (input) => {
        if (new URL(String(input)).pathname !== '/api/search/') return new Response(null, { status: 404 });
        if (++searches === 1) return Response.json({ error: 'Portal temporarily offline' });
        if (searches === 2)
          return Response.json({
            items: [
              {
                item_url: '/compras/11111111000111/2026/12',
                numero_controle_pncp: 'fixture-12',
                orgao_cnpj: '11111111000111',
                orgao_nome: 'Comprador de teste',
                description: 'Serviços de tradução. Suporte: suporte@portal.example',
                data_publicacao_pncp: '2026-11-01',
              },
            ],
          });
        return Response.json({ items: [] });
      },
      () => at,
    );
    const scope = { countryCode: 'BR', product: '翻译服务', procurementKeyword: 'serviços de tradução' };
    expect(await reader.inspect(scope)).toMatchObject({ status: 'UNAVAILABLE', issue: 'FORMAT' });
    const partial = await reader.inspect(scope);
    expect(partial).toMatchObject({ status: 'PARTIAL', issue: 'HTTP', notices: [{ id: 'fixture-12' }] });
    expect(partial.notices[0]).not.toHaveProperty('submissionDeadline');
    expect(partial.notices[0]).not.toHaveProperty('contact');
    expect(await reader.inspect(scope)).toMatchObject({ status: 'EMPTY' });
  });

  it('TED 采购邮箱要求公告只列一个主体和一个明确岗位地址', async () => {
    const notice = (id: number, details: string, names = ['Buyer']) => ({
      'publication-number': id + '-2026',
      'publication-date': '2026-11-01',
      'buyer-country': ['DEU'],
      'notice-title': { deu: 'Übersetzungsdienst' },
      'buyer-name': { deu: names },
      'description-proc': { deu: details },
    });
    const role = 'Vergabestelle: vergabe@buyer.example';
    const reader = createPublicProcurement(
      async () =>
        Response.json({
          notices: [
            notice(1, role),
            notice(2, role, ['A', 'B']),
            notice(3, 'Supplier procurement team: vendor@example.org'),
            notice(4, role + '; Procurement office: team@other.example'),
            notice(5, 'office@buyer.example'),
          ],
        }),
      () => at,
    );
    const notices = await reader.search({ countryCode: 'DE', product: 'Übersetzungsdienst' });
    expect(notices.map((n) => n.contact?.email)).toEqual(['vergabe@buyer.example', undefined, undefined, undefined, undefined]);
  });
});

it('TED 分类下钻保留细分产品，分包、附属品类、续约和平台限制分别提示，同分类换词重新查询', async () => {
  const row = {
    'publication-date': '2026-12-10',
    'classification-cpv': ['48210000'],
    'form-type': 'competition',
    'notice-title': { deu: 'Software' },
    'buyer-country': ['DEU'],
    'buyer-name': { deu: ['Example GmbH'] },
    'buyer-email': ['einkauf@buyer.test'],
    'buyer-internet-address': ['https://www.buyer.de/'],
    'deadline-receipt-tender-date-lot': ['2027-01-12'],
  };
  const variants = [
    {},
    { 'buyer-internet-address': ['https://a.de/', 'https://b.de/'], 'main-classification-proc': ['45100000'] },
    { 'description-proc': { deu: 'Verlängerung der Software' } },
    { 'description-proc': { deu: 'Bieterfragen sind ausschließlich über das Vergabeportal zu senden.' } },
    { 'main-classification-lot': ['48210000', '48210000'] },
  ];
  const reader = createPublicProcurement(
    async () => Response.json({ notices: variants.map((v, i) => ({ ...row, ...v, 'publication-number': i + 1 + '-2026' })) }),
    () => at,
    async () => {},
  );
  const scope = { product: 'software', procurementKeyword: 'software', cpvCode: '48000000', countryCode: 'DE' };
  const results = await reader.search(scope);
  expect(results).toHaveLength(5);
  expect(results[0]?.buyerWebsite).toBe('https://www.buyer.de/');
  expect(results[1]?.buyerWebsite).toBeUndefined();
  expect(results[1]?.reviewReasons?.join()).toContain('附属');
  expect(results[2]?.reviewReasons?.join()).toContain('续约');
  expect(results[3]?.projectContacts).toBeUndefined();
  expect(results[4]?.reviewReasons?.join()).toContain('标段');
  expect((await reader.search({ ...scope, procurementKeyword: 'inverters' }))[0]?.relevance).toBe('CATEGORY');
});
