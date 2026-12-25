/**
 * 输入区：Enter 发送、Shift+Enter 换行；run 进行中切换为「插话」语义（steer），并提供取消。
 * 阶段感知快捷指令始终以大白话提示下一步可执行动作，零外贸经验也可一键发令。
 * 单份附件和 ZIP 都在当前会话启动可继续的企业资料任务。
 */
import { PaperClipOutlined, StopOutlined } from '@ant-design/icons';
import { App } from 'antd';
import { cleanApprovalDescription } from '../components/ApprovalCardView';
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import { apiUpload } from '../api/client';
import type { AgentRunStatus } from '../contracts/types';
import { refreshBusinessGuide } from '../utils/business-guide-events';

export type ComposerSuggestion = {
  label: string;
  prompt: string;
  /** true 时仅预填到输入框供用户补充细节，false/省略时直接发送。 */
  prefill?: boolean;
};

const DEFAULT_SUGGESTIONS: ComposerSuggestion[] = [
  { label: '下一步该做什么', prompt: '下一步怎么走' },
  { label: '查看托管进展', prompt: '查看今日托管进展和待拍板邮件' },
  { label: '查看企业简报', prompt: '查看企业简报' },
  { label: '查找已有客户', prompt: '请在已有客户中查找 ', prefill: true },
];

export type ComposerControls = {
  openAttachment: () => void;
  prefill: (text: string) => void;
  uploadText: (text: string) => Promise<boolean>;
};

const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const ALLOWED_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.csv',
  '.tsv',
  '.json',
  '.xml',
  '.html',
  '.htm',
  '.pdf',
  '.doc',
  '.docx',
  '.rtf',
  '.odt',
  '.ppt',
  '.pptx',
  '.xls',
  '.xlsx',
  '.zip',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.mp3',
  '.mp4',
  '.mpeg',
  '.mpga',
  '.m4a',
  '.wav',
  '.webm',
]);

/** 前端预校验（与资料库页同一契约）：返回中文错误串，null 表示通过。 */
export function validateAttachment(file: File): string | null {
  const index = file.name.lastIndexOf('.');
  const extension = index >= 0 ? file.name.slice(index).toLowerCase() : '';
  if (!ALLOWED_EXTENSIONS.has(extension)) {
    return `不支持 ${extension || '无扩展名'} 文件；支持 ZIP、PDF、Word、Excel、文本、图片与常见音视频格式`;
  }
  if (file.size > MAX_FILE_BYTES) return `文件超过 25MB（当前 ${(file.size / 1024 / 1024).toFixed(1)}MB），请压缩或拆分后再导入`;
  if (file.size === 0) return '文件内容为空，无法导入';
  return null;
}

export type PendingApprovalBanner = {
  approvalId: string;
  description: string;
  riskLevel: 'read' | 'write' | 'external';
};

