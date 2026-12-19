/**
 * 通用注册表组件（契约 5.1，11 个）。
 * props 类型镜像 @firefly/shared 的 zod schema（服务端权威），渲染前已经过 validateUiBlock 校验；
 * 仍按防御性原则对可选字段缺省处理。
 */
import {
  ArrowDownOutlined,
  ArrowUpOutlined,
  CheckCircleFilled,
  CloseCircleFilled,
  InfoCircleFilled,
  MinusOutlined,
  WarningFilled,
} from '@ant-design/icons';
import { Button, Checkbox, DatePicker, Form, Input, InputNumber, Select, Switch } from 'antd';
import { useState, type CSSProperties } from 'react';
import { Markdown } from '../Markdown';
import { ApprovalCardView } from '../ApprovalCardView';
import { useUiAction } from './context';
import { BlockShell, MiniTable } from './shared';
import { resolveStepZh, WORKFLOW_STATUS_ZH, WORKFLOW_ZH } from '../../utils/zh';

/* ---------- MarkdownText ---------- */
export function MarkdownTextBlock(props: { content?: string; tone?: 'default' | 'muted' }) {
  return (
    <div className={`rg-markdown-text${props.tone === 'muted' ? ' rg-muted' : ''}`}>
      <Markdown content={props.content ?? ''} />
    </div>
  );
}

/* ---------- KeyValueGrid ---------- */
export function KeyValueGridBlock(props: {
  title?: string;
  items?: Array<{ label?: string; value?: string; hint?: string }>;
  columns?: number;
}) {
  const items = props.items ?? [];
  const columns = Math.max(1, Math.min(4, props.columns ?? 2));
  return (
    <BlockShell title={props.title}>
      <div className="rg-kv-grid" style={{ '--rg-kv-columns': columns } as CSSProperties}>
        {items.map((item, index) => (
          <div className="rg-kv-item" key={index}>
            <span className="rg-kv-label">{item.label ?? '—'}</span>
            <span className="rg-kv-value">{item.value ?? '—'}</span>
            {item.hint ? <span className="rg-kv-hint">{item.hint}</span> : null}
          </div>
        ))}
      </div>
    </BlockShell>
  );
}

/* ---------- MetricRow ---------- */
export function MetricRowBlock(props: {
  metrics?: Array<{ label?: string; value?: string | number; trend?: 'up' | 'down' | 'flat'; hint?: string }>;
}) {
  const metrics = props.metrics ?? [];
  return (
    <div className="rg-metric-row">
      {metrics.map((metric, index) => (
        <div className="rg-metric" key={index}>
          <span className="rg-metric-value">
            {metric.value ?? '—'}
            {metric.trend === 'up' ? <ArrowUpOutlined className="rg-trend rg-trend-up" /> : null}
            {metric.trend === 'down' ? <ArrowDownOutlined className="rg-trend rg-trend-down" /> : null}
            {metric.trend === 'flat' ? <MinusOutlined className="rg-trend rg-trend-flat" /> : null}
          </span>
          <span className="rg-metric-label">{metric.label ?? ''}</span>
          {metric.hint ? <span className="rg-metric-hint">{metric.hint}</span> : null}
        </div>
      ))}
    </div>
  );
}

/* ---------- Notice ---------- */
const NOTICE_ICON = {
  info: <InfoCircleFilled />,
  success: <CheckCircleFilled />,
  warning: <WarningFilled />,
  error: <CloseCircleFilled />,
} as const;

export function NoticeBlock(props: { level?: 'info' | 'success' | 'warning' | 'error'; title?: string; content?: string }) {
  const level = props.level ?? 'info';
  return (
    <div className={`rg-notice rg-notice-${level}`}>
      <span className="rg-notice-icon">{NOTICE_ICON[level] ?? NOTICE_ICON.info}</span>
      <div className="rg-notice-text">
        {props.title ? <strong>{props.title}</strong> : null}
        <p>{props.content ?? ''}</p>
      </div>
    </div>
  );
}

/* ---------- ProgressSteps ---------- */
const STEP_STATUS_ZH: Record<string, string> = { pending: '未开始', active: '进行中', done: '已完成', failed: '失败' };

