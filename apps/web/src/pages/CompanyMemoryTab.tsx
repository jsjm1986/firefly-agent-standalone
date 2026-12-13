/**
 * AI 经营记忆管理页签（/settings?tab=memory）：
 * - 可视化展示企业级长期经营偏好、选国客群规则、报价账期红线与邮件风格；
 * - 支持手动新增/删除，以及一键触发「整理近期对话记忆」（Dreaming 跨线程沉淀）。
 */
import { useCallback, useEffect, useState } from 'react';
import { App } from 'antd';
import { apiRequest } from '../api/client';
import { formatFullTime } from '../utils/time';

type MemoryCategory = 'market_preference' | 'pricing_terms' | 'outreach_style' | 'learned_rule';

type MemoryItem = {
  id: string;
  category: MemoryCategory;
  content: string;
  source: 'user' | 'flush' | 'dream';
  updatedAt: string;
};

type MemorySnapshot = {
  items: MemoryItem[];
  lastDreamAt: string | null;
  updatedAt: string | null;
};

const CATEGORY_OPTIONS: Array<{ value: MemoryCategory; label: string; placeholder: string }> = [
  {
    value: 'market_preference',
    label: '选国与客群偏好',
    placeholder: '例如：优先开发马来西亚、印尼电网 EPC 买家，暂不做越南国内标',
  },
  {
    value: 'pricing_terms',
    label: '报价与账期红线',
    placeholder: '例如：报价统一用 FOB 上海，不接受 OA 90 天账期，起订量 500 件',
  },
  {
    value: 'outreach_style',
    label: '邮件与沟通风格',
    placeholder: '例如：开发信简洁专业，直奔技术规格、认证和交期，避免客套废话',
  },
  {
    value: 'learned_rule',
    label: '已验证经验与规则',
    placeholder: '例如：U120B 10 件木箱毛重约 68kg / 0.18m³，报价试算按此口径',
  },
];

const CATEGORY_LABELS: Record<MemoryCategory, string> = {
  market_preference: '选国与客群偏好',
  pricing_terms: '报价与账期红线',
  outreach_style: '邮件与沟通风格',
  learned_rule: '已验证经验与规则',
};

const SOURCE_LABELS: Record<MemoryItem['source'], string> = {
  user: '对话/手动记住',
  flush: '压缩自动沉淀',
  dream: '对话整理提炼',
};