export function Composer({
  threadId,
  runStatus,
  disabled,
  disabledHint,
  showSuggestions,
  suggestions,
  pendingApproval,
  onResolvePendingApproval,
  onFocusPendingApproval,
  onSend,
  onCancel,
  controls,
}: {
  threadId: string;
  runStatus: AgentRunStatus | null;
  disabled: boolean;
  /** 禁用原因人话提示（如只读权限）——禁用时替代默认占位符，免用户对着灰框猜。 */
  disabledHint?: string;
  showSuggestions: boolean;
  suggestions?: ComposerSuggestion[];
  pendingApproval?: PendingApprovalBanner | undefined;
  onResolvePendingApproval?: ((decision: 'approved' | 'rejected') => Promise<void>) | undefined;
  onFocusPendingApproval?: (() => void) | undefined;
  onSend: (content: string, steer: boolean) => Promise<boolean>;
  onCancel: () => void;
  controls?: Ref<ComposerControls>;
}) {
  const { message } = App.useApp();
  const [value, setValue] = useState('');
  const [uploading, setUploading] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const running =
    runStatus === 'running' || runStatus === 'waiting_approval' || runStatus === 'waiting_input' || runStatus === 'waiting_tool';
  const activeSuggestions = suggestions && suggestions.length > 0 ? suggestions : DEFAULT_SUGGESTIONS;

  const handleFilePick = async (file: File): Promise<boolean> => {
    if (disabled || uploading) return false;
    const problem = validateAttachment(file);
    if (problem) {
      message.error(`${file.name}：${problem}`);
      return false;
    }
    setUploading(true);
    try {
      const form = new FormData();
      form.append('file', file, file.name);
      await apiUpload(`/threads/${encodeURIComponent(threadId)}/materials`, form);
      message.success('已收到企业资料，整理进度会显示在当前对话中');
      refreshBusinessGuide();
      return true;
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '文件上传失败，请稍后重试');
      return false;
    } finally {
      setUploading(false);
    }
  };

  useImperativeHandle(controls, () => ({
    openAttachment: () => {
      if (!disabled && !uploading) fileInputRef.current?.click();
    },
    prefill: (text) => {
      if (value.trim()) message.info('输入框已有内容，发送或清空后可填入建议。');
      else setValue(text);
      textareaRef.current?.focus();
    },
    uploadText: (text) => handleFilePick(new File([text], '企业基础信息.txt', { type: 'text/plain' })),
  }));

  // 自适应高度
  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(textarea.scrollHeight, 168)}px`;
  }, [value]);

  const [submitting, setSubmitting] = useState(false);
  const [decidingApproval, setDecidingApproval] = useState<'approved' | 'rejected' | null>(null);
  const handleQuickApproval = async (decision: 'approved' | 'rejected') => {
    if (!onResolvePendingApproval || decidingApproval || disabled) return;
    setDecidingApproval(decision);
    try {
      await onResolvePendingApproval(decision);
    } finally {
      setDecidingApproval(null);
    }
  };
  const submit = async (steer: boolean) => {
    const content = value.trim();
    if (!content || disabled || submitting) return;
    setSubmitting(true);
    try {
      if (await onSend(content, steer)) setValue((current) => (current === value ? '' : current));
    } finally {
      setSubmitting(false);
    }
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit(running);
    }
  };

  return (
    <div className="composer-wrap">
      {runStatus === 'waiting_approval' && pendingApproval && !disabled ? (
        <div className="composer-approval-bar" role="region" aria-label="待确认操作快捷条">
          <div className="composer-approval-copy">
            <span className="composer-approval-tag">待确认</span>
            <span className="composer-approval-desc" title={pendingApproval.description}>
              {cleanApprovalDescription(pendingApproval.description)}
            </span>
          </div>
          <div className="composer-approval-actions">
            {pendingApproval.riskLevel === 'external' ? (
              <button type="button" className="rg-btn rg-btn-sm rg-btn-primary" onClick={onFocusPendingApproval}>
                定位核对外发卡
              </button>
            ) : (
              <button
                type="button"
                className="rg-btn rg-btn-sm rg-btn-primary"
                disabled={decidingApproval !== null}
                onClick={() => void handleQuickApproval('approved')}
              >
                {decidingApproval === 'approved' ? '执行中…' : '批准执行'}
              </button>
            )}
            <button
              type="button"
              className="rg-btn rg-btn-sm"
              disabled={decidingApproval !== null}
              onClick={() => void handleQuickApproval('rejected')}
            >
              {decidingApproval === 'rejected' ? '处理中…' : '跳过并继续'}
            </button>
          </div>
        </div>
      ) : null}
      {showSuggestions ? (
        <div className="composer-suggestions" aria-label="常用对话指令">
          {activeSuggestions.map((suggestion) => (
            <button
              key={suggestion.label}
              type="button"
              className="composer-chip"
              disabled={disabled || running}
              onClick={() => {
                if (value.trim()) {
                  message.info('输入框已有内容，发送或清空后可使用快捷指令。');
                } else if (suggestion.prefill) {
                  setValue(suggestion.prompt);
                  textareaRef.current?.focus();
                } else {
                  void onSend(suggestion.prompt, false);
                }
              }}
            >
              {suggestion.label}
            </button>
          ))}
        </div>
      ) : null}
      <div className={`composer${running ? ' composer-running' : ''}`}>
        <textarea
          ref={textareaRef}
          value={value}
          aria-label="对话内容"
          rows={1}
          disabled={disabled}
          placeholder={
            disabled && disabledHint
              ? disabledHint
              : runStatus === 'waiting_approval'
                ? '可直接点上方「批准执行 / 跳过并继续」，或回复「同意」「跳过」'
                : runStatus === 'waiting_tool'
                  ? '后台任务执行中（完成后自动推进下一步），可随时插话或点「取消」改做其他事…'
                  : running
                    ? '助手执行中，可随时插话补充或调整要求…'
                    : '直接吩咐外贸任务，如：帮我找德国买家并开启托管…'
          }
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={onKeyDown}
        />
        <div className="composer-actions">
          <input
            ref={fileInputRef}
            type="file"
            accept={[...ALLOWED_EXTENSIONS].join(',')}
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void handleFilePick(file);
            }}
          />
          <button
            type="button"
            className="composer-attach"
            disabled={disabled || uploading}
            title="上传产品手册、公司介绍、PDF 或 ZIP 压缩包"
            onClick={() => fileInputRef.current?.click()}
          >
            <PaperClipOutlined /> {uploading ? '上传中' : '上传资料'}
          </button>
          {running ? (
            <button type="button" className="composer-cancel" onClick={onCancel} disabled={disabled} title="取消当前执行">
              <StopOutlined /> 取消
            </button>
          ) : null}
          <button
            type="button"
            className="composer-send"
            disabled={disabled || submitting || value.trim().length === 0}
            onClick={() => void submit(running)}
          >
            {runStatus === 'waiting_approval' ? '回复' : running ? '插话' : '发送'}
          </button>
        </div>
      </div>
    </div>
  );
}
