import { useWorkspace } from '../../WorkspaceScope';
import { useBench } from '../../workbench/state';
/**
 * 客户操作面板（右栏）：客户信息摘要（状态/负责人/下一步）+ 操作入口。
 * 三个确定性弹窗：
 * - 登记已确认渠道（register-channel，confirmOwnership 合规勾选，文案对齐旧系统）；
 * - 记一条客户记忆（memory-add：七类中文类别，可关联来源消息）；
 * - 客户状态/下一步编辑（update-customer；READY_FOR_OUTREACH 门槛错误中文原样展示）。
 */
import { FileTextOutlined, MailOutlined, PauseCircleOutlined, PlayCircleOutlined } from '@ant-design/icons';
import { Alert, App, Button, Checkbox, Input, Modal, Select } from 'antd';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { OutreachSequenceRecord } from '@firefly/shared';
import { apiRequest } from '../../api/client';
import { addMemory, registerChannel, updateCustomer, type InboxCustomer, type InboxMember, type InboxMessage } from '../../api/inbox';
import { toggleCustomerSequence, type MailCenterEmailChannel } from '../../api/mail-center';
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

/** 画像速览卡：右栏第一层直接呈现切入角度与采购钩子（原型核心痛点语义）。
 *  数据源自 AI 作业档案真实投影——无档案时整体隐藏，不做空态填充。 */
