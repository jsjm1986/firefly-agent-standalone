import { conversationUrl } from '../WorkspaceScope';
import { CloseOutlined } from '@ant-design/icons';
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import type { BusinessGuide } from '@firefly/shared';
import { apiRequest } from '../api/client';
import { ComponentRenderer, type UiActionDispatcher } from '../components/ComponentRenderer';

import { BUSINESS_GUIDE_CHANGED } from '../utils/business-guide-events';

export function useBusinessGuide(scope: {
  companyId?: string;
  threadId?: string;
  customerId?: string;
  intent?: string;
  refreshKey?: string | number;
  enabled?: boolean;
}) {
  const params = new URLSearchParams();
  if (scope.companyId) params.set('companyId', scope.companyId);
  if (scope.threadId) params.set('threadId', scope.threadId);
  if (scope.customerId && scope.intent) {
    params.set('customerId', scope.customerId);
    params.set('intent', scope.intent);
  }
  const [later, setLater] = useState(false);
  useEffect(() => {
    const defer = () => setLater((value) => !value);
    window.addEventListener('guide-defer', defer);
    return () => window.removeEventListener('guide-defer', defer);
  }, []);
  useEffect(() => {
    setLater(false);
  }, [scope.companyId, scope.threadId]);
  if (later) params.set('later', '1');
  const key = params.toString();
  const [result, setResult] = useState<{ key: string; guide?: BusinessGuide; error?: boolean }>();
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const refresh = () => setRevision((value) => value + 1);
    window.addEventListener(BUSINESS_GUIDE_CHANGED, refresh);
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener(BUSINESS_GUIDE_CHANGED, refresh);
      window.removeEventListener('focus', refresh);
    };
  }, []);

  useEffect(() => {
    if (scope.enabled === false) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void apiRequest<BusinessGuide>('/workspace/next-step' + (key ? '?' + key : ''), { signal: controller.signal })
        .then((guide) => {
          if (!controller.signal.aborted) setResult({ key, guide });
        })
        .catch(() => {
          if (!controller.signal.aborted) setResult({ key, error: true });
        });
    }, 120);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [key, scope.enabled, scope.refreshKey, revision]);

  return result?.key === key ? result : undefined;
}

type ConversationActions = {
  threadId: string;
  onUpload: () => void;
  onUploadText: (text: string) => Promise<boolean>;
  onDraft: (text: string) => void;
  dispatchAction: UiActionDispatcher;
  busy?: boolean;
};

