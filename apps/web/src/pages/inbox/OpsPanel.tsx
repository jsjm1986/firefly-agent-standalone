import { useWorkspace } from '../../WorkspaceScope';
/**
 * 客户操作面板（右栏）：客户信息摘要（状态/负责人/下一步）+ 操作入口。
 * 三个确定性弹窗：
 * - 登记已确认渠道（register-channel，confirmOwnership 合规勾选，文案对齐旧系统）；
 * - 记一条客户记忆（memory-add：七类中文类别，可关联来源消息）；
 * - 客户状态/下一步编辑（update-customer；READY_FOR_OUTREACH 门槛错误中文原样展示）。
 */
import { Alert, Button, Checkbox, Input, Modal, Select, Tag } from 'antd';
import { useEffect, useMemo, useState } from 'react';
import { addMemory, registerChannel, updateCustomer, type InboxCustomer, type InboxMember, type InboxMessage } from '../../api/inbox';
import { CustomerVerification } from './CustomerVerification';
import { BuyerAiBriefPanel } from '../../components/BuyerAiBriefPanel';
import { formatFullTime } from '../../utils/time';
import {
  CHANNEL_TYPE_ZH,
  CHANNEL_TYPES,
  CUSTOMER_STATUS_ZH,
  MEMORY_KINDS,
  customerDisplayName,
  directionZh,
  localDateTimeInputValue,
} from './inbox-common';

/* ---------- 登记已确认渠道 ---------- */

