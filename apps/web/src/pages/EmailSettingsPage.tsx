/**
 * 企业邮箱设置独立子页（/email-settings）。
 *
 * 该路径是 Zoho OAuth 回调的固定落地地址（服务端 callbackRedirect 写死 /email-settings），
 * 授权成败经 ?emailConnected=1 / ?emailError=… 传入，由 EmailConnectionPanel 消费。
 * 公司 id 取自 POST /api/v1/workspace/open 聚合快照。
 */
import { MailOutlined } from '@ant-design/icons';
import { useWorkspaceCompanyId } from '../api/workspace';
import { EmailConnectionPanel } from './EmailConnectionPanel';
import { PageShell } from './PageShell';

export function EmailSettingsPage() {
  const { companyId, state, errorText, reload } = useWorkspaceCompanyId();

  return (
    <PageShell title="企业邮箱" subtitle="登记企业域名、完成域名保护与 Zoho 授权后，邮件收发进入统一会话时间线。">
      {state === 'loading' ? (
        <div className="context-skeleton page-skeleton">
          <span />
          <span />
          <span />
        </div>
      ) : null}
      {state === 'error' ? (
        <div className="page-error">
          <MailOutlined />
          <p>{errorText}</p>
          <button type="button" className="rg-btn rg-btn-sm" onClick={() => void reload()}>
            重试
          </button>
        </div>
      ) : null}
      {state === 'ready' && companyId ? <EmailConnectionPanel companyId={companyId} /> : null}
    </PageShell>
  );
}
