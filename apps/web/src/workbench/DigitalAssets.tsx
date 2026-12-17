import { App, Modal } from 'antd';
import { useState, useEffect } from 'react';
import { assetCategories, type DigitalAsset } from '@firefly/shared';
import { apiRequest } from '../api/client';
import { useBench } from './state';

const blank: DigitalAsset = { type: assetCategories[0], name: '', address: '', note: '', revision: 0, inactive: false };
export function DigitalAssets() {
  const { id, write, go } = useBench();
  const { message } = App.useApp();
  const [rows, setRows] = useState<DigitalAsset[]>();
  const [entry, edit] = useState<DigitalAsset>();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [version, refresh] = useState(0);
  const url = '/companies/' + id + '/digital-assets';
  useEffect(() => {
    const ctrl = new AbortController();
    setError('');
    void apiRequest<{ items: DigitalAsset[] }>(url, { signal: ctrl.signal })
      .then((result) => {
        if (!ctrl.signal.aborted) setRows(result.items);
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setError(e.message);
      });
    return () => ctrl.abort();
  }, [url, version]);
  async function save() {
    if (!entry || !write || saving) return;
    if (!entry.name.trim() || !entry.address.trim()) return void message.warning('请补充资产名称和公开网址或账号');
    setSaving(true);
    try {
      await apiRequest(url, { method: 'PUT', body: entry });
      message.success(entry.inactive ? '档案已停用，实际通道不受影响' : '已归档，未变更通道授权');
      edit(undefined);
      refresh((n) => n + 1);
    } catch (e) {
      message.error((e as Error).message);
      refresh((n) => n + 1);
    } finally {
      setSaving(false);
    }
  }
  return (
    <main className="wb-page wb-ui space-y-4">
      <nav className="flex items-center overflow-x-auto gap-3 border-b">
        <button className="sub-tab" onClick={() => go('/knowledge')}>
          企业全景画像
        </button>
        <span className="sub-tab active">海外数字资产</span>
        <button className="sub-tab" onClick={() => go('/content')}>
          内容与素材库
        </button>
        <button className="sub-tab" onClick={() => go('/hosting')}>
          配置收发通道
        </button>
      </nav>
      <section className="panel overflow-hidden">
        <div className="flex flex-wrap gap-3 justify-between items-center p-5 border-b">
          <div>
            <h2 className="font-bold text-[15px]">企业海外数字资产归档</h2>
            <p className="wb-muted">统一登记独立站、平台店铺、社媒主页、业务号和邮箱。归档不会授予访问或发送权限。</p>
          </div>
          <button className="btn-primary" disabled={!write} onClick={() => edit(blank)}>
            + 归档新数字资产
          </button>
        </div>
        {error ? (
          <p role="alert" className="p-5">
            {error}{' '}
            <button className="btn-outline" onClick={() => refresh((n) => n + 1)}>
              重试
            </button>
          </p>
        ) : !rows?.length ? (
          <p className="p-5 wb-muted">{rows ? '暂无档案，可先登记一个企业公开主页。' : '正在读取档案…'}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="ent-table wb-assets">
              <thead>
                <tr>
                  {['资产类别', '资产名称', '链接 / 账号', '状态', '运营备注', '操作'].map((v) => (
                    <th key={v}>{v}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((a) => (
                  <tr key={a.type + a.address}>
                    <td>
                      <span className="tag tag-blue">{a.type}</span>
                    </td>
                    <td>{a.name}</td>
                    <td>
                      {/^https?:\/\//i.test(a.address) ? (
                        <a href={a.address} className="text-[var(--accent)]" target="_blank" rel="noopener noreferrer">
                          {a.address}
                        </a>
                      ) : (
                        a.address
                      )}
                    </td>
                    <td>{a.inactive ? '档案已停用' : '已归档 · 状态待核'}</td>
                    <td>{a.note || '—'}</td>
                    <td>
                      <button className="btn-outline" disabled={!write} onClick={() => edit(a)}>
                        编辑档案
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <Modal
        title={entry?.revision ? '编辑数字资产档案' : '归档企业海外数字资产'}
        open={!!entry}
        okText={entry?.revision ? '保存更改' : '确认归档'}
        cancelText="取消"
        onOk={save}
        confirmLoading={saving}
        onCancel={() => !saving && edit(undefined)}
      >
        {entry && (
          <div className="wb-ui space-y-3">
            <label className="block">
              资产类别
              <select
                className="input-box"
                value={entry.type}
                disabled={!!entry.revision}
                onChange={(e) => edit({ ...entry, type: e.target.value as DigitalAsset['type'] })}
              >
                {assetCategories.map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
            </label>
            <label className="block">
              资产名称
              <input className="input-box" maxLength={100} value={entry.name} onChange={(e) => edit({ ...entry, name: e.target.value })} />
            </label>
            <label className="block">
              网址 / 账号
              <input
                className="input-box"
                maxLength={400}
                value={entry.address}
                disabled={!!entry.revision}
                placeholder={
                  entry.type === 'WhatsApp 官号' ? '+ 国家码和号码' : entry.type === '企业域名邮箱' ? 'sales@example.com' : 'https://…'
                }
                onChange={(e) => edit({ ...entry, address: e.target.value })}
              />
            </label>
            <label className="block">
              备注说明
              <input className="input-box" maxLength={400} value={entry.note} onChange={(e) => edit({ ...entry, note: e.target.value })} />
            </label>
            {!!entry.revision && (
              <label className="block">
                <input type="checkbox" checked={entry.inactive} onChange={(e) => edit({ ...entry, inactive: e.target.checked })} />{' '}
                停用档案，保留历史。更换地址请另建档案。
              </label>
            )}
            <p className="wb-muted">只填公开信息，请勿录入密码、密钥或含登录凭证的链接。</p>
          </div>
        )}
      </Modal>
    </main>
  );
}
