import { App, Button } from 'antd';
import { useState } from 'react';
import { apiRequest } from '../api/client';

type EmailPreview = { from: string; to: string; subject: string; body: string };

export function ReviewedEmailButton({
  draftId,
  kind,
  onSent,
  onError,
}: {
  draftId: string;
  kind: 'outreach' | 'reply';
  onSent: () => void;
  onError?: () => void;
}) {
  const { message, modal } = App.useApp();
  const [loading, setLoading] = useState(false);

  const previewEmail = async () => {
    setLoading(true);
    const base = `/${kind === 'outreach' ? 'outreach-drafts' : 'reply-drafts'}/${encodeURIComponent(draftId)}`;
    try {
      const preview = await apiRequest<EmailPreview>(`${base}/email-preview`);
      modal.confirm({
        title: '确认用企业邮箱发送',
        content: (
          <div>
            <p>发件人 {preview.from}</p>
            <p>收件人 {preview.to}</p>
            <p>{preview.subject || '（无主题）'}</p>
            <div className="rg-draft-body" style={{ maxHeight: '35vh', overflow: 'auto' }}>
              {preview.body}
            </div>
          </div>
        ),
        okText: '确认发送',
        cancelText: '返回草稿',
        autoFocusButton: 'cancel',
        onOk: async () => {
          try {
            await apiRequest(`${base}/send-email`, { method: 'POST', body: preview });
            message.success('已取得企业邮箱发送回执');
            onSent();
          } catch (error) {
            message.error(error instanceof Error ? error.message : '暂未取得发送结果');
            onError?.();
          }
        },
      });
    } catch (error) {
      message.error(error instanceof Error ? error.message : '邮件预览加载失败');
    } finally {
      setLoading(false);
    }
  };

  return (
    <Button size="small" loading={loading} onClick={() => void previewEmail()}>
      使用企业邮箱发送
    </Button>
  );
}
