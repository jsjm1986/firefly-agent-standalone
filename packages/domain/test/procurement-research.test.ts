import { describe, expect, it, vi } from 'vitest';
import {
  checkMailDomains,
  externalContact,
  linkedContactFindings,
  personEmailMatches,
  procurementFindings,
  quotedEmails,
} from '../src/research/procurement-research.js';
import { followProcurementPages, reviewPublicPages, uniqueFindings } from '../src/research/source-check.js';
import { describeProcurement } from '@firefly/shared';

const origin = 'https://tender.operator.com.br/project';
const quote = 'Extrato do Edital: equipamento de laboratório';
const main = {
  sourceUrl: origin,
  sourceExcerpt: quote,
  sourceTitle: 'Project',
  countryCode: 'BR',
  evidenceType: 'PURCHASE_SIGNAL',
  sourceTier: 'PRIMARY' as const,
  publishedAt: null,
  confidence: 0.9,
  claim: '设备采购',
  verifiedAt: '2025-01-01T00:00:00Z',
};
const makePage = (canonicalUrl: string, text: string) => ({ text, canonicalUrl, title: 'Company', warnings: [] });

describe('独立采购原文复查', () => {
  it('官网明确列出的公共邮件地址只保留待查原文，排除多地址、其他主体和投诉渠道', () => {
    const url = 'https://example.com/lien-he';
    const excerpt = 'CÔNG TY EXAMPLE Địa chỉ: Hà Nội Email: example2009@gmail.com';
    const find = (text: string, source = url) => externalContact(makePage(source, text), url, 'VN', 'CÔNG TY EXAMPLE');
    const row = find(excerpt)[0]!;
    expect(row).toMatchObject({ kind: 'EXTERNAL_EMAIL', sourceExcerpt: excerpt });
    expect(describeProcurement({ ...row, mx: 'FOUND' })).toContain('暂不触达');
    expect(find(excerpt.replace('EXAMPLE', 'OTHER'))).toEqual([]);
    expect(find(excerpt + ' norbert@other.com')).toEqual([]);
    expect(find(excerpt.replace('Địa chỉ', 'Khiếu nại'))).toEqual([]);
    expect(find(excerpt, 'https://other.com/contact')).toEqual([]);
    expect(find(excerpt, 'https://example.com/articles')).toEqual([]);
  });
  it('组织职责目录把具名负责人邮箱与共用采购邮箱分开，排除不明确的分组', () => {
    const url = 'https://company.example/so-do-trach-nhiem/';
    const text =
      'Trưởng phòng\nMua hàng\n-\nNguyễn Hữu Minh\n×\nTrách nhiệm chính : Vật tư\nEmail liên hệ : minhnh@company.example purchase@company.example';
    const check = (value: string, source = url) => linkedContactFindings(makePage(source, value), source, 'VN', true);
    expect(check(text)).toMatchObject([
      { kind: 'PERSON', name: 'Nguyễn Hữu Minh', tenure: 'CURRENT_DIRECTORY', authority: 'PURCHASING_HEAD' },
      { kind: 'PERSON_EMAIL', email: 'minhnh@company.example', authority: 'PURCHASING_HEAD' },
      { kind: 'ROLE_EMAIL', email: 'purchase@company.example' },
    ]);
    expect(check(text).at(-1)?.name).toBeUndefined();
    for (const value of [
      text.replace('purchase@', 'another@'),
      text.replace('minhnh@', 'john@'),
      text.replace('minhnh@company', 'minhnh@other'),
      text.replace('×', 'Some Other Name'),
      'Former staff\n' + text,
    ])
      expect(check(value).some((f) => f.kind === 'PERSON_EMAIL')).toBe(false);
    expect(check(text, 'https://company.example/news/2024/so-do-trach-nhiem/').some((f) => f.tenure === 'CURRENT_DIRECTORY')).toBe(false);
  });
  it('从同一采购记录提取截止日与经办人，排除支付平台联系人和跨域资料', async () => {
    const page = makePage(
      origin,
      'Finance: pay@platform.com.br Fim Envio Propostas / Início Disputa: 11/03/2026 09:30 Pregoeiro(a): Maria de Souza ' + quote,
    );
    const { findings } = await reviewPublicPages({ fetch: async () => page }, [main]);
    expect(findings.map((f) => f.kind)).toEqual(['NOTICE', 'PERSON']);
    expect(findings[1]).toMatchObject({
      name: 'Maria de Souza',
      role: 'Pregoeiro(a)',
      authority: 'PROJECT_CONTACT',
      purpose: 'PROJECT_ONLY',
    });
    expect(describeProcurement(findings[0]!, '2026-03-12')).toContain('已截止');
    expect(describeProcurement(findings[0]!, '2026-03-11')).toContain('核对当地时间');
    expect(findings[1]!.checkedAt).not.toBe(main.verifiedAt);
    expect(procurementFindings([main], () => ({ ...page, canonicalUrl: 'https://ads.com.br/public' }))).toEqual([]);
  });
  it('不继承上次状态，不把发布日期、异国同站入口、未署名的职位当作当前采购负责人', async () => {
    const fetch = vi.fn(async (url: string) => makePage(url, 'Data da Publicação: 10/10/2026 ' + quote));
    const result = await reviewPublicPages({ fetch }, [
      { ...main, sourceExcerpt: 'changed page with obsolete quote' },
      { ...main, sourceUrl: origin + '?token=abc' },
      { ...main, sourceUrl: 'https://name:password@invalid.example' },
    ]);
    expect(result.evidence).toHaveLength(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    const role = {
      ...main,
      evidenceType: 'PROCUREMENT_ROLE',
      sourceRole: 'Head of Procurement',
      sourceName: 'Pat Brown',
      sourceUrl: 'https://operator.com.br/info',
      sourceExcerpt: 'Pat Brown, Director. John Smith, Head of Procurement',
    };
    const portal = {
      ...main,
      countryCode: 'US',
      evidenceType: 'SUPPLIER_PORTAL',
      sourceUrl: 'https://operator.com.br/us',
      sourceExcerpt: 'Supplier portal registration',
    };
    const pages = [main, role, portal];
    expect(
      procurementFindings(pages, (url) =>
        makePage(url, 'Data da Publicação: 10/10/2026 ' + pages.find((p) => p.sourceUrl === url)!.sourceExcerpt),
      ),
    ).toEqual([]);
  });
  it('从采购方同站供应商页面提取部门邮箱。排除媒体、个人与外站地址，MX 只核对域名一次', async () => {
    const sourceUrl = 'https://www.operator.com.br/suppliers';
    const contact = {
      ...main,
      evidenceType: 'SUPPLIER_PORTAL',
      sourceUrl,
      sourceExcerpt: 'Supplier registration: cadastro@operator.com.br or compras@operator.com.br.',
    };
    const findings = procurementFindings([main, contact], (url) =>
      makePage(
        url,
        url === origin ? quote : contact.sourceExcerpt + ' procurement@another.com.br press@operator.com.br maria@operator.com.br',
      ),
    );
    const lookup = vi.fn(async () => [{ exchange: 'mx.operator.com.br' }]);
    await checkMailDomains(findings, lookup);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(findings.map((f) => f.kind)).toEqual(['PORTAL', 'ROLE_EMAIL', 'ROLE_EMAIL']);
    expect(findings[1]).toMatchObject({ email: 'cadastro@operator.com.br', mx: 'FOUND', anchorUrl: origin });
    await checkMailDomains(findings, async () => [{ exchange: '.' }]);
    expect(findings[1]!.mx).toBe('NONE');
    await checkMailDomains(findings, async () => {
      throw new Error('timeout');
    });
    expect(findings[1]!.mx).toBe('UNAVAILABLE');
    expect(quotedEmails('no-reply@company.fr press@company.fr hello@company.fr')).toEqual(['hello@company.fr']);
  });
  it('官网正文有法定全称时重新截取并收窄旧结论，不给同集团另一法人套用出处', async () => {
    const fetch = async (url: string) => makePage(url, 'Impressum der Muster GmbH & Co. KG. Adresse und allgemeine Informationen');
    const row = { ...main, sourceUrl: 'https://www.muster.de/impressum', evidenceType: 'ENTITY_IDENTITY', sourceExcerpt: null };
    const buyer = { domain: 'muster.de', countryCode: 'DE', roles: [], legalName: 'Muster GmbH & Co. KG' };
    const result = await reviewPublicPages({ fetch }, [row], buyer);
    expect(result.evidence[0]?.sourceExcerpt).toContain(buyer.legalName);
    expect(result.evidence[0]?.claim).not.toBe(main.claim);
    expect((await reviewPublicPages({ fetch }, [row], { ...buyer, legalName: 'Muster Engineering GmbH' })).evidence).toEqual([]);
  });
  it('复查已确认主体会沿官网入口补查一层，原文标出岗位，个别页面失败不丢已有证据', async () => {
    const sourceUrl = 'https://www.muster.de/impressum';
    const row = { ...main, sourceUrl, evidenceType: 'ENTITY_IDENTITY', sourceExcerpt: null };
    const buyer = { domain: 'muster.de', countryCode: 'DE', roles: [], legalName: 'Muster GmbH & Co. KG' };
    const urls = [
      '/erp-system/dokumentenmanagement',
      '/team',
      '/suppliers',
      '/contact',
      '/team?signature=x',
      'https://ads.example/team',
      '/supplier-payment',
    ];
    const fetch = vi.fn(async (url: string) => {
      if (url === sourceUrl)
        return {
          ...makePage(sourceUrl, 'Impressum der Muster GmbH & Co. KG\nVertretungsberechtigter Geschäftsführer:\nAlex Smith'),
          links: urls.map((url) => ({ url, label: '' })),
        };
      if (url.endsWith('/contact')) throw new Error('unavailable');
      return {
        ...makePage(url, url.endsWith('/team') ? 'Emma Doe, Head of Procurement' : 'Supplier registration portal'),
        links: [{ url: '/more-team', label: 'Management' }],
      };
    });
    const result = await reviewPublicPages({ fetch }, [row], buyer);
    expect(result).toMatchObject({ requested: 4, fetched: 3 });
    expect(fetch.mock.calls.map((c) => c[0])).toEqual([
      sourceUrl,
      'https://www.muster.de/suppliers',
      'https://www.muster.de/contact',
      'https://www.muster.de/team',
    ]);
    expect(result.findings).toMatchObject([
      { kind: 'PERSON', name: 'Alex Smith', role: 'Vertretungsberechtigter Geschäftsführer' },
      { kind: 'PORTAL', anchorUrl: sourceUrl },
      { kind: 'PERSON', name: 'Emma Doe', role: 'Head of Procurement', anchorUrl: sourceUrl },
    ]);
    expect(result.evidence.map((e) => e.evidenceType)).toEqual(['ENTITY_IDENTITY', 'SUPPLIER_PORTAL', 'PROCUREMENT_ROLE']);
    expect(result.evidence[2]?.sourceExcerpt).toBe('Emma Doe, Head of Procurement');
    fetch.mockClear();
    const unavailable = await reviewPublicPages({ fetch }, [row], { ...buyer, legalName: 'Other GmbH' });
    expect(unavailable).toMatchObject({ requested: 1, findings: [], evidence: [] });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('公告站点不自动关联平台、付款凭证和第三方域名，采购联系人只取对应条目', async () => {
    const root = {
      ...makePage(origin, quote),
      links: [
        { url: '/suppliers', label: 'Procurement' },
        { url: '/payments', label: 'Supplier Portal' },
        { url: 'https://sister.operator.com.br/team', label: 'Purchasing' },
        { url: '/help', label: 'Customer support' },
      ],
    };
    const pages = new Map([[origin, root]]);
    const fetch = vi.fn(async (url: string) =>
      makePage(
        url,
        [
          'Supplier registration: compras@operator.com.br',
          'Pregoeiro: João Silva, joao@tender.operator.com.br',
          'Comprovante de pagamento: compras@tender.operator.com.br',
          'Procurement office: procurement@platform.org',
          'Pregoeiro: Bob Mayer, Alice Kim, alice@tender.operator.com.br',
        ].join('\n'),
      ),
    );
    const result = await followProcurementPages({ fetch }, pages, [main]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.findings).toMatchObject([
      { kind: 'PORTAL' },
      { kind: 'PERSON', name: 'João Silva' },
      { kind: 'PERSON_EMAIL', name: 'João Silva', email: 'joao@tender.operator.com.br' },
    ]);
    expect(result.evidence).toHaveLength(2);
    const platform = 'https://pncp.gov.br/app/editais';
    const unrelated = await followProcurementPages({ fetch }, new Map([[platform, { ...root, canonicalUrl: platform }]]), [
      { ...main, sourceUrl: platform },
    ]);
    expect(unrelated).toMatchObject({ requested: 0, findings: [], evidence: [] });
  });
  it('只有同一联系人条目中逐字出现的个人地址才能和姓名关联', () => {
    const supported = (quote: string, address = 'alex@muster.de') => personEmailMatches(quote, 'Alex Buyer', 'Buyer', address);
    expect(supported('Alex Buyer, Buyer, alex@muster.de')).toBe(true);
    expect(supported('Alex Buyer, Buyer, Jane Smith, alex@muster.de')).toBe(false);
    expect(supported('Alex Buyer, Buyer, procurement@muster.de', 'procurement@muster.de')).toBe(false);
    expect(supported('Alex Buyer, Buyer, sales@muster.de', 'sales@muster.de')).toBe(false);
    expect(supported('Alex Buyer, Buyer, alex@muster.de and sales@muster.de')).toBe(false);
    expect(supported('Alex Buyer, Buyer, alex@muster.de', 'lex@muster.de')).toBe(false);
    expect(supported('Alex Buyer, Engineer, alex@muster.de')).toBe(false);
  });
  it('集团共用官网明确标出另一法人或列出多人时，联系人不能串到当前企业', async () => {
    const sourceUrl = 'https://www.muster.de/impressum';
    const buyer = { domain: 'muster.de', countryCode: 'DE', roles: [], legalName: 'Muster GmbH & Co. KG' };
    const row = { ...main, sourceUrl, evidenceType: 'ENTITY_IDENTITY', sourceExcerpt: buyer.legalName };
    const fetch = async (url: string) =>
      url === sourceUrl
        ? {
            ...makePage(url, buyer.legalName),
            links: [
              { url: '/team', label: 'Team' },
              { url: '/kontakt', label: 'Kontakt' },
            ],
          }
        : url.endsWith('/team')
          ? makePage(url, 'Muster Services GmbH\nAlice Smith, Buyer, alice@muster.de')
          : makePage(url, 'Alex Buyer, Maria Smith, maria@muster.de');
    const result = await reviewPublicPages({ fetch }, [row], buyer);
    expect(result).toMatchObject({ requested: 3, fetched: 3, findings: [] });
    expect(result.evidence).toHaveLength(1);
  });
});

describe('官网岗位和现任证据分级', () => {
  const root = 'https://procurement.muster.de';
  const directory = root + '/contact/meet-team';
  const read = (text: string, url = directory, buyer = true) => linkedContactFindings(makePage(url, text), root, 'DE', buyer);
  it('仅从核实官网目录内的连续条目读取姓名、职位和可归属邮箱，过滤导航和其他人地址', () => {
    const findings = read(
      [
        'Contracts Job Aid',
        'Procurement Services Guidelines',
        'Frequently Asked Questions: Procurement Services',
        'Eva Mayer',
        'Chief Procurement Officer',
        'emayer@muster.de',
        'Alex Braun',
        'Procurement Contract Specialist III',
        'another@muster.de',
        'Jane Klein',
        'Director of Procurement & Sourcing',
        'purchasing@muster.de',
        'Anna Klein',
        'Head of Procurement',
        'anna@other.muster.de',
      ].join('\n'),
    );
    expect(findings.filter((f) => f.kind === 'PERSON').map((f) => f.name)).toEqual(['Eva Mayer', 'Alex Braun', 'Jane Klein', 'Anna Klein']);
    expect(findings.filter((f) => f.kind === 'PERSON_EMAIL')).toMatchObject([
      {
        name: 'Eva Mayer',
        authority: 'PURCHASING_HEAD',
        tenure: 'CURRENT_DIRECTORY',
        sourceExcerpt: 'Eva Mayer Chief Procurement Officer emayer@muster.de',
      },
    ]);
    expect(findings.find((f) => f.name === 'Alex Braun')?.authority).toBe('PROCUREMENT_ROLE');
    expect(findings.find((f) => f.name === 'Jane Klein')?.authority).toBe('PURCHASING_HEAD');
  });
  it.each([
    ['Lena Braun, Leiterin Einkauf', 'PURCHASING_HEAD', 'CURRENT_DIRECTORY'],
    ['Ana Silva, Diretora de Compras', 'PURCHASING_HEAD', 'CURRENT_DIRECTORY'],
    ['Luc Martin, Directeur des achats', 'PURCHASING_HEAD', 'CURRENT_DIRECTORY'],
    ['丁明\n采购总监', 'PURCHASING_HEAD', 'CURRENT_DIRECTORY'],
    ['Lena Braun, Senior Buyer', 'PROCUREMENT_ROLE', 'CURRENT_DIRECTORY'],
    ['Lena Braun, Deputy Chief Procurement Officer', 'PROCUREMENT_ROLE', 'CURRENT_DIRECTORY'],
    ['Lena Braun, Assistant to Head of Procurement', 'OTHER', 'UNKNOWN'],
    ['Lena Braun, Head of Procurement\nNot authorized to purchase', 'OTHER', 'UNKNOWN'],
    ['Lena Braun, Managing Director', 'OTHER', 'UNKNOWN'],
    ['Lena Braun, Former Head of Procurement', 'PROCUREMENT_ROLE', 'HISTORICAL'],
    ['Lena Braun, Head of Procurement\nRetired', 'PURCHASING_HEAD', 'HISTORICAL'],
  ])('%s', (value, authority, tenure) => {
    expect(read(value)[0]).toMatchObject({ authority, tenure });
  });
  it('旧目录、新闻和市场侧未经主体核实的同名栏目均不提升现任身份', () => {
    const value = 'Lena Braun, Head of Procurement';
    expect(read(value, root + '/archive/2019/meet-team')[0]?.tenure).toBe('HISTORICAL');
    expect(read(value, root + '/news/procurement-team')[0]?.tenure).toBe('UNKNOWN');
    expect(read(value, directory, false)[0]?.tenure).toBe('UNKNOWN');
    const line = read(value + ', lena@procurement.muster.de').find((f) => f.email)!;
    expect(uniqueFindings([{ ...line, tenure: undefined }, line])[0]?.tenure).toBe('CURRENT_DIRECTORY');
    expect(uniqueFindings([line, { ...line, name: 'Lora Braun' }, line])).toEqual([]);
  });
  it('当前目录中的历任人员分组、已过任期也须逐项排除', () => {
    const findings = read(
      'Lena Klein, Head of Procurement\nFormer Staff\nTom Brown, Procurement Director\nEva Mayer, Head of Purchasing\nCurrent Staff\nRose Brown, Chief Procurement Officer',
    );
    expect(findings.map((f) => f.tenure)).toEqual(['CURRENT_DIRECTORY', 'HISTORICAL', 'HISTORICAL', 'CURRENT_DIRECTORY']);
    expect(read('Lena Klein, Head of Procurement\n2018–2021')[0]?.tenure).toBe('HISTORICAL');
    expect(read('Lena Klein, Head of Procurement', directory + '?year=2019')[0]?.tenure).toBe('HISTORICAL');
  });
  it('优先读取同站采购人员目录，已读子页复用原文并衔接证据', async () => {
    const buyer = { domain: 'procurement.muster.de', countryCode: 'DE', legalName: 'Muster Industrial GmbH' };
    const identity = { ...main, sourceUrl: root, sourceExcerpt: buyer.legalName, evidenceType: 'ENTITY_IDENTITY' };
    const page = {
      ...makePage(root, buyer.legalName),
      links: ['/suppliers', '/purchasing', '/vendors', directory].map((url) => ({ url, label: '' })),
    };
    const pages = new Map([
      [root, page],
      [directory, { ...makePage(directory, 'Eva Mayer, Einkaufsleiterin'), links: [] }],
    ]);
    const fetch = vi.fn(async (url: string) => makePage(url, ''));
    const result = await followProcurementPages({ fetch }, pages, [identity], buyer);
    expect(result).toMatchObject({
      requested: 2,
      fetched: 2,
      findings: [{ name: 'Eva Mayer', authority: 'PURCHASING_HEAD', tenure: 'CURRENT_DIRECTORY' }],
    });
    expect(result.evidence[0]?.sourceExcerpt).toBe('Eva Mayer, Einkaufsleiterin');
  });
});