export function ProgressStepsBlock(props: {
  steps?: Array<{ key?: string; label?: string; status?: 'pending' | 'active' | 'done' | 'failed'; detail?: string }>;
}) {
  const steps = props.steps ?? [];
  return (
    <div className="rg-steps">
      {steps.map((step, index) => {
        const status = step.status ?? 'pending';
        return (
          <div className={`rg-step rg-step-${status}`} key={step.key ?? index}>
            <span className="rg-step-dot">{status === 'done' ? '✓' : status === 'failed' ? '✕' : index + 1}</span>
            <div className="rg-step-text">
              <span className="rg-step-label">{step.label ?? ''}</span>
              {step.detail ? <span className="rg-step-detail">{step.detail}</span> : null}
            </div>
            <span className="rg-step-status">{STEP_STATUS_ZH[status]}</span>
            {index < steps.length - 1 ? <span className="rg-step-line" /> : null}
          </div>
        );
      })}
    </div>
  );
}

/* ---------- WorkflowProgress ---------- */
export function WorkflowProgressBlock(props: {
  workflow?: string;
  runId?: string;
  status?: 'queued' | 'running' | 'sleeping' | 'waiting' | 'completed' | 'failed' | 'cancelled';
  currentStep?: string;
  completedSteps?: string[];
  detail?: string;
}) {
  const status = props.status ?? 'running';
  const active = status === 'running' || status === 'queued' || status === 'sleeping' || status === 'waiting';
  const completed = status === 'completed';
  const failed = status === 'failed' || status === 'cancelled';
  const name = WORKFLOW_ZH[props.workflow ?? ''] ?? props.workflow ?? '后台任务';
  const doneCount = props.completedSteps?.length ?? 0;
  return (
    <div className={`rg-workflow${active ? ' rg-workflow-active' : ''}${failed ? ' rg-workflow-failed' : ''}`}>
      <div className="rg-workflow-head">
        <span className="rg-workflow-name">
          {active ? <span className="rg-breath-dot" /> : null}
          {name}
        </span>
        <span className={`rg-workflow-status rg-ws-${status}`}>{WORKFLOW_STATUS_ZH[status] ?? status}</span>
      </div>
      <div className="rg-workflow-track">
        <span
          className={`rg-workflow-fill${active ? ' rg-workflow-fill-indeterminate' : ''}`}
          style={completed ? { width: '100%' } : failed ? { width: '100%' } : undefined}
          data-failed={failed || undefined}
        />
      </div>
      <div className="rg-workflow-meta">
        {props.runId ? <span className="rg-workflow-runid">任务 {props.runId.slice(0, 8)}</span> : null}
        {props.currentStep && active ? <span>当前进展：{resolveStepZh(props.currentStep)}</span> : null}
        {doneCount > 0 ? <span>已完成 {doneCount} 个步骤</span> : null}
        {props.detail ? <span className="rg-workflow-detail">{props.detail}</span> : null}
      </div>
    </div>
  );
}

/* ---------- ApprovalCard（注册表版本，决策走 approvals REST） ---------- */
export function ApprovalCardBlock(props: {
  approvalId?: string;
  title?: string;
  description?: string;
  riskLevel?: 'write' | 'external';
  payloadPreview?: string;
}) {
  return (
    <ApprovalCardView
      approvalId={props.approvalId ?? ''}
      title={props.title}
      description={props.description ?? '等待人工审批'}
      riskLevel={props.riskLevel ?? 'write'}
      payloadPreview={props.payloadPreview}
    />
  );
}

/* ---------- ErrorRecoveryCard ---------- */
export function ErrorRecoveryCardBlock(props: {
  title?: string;
  message?: string;
  code?: string;
  retryable?: boolean;
  retryAction?: string;
  retryPayload?: Record<string, unknown>;
}) {
  const { send } = useUiAction();
  const [busy, setBusy] = useState(false);
  const retry = async () => {
    if (!props.retryAction || busy) return;
    setBusy(true);
    await send(props.retryAction, props.retryPayload);
    setBusy(false);
  };
  return (
    <BlockShell tone="error">
      <div className="rg-error-card">
        <div className="rg-error-main">
          <strong>{props.title ?? '执行出错'}</strong>
          <p>{props.message ?? '出现未知错误，请稍后重试。'}</p>
          {props.code ? <code className="rg-error-code">{props.code}</code> : null}
        </div>
        {props.retryable && props.retryAction ? (
          <button type="button" className="rg-btn" disabled={busy} onClick={() => void retry()}>
            {busy ? '正在重试…' : '重试'}
          </button>
        ) : (
          <span className="rg-error-hint">该错误不可自动重试，请在对话中说明情况或稍后再试。</span>
        )}
      </div>
    </BlockShell>
  );
}