function TextMaterials({
  companyRequired,
  disabled,
  onUpload,
  defaultOpen,
}: {
  companyRequired: boolean;
  disabled?: boolean;
  onUpload: (text: string) => Promise<boolean>;
  defaultOpen?: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState('');
  const form = (
    <form
      className="rg-material-confirm"
      onSubmit={async (event) => {
        event.preventDefault();
        if (pending || disabled) return;
        const el = event.currentTarget;
        const fields = new FormData(el);
        const name = String(fields.get('company') ?? '').trim();
        const product = String(fields.get('product') ?? '').trim();
        const use = String(fields.get('use') ?? '').trim();
        if ((companyRequired && name.length < 2) || product.length < 2) {
          setProblem('请填写' + (companyRequired ? '企业名称和' : '') + '至少一项产品或服务。');
          return;
        }
        const text = [name ? `企业名称：${name}` : '', `主营产品：${product}`, use ? `主要用途：${use}` : ''].filter(Boolean).join('\n');
        setProblem('');
        setPending(true);
        try {
          if (await onUpload(text)) el.reset();
        } finally {
          setPending(false);
        }
      }}
    >
      {companyRequired ? (
        <label>
          企业名称
          <input name="company" required minLength={2} maxLength={120} autoComplete="organization" />
        </label>
      ) : null}
      <label>
        产品或服务
        <input name="product" required minLength={2} maxLength={200} placeholder="例如 工业泵或多语种翻译" />
      </label>
      <label>
        谁会用，解决什么问题（可稍后补）
        <textarea name="use" rows={2} maxLength={500} placeholder="例如 工厂循环水设备用泵" />
      </label>
      {problem ? <p role="alert">{problem}</p> : null}
      <div>
        <button className="rg-btn rg-btn-primary" type="submit" disabled={pending || disabled}>
          {pending ? '正在提交…' : '提交资料'}
        </button>
      </div>
    </form>
  );
  if (defaultOpen) return form;
  return (
    <details className="business-guide-text">
      <summary>没有文件，直接填写</summary>
      {form}
    </details>
  );
}

export function BusinessGuideCard({
  guide,
  conversation,
  onCollapse,
}: {
  guide: BusinessGuide;
  conversation?: ConversationActions;
  onCollapse?: () => void;
}) {
  const [overlayKind, setOverlayKind] = useState<'review' | 'text' | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  const [sheetMaxH, setSheetMaxH] = useState<number | null>(null);
  const action = guide.action;
  const label = action?.label;
  const href = conversationUrl(guide.companyId);
  const expanded = overlayKind === 'review';

  const closeOverlay = useCallback(() => setOverlayKind(null), []);

  useEffect(() => {
    if (!overlayKind) return;
    const measure = () => {
      const bottom = sectionRef.current?.getBoundingClientRect().bottom ?? 180;
      const available = Math.max(220, Math.floor(window.innerHeight - bottom - 16));
      setSheetMaxH(Math.min(available, Math.floor(window.innerHeight * 0.68)));
    };
    measure();
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') closeOverlay();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', measure);
    };
  }, [overlayKind, closeOverlay]);

  let button;
  if (action?.kind === 'link') {
    const target = new URL(action.to, window.location.origin);
    const thread = conversation?.threadId ?? new URLSearchParams(window.location.search).get('thread');
    if (thread && !target.searchParams.has('thread')) target.searchParams.set('thread', thread);
    button = (
      <Link className="rg-btn rg-btn-primary" to={target.pathname + target.search + target.hash}>
        {label}
      </Link>
    );
  } else if (action && !conversation) {
    button = (
      <Link className="rg-btn rg-btn-primary" to={href} state={action.kind === 'draft' ? { prefill: action.text } : undefined}>
        {label}
      </Link>
    );
  } else if (action && conversation) {
    const activate = () => {
      if (action.kind === 'upload') conversation.onUpload();
      if (action.kind === 'draft') conversation.onDraft(action.text);
      if (action.kind === 'review') setOverlayKind((cur) => (cur === 'review' ? null : 'review'));
      if (action.kind === 'focus') {
        const block = document.getElementById('conversation-task-' + action.blockId);
        block?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        block?.focus({ preventScroll: true });
      }
    };
    button = (
      <button
        type="button"
        className="rg-btn rg-btn-primary"
        onClick={activate}
        disabled={conversation.busy && ['upload', 'draft'].includes(action.kind)}
        aria-expanded={action.kind === 'review' ? expanded : undefined}
      >
        {action.kind === 'review' && expanded ? '收起详情' : label}
      </button>
    );
  }

  const sectionStyle = sheetMaxH ? ({ '--bg-sheet-max-h': `${sheetMaxH}px` } as CSSProperties) : undefined;

  return (
    <section ref={sectionRef} className="business-guide" style={sectionStyle} aria-label="建议下一步">
      <div className="business-guide-main">
        <div>
          <h2>{guide.title}</h2>
          <p>{guide.detail}</p>
        </div>
        {button}
        {guide.canDefer && (
          <button className="rg-btn" onClick={() => window.dispatchEvent(new Event('guide-defer'))}>
            稍后处理
          </button>
        )}
        {onCollapse ? (
          <button type="button" className="business-guide-collapse" onClick={onCollapse}>
            收起
          </button>
        ) : null}
      </div>
      {guide.choices?.length ? (
        <div className="rg-action-bar business-guide-choices-inline">
          {guide.choices.map(({ to, label }) => (
            <Link className="rg-btn" key={to} to={to}>
              {label}
            </Link>
          ))}
        </div>
      ) : null}
      {action?.kind === 'upload' && conversation ? (
        <div className="guide-choices">
          <button
            type="button"
            disabled={conversation.busy}
            onClick={() => conversation.onDraft('请读取我们的官网，整理产品或服务、应用场景和原文依据。官网地址是 ')}
          >
            提供官网
          </button>
          <button
            type="button"
            disabled={conversation.busy}
            onClick={() =>
              conversation.onDraft('请先预览我的已有客户名单，核对重复记录后等我确认。每行依次是客户名称、国家和可选的联系方式。\n')
            }
          >
            导入已有客户
          </button>
          <Link
            to={
              '/email-settings?' +
              new URLSearchParams({ ...(guide.companyId ? { company: guide.companyId } : {}), thread: conversation.threadId })
            }
          >
            连接企业邮箱
          </Link>
          <button
            type="button"
            disabled={conversation.busy}
            aria-expanded={overlayKind === 'text'}
            onClick={() => setOverlayKind((cur) => (cur === 'text' ? null : 'text'))}
          >
            {overlayKind === 'text' ? '收起文本填写' : '没有文件，直接填写'}
          </button>
        </div>
      ) : null}

      {overlayKind && conversation ? (
        <>
          <div className="bg-overlay-mask" aria-hidden="true" onClick={closeOverlay} />
          <div className="bg-overlay-sheet" role="dialog" aria-label={guide.title}>
            <div className="bg-overlay-head">
              <div>
                <strong>{overlayKind === 'text' ? '直接填写企业与产品资料' : guide.title}</strong>
                <span>{overlayKind === 'text' ? '提交后将直接进入对话梳理并保存为可核验事实。' : guide.detail}</span>
              </div>
              <button type="button" className="rg-btn rg-btn-sm" onClick={closeOverlay} title="按 Esc 或点击遮罩也可关闭">
                <CloseOutlined /> 收起
              </button>
            </div>
            <div className="bg-overlay-body">
              {overlayKind === 'review' && action?.kind === 'review' ? (
                <ComponentRenderer block={action.block} threadId={conversation.threadId} dispatchAction={conversation.dispatchAction} />
              ) : overlayKind === 'text' && action?.kind === 'upload' ? (
                <TextMaterials
                  companyRequired={!guide.companyId}
                  onUpload={async (text) => {
                    const ok = await conversation.onUploadText(text);
                    if (ok) closeOverlay();
                    return ok;
                  }}
                  disabled={conversation.busy}
                  defaultOpen
                />
              ) : null}
            </div>
          </div>
        </>
      ) : null}
    </section>
  );
}
