import { App, Input, Modal } from 'antd';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { apiRequest, apiUpload } from '../api/client';
import { validateAttachment, ALLOWED_EXTENSIONS } from '../conversation/Composer';
import { conversationUrl } from '../WorkspaceScope';
import { useBench } from './state';

export function Materials({ onClose }: { onClose: () => void }) {
  const { id, data } = useBench();
  const { message } = App.useApp();
  const navigate = useNavigate();
  const [file, setFile] = useState<File>();
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit() {
    if (busy) return;
    if (!file && !url.trim()) {
      setError('请选择一份资料或填写企业官网。');
      return;
    }
    if (file) {
      const problem = validateAttachment(file);
      if (problem) {
        setError(problem);
        return;
      }
    }
    setBusy(true);
    setError('');
    try {
      const { thread } = await apiRequest<{ thread: { id: string; companyId: string } }>('/threads', {
        method: 'POST',
        body: { kind: 'main', companyId: id, reuse: true },
      });
      if (thread.companyId !== id) throw new Error('企业与对话不匹配，请重新选择。');
      const base = '/threads/' + thread.id + '/materials';
      if (file) {
        const form = new FormData();
        form.append('file', file, file.name);
        await apiUpload(base, form);
      } else await apiRequest(base + '/url', { method: 'POST', body: { url: url.trim() } });
      message.success('资料已提交，请在主对话中核对解析进度与补充问题。');
      onClose();
      navigate(conversationUrl(id, thread.id));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title="导入企业资料 / 官网"
      open
      onCancel={onClose}
      closable={!busy}
      mask={{ closable: !busy }}
      cancelButtonProps={{ disabled: busy }}
      onOk={submit}
      confirmLoading={busy}
      okText="提交 AI 整理"
      cancelText="取消"
    >
      <p>将资料关联至「{data?.company.name}」。多份资料可打包成 ZIP，单次最多 25 MB。</p>
      <input
        type="file"
        aria-label="企业资料文件"
        accept={[...ALLOWED_EXTENSIONS].join(',')}
        disabled={busy || !!url.trim()}
        onChange={(e) => setFile(e.target.files?.[0])}
      />
      <p>或填写企业官网</p>
      <Input
        type="url"
        aria-label="企业官网"
        placeholder="https://…"
        value={url}
        disabled={busy || !!file}
        onChange={(e) => setUrl(e.target.value)}
      />
      <p>整理后可查看来源，逐项核对、补充或稍后处理。未经确认的信息不会直接用于对外承诺。</p>
      {error && <p role="alert">{error}</p>}
    </Modal>
  );
}