/* ---------- ActionBar ---------- */
export function ActionBarBlock(props: {
  actions?: Array<{ action?: string; label?: string; style?: 'primary' | 'default' | 'danger'; payload?: Record<string, unknown> }>;
}) {
  const { send } = useUiAction();
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [doneKey, setDoneKey] = useState<string | null>(null);
  const actions = props.actions ?? [];
  const trigger = async (key: string, action: string, label: string, payload?: Record<string, unknown>) => {
    if (busyAction || doneKey) return;
    setBusyAction(key);
    const enrichedPayload = action === 'agent-choice' ? { choiceLabel: label, ...(payload ?? {}) } : payload;
    const ok = await send(action, enrichedPayload);
    setBusyAction(null);
    if (ok && action === 'agent-choice') setDoneKey(key);
  };
  return (
    <div className="rg-action-bar">
      {actions.map((item, index) => {
        const action = item.action ?? `action-${index}`;
        const label = item.label ?? action;
        const key = `${action}-${index}`;
        const isDone = doneKey === key;
        const cls = item.style === 'primary' ? 'rg-btn rg-btn-primary' : item.style === 'danger' ? 'rg-btn rg-btn-ghost-danger' : 'rg-btn';
        return (
          <button
            key={key}
            type="button"
            className={cls}
            disabled={busyAction !== null || doneKey !== null}
            onClick={() => void trigger(key, action, label, item.payload)}
          >
            {isDone ? (
              <>
                <CheckCircleFilled /> {label}
              </>
            ) : busyAction === key ? (
              '执行中…'
            ) : (
              label
            )}
          </button>
        );
      })}
    </div>
  );
}

/* ---------- DataTable ---------- */
export function DataTableBlock(props: {
  title?: string;
  columns?: Array<{ key?: string; title?: string }>;
  rows?: Array<Record<string, string | number | boolean | null>>;
  emptyText?: string;
}) {
  const columns = (props.columns ?? []).map((column) => ({ key: column.key ?? '', title: column.title ?? column.key ?? '' }));
  return (
    <BlockShell title={props.title}>
      <MiniTable columns={columns} rows={props.rows ?? []} emptyText={props.emptyText ?? '暂无数据'} />
    </BlockShell>
  );
}

/* ---------- SchemaForm ---------- */
type SchemaField = {
  name?: string;
  label?: string;
  type?: 'text' | 'textarea' | 'number' | 'select' | 'multiselect' | 'date' | 'switch';
  required?: boolean;
  options?: Array<{ value: string; label: string }>;
  placeholder?: string;
  defaultValue?: string | number | boolean | string[];
  help?: string;
};

