/**
 * 录入往来抽屉：多行手工录入（方向/渠道/时间/原文/中文，可增删行）→ 预览核对 → import-messages 提交。
 * 顶部支持会话截图提取：multipart 上传解析后逐条填入编辑行（方向/时间/原文均可改、行可删），
 * 解析警告原样展示；服务端返回 runId（异步）时如实提示「解析中」。
 * 所有校验文案中文；提交成功由父级回声时间线并刷新。
 */
import { PlusOutlined, ScanOutlined } from '@ant-design/icons';
import { Alert, Button, Drawer, Input, Select } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { apiRequest } from '../../api/client';
import { importMessages, parseScreenshot, pollScreenshotRun, type ImportMessageLine } from '../../api/inbox';
import { formatFullTime } from '../../utils/time';
import { CHANNEL_TYPE_ZH, IMPORT_CHANNEL_TYPES, channelZh, directionZh, localDateTimeInputValue, toIsoString } from './inbox-common';

type Channel = { id: string; type: string; address: string; displayName: string };
type Line = {
  channelId?: string | undefined;
  key: string;
  direction: 'INBOUND' | 'OUTBOUND';
  channelType: string;
  time: string;
  originalText: string;
  chineseText: string;
  /** 截图中读到的时间文本（仅供参考，不直接作为发生时间）。 */
  visibleTime?: string;
};

const blankLine = (channelType = 'EMAIL'): Line => ({
  key: crypto.randomUUID(),
  direction: 'INBOUND',
  channelType,
  time: localDateTimeInputValue(),
  originalText: '',
  chineseText: '',
});

/** 中文逐行校验：方向/渠道/原文必填、时间必须合法。返回 { 行号: 错误串 }。 */
export function validateLines(lines: Line[]): Map<number, string> {
  const errors = new Map<number, string>();
  lines.forEach((line, index) => {
    const problems: string[] = [];
    if (!['INBOUND', 'OUTBOUND'].includes(line.direction)) problems.push('请选择消息方向');
    if (!line.channelType) problems.push('请选择沟通渠道');
    if (!line.originalText.trim()) problems.push('原文不能为空');
    if (!line.time) problems.push('请填写实际发生时间');
    else if (!toIsoString(line.time)) problems.push('时间格式不正确');
    if (problems.length) errors.set(index, problems.join('；'));
  });
  return errors;
}

function lineToPayload(line: Line): ImportMessageLine {
  return {
    direction: line.direction,
    channelType: line.channelType,
    ...(line.channelId ? { channelId: line.channelId } : {}),
    sentAt: toIsoString(line.time),
    originalText: line.originalText.trim(),
    ...(line.chineseText.trim() ? { chineseText: line.chineseText.trim() } : {}),
    externalReference: `manual:${line.key}`,
  };
}

