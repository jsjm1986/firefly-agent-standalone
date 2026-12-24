import { App, Modal } from 'antd';
import { CUSTOMER_STAGES } from '@firefly/shared';
import { useState } from 'react';
import { apiRequest } from '../api/client';
import { describeImportError } from './import-error';
import { useBench } from './state';

const fields: Record<string, string[]> = {
  legalName: ['企业名称', '公司名称', '客户名称', '客户企业', 'company', 'company name'],
  countryCode: ['国家', '国家代码', '国家/地区', 'country', 'country code'],
  contact: ['联系人', '姓名', 'contact name'],
  email: ['邮箱', '电子邮件', 'email address', 'e-mail'],
  domain: ['域名', '官网', '网站', 'website'],
  role: ['职位', '职务', 'title'],
  buyerType: ['客户类型', '买方类型'],
  source: ['来源'],
  note: ['备注', '跟进备注', 'notes'],
};
type Row = Record<string, string>;
type Review = {
  legalName: string;
  action: 'CREATE' | 'EXISTING' | 'ADD_CONTACT';
  row: number;
  evidence?: string;
  stage: string;
  stop: boolean;
};
export function normalizeRows(table: unknown[][]) {
  const [head, ...values] = table;
  const keys = (head ?? []).map((h) =>
    Object.keys(fields).find((k) => [k.toLowerCase(), ...fields[k]!].includes(String(h).trim().toLowerCase())),
  );
  if (!keys.includes('legalName') || !keys.includes('countryCode')) throw new Error('首行请包含企业名称、国家两列。');
  const rows = values
    .filter((row) => row.some((v) => String(v ?? '').trim()))
    .map((row) => Object.fromEntries(keys.flatMap((key, i) => (key && String(row[i] ?? '').trim() ? [[key, String(row[i]).trim()]] : []))));
  if (!rows.length || rows.length > 500) throw new Error('每次可预览 1 至 500 家企业。');
  return rows;
}
export function CustomerImport({ close }: { close: () => void }) {
  const { id, refresh } = useBench();
  const { message } = App.useApp();
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState('企业名称,国家,联系人,邮箱,备注\n');
  const [rows, setRows] = useState<Row[]>([]);
  const [preview, setPreview] = useState<Review[]>([]);
  const [error, setError] = useState('');
  const [checked, setChecked] = useState<number[]>([]);
  const pending = preview
    .filter((v) => v.action === 'CREATE' && !v.stop && !checked.includes(v.row) && rows[v.row - 1]?.note && !rows[v.row - 1]?.stage)
    .slice(0, 25);
  async function suggest() {
    if (busy || !pending.length) return;
    setBusy(true);
    setError('');
    try {
      const result = await apiRequest<{ items: { row: number; stage: string; evidence: string }[] }>(
        '/companies/' + id + '/customers/import-suggestions',
        { method: 'POST', body: pending.map((v) => ({ row: v.row, note: rows[v.row - 1]!.note })) },
      );
      setChecked([...checked, ...pending.map((v) => v.row)]);
      setPreview(preview.map((v) => ({ ...v, ...result.items.find((it) => it.row === v.row) })));
      if (!result.items.length) message.info('本批备注没有足够依据，请核对原有阶段。');
    } catch (e) {
      setError(describeImportError(e));
    } finally {
      setBusy(false);
    }
  }
  async function run(confirm: boolean, file?: File) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      let input = rows;
      if (!confirm) {
        if (file && file.size > 5 * 1024 * 1024) throw new Error('请将表格拆分为 5 MB 以内的小文件。');
        if (file && /\.xlsx$/i.test(file.name)) input = normalizeRows(await (await import('read-excel-file')).default(file));
        else {
          const parsed = (await import('papaparse')).default.parse<string[]>(file ? await file.text() : text, { skipEmptyLines: 'greedy' });
          if (parsed.errors.length) throw new Error('表格格式异常，请核对分隔符和引号。');
          input = normalizeRows(parsed.data);
        }
      }
      const res = await apiRequest<{ items: Review[] }>('/companies/' + id + '/customers/import', {
        method: 'POST',
        body: { rows: confirm ? input.map((v, i) => ({ ...v, stage: v.stage || preview[i]?.stage })) : input, preview: !confirm },
      });
      if (confirm) {
        message.success(
          '处理 ' + res.items.length + ' 行，新建 ' + res.items.filter((i) => i.action === 'CREATE').length + ' 家，联系方式需另行核验。',
        );
        refresh();
        close();
      } else {
        setChecked([]);
        setRows(input);
        setPreview(res.items);
      }
    } catch (e) {
      setError(describeImportError(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      open
      title="外部老客户批量导入"
      onCancel={close}
      confirmLoading={busy}
      okButtonProps={{ disabled: busy }}
      okText={preview.length ? '确认导入' : '预览与去重'}
      onOk={() => run(!!preview.length)}
      cancelText="取消"
    >
      <p>支持 Excel (.xlsx) 与 CSV。企业名称、国家必填，国家可填中文名、英文名或两位代码。导入后不会自动发送邮件。</p>
      {preview.length ? (
        <>
          <button className="rg-btn" disabled={busy} onClick={() => setPreview([])}>
            返回修改
          </button>
          <p>请核对新客户的历史阶段。系统根据备注建议，可手动修改。不会新增订单或放开触达权限。标记停联的客户将停止所有渠道联系。</p>
          {pending.length > 0 && (
            <button className="rg-btn" disabled={busy} onClick={suggest}>
              用 AI 复核 {pending.length} 条跟进备注
            </button>
          )}
          <div style={{ maxHeight: 340, overflow: 'auto' }}>
            {preview.map((v) => (
              <p key={v.row}>
                {v.row}. {v.legalName} · {rows[v.row - 1]?.countryCode} · {rows[v.row - 1]?.email} ·{' '}
                {{ CREATE: '新建', ADD_CONTACT: '补充联系人', EXISTING: '已有客户' }[v.action]}
                <br />
                {rows[v.row - 1]?.note}
                {v.evidence && (
                  <span style={{ display: 'block', color: 'var(--accent)' }}>
                    AI 建议 {v.stage} · 依据「{v.evidence}」
                  </span>
                )}
                {v.stop && <strong style={{ color: '#b42318' }}> · 停止联系</strong>}
                {v.action === 'CREATE' && (
                  <select
                    aria-label={'历史阶段 ' + v.legalName}
                    disabled={busy}
                    value={rows[v.row - 1]?.stage || v.stage}
                    onChange={(e) => setRows(rows.map((r, i) => (i === v.row - 1 ? { ...r, stage: e.target.value } : r)))}
                  >
                    {CUSTOMER_STAGES.map((s) => (
                      <option key={s}>{s}</option>
                    ))}
                  </select>
                )}
              </p>
            ))}
          </div>
        </>
      ) : (
        <>
          <input
            type="file"
            aria-label="客户表格"
            disabled={busy}
            accept=".xlsx,.csv"
            onChange={(e) => {
              const file = e.currentTarget.files?.[0];
              e.target.value = '';
              if (file) void run(false, file);
            }}
          />
          <p>也可以粘贴带表头的表格</p>
          <textarea aria-label="客户资料" style={{ width: '100%' }} rows={6} value={text} onChange={(e) => setText(e.target.value)} />
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </Modal>
  );
}