export function SchemaFormBlock(props: {
  title?: string;
  description?: string;
  fields?: SchemaField[];
  submitAction?: string;
  submitLabel?: string;
  contextPayload?: Record<string, unknown>;
}) {
  const { send } = useUiAction();
  const [form] = Form.useForm();
  const [busy, setBusy] = useState(false);
  const [submittedSummary, setSubmittedSummary] = useState<Array<{ label: string; value: string }> | null>(null);
  const fields = props.fields ?? [];
  const systemField = (field: SchemaField) =>
    Boolean(field.name && field.defaultValue !== undefined && ['customerId', 'companyId', 'threadId', 'draftId'].includes(field.name)) ||
    Boolean(field.label?.includes('系统回传')) ||
    Boolean(field.help?.includes('请勿修改'));
  const hiddenFields = fields.filter(systemField);
  const visibleFields = fields.filter((field) => !systemField(field));

  const initialValues: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.name && field.defaultValue !== undefined) initialValues[field.name] = field.defaultValue;
  }

  const submit = async (values: Record<string, unknown>) => {
    if (!props.submitAction || busy) return;
    setBusy(true);
    const payload: Record<string, unknown> = { ...(props.contextPayload ?? {}) };
    if (props.title && props.submitAction === 'agent-form-submit') {
      payload.formTitle = props.title;
    }
    const labelMap: Record<string, string> = {};
    for (const field of hiddenFields) {
      if (field.name && field.defaultValue !== undefined) payload[field.name] = field.defaultValue;
    }
    const receipt: Array<{ label: string; value: string }> = [];
    for (const field of visibleFields) {
      if (field.name && field.label) labelMap[field.name] = field.label;
    }
    for (const [key, value] of Object.entries(values)) {
      // DatePicker dayjs 对象转 ISO 字符串，undefined 不提交。
      if (value === undefined || value === null) continue;
      let normalized: unknown;
      if (
        typeof value === 'object' &&
        value !== null &&
        'toISOString' in value &&
        typeof (value as { toISOString?: unknown }).toISOString === 'function'
      ) {
        normalized = (value as { toISOString: () => string }).toISOString();
      } else {
        normalized = value as unknown;
      }
      payload[key] = normalized;
      const displayVal = Array.isArray(normalized)
        ? normalized.join('、')
        : typeof normalized === 'boolean'
          ? normalized
            ? '是'
            : '否'
          : String(normalized);
      if (displayVal.trim()) {
        receipt.push({ label: labelMap[key] ?? key, value: displayVal });
      }
    }
    if (props.submitAction === 'agent-form-submit') {
      payload.fieldLabels = labelMap;
    }
    const ok = await send(props.submitAction, payload);
    setBusy(false);
    if (ok) setSubmittedSummary(receipt);
  };

  return (
    <BlockShell title={props.title} note={props.description}>
      {submittedSummary ? (
        <div className="rg-form-receipt">
          <div className="rg-form-done">
            <CheckCircleFilled /> 已提交，助手正在按您的填写继续处理。
          </div>
          {submittedSummary.length > 0 ? (
            <dl className="rg-form-receipt-list">
              {submittedSummary.slice(0, 8).map((item) => (
                <div key={item.label}>
                  <dt>{item.label}</dt>
                  <dd>{item.value}</dd>
                </div>
              ))}
            </dl>
          ) : null}
        </div>
      ) : (
        <Form
          form={form}
          layout="vertical"
          size="middle"
          initialValues={initialValues}
          onFinish={submit}
          className="rg-schema-form"
          requiredMark="optional"
        >
          {visibleFields.map((field, index) => {
            const name = field.name ?? `field_${index}`;
            const rules = field.required ? [{ required: true, message: `请填写${field.label ?? name}` }] : undefined;
            const common = { placeholder: field.placeholder };
            let control: React.ReactNode;
            switch (field.type) {
              case 'textarea':
                control = <Input.TextArea rows={3} {...common} />;
                break;
              case 'number':
                control = <InputNumber style={{ width: '100%' }} placeholder={field.placeholder} />;
                break;
              case 'select':
                control = <Select options={field.options ?? []} placeholder={field.placeholder ?? '请选择'} allowClear />;
                break;
              case 'multiselect':
                control = <Checkbox.Group options={field.options ?? []} className="rg-form-checkbox-group" />;
                break;
              case 'date':
                control = <DatePicker style={{ width: '100%' }} placeholder={field.placeholder ?? '请选择日期'} />;
                break;
              case 'switch':
                control = <Switch />;
                break;
              default:
                control = <Input {...common} />;
            }
            return (
              <Form.Item
                key={name}
                name={name}
                label={field.label ?? name}
                rules={rules}
                extra={field.help}
                valuePropName={field.type === 'switch' ? 'checked' : 'value'}
              >
                {control}
              </Form.Item>
            );
          })}
          <Form.Item className="rg-form-submit">
            <Button type="primary" htmlType="submit" loading={busy} disabled={!props.submitAction}>
              {props.submitLabel ?? '提交'}
            </Button>
          </Form.Item>
        </Form>
      )}
    </BlockShell>
  );
}
