/**
 * 工作区聚合快照入口：POST /api/v1/workspace/open（服务端仅此 POST 形态）。
 * 确定性页面（集成/邮箱设置）从这里解析当前公司 id，再访问公司级 REST。
 */
import { useCallback, useEffect, useState } from 'react';
import { asString, pick } from '../utils/parse';
import { apiRequest, getToken, notifyUnauthorized } from './client';

/** 从鉴权资料接口下载原件，供资料库和会话内复核复用。 */
export async function downloadSourceOriginal(basePath: string, sourceId: string, title: string): Promise<void> {
  const token = getToken();
  const response = await fetch(`/api/v1${basePath}/${encodeURIComponent(sourceId)}/original`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  if (response.status === 401) notifyUnauthorized();
  if (!response.ok) throw new Error('原件暂时无法读取，请稍后重试');
  const url = URL.createObjectURL(await response.blob());
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = title.split(/[\\/]/).at(-1) ?? title;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 解析工作区聚合快照中的当前公司 id（无公司时为空串）。 */
export function companyIdOfWorkspace(payload: unknown): string {
  return asString(pick(pick(payload, 'company'), 'id'));
}

/** 拉取一次工作区快照并解析公司 id；无公司或接口失败落入错误态。 */
export function useWorkspaceCompanyId() {
  const [companyId, setCompanyId] = useState('');
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorText, setErrorText] = useState('');

  const load = useCallback(async () => {
    setState('loading');
    try {
      const workspace = await apiRequest('/workspace/open', {
        method: 'POST',
        body: { companyId: new URLSearchParams(window.location.search).get('company') ?? undefined },
      });
      const id = companyIdOfWorkspace(workspace);
      if (!id) throw new Error('尚未建立企业工作区，请先在对话中完善企业资料');
      setCompanyId(id);
      setState('ready');
    } catch (cause) {
      setErrorText(cause instanceof Error ? cause.message : '工作区加载失败');
      setState('error');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return { companyId, state, errorText, reload: load };
}
