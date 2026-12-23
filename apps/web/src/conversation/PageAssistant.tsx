import { MessageOutlined } from '@ant-design/icons';
import { App, Drawer } from 'antd';
import { useEffect, useState } from 'react';
import type { PageReference } from '@firefly/shared';
import { apiRequest } from '../api/client';
import { useWorkspace } from '../WorkspaceScope';
import { useThreadStream } from './useThreadStream';
import { Composer } from './Composer';
import { MessageStream } from './MessageStream';
import { refreshBusinessGuide } from '../utils/business-guide-events';

function describe(ref: PageReference) {
  switch (ref.page) {
    case 'portfolio':
      return '当前页 ' + ref.rows.length + ' 家客户，顺序与列表一致';
    case 'market':
      return '第 ' + ref.version + ' 版市场报告，勾选 ' + ref.selected.length + ' 个市场';
    case 'inbox':
      return '当前客户及往来记录';
    case 'quotation':
      return '当前已保存的报价版本';
    case 'library':
      return ref.sourceId ? '当前企业资料原件' : '本方企业资料库';
  }
}

export function PageAssistant({ companyId, page, title }: { companyId: string; page: PageReference; title: string }) {
  const { role } = useWorkspace();
  const { message } = App.useApp();
  const [threadId, setThreadId] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [retry, setRetry] = useState(0);
  const {
    stream,
    phase,
    notice,
    sendMessage,
    cancelRun,
    dispatchAction,
    markApprovalDecided,
    hasMoreHistory,
    loadingEarlier,
    loadEarlier,
  } = useThreadStream(threadId, retry);

  // 切换企业或页面类型时重置已绑定线程，确保按 (companyId, pageKey) 精确复用单条页面协助线程。
  useEffect(() => {
    setThreadId(null);
    setOpen(false);
  }, [companyId, page.page]);

  if (!companyId || !['OWNER', 'ADMIN', 'OPERATOR'].includes(role)) return null;

  const launch = async () => {
    if (starting) return;
    if (!threadId) {
      setStarting(true);
      try {
        const res = await apiRequest<{ thread: { id: string } }>('/threads', {
          method: 'POST',
          body: {
            companyId,
            kind: 'page_assist',
            pageKey: page.page,
            title: title + ' · 页面协助',
            reuse: true,
          },
        });
        setThreadId(res.thread.id);
      } catch (error) {
        message.error(error instanceof Error ? error.message : '暂时无法打开助手');
        return;
      } finally {
        setStarting(false);
      }
    }
    setOpen(true);
  };

  const runActive =
    stream.runStatus === 'running' ||
    stream.runStatus === 'waiting_approval' ||
    stream.runStatus === 'waiting_input' ||
    stream.runStatus === 'waiting_tool';
  const hasUserMessages = stream.items.some((item) => item.kind === 'user');

  const compactAssist = async () => {
    if (!threadId || compacting || runActive) return;
    setCompacting(true);
    try {
      const res = await apiRequest<{ compacted: boolean; message?: string }>(`/threads/${encodeURIComponent(threadId)}/compact`, {
        method: 'POST',
        body: { topicLabel: title },
      });
      if (res.compacted) {
        message.success(res.message || '已整理前情记忆，可直接开启新话题');
        setRetry((v) => v + 1);
      } else {
        message.info(res.message || '当前暂无需要整理的记录');
      }
    } catch (error) {
      message.error(error instanceof Error ? error.message : '整理前情失败');
    } finally {
      setCompacting(false);
    }
  };

  return (
    <>
      <button className="rg-btn rg-btn-sm page-assistant-button" onClick={() => void launch()} disabled={starting}>
        <MessageOutlined /> {starting ? '正在连接' : '问助手'}
      </button>
      <Drawer
        open={open}
        title={'助手 · ' + title}
        extra={
          hasUserMessages && !runActive ? (
            <button
              type="button"
              className="rg-btn rg-btn-sm"
              disabled={compacting}
              onClick={() => void compactAssist()}
              title="将当前协助记录压缩为前情记忆，在同一窗口内开启新话题"
            >
              {compacting ? '整理中…' : '整理前情'}
            </button>
          ) : null
        }
        size="min(570px, 100vw)"
        className="page-assistant-drawer"
        onClose={() => {
          setOpen(false);
          refreshBusinessGuide();
        }}
        styles={{
          body: { padding: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', background: 'var(--canvas)' },
        }}
      >
        <div className="page-assistant-scope">
          <strong>{describe(page)}</strong>
          <span>本页共用一条持续协助记录，自动衔接主对话前情与最新企业数据。</span>
        </div>
        {threadId && phase === 'ready' ? (
          <>
            <MessageStream
              items={stream.items}
              threadId={threadId}
              dispatchAction={dispatchAction}
              onApprovalDecided={markApprovalDecided}
              hasMoreHistory={hasMoreHistory}
              loadingEarlier={loadingEarlier}
              onLoadEarlier={() => void loadEarlier()}
            />
            <Composer
              threadId={threadId}
              runStatus={stream.runStatus}
              disabled={false}
              showSuggestions={false}
              onCancel={() => void cancelRun()}
              onSend={async (content, steer) => {
                try {
                  return await sendMessage(content, steer, page);
                } catch (e) {
                  message.error(e instanceof Error ? e.message : '消息尚未送达');
                  return false;
                }
              }}
            />
          </>
        ) : phase === 'error' ? (
          <div className="page-error">
            {notice}
            <button className="rg-btn" onClick={() => setRetry((v) => v + 1)}>
              重新连接
            </button>
          </div>
        ) : (
          <p role="status">正在打开企业对话…</p>
        )}
      </Drawer>
    </>
  );
}
