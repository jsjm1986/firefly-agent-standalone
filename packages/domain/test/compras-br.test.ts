import { expect, it } from 'vitest';
import { createPublicProcurement } from '../src/intelligence/public-procurement.js';
const now = () => Date.parse('2026-12-12T12:00:00Z');
const item = (objetoCompra: string) => ({
  numeroControlePNCP: '12345678000100-1-000123/2026',
  orgaoEntidadeCnpj: '12345678000100',
  orgaoEntidadeRazaoSocial: 'Empresa de Energia',
  anoCompraPncp: 2026,
  sequencialCompraPncp: 123,
  dataPublicacaoPncp: '2026-12-04',
  dataEncerramentoPropostaPncp: '2026-12-22',
  situacaoCompraIdPncp: 1,
  situacaoCompraNomePncp: 'Divulgada no PNCP',
  objetoCompra,
});
it('联邦平台同一采购跨渠道去重，排除医疗用品、错误主体，局部超时保留明确采购', async () => {
  const reader = createPublicProcurement(async (url) => {
    if (String(url).includes('codigoModalidade=6')) throw new Error('timeout');
    return Response.json({
      resultado: [
        item('Aquisição de isoladores de vidro temperado'),
        { ...item('Isolador de vidro temperado'), orgaoEntidadeCnpj: 'wrong' },
        item('Isolador de pressão arterial'),
      ],
    });
  }, now);
  const result = await reader.inspectCompras({ countryCode: 'BR', product: '钢化玻璃绝缘子' });
  expect(result.status).toBe('PARTIAL');
  expect(result.notices).toMatchObject([
    { provider: 'COMPRAS_BR', stage: 'NOTICE', relevance: 'PRODUCT', sourceUrl: 'https://pncp.gov.br/app/editais/12345678000100/2026/123' },
  ]);
});
it('循环水泵排除医用、燃油和泵房土建，保留同类物料', async () => {
  const reader = createPublicProcurement(
    async () =>
      Response.json({
        resultado: [
          item('Compra de bombas de água'),
          item('Bomba injetora de contraste'),
          item('Casa de bombas de água'),
          item('bomba de gasolina'),
        ],
      }),
    now,
  );
  expect((await reader.inspectCompras({ countryCode: 'BR', product: '工业循环水泵' })).notices).toMatchObject([
    { title: 'Compra de bombas de água', relevance: 'CATEGORY' },
  ]);
});
