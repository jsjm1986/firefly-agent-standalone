import { it, expect } from 'vitest';
import { reverseSec } from '../src/intelligence/reverse-sec.js';
const year = new Date().getUTCFullYear() - 1;
const adsh = '0001234567-25-000023';
const query = { country: 'US', product: 'equipment', keyword: 'precision pumps', signal: AbortSignal.timeout(30000) };
const hit = {
  _id: adsh + ':ex10.htm',
  _source: { form: '8-K', file_type: 'EX-10.1', ciks: ['0000123456'], adsh, file_date: year + '-03-02' },
};
const sample =
  'Supply Agreement dated as of March 1, ' +
  year +
  ' by and between Atlas Inc., a Nevada corporation (“Buyer”), and Delta LLC, a Delaware limited liability company (“Seller”). WHEREAS Buyer shall purchase from Seller, all of the Items (defined below) required here. Seller shall purchase from Buyer the Product. “Items” means precision pumps and filters. “Product” means consulting services. Atlas Inc. By: /s/ Jane Doe Delta LLC By: /s/ John Doe';
async function collect(text: string, keyword = query.keyword) {
  const urls: string[] = [];
  const result = await reverseSec({ ...query, keyword }, async (url) => {
    urls.push(String(url));
    if (urls.length === 1) return Response.json({ hits: { hits: [{ ...hit, _id: adsh + ':../fake.htm' }, hit, hit] } });
    return new Response(text);
  });
  expect(urls).toHaveLength(2);
  expect(urls[1]).toBe('https://www.sec.gov/Archives/edgar/data/123456/000123456725000023/ex10.htm');
  return result.rows;
}
it('核实双方签署、定义条款及双向采购关系，按产品决定采购主体', async () => {
  expect(await collect(sample)).toMatchObject([
    { buyer: 'Atlas Inc.', supplier: 'Delta LLC', date: year + '-03-01', contractBasis: 'AGREEMENT' },
  ]);
  expect(await collect(sample, 'consulting services')).toMatchObject([{ buyer: 'Delta LLC', supplier: 'Atlas Inc.' }]);
});
it('无签章、非约束、产品无关、买方非美国的合同均不入库', async () => {
  for (const text of [
    sample.replace('/s/', ''),
    'Non-binding ' + sample,
    sample.replace('Nevada', 'Canadian'),
    sample.replace('precision pumps', 'training') + ' Unrelated: precision pumps',
  ])
    expect(await collect(text)).toEqual([]);
});

it('后续修订可先于原件返回，只关联同一申报主体与合同双方，不计第二笔签约', async () => {
  const change = {
    _id: adsh + ':revision.htm',
    _source: {
      ...hit._source,
      file_date: year + '-05-02',
      file_description: 'AMENDED AND RESTATED SUPPLY AGREEMENT BETWEEN ATLAS INC. AND DELTA LLC',
    },
  };
  const { rows } = await reverseSec(query, async (url) =>
    String(url).includes('search-index') ? Response.json({ hits: { hits: [change, hit] } }) : new Response(sample),
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]?.laterDisclosure?.url).toContain('/revision.htm');
});