export function ChannelDialog({
  open,
  customer,
  onClose,
  onSaved,
}: {
  open: boolean;
  customer: InboxCustomer;
  onClose: () => void;
  onSaved: (response: unknown) => void;
}) {
  const [type, setType] = useState<string>('EMAIL');
  const [value, setValue] = useState('');
  const [contactId, setContactId] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setType('EMAIL');
    setValue('');
    setContactId('');
    setConfirmed(false);
    setError('');
    setBusy(false);
  }, [open]);

  const placeholder: Record<string, string> = {
    EMAIL: 'name@example.com',
    WHATSAPP: '带国家码的号码，例如 +5511999999999',
    LINKEDIN: 'https://www.linkedin.com/in/…',
    FACEBOOK: 'https://www.facebook.com/…',
    WEBSITE: 'https://…',
  };

  // 前端预校验与服务端 register-channel zod 规则一致，错误文案中文。
  function validate(): string {
    const trimmed = value.trim();
    if (!trimmed) return '请填写渠道地址或号码';
    if (trimmed.length < 3) return '渠道地址至少 3 个字符';
    if (type === 'EMAIL' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return '邮箱格式不正确，请检查后重试';
    if ((type === 'LINKEDIN' || type === 'FACEBOOK' || type === 'WEBSITE') && !/^https?:\/\/.+/i.test(trimmed))
      return '该渠道必须填写完整网址';
    if (type === 'WHATSAPP' && !/^\+[1-9]\d{6,14}$/.test(trimmed.replace(/[\s()-]/g, '')))
      return 'WhatsApp 请使用带国家码的号码，例如 +5511999999999';
    if (!confirmed) return '请先确认此渠道归属于当前客户';
    return '';
  }

  async function submit() {
    const problem = validate();
    if (problem) {
      setError(problem);
      return;
    }
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const response = await registerChannel({ customerId: customer.id, type, value: value.trim(), ...(contactId ? { contactId } : {}) });
      onSaved(response);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={`登记已确认渠道 · ${customerDisplayName(customer)}`}
      open={open}
      onCancel={() => (busy ? undefined : onClose())}
      footer={null}
      width={520}
      destroyOnHidden
    >
      <div className="inbox-form">
        <p className="inbox-dialog-note">核验不代表客户已有采购意向，也不代表我方产品已经通过技术准入。</p>
        {error ? <Alert type="error" showIcon title={error} /> : null}
        <label>
          <span>渠道类型</span>
          <Select
            value={type}
            disabled={busy}
            onChange={setType}
            options={CHANNEL_TYPES.map((item) => ({ value: item, label: CHANNEL_TYPE_ZH[item] ?? item }))}
          />
        </label>
        <label>
          <span>邮箱、完整主页网址或带国家码的号码</span>
          <Input value={value} disabled={busy} placeholder={placeholder[type] ?? ''} onChange={(event) => setValue(event.target.value)} />
        </label>
        {customer.contacts.length && type !== 'WEBSITE' ? (
          <label>
            <span>关联联系人（选填）</span>
            <Select
              allowClear
              value={contactId || undefined}
              disabled={busy}
              placeholder="不关联到具体联系人"
              onChange={(next) => setContactId(next ?? '')}
              options={customer.contacts.map((contact) => ({
                value: contact.id,
                label: [contact.fullName, contact.jobTitle].filter(Boolean).join(' · '),
              }))}
            />
          </label>
        ) : null}
        <Checkbox checked={confirmed} disabled={busy} onChange={(event) => setConfirmed(event.target.checked)}>
          我已核对此渠道归属于当前客户
        </Checkbox>
        <div className="inbox-form-actions">
          <Button disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button type="primary" loading={busy} onClick={() => void submit()}>
            保存联系渠道
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/* ---------- 记一条客户记忆 ---------- */

export function MemoryDialog({
  open,
  customer,
  messages,
  onClose,
  onSaved,
}: {
  open: boolean;
  customer: InboxCustomer;
  messages: InboxMessage[];
  onClose: () => void;
  onSaved: (response: unknown) => void;
}) {
  const [kind, setKind] = useState<string>('需求');
  const [content, setContent] = useState('');
  const [sourceMessageId, setSourceMessageId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setKind('需求');
    setContent('');
    setSourceMessageId('');
    setError('');
    setBusy(false);
  }, [open]);

  async function submit() {
    if (!content.trim()) {
      setError('请填写确认过的记忆内容');
      return;
    }
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const response = await addMemory({
        customerId: customer.id,
        kind,
        content: content.trim(),
        ...(sourceMessageId ? { sourceMessageId } : {}),
      });
      onSaved(response);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  const messageOptions = useMemo(
    () =>
      [...messages]
        .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))
        .slice(0, 30)
        .map((message) => ({
          value: message.id,
          label: `${directionZh(message.direction)} · ${(message.chineseText || message.originalText).slice(0, 60)}`,
        })),
    [messages],
  );

  return (
    <Modal
      title={`记一条客户记忆 · ${customerDisplayName(customer)}`}
      open={open}
      onCancel={() => (busy ? undefined : onClose())}
      footer={null}
      width={520}
      destroyOnHidden
    >
      <div className="inbox-form">
        <p className="inbox-dialog-note">确认过的需求、承诺与待办会保存在客户记忆里，供后续回复与跟进引用。</p>
        {error ? <Alert type="error" showIcon title={error} /> : null}
        <label>
          <span>记忆类别</span>
          <Select value={kind} disabled={busy} onChange={setKind} options={MEMORY_KINDS.map((item) => ({ value: item, label: item }))} />
        </label>
        <label>
          <span>确认内容</span>
          <Input.TextArea
            rows={3}
            value={content}
            disabled={busy}
            placeholder="例如：客户确认 2026 年 Q2 有绝缘子采购计划"
            onChange={(event) => setContent(event.target.value)}
          />
        </label>
        {messageOptions.length ? (
          <label>
            <span>关联来源消息（选填）</span>
            <Select
              allowClear
              showSearch
              optionFilterProp="label"
              value={sourceMessageId || undefined}
              disabled={busy}
              placeholder="选择这条记忆依据的往来消息"
              onChange={(next) => setSourceMessageId(next ?? '')}
              options={messageOptions}
            />
          </label>
        ) : null}
        <div className="inbox-form-actions">
          <Button disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button type="primary" loading={busy} disabled={!content.trim()} onClick={() => void submit()}>
            确认保存记忆
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/* ---------- 客户状态 / 下一步编辑 ---------- */

export function CustomerEditDialog({
  open,
  customer,
  members,
  onClose,
  onSaved,
}: {
  open: boolean;
  customer: InboxCustomer;
  members: InboxMember[];
  onClose: () => void;
  onSaved: (response: unknown) => void;
}) {
  const [status, setStatus] = useState(customer.status);
  const [ownerUserId, setOwnerUserId] = useState(customer.ownerUserId);
  const [nextAction, setNextAction] = useState(customer.nextAction);
  const [nextActionAt, setNextActionAt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setStatus(customer.status);
    setOwnerUserId(customer.ownerUserId);
    setNextAction(customer.nextAction);
    setNextActionAt(customer.nextActionAt ? localDateTimeInputValue(new Date(customer.nextActionAt)) : '');
    setError('');
    setBusy(false);
  }, [open, customer]);

  async function submit() {
    if (busy) return;
    setBusy(true);
    setError('');
    // 服务端契约（deterministic-ui-actions.ts）：patch.status / ownerUserId / nextAction / plannedAt（ISO 或 null）/ tags。
    // nextAction 若提供必须非空，清空文本时不纳入 patch；plannedAt=null 表示清除计划时间。
    const patch: Record<string, unknown> = {};
    if (status !== customer.status) patch.status = status;
    if (ownerUserId !== customer.ownerUserId) patch.ownerUserId = ownerUserId;
    if (nextAction.trim() !== customer.nextAction && nextAction.trim()) patch.nextAction = nextAction.trim();
    const iso = nextActionAt ? new Date(nextActionAt).toISOString() : null;
    const before = customer.nextActionAt || null;
    if (iso !== before) patch.plannedAt = iso;
    if (!Object.keys(patch).length) {
      setError('内容没有变化，无需保存');
      setBusy(false);
      return;
    }
    try {
      const response = await updateCustomer(customer.id, patch);
      onSaved(response);
      onClose();
    } catch (cause) {
      // READY_FOR_OUTREACH 门槛（未完成任务/缺已确认渠道）等错误为中文信封，原样展示。
      setError(cause instanceof Error ? cause.message : '保存失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  const activeMembers = members.filter((member) => member.status === 'ACTIVE');

  return (
    <Modal
      title={`客户状态与下一步 · ${customerDisplayName(customer)}`}
      open={open}
      onCancel={() => (busy ? undefined : onClose())}
      footer={null}
      width={520}
      destroyOnHidden
    >
      <div className="inbox-form">
        {error ? <Alert type="error" showIcon title={error} /> : null}
        <label>
          <span>客户状态</span>
          <Select
            value={status}
            disabled={busy}
            onChange={setStatus}
            options={Object.entries(CUSTOMER_STATUS_ZH).map(([value, label]) => ({ value, label }))}
          />
        </label>
        {status === 'READY_FOR_OUTREACH' && customer.status !== 'READY_FOR_OUTREACH' ? (
          <p className="inbox-dialog-note">
            进入「可以触达」需要完成全部核验任务，且至少有一个经运营确认的邮箱、LinkedIn、Facebook 或 WhatsApp 渠道。
          </p>
        ) : null}
        <label>
          <span>负责人</span>
          <Select
            value={ownerUserId || undefined}
            disabled={busy || !activeMembers.length}
            placeholder="选择负责人"
            onChange={setOwnerUserId}
            options={activeMembers.map((member) => ({ value: member.id, label: member.displayName || member.email }))}
          />
        </label>
        <label>
          <span>下一步行动</span>
          <Input.TextArea
            rows={2}
            value={nextAction}
            disabled={busy}
            placeholder="例如：发送供应商注册资料索引并确认技术评审负责人"
            onChange={(event) => setNextAction(event.target.value)}
          />
        </label>
        <label>
          <span>计划时间（选填）</span>
          <Input type="datetime-local" value={nextActionAt} disabled={busy} onChange={(event) => setNextActionAt(event.target.value)} />
        </label>
        <div className="inbox-form-actions">
          <Button disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button type="primary" loading={busy} onClick={() => void submit()}>
            保存客户状态
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/* ---------- 右栏操作面板 ---------- */

export function OpsPanel({
  companyId,
  customer,
  members,
  ownerName,
  onImport,
  onScreenshot,
  onRegisterChannel,
  onAddMemory,
  onEditCustomer,
  verificationRevision,
  onVerificationReady,
}: {
  companyId?: string;
  customer: InboxCustomer;
  members: InboxMember[];
  ownerName: string;
  onImport: () => void;
  onScreenshot: () => void;
  onRegisterChannel: () => void;
  onAddMemory: () => void;
  onEditCustomer: () => void;
  verificationRevision: number;
  onVerificationReady: () => void;
}) {
  const { role } = useWorkspace();
  const memoryCount = customer.memory.filter((entry) => !customer.memory.some((other) => other.replaces === entry.id)).length;
  return (
    <aside className="inbox-ops">
      {customer.status === 'VERIFYING' ? (
        <CustomerVerification
          key={customer.id}
          customerId={customer.id}
          revision={verificationRevision}
          onRegisterChannel={onRegisterChannel}
          onReady={onVerificationReady}
        />
      ) : null}
      <section className="inbox-ops-card">
        <h3>客户信息</h3>
        <dl className="inbox-ops-meta">
          <div>
            <dt>状态</dt>
            <dd>
              <Tag color={customer.status === 'READY_FOR_OUTREACH' ? 'green' : customer.status === 'DISQUALIFIED' ? 'default' : 'blue'}>
                {CUSTOMER_STATUS_ZH[customer.status] ?? customer.status ?? '未知'}
              </Tag>
            </dd>
          </div>
          <div>
            <dt>负责人</dt>
            <dd>{ownerName || '未分配'}</dd>
          </div>
          <div>
            <dt>地区 / 类型</dt>
            <dd>{[customer.countryCode, customer.buyerType].filter(Boolean).join(' · ') || '—'}</dd>
          </div>
          <div>
            <dt>下一步</dt>
            <dd>{customer.nextAction || '尚未安排'}</dd>
          </div>
          {customer.nextActionAt ? (
            <div>
              <dt>计划时间</dt>
              <dd>{formatFullTime(customer.nextActionAt)}</dd>
            </div>
          ) : null}
          <div>
            <dt>客户记忆</dt>
            <dd>{memoryCount ? `${memoryCount} 条` : '暂无'}</dd>
          </div>
          <div>
            <dt>联系人</dt>
            <dd>{customer.contacts.length ? `${customer.contacts.length} 位` : '暂无'}</dd>
          </div>
        </dl>
        {customer.tags.length ? (
          <div className="inbox-ops-tags">
            {customer.tags.slice(0, 6).map((tag) => (
              <span key={tag}>{tag}</span>
            ))}
          </div>
        ) : null}
      </section>
      <section className="inbox-ops-card">
        <h3>操作</h3>
        {['VIEWER', 'REVIEWER'].includes(role) ? (
          <p>请交给运营或管理员录入往来和维护客户信息。</p>
        ) : (
          <>
            <div className="inbox-ops-actions">
              <button type="button" className="rg-btn rg-btn-primary" onClick={onRegisterChannel}>
                登记已确认渠道
              </button>
              <button type="button" className="rg-btn" onClick={onEditCustomer}>
                编辑状态与下一步
              </button>
            </div>
            <details className="hs-details">
              <summary>线下补录与辅助工具</summary>
              <div className="inbox-ops-actions inbox-ops-actions-extra">
                <button type="button" className="rg-btn" onClick={onImport}>
                  手工录入往来
                </button>
                <button type="button" className="rg-btn" onClick={onScreenshot}>
                  截图导入
                </button>
                <button type="button" className="rg-btn" onClick={onAddMemory}>
                  记一条客户记忆
                </button>
              </div>
            </details>
          </>
        )}
      </section>
      {companyId ? (
        <BuyerAiBriefPanel companyId={companyId} customerId={customer.id} canWrite={!['VIEWER', 'REVIEWER'].includes(role)} compact />
      ) : null}
    </aside>
  );
}

/** 成员 id → 展示名（未找到返回空串）。 */
export function memberNameOf(members: InboxMember[], userId: string): string {
  const member = members.find((item) => item.id === userId);
  return member ? member.displayName || member.email : '';
}
