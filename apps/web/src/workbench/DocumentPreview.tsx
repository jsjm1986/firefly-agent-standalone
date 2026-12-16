import { tradeAmountInWords } from '@firefly/shared';
import { useState } from 'react';
import { DOC_TYPE_EN, DOC_TYPE_ZH, type QuoteEvaluation, type QuoteInput, type TradeDocumentType } from '../quotation/types';

const types: TradeDocumentType[] = ['QUOTATION', 'PI', 'INVOICE', 'PACKING', 'CONTRACT'];
export function DocumentPreview({
  input: q,
  result,
  seller,
  buyer,
}: {
  input: QuoteInput;
  result: QuoteEvaluation | null;
  seller: string;
  buyer: string;
}) {
  const [selection, choose] = useState<TradeDocumentType>('QUOTATION');
  const type = q.term === 'SERVICE' && selection === 'PACKING' ? 'QUOTATION' : selection;
  const words = tradeAmountInWords(q.currency, result?.computedTotal);
  const packing = type === 'PACKING';
  const route = [q.route.loadingPort, q.route.destinationPort].filter(Boolean).join(' → ');
  return (
    <section className="wb-ui panel p-5 space-y-4 min-w-0" aria-label="单证草稿预览">
      <div className="flex overflow-x-auto">
        {types
          .filter((t) => q.term !== 'SERVICE' || t !== 'PACKING')
          .map((t) => (
            <button key={t} className={'sub-tab ' + (t === type ? 'active' : '')} onClick={() => choose(t)}>
              {DOC_TYPE_ZH[t]}
            </button>
          ))}
      </div>
      <div className="flex justify-between gap-3 border-b-2 border-slate-900 pb-3.5 flex-wrap">
        <div>
          <div className="text-[11px] text-slate-600 font-bold tracking-wide">{seller}</div>
          <h2 className="text-[20px] font-bold mt-1.5">
            {DOC_TYPE_EN[type]} <span className="text-[13px] font-normal text-slate-500">/ {DOC_TYPE_ZH[type]}</span>
          </h2>
        </div>
        <div className="text-right text-[11.5px] num">
          <b>草稿预览 · DRAFT</b>
          <div>DATE: {q.date || '—'}</div>
        </div>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-[11.5px] bg-slate-50/70 p-3 rounded border border-slate-200">
        <div>
          <span className="text-slate-400 font-semibold block">TO / CONSIGNEE</span>
          <strong>{buyer || '请选择买方客户'}</strong>
        </div>
        <div>
          <span className="text-slate-400 font-semibold block">DELIVERY & ROUTING</span>
          <strong>{result?.tradeLabel || q.term}</strong>
          <p>{q.term === 'EXW' || q.term === 'SERVICE' ? q.route.origin : route || q.route.destinationPlace}</p>
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="ent-table">
          <thead>
            <tr>
              <th>#</th>
              <th>Description</th>
              <th>Qty</th>
              {!packing && (
                <>
                  <th>Unit Price</th>
                  <th>Amount ({q.currency})</th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {q.goods.map((g, i) => {
              const line = result?.items?.find((row) => row.id === g.id);
              return (
                <tr key={g.id || i}>
                  <td>{i + 1}</td>
                  <td>{g.description || '—'}</td>
                  <td>
                    {g.quantity} {g.unit}
                  </td>
                  {!packing && (
                    <>
                      <td>{line?.unitPrice ?? '—'}</td>
                      <td>{line?.amount ?? '—'}</td>
                    </>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {packing ? (
        <div>
          包装件数 {q.cargo.packages || '—'} · 毛重 {q.cargo.grossKg || '—'} kg · 体积 {q.cargo.cbm || '—'} m³
        </div>
      ) : (
        <div className="text-right font-bold border-t py-3">
          TOTAL {q.term} ({q.currency})　{result?.computedTotal ?? '待核算'}
          {words && <p className="text-[11px] mt-2">SAY TOTAL: {words}</p>}
        </div>
      )}
      <div className="space-y-2 text-[12px] text-slate-600">
        {!packing && <p>Payment Terms　{q.conditions.payment || '—'}</p>}
        <p>Lead Time　{q.conditions.leadTime || '—'}</p>
        {type === 'QUOTATION' && <p>Valid Until　{q.validUntil || '—'}</p>}
        {type === 'CONTRACT' && (
          <div className="grid grid-cols-2 gap-5 py-5">
            <div className="border-t pt-2">Seller · {seller}</div>
            <div className="border-t pt-2">Buyer · {buyer}</div>
          </div>
        )}
      </div>
      <p className="wb-muted">预览仅使用当前表单及服务端核算结果。保存报价版本后，在版本详情核对单证字段并导出正式 PDF。</p>
    </section>
  );
}