export function CompanyMemoryTab({ companyId, canWrite }: { companyId: string; canWrite: boolean }) {
  const { message } = App.useApp();
  const [snapshot, setSnapshot] = useState<MemorySnapshot>({ items: [], lastDreamAt: null, updatedAt: null });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [category, setCategory] = useState<MemoryCategory>('market_preference');
  const [content, setContent] = useState('');
  const [saving, setSaving] = useState(false);
  const [dreaming, setDreaming] = useState(false);
  const [deletingId, setDeletingId] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await apiRequest<MemorySnapshot>(`/companies/${encodeURIComponent(companyId)}/memory`);
      setSnapshot(data);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '加载企业经营记忆失败');
    } finally {
      setLoading(false);
    }
  }, [companyId]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleAdd = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = content.trim();
    if (!canWrite || saving || trimmed.length < 4) return;
    setSaving(true);
    try {
      const res = await apiRequest<{ snapshot: MemorySnapshot }>(`/companies/${encodeURIComponent(companyId)}/memory`, {
        method: 'POST',
        body: { category, content: trimmed },
      });
      setSnapshot(res.snapshot);
      setContent('');
      message.success('已写入企业长期经营记忆');
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '保存记忆失败');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (itemId: string) => {
    if (!canWrite || deletingId) return;
    setDeletingId(itemId);
    try {
      const res = await apiRequest<{ snapshot: MemorySnapshot }>(
        `/companies/${encodeURIComponent(companyId)}/memory/${encodeURIComponent(itemId)}`,
        { method: 'DELETE' },
      );
      setSnapshot(res.snapshot);
      message.success('已删除该条记忆');
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '删除记忆失败');
    } finally {
      setDeletingId('');
    }
  };

  const handleDream = async () => {
    if (!canWrite || dreaming) return;
    setDreaming(true);
    try {
      const res = await apiRequest<{ message?: string; snapshot: MemorySnapshot }>(
        `/companies/${encodeURIComponent(companyId)}/memory/dream`,
        { method: 'POST', body: {} },
      );
      setSnapshot(res.snapshot);
      message.success(res.message || '已完成对话记忆整理');
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '整理记忆失败');
    } finally {
      setDreaming(false);
    }
  };

  const currentPlaceholder = CATEGORY_OPTIONS.find((opt) => opt.value === category)?.placeholder ?? '';

  return (
    <div className="hs-grid">
      <section className="hs-block">
        <div className="hs-block-head">
          <div>
            <h2>AI 长期经营记忆（{snapshot.items.length} / 24 条）</h2>
            <p>
              这里的偏好与红线会自动注入「外贸主对话」、各详情页「页面协助」及自动托管任务，跨会话持续生效。
              {snapshot.lastDreamAt ? ` 上次自动整理：${formatFullTime(snapshot.lastDreamAt)}。` : ''}
            </p>
          </div>
          {canWrite ? (
            <button type="button" className="rg-btn rg-btn-sm" disabled={dreaming} onClick={() => void handleDream()}>
              {dreaming ? '正在整理…' : '立即整理近期对话记忆'}
            </button>
          ) : null}
        </div>

        {canWrite ? (
          <form onSubmit={(event) => void handleAdd(event)} style={{ marginBottom: 16 }}>
            <div className="hs-form-grid">
              <label className="hs-field">
                记忆分类
                <select value={category} onChange={(e) => setCategory(e.target.value as MemoryCategory)} disabled={saving}>
                  {CATEGORY_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="hs-field" style={{ gridColumn: 'span 2' }}>
                长期规则或偏好（4–180 字）
                <input
                  value={content}
                  onChange={(e) => setContent(e.target.value)}
                  placeholder={currentPlaceholder}
                  maxLength={180}
                  disabled={saving}
                  required
                  minLength={4}
                />
              </label>
            </div>
            <div className="hs-footer">
              <button type="submit" className="rg-btn rg-btn-primary rg-btn-sm" disabled={saving || content.trim().length < 4}>
                {saving ? '正在记住…' : '记住这条规则'}
              </button>
              <span className="settings-note">平时在主对话里直接说「记住：……」也会自动写入此表。</span>
            </div>
          </form>
        ) : null}

        {loading ? (
          <p className="settings-note">正在读取企业经营记忆…</p>
        ) : error ? (
          <div className="page-error">
            <p>{error}</p>
            <button type="button" className="rg-btn rg-btn-sm" onClick={() => void load()}>
              重试
            </button>
          </div>
        ) : snapshot.items.length === 0 ? (
          <p className="settings-note">
            暂未保存长期经营记忆。在上方添加一条规则，或在主对话中吩咐「记住：以后只开发马来西亚 EPC 买家、统一报 FOB 上海」。
          </p>
        ) : (
          <table className="hs-table">
            <thead>
              <tr>
                <th style={{ width: 132 }}>分类</th>
                <th>规则与偏好内容</th>
                <th style={{ width: 112 }}>来源</th>
                <th style={{ width: 148 }} className="hs-num">
                  更新时间
                </th>
                {canWrite ? <th style={{ width: 72, textAlign: 'right' }}>操作</th> : null}
              </tr>
            </thead>
            <tbody>
              {snapshot.items.map((item) => (
                <tr key={item.id}>
                  <td>
                    <span className="ap-tag">{CATEGORY_LABELS[item.category] ?? item.category}</span>
                  </td>
                  <td>{item.content}</td>
                  <td style={{ color: 'var(--muted)', fontSize: 12 }}>{SOURCE_LABELS[item.source] ?? item.source}</td>
                  <td className="hs-num" style={{ color: 'var(--muted)', fontSize: 12 }}>
                    {formatFullTime(item.updatedAt)}
                  </td>
                  {canWrite ? (
                    <td style={{ textAlign: 'right' }}>
                      <button
                        type="button"
                        className="rg-btn rg-btn-sm"
                        disabled={deletingId === item.id}
                        onClick={() => void handleDelete(item.id)}
                      >
                        {deletingId === item.id ? '删除中' : '删除'}
                      </button>
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