function PersonaQuickCard({ companyId, customerId, onOpenAiTab }: { companyId: string; customerId: string; onOpenAiTab: () => void }) {
  const [brief, setBrief] = useState<{ outreachAngle?: string; hookPoints?: string[] | string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setBrief(null);
    apiRequest<{ brief: { outreachAngle?: string; hookPoints?: string[] | string } }>(
      `/companies/${encodeURIComponent(companyId)}/customers/${encodeURIComponent(customerId)}/ai-brief`,
    )
      .then((res) => {
        if (!cancelled) setBrief(res.brief ?? null);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [companyId, customerId]);

  const hooks = useMemo(() => {
    const raw = brief?.hookPoints;
    if (Array.isArray(raw)) return raw.filter(Boolean).slice(0, 2);
    if (typeof raw === 'string' && raw.trim())
      return raw
        .split(/[,，、\n]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 2);
    return [];
  }, [brief]);

  if (!brief?.outreachAngle && !hooks.length) return null;

  return (
    <section className="mc-rail-block mc-persona-quick">
      <div className="mc-rail-block-head">
        <h3>切入角度与采购钩子</h3>
        <button type="button" className="inbox-text-action" onClick={onOpenAiTab}>
          完整档案
        </button>
      </div>
      {brief?.outreachAngle ? <p className="mc-persona-angle">{brief.outreachAngle}</p> : null}
      {hooks.length ? (
        <ul className="mc-persona-hooks">
          {hooks.map((hook, i) => (
            <li key={i}>{hook}</li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

export function OpsPanel({
  companyId,
  customer,
  members,
  ownerName,
  emailChannels = [],
  sequence,
  sequences,
  quotationUrl,
  onImport,
  onScreenshot,
  onRegisterChannel,
  onAddMemory,
  onEditCustomer,
  onSequenceChanged,
  verificationRevision,
  verificationFocusNonce = 0,
  onVerificationReady,
  onChannelsChanged,
  onVerificationStateChange,
}: {
  companyId?: string;
  customer: InboxCustomer;
  members: InboxMember[];
  ownerName: string;
  emailChannels?: MailCenterEmailChannel[];
  sequence?: OutreachSequenceRecord;
  sequences?: OutreachSequenceRecord[];
  quotationUrl?: string;
  onImport: () => void;
  onScreenshot: () => void;
  onRegisterChannel: () => void;
  onAddMemory: () => void;
  onEditCustomer: () => void;
  onSequenceChanged?: () => void;
  verificationRevision: number;
  verificationFocusNonce?: number;
  onVerificationReady: () => void;
  onChannelsChanged?: () => void;
  onVerificationStateChange?: (summary: { pendingTasks: number; pendingTitles: string[]; hasConfirmedChannel: boolean }) => void;
}) {
  const { message } = App.useApp();
  const { role } = useWorkspace();
  const bench = useBench();
  const canWrite = !['VIEWER', 'REVIEWER'].includes(role);
  const [togglingSeq, setTogglingSeq] = useState(false);
  const [railTab, setRailTab] = useState<'overview' | 'ai'>('overview');
  const memoryCount = customer.memory.filter((entry) => !customer.memory.some((other) => other.replaces === entry.id)).length;

  useEffect(() => {
    setRailTab('overview');
  }, [customer.id]);

  // 「查看核验」眼球引导：核验卡多半本就在屏（桌面右栏常开），无可见反馈即死按钮（12-24 用户实证）。
  // nonce 递增即：切回速览页签 → 滚动到位 → 闪烁高亮。挂载时不触发（ref 初值同步），只响应点击。
  const lastVerifyFocusNonce = useRef(verificationFocusNonce);
  useEffect(() => {
    if (verificationFocusNonce === lastVerifyFocusNonce.current) return;
    lastVerifyFocusNonce.current = verificationFocusNonce;
    setRailTab('overview');
    const timer = window.setTimeout(() => {
      const el = document.querySelector<HTMLElement>('.inbox-verification');
      if (!el) return;
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.remove('is-focus-flash');
      void el.offsetWidth; // 重置动画——连击也能重播闪烁
      el.classList.add('is-focus-flash');
    }, 80);
    return () => window.clearTimeout(timer);
  }, [verificationFocusNonce]);

  const handleToggleSequence = async (sequence: OutreachSequenceRecord) => {
    if (!companyId || !sequence || togglingSeq) return;
    const action = sequence.status === 'ACTIVE' ? 'PAUSE' : 'RESUME';
    setTogglingSeq(true);
    try {
      await toggleCustomerSequence(companyId, customer.id, action, sequence.sequenceKey);
      message.success(action === 'PAUSE' ? '已暂停该客户的托管发信序列' : '已恢复该客户的托管发信序列');
      onSequenceChanged?.();
    } catch (error) {
      message.error(error instanceof Error ? error.message : '操作托管序列失败');
    } finally {
      setTogglingSeq(false);
    }
  };

  const seqStatusLabel: Record<string, string> = {
    ACTIVE: '自动推进中',
    PAUSED: '已暂停',
    COMPLETED: '已完成',
    STOPPED_REPLY: '客户已回复',
    STOPPED_OPTOUT: '客户退订',
    STOPPED_BOUNCE: '硬退信停止',
  };

  return (
    <aside className="inbox-ops mc-rail">
      {companyId ? (
        <div className="mc-rail-tabs" role="tablist" aria-label="客户信息分区">
          <button
            type="button"
            role="tab"
            aria-selected={railTab === 'overview'}
            className={railTab === 'overview' ? 'is-active' : ''}
            onClick={() => setRailTab('overview')}
          >
            客户速览
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={railTab === 'ai'}
            className={railTab === 'ai' ? 'is-active' : ''}
            onClick={() => setRailTab('ai')}
          >
            AI 档案与情报
          </button>
        </div>
      ) : null}

      {railTab === 'overview' ? (
        <div className="mc-rail-sheet">
          {customer.status === 'VERIFYING' ? (
            <CustomerVerification
              key={customer.id}
              customerId={customer.id}
              revision={verificationRevision}
              onRegisterChannel={onRegisterChannel}
              onReady={onVerificationReady}
              onChannelsChanged={onChannelsChanged}
              onStateChange={onVerificationStateChange}
            />
          ) : null}

          <section className="mc-rail-block mc-touchblock">
            <div className="mc-rail-block-head">
              <h3>全渠道触达台</h3>
            </div>
            <div className="mc-touchpills" role="group" aria-label="选择触达渠道打开触达台">
              {(
                [
                  ['邮件', '邮件'],
                  ['WhatsApp', 'WhatsApp'],
                  ['LinkedIn', 'LinkedIn'],
                  ['Facebook', 'Facebook'],
                ] as const
              ).map(([label, studioTab]) => (
                <button
                  key={studioTab}
                  type="button"
                  className={`mc-touchpill is-${studioTab.toLowerCase()}`}
                  onClick={() => {
                    const target = bench.data?.customers.find((c) => c.id === customer.id);
                    if (target) bench.open(target, studioTab);
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
            <p className="mc-touch-hint">选一个渠道给这家客户写信——可从不同切入角度拟稿，AI 拟稿后由您复核再发出。</p>
          </section>

          {companyId ? <PersonaQuickCard companyId={companyId} customerId={customer.id} onOpenAiTab={() => setRailTab('ai')} /> : null}

          <section className="mc-rail-block">
            <div className="mc-rail-block-head">
              <h3>联系邮箱</h3>
              {canWrite ? (
                <button type="button" className="inbox-text-action" onClick={onRegisterChannel}>
                  添加
                </button>
              ) : null}
            </div>
            {emailChannels.length > 0 ? (
              <ul className="mc-ops-email-list">
                {emailChannels.map((ch) => {
                  // 不变量：RFC2606 保留域（.invalid/.example/.test）是占位地址，不可能存在核验证据，
                  // 即便数据层误标 VERIFIED 也绝不可呈报「已核验」——核验语义的真实性高于数据状态。
                  const reservedTld = /\.(invalid|example|test|localhost)$/i.test(ch.address);
                  const ok = !reservedTld && ['VERIFIED', 'OPERATOR_CONFIRMED'].includes(ch.verificationStatus);
                  return (
                    <li key={ch.id}>
                      <span className="mc-ops-email-addr" title={ch.address}>
                        <MailOutlined />
                        <span>{ch.address}</span>
                      </span>
                      <span className={`mc-verify-label ${ok ? 'is-ok' : ''}`}>{ok ? '已核验' : '待核验'}</span>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="mc-ops-empty-note">尚未登记邮箱，添加后即可直接收发。</p>
            )}
          </section>

          {(sequences?.length ? sequences : sequence ? [sequence] : []).map((sequence) => (
            <section key={sequence.sequenceKey ?? sequence.customerId} className="mc-rail-block">
              <div className="mc-rail-block-head">
                <h3>
                  {sequence.stage === 'POST_QUOTE' ? '报价跟进序列' : '托管开发序列'}
                  {sequence.projectLabel ? ' · ' + sequence.projectLabel : ''}
                </h3>
                <span className="mc-rail-pill">{seqStatusLabel[sequence.status] ?? sequence.status}</span>
              </div>
              <dl className="inbox-ops-meta">
                <div>
                  <dt>进度</dt>
                  <dd className="mc-tabular">
                    第 {sequence.currentStep} / {sequence.maxSteps} 步
                  </dd>
                </div>
                {sequence.nextStepAt && sequence.status === 'ACTIVE' ? (
                  <div>
                    <dt>下次触达</dt>
                    <dd className="mc-tabular">{formatFullTime(sequence.nextStepAt)}</dd>
                  </div>
                ) : null}
                {sequence.pausedReason ? (
                  <div>
                    <dt>说明</dt>
                    <dd>{sequence.pausedReason}</dd>
                  </div>
                ) : null}
              </dl>
              {canWrite && (sequence.status === 'ACTIVE' || sequence.status === 'PAUSED') ? (
                <div className="mc-seq-action">
                  <Button
                    size="small"
                    block
                    loading={togglingSeq}
                    icon={sequence.status === 'ACTIVE' ? <PauseCircleOutlined /> : <PlayCircleOutlined />}
                    onClick={() => void handleToggleSequence(sequence)}
                  >
                    {sequence.status === 'ACTIVE' ? '暂停序列' : '恢复序列'}
                  </Button>
                </div>
              ) : null}
            </section>
          ))}

          <section className="mc-rail-block">
            <div className="mc-rail-block-head">
              <h3>基本档案</h3>
              {canWrite ? (
                <button type="button" className="inbox-text-action" onClick={onEditCustomer}>
                  编辑
                </button>
              ) : null}
            </div>
            <dl className="inbox-ops-meta">
              <div>
                <dt>状态</dt>
                <dd>{CUSTOMER_STATUS_ZH[customer.status] ?? customer.status ?? '未知'}</dd>
              </div>
              <div>
                <dt>地区</dt>
                <dd>{[customer.countryCode, customer.buyerType].filter(Boolean).join(' · ') || '—'}</dd>
              </div>
              <div>
                <dt>负责人</dt>
                <dd>{ownerName || '未分配'}</dd>
              </div>
              <div>
                <dt>下一步</dt>
                <dd>{customer.nextAction || '尚未安排'}</dd>
              </div>
              {customer.nextActionAt ? (
                <div>
                  <dt>计划时间</dt>
                  <dd className="mc-tabular">{formatFullTime(customer.nextActionAt)}</dd>
                </div>
              ) : null}
              <div>
                <dt>记忆 / 人</dt>
                <dd className="mc-tabular">
                  {memoryCount} 条记忆 · {customer.contacts.length} 位联系人
                </dd>
              </div>
            </dl>
          </section>

          {canWrite ? (
            <section className="mc-rail-block">
              <div className="mc-rail-quick-grid">
                {quotationUrl ? (
                  <Link to={quotationUrl} className="rg-btn rg-btn-primary rg-btn-block mc-rail-quote-cta">
                    <FileTextOutlined /> 为此客户做报价单 / PI
                  </Link>
                ) : null}
                <button type="button" className="rg-btn rg-btn-sm" onClick={onRegisterChannel}>
                  登记渠道
                </button>
              </div>
              <details className="hs-details mc-rail-more">
                <summary>线下补录与记忆</summary>
                <div className="mc-rail-more-links">
                  <button type="button" className="inbox-text-action" onClick={onImport}>
                    手工录入往来
                  </button>
                  <button type="button" className="inbox-text-action" onClick={onScreenshot}>
                    截图识别导入
                  </button>
                  <button type="button" className="inbox-text-action" onClick={onAddMemory}>
                    记一条客户记忆
                  </button>
                </div>
              </details>
            </section>
          ) : null}

          {companyId ? (
            <button type="button" className="mc-rail-ai-jump" onClick={() => setRailTab('ai')}>
              查看 AI 切入角度、红线与权威情报
            </button>
          ) : null}
        </div>
      ) : companyId ? (
        <BuyerAiBriefPanel companyId={companyId} customerId={customer.id} canWrite={canWrite} compact />
      ) : null}
    </aside>
  );
}

/** 成员 id → 展示名（未找到返回空串）。 */
export function memberNameOf(members: InboxMember[], userId: string): string {
  const member = members.find((item) => item.id === userId);
  return member ? member.displayName || member.email : '';
}