export function ImportDrawer({
  open,
  customerId,
  customerName,
  focusScreenshot,
  onClose,
  onImported,
}: {
  open: boolean;
  customerId: string;
  customerName: string;
  /** 从「截图导入」入口打开时为 true：高亮上传区并尝试唤起文件选择。 */
  focusScreenshot: boolean;
  onClose: () => void;
  /** 提交成功回调：回传写入行（供父级本地回声）与服务端响应。 */
  onImported: (customerId: string, lines: ImportMessageLine[], response: unknown) => void;
}) {
  const [lines, setLines] = useState<Line[]>([blankLine()]);
  const [screenshotChannel, setScreenshotChannel] = useState<string>('EMAIL');
  const [step, setStep] = useState<'edit' | 'preview'>('edit');
  const [errors, setErrors] = useState<Map<number, string>>(new Map());
  const [notice, setNotice] = useState('');
  const [warnings, setWarnings] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [parseBusy, setParseBusy] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const fileRef = useRef<HTMLInputElement | null>(null);
  const generation = useRef(0);

  const [channels, setChannels] = useState<Channel[]>();
  const optionsFor = (line: Line) =>
    (channels ?? [])
      .filter((c) => c.type === line.channelType)
      .map((c) => ({ value: c.id, label: [c.displayName, c.address].filter(Boolean).join(' · ') }));
  const chosen = (line: Line) => {
    const options = optionsFor(line);
    return options.find((o) => o.value === line.channelId) ?? (options.length === 1 ? options[0] : undefined);
  };

  // 每次打开重置为初始录入态。
  useEffect(() => {
    if (!open) return;
    generation.current += 1;
    setLines([blankLine()]);
    setStep('edit');
    setErrors(new Map());
    setNotice('');
    setWarnings([]);
    setSubmitError('');
    setBusy(false);
    setParseBusy(false);
    const controller = new AbortController();
    setChannels(undefined);
    void apiRequest<{ channels: Channel[] }>('/customers/' + customerId + '/verification', { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) {
          setChannels(data.channels);
          const preferred = data.channels.find((c) => IMPORT_CHANNEL_TYPES.includes(c.type as (typeof IMPORT_CHANNEL_TYPES)[number]));
          if (preferred) {
            setScreenshotChannel(preferred.type);
            setLines((prev) => (prev.length === 1 && !prev[0]!.originalText ? [blankLine(preferred.type)] : prev));
          }
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setSubmitError('读取渠道失败，请重新打开录入窗口。');
      });
    return () => controller.abort();
  }, [open, customerId]);

  // 截图入口：打开后尝试直接唤起文件选择（失败不致命，用户可手动点击）。
  useEffect(() => {
    if (!open || !focusScreenshot) return;
    const timer = window.setTimeout(() => fileRef.current?.click(), 350);
    return () => window.clearTimeout(timer);
  }, [open, focusScreenshot]);

  const patchLine = (index: number, patch: Partial<Line>) => {
    setLines((current) => current.map((line, i) => (i === index ? { ...line, ...patch } : line)));
  };

  const addLine = () => {
    setLines((current) => [...current, blankLine(current.at(-1)?.channelType ?? 'EMAIL')]);
  };

  const removeLine = (index: number) => {
    setLines((current) => current.filter((_, i) => i !== index));
  };

  async function handleScreenshot(file: File) {
    const run = ++generation.current;
    setParseBusy(true);
    setNotice('');
    setWarnings([]);
    setSubmitError('');
    try {
      let result = await parseScreenshot(customerId, file);
      if (run !== generation.current) return;
      // 服务端契约（conversations.ts）：异步工作流返回 runId，轮询 workflow-runs 取解析预览；
      // 超时则如实提示「解析中」，不阻塞手工录入。
      if (result.kind === 'async' && result.runId) {
        setNotice('截图已提交，正在解析，请稍候…');
        result = await pollScreenshotRun(result.runId);
        if (run !== generation.current) return;
      }
      if (result.kind === 'async') {
        setNotice('截图已提交，正在解析中，请稍后到对话查看解析结果；你也可以先手工录入。');
        return;
      }
      const parsed: Line[] = result.messages.map((message) => {
        const parsedTime =
          message.visibleTime && !Number.isNaN(Date.parse(message.visibleTime))
            ? localDateTimeInputValue(new Date(message.visibleTime))
            : '';
        return {
          key: crypto.randomUUID(),
          direction: message.direction,
          channelType: screenshotChannel,
          time: parsedTime,
          originalText: message.originalText,
          chineseText: message.chineseText,
          ...(message.visibleTime ? { visibleTime: message.visibleTime } : {}),
        };
      });
      if (parsed.length) {
        setLines(parsed);
        setStep('edit');
        setErrors(new Map());
      }
      setWarnings(result.warnings);
      setNotice(
        result.warnings.length
          ? '截图已解析，请逐条核对方向与实际发生时间后再提交。'
          : '截图已解析，请逐条核对方向与实际发生时间；确认无误后进入预览。',
      );
    } catch (cause) {
      if (run !== generation.current) return;
      if (cause instanceof DOMException && cause.name === 'AbortError') return;
      setSubmitError(cause instanceof Error ? cause.message : '截图解析失败，请重试');
    } finally {
      if (run === generation.current) setParseBusy(false);
    }
  }

  function goPreview() {
    const found = validateLines(lines);
    lines.forEach((line, index) => {
      if (!chosen(line)) found.set(index, optionsFor(line).length ? '请选择具体联系人和账号' : '请先在客户核验中登记并确认该渠道');
    });
    setErrors(found);
    setSubmitError('');
    if (found.size) {
      setSubmitError('还有内容需要补全：请检查标红的行。');
      return;
    }
    setStep('preview');
  }

  async function submit() {
    if (busy) return;
    setBusy(true);
    setSubmitError('');
    const payloads = lines.map((line) => lineToPayload({ ...line, channelId: chosen(line)?.value }));
    try {
      const response = await importMessages(customerId, payloads);
      generation.current += 1;
      onImported(customerId, payloads, response);
      onClose();
    } catch (cause) {
      setStep('edit');
      setSubmitError(cause instanceof Error ? cause.message : '保存失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  const channelOptions = IMPORT_CHANNEL_TYPES.map((value) => ({ value, label: CHANNEL_TYPE_ZH[value] ?? value }));

  return (
    <Drawer
      title={`录入双方往来 · ${customerName}`}
      size={620}
      open={open}
      onClose={() => {
        if (!busy && !parseBusy) onClose();
      }}
      className="inbox-import-drawer"
      footer={
        step === 'edit' ? (
          <div className="inbox-form-actions">
            <Button disabled={busy} onClick={addLine} icon={<PlusOutlined />}>
              再加一条往来
            </Button>
            <Button type="primary" disabled={busy || parseBusy || !lines.length || !channels} onClick={goPreview}>
              预览并核对（{lines.length} 条）
            </Button>
          </div>
        ) : (
          <div className="inbox-form-actions">
            <Button disabled={busy} onClick={() => setStep('edit')}>
              返回修改
            </Button>
            <Button type="primary" loading={busy} onClick={() => void submit()}>
              确认写入 {lines.length} 条往来
            </Button>
          </div>
        )
      }
    >
      {step === 'edit' ? (
        <div className="inbox-form">
          <p className="inbox-dialog-note">写入往来要求客户已登记同类型沟通渠道；尚未登记时请先在操作面板「登记已确认渠道」。</p>
          <section className={`inbox-shot${focusScreenshot ? ' inbox-shot-focus' : ''}`}>
            <div className="inbox-shot-head">
              <ScanOutlined />
              <div>
                <strong>从会话截图提取（选填）</strong>
                <p>上传 WhatsApp / LinkedIn / 邮件截图，解析后逐条核对再写入；也可以直接手工录入。</p>
              </div>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginTop: 8 }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
                <span>截图来源渠道：</span>
                <Select
                  size="small"
                  style={{ width: 128 }}
                  value={screenshotChannel}
                  disabled={busy || parseBusy}
                  onChange={(value) => setScreenshotChannel(value)}
                  options={channelOptions}
                />
              </label>
              <input
                ref={fileRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                disabled={busy || parseBusy}
                aria-label="上传会话截图"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  if (file) void handleScreenshot(file);
                }}
              />
            </div>
            {parseBusy ? <p className="inbox-shot-status">正在读取截图…</p> : null}
          </section>

          {notice ? <Alert type="info" showIcon title={notice} /> : null}
          {warnings.length ? (
            <Alert
              type="warning"
              showIcon
              title="解析警告（请核对）"
              description={
                <ul className="inbox-warning-list">
                  {warnings.map((warning, index) => (
                    <li key={index}>{warning}</li>
                  ))}
                </ul>
              }
            />
          ) : null}
          {submitError ? <Alert type="error" showIcon title={submitError} /> : null}

          {lines.map((line, index) => (
            <section key={line.key} className={`inbox-line${errors.has(index) ? ' inbox-line-error' : ''}`}>
              <div className="inbox-line-head">
                <b>第 {index + 1} 条消息</b>
                {lines.length > 1 ? (
                  <button type="button" className="inbox-text-action" disabled={busy} onClick={() => removeLine(index)}>
                    移除
                  </button>
                ) : null}
              </div>
              {errors.has(index) ? <p className="inbox-line-error-text">{errors.get(index)}</p> : null}
              <div className="inbox-line-grid">
                <label>
                  <span>消息方向</span>
                  <Select
                    value={line.direction}
                    disabled={busy}
                    aria-label={`第 ${index + 1} 条方向`}
                    onChange={(value) => patchLine(index, { direction: value as Line['direction'] })}
                    options={[
                      { value: 'INBOUND', label: '客户发来' },
                      { value: 'OUTBOUND', label: '我方发出' },
                    ]}
                  />
                </label>
                <label>
                  <span>沟通渠道</span>
                  <Select
                    value={line.channelType}
                    disabled={busy}
                    aria-label={`第 ${index + 1} 条渠道`}
                    onChange={(value) => patchLine(index, { channelType: value, channelId: undefined })}
                    options={channelOptions}
                  />
                </label>
              </div>
              <label>
                <span>具体联系人和账号</span>
                <Select
                  style={{ width: '100%' }}
                  loading={!channels}
                  disabled={busy || !channels}
                  options={optionsFor(line)}
                  value={chosen(line)?.value}
                  onChange={(value) => patchLine(index, { channelId: value })}
                  placeholder={optionsFor(line).length ? '选择本条往来的账号' : '请先登记并确认该渠道'}
                />
              </label>
              <label>
                <span>实际发生时间{line.visibleTime ? `（截图显示：${line.visibleTime}）` : ''}</span>
                <Input
                  type="datetime-local"
                  value={line.time}
                  disabled={busy}
                  onChange={(event) => patchLine(index, { time: event.target.value })}
                />
              </label>
              <label>
                <span>原文</span>
                <Input.TextArea
                  rows={3}
                  value={line.originalText}
                  disabled={busy}
                  placeholder="客户或我方发出的原文内容"
                  onChange={(event) => patchLine(index, { originalText: event.target.value })}
                />
              </label>
              <label>
                <span>中文理解（选填）</span>
                <Input.TextArea
                  rows={2}
                  value={line.chineseText}
                  disabled={busy}
                  placeholder="留空则按原文展示"
                  onChange={(event) => patchLine(index, { chineseText: event.target.value })}
                />
              </label>
            </section>
          ))}
        </div>
      ) : (
        <div className="inbox-form">
          <Alert type="info" showIcon title={`请核对将写入 ${customerName} 会话的 ${lines.length} 条往来，确认后提交。`} />
          {submitError ? <Alert type="error" showIcon title={submitError} /> : null}
          <ul className="inbox-preview-list">
            {lines.map((line) => (
              <li key={line.key} className={`inbox-preview-item ${line.direction === 'OUTBOUND' ? 'out' : 'in'}`}>
                <header>
                  <strong>{directionZh(line.direction)}</strong>
                  <span>
                    {channelZh(line.channelType)} · {chosen(line)?.label}
                  </span>
                  <time>{formatFullTime(toIsoString(line.time))}</time>
                </header>
                <p>{line.originalText.trim()}</p>
                {line.chineseText.trim() && line.chineseText.trim() !== line.originalText.trim() ? (
                  <p className="inbox-preview-zh">中文理解：{line.chineseText.trim()}</p>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      )}
    </Drawer>
  );
}
