import { useState } from 'react';
import { Modal } from 'antd';
import { apiRequest } from '../../api/client';
import type { InboxCustomer } from '../../api/inbox';

type Preview = { args: Record<string, unknown>; userSummary: string };

export function ContactPreference({ companyId, customer, onChange }: { companyId: string; customer: InboxCustomer; onChange: () => void }) {
  const [open, setOpen] = useState(false);
  const [action, setAction] = useState(customer.restriction ? 'resume' : 'pause');
  const [until, setUntil] = useState('');
  const [reason, setReason] = useState('');
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const locked = customer.restriction && !customer.restriction.until;
  const close = () => {
    setOpen(false);
    setPreview(undefined);
    setReason('');
    setUntil('');
    setError('');
  };
  async function apply() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const args = preview?.args ?? {
        action,
        reason: reason.trim(),
        customerId: customer.id,
        ...(action === 'pause' ? { until: new Date(until).toISOString() } : {}),
      };
      const result = await apiRequest<Preview>('/workspace/contact-preference', {
        method: 'POST',
        body: { companyId, confirm: !!preview, ...args },
      });
      if (!preview) setPreview(result);
      else {
        close();
        onChange();
      }
    } catch (e) {
      setPreview(undefined);
      setError(e instanceof Error ? e.message : '请刷新客户后再试');
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <button
        className="rg-btn rg-btn-sm"
        onClick={() => {
          setAction(customer.restriction ? 'resume' : 'pause');
          setOpen(true);
        }}
      >
        联系安排
      </button>
      <Modal
        title={'联系安排 · ' + customer.legalName}
        open={open}
        onCancel={() => {
          if (!busy) close();
        }}
        okText={preview ? '确认修改' : '核对安排'}
        cancelText="取消"
        confirmLoading={busy}
        okButtonProps={{ disabled: !preview && (reason.trim().length < 2 || (action === 'pause' && !(Date.parse(until) > Date.now()))) }}
        onOk={() => void apply()}
      >
        {preview ? (
          <p>{preview.userSummary}</p>
        ) : (
          <div className="contact-settings">
            <label>
              后续安排
              <select value={action} onChange={(e) => setAction(e.target.value)}>
                {!locked && <option value="pause">暂时不联系，到期再复查</option>}
                {!locked && <option value="stop">客户拒绝或退订，停止联系</option>}
                {customer.restriction && <option value="resume">客户已同意，恢复联系</option>}
              </select>
            </label>
            {action === 'pause' && (
              <label>
                下次复查时间（本地时间）
                <input type="datetime-local" value={until} onChange={(e) => setUntil(e.target.value)} />
              </label>
            )}
            <label>
              {action === 'resume' ? '请写明客户何时、通过什么方式重新同意联系' : '客户要求或调整原因'}
              <textarea rows={3} maxLength={400} value={reason} onChange={(e) => setReason(e.target.value)} />
            </label>
            <small>适用于这家客户的所有渠道，仍可接收来信。到期不会自动发送邮件。</small>
          </div>
        )}
        {error && <p role="alert">{error}</p>}
      </Modal>
    </>
  );
}
