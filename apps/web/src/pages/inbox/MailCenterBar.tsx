/**
 * 邮件中心顶部极简邮箱状态细带（36px 紧凑单行）：
 * - 统一展示 SMTP/IMAP、Zoho 或未连接状态、今日配额（tabular-nums）、预热/熔断与待批示计数；
 * - 仅在有未归属发件人或同步异常时展开轻量提醒条，不占用多余垂直空间；
 * - 未归属发件人支持弹窗一键「归入已有客户」或「新建客户档案」（后端自动导入并翻译历史来信）。
 */
import { AlertOutlined, EditOutlined, SettingOutlined, SyncOutlined } from '@ant-design/icons';
import { App, Button } from 'antd';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { InboxCustomer } from '../../api/inbox';
import { syncMailCenter, type MailCenterStatus } from '../../api/mail-center';
import { ClaimSenderDialog } from './ClaimSenderDialog';
import { formatSmartTime } from '../../utils/time';

export type MailCenterBarProps = {
  companyId: string;
  status: MailCenterStatus | null;
  loadingStatus: boolean;
  customers: InboxCustomer[];
  scopedSettingsUrl: string;
  scopedApprovalsUrl: string;
  onComposeNew: () => void;
  onSynced: () => void;
  onClaimedCustomer: (customerId: string) => void;
};

export function MailCenterBar({
  companyId,
  status,
  loadingStatus,
  customers,
  scopedSettingsUrl,
  scopedApprovalsUrl,
  onComposeNew,
  onSynced,
  onClaimedCustomer,
}: MailCenterBarProps) {
  const { message } = App.useApp();
  const [syncing, setSyncing] = useState(false);
  const [syncBanner, setSyncBanner] = useState('');
  const [claimEmail, setClaimEmail] = useState('');
  const [showAllUnmatched, setShowAllUnmatched] = useState(false);

  const mailbox = status?.mailbox;
  const unmatched = status?.unmatchedSenders ?? [];
  const visibleUnmatched = showAllUnmatched ? unmatched : unmatched.slice(0, 3);

  const handleSync = async () => {
    setSyncing(true);
    setSyncBanner('');
    try {
      const res = await syncMailCenter(companyId);
      const summary = [
        `新收 ${res.imported} 封`,
        res.translated > 0 ? `译为中文 ${res.translated} 封` : '',
        res.unmatched > 0 ? `未归属 ${res.unmatched} 封` : '',
        res.failed > 0 ? `失败 ${res.failed} 封` : '',
      ]
        .filter(Boolean)
        .join(' · ');
      setSyncBanner(`同步完成：${summary}`);
      message.success(`同步完成：${summary}`);
      onSynced();
    } catch (error) {
      const text = error instanceof Error ? error.message : '收件箱同步失败';
      setSyncBanner(text);
      message.error(text);
    } finally {
      setSyncing(false);
    }
  };

  return (
    <section className="mc-strip" aria-label="企业邮箱收发状态">
      <div className="mc-strip-main">
        <div className="mc-strip-left">
          <span
            className={`mc-status-dot ${mailbox?.connected ? (mailbox.circuitOpen ? 'is-alert' : 'is-live') : 'is-off'}`}
            aria-hidden="true"
          />
          {loadingStatus && !mailbox ? (
            <span className="mc-strip-muted">正在读取邮箱状态…</span>
          ) : mailbox?.simulation ? (
            <strong className="mc-strip-addr">模拟外发 · 不会联系客户</strong>
          ) : mailbox?.connected ? (
            <>
              <strong className="mc-strip-addr">{mailbox.senderEmail || '已连接企业邮箱'}</strong>
              <span className="mc-strip-sep" aria-hidden="true" />
              <span className="mc-strip-muted">{mailbox.provider === 'ZOHO' ? 'Zoho' : 'SMTP/IMAP'}</span>
              {mailbox.circuitOpen ? (
                <span className="mc-strip-alert">
                  <AlertOutlined /> 已自动停发：{mailbox.circuitReason || '退信率偏高'}
                </span>
              ) : null}
            </>
          ) : (
            <>
              <strong className="mc-strip-addr">未绑定企业邮箱</strong>
              <span className="mc-strip-muted">绑定后可一键同步来信并直发邮件，当前可体验 AI 写作与复制</span>
            </>
          )}

          {mailbox ? (
            <>
              <span className="mc-strip-sep" aria-hidden="true" />
              <span className="mc-strip-metric" title="今日已发邮件数 / 当前有效日上限">
                今日{' '}
                <strong className="mc-tabular">
                  {mailbox.sentToday}/{mailbox.effectiveDailyCap}
                </strong>
                {mailbox.warmupEnabled && mailbox.warmupDay ? `（预热第 ${mailbox.warmupDay} 天）` : ''}
              </span>
              {mailbox.lastSyncAt ? <span className="mc-strip-muted mc-tabular">同步 {formatSmartTime(mailbox.lastSyncAt)}</span> : null}
              {(status?.pendingApprovalsCount ?? 0) > 0 ? (
                <Link to={scopedApprovalsUrl} className="mc-metric-link">
                  待批示 {status!.pendingApprovalsCount}
                </Link>
              ) : null}
            </>
          ) : null}
        </div>

        <div className="mc-strip-actions">
          {mailbox?.connected && mailbox.imapReady && status?.canWrite ? (
            <Button size="small" type="text" icon={<SyncOutlined spin={syncing} />} loading={syncing} onClick={() => void handleSync()}>
              同步收件箱
            </Button>
          ) : null}
          <Link to={scopedSettingsUrl} className="mc-strip-link">
            <SettingOutlined /> {mailbox?.connected ? '邮箱设置' : '绑定邮箱'}
          </Link>
          {status?.canWrite !== false ? (
            <Button size="small" type="primary" icon={<EditOutlined />} onClick={onComposeNew}>
              写新邮件
            </Button>
          ) : null}
        </div>
      </div>

      {syncBanner ? (
        <div className="mc-strip-sub" role="status">
          <span>{syncBanner}</span>
          <button type="button" className="inbox-text-action" onClick={() => setSyncBanner('')}>
            关闭
          </button>
        </div>
      ) : null}

      {mailbox?.lastError ? (
        <div className="mc-strip-sub is-warn" role="alert">
          <span>邮箱同步提示：{mailbox.lastError}</span>
          <Link to={scopedSettingsUrl} className="inbox-text-action">
            前往排查
          </Link>
        </div>
      ) : null}

      {unmatched.length > 0 ? (
        <div className="mc-unmatched-strip">
          <span className="mc-unmatched-label">
            未归属来信 <strong className="mc-tabular">{unmatched.length}</strong>
          </span>
          <div className="mc-unmatched-chips">
            {visibleUnmatched.map((item) => (
              <span key={item.address} className="mc-unmatched-chip">
                <span className="mc-unmatched-addr">{item.address}</span>
                <span className="mc-tabular">({item.count})</span>
                <button type="button" className="inbox-text-action" onClick={() => setClaimEmail(item.address)}>
                  认领
                </button>
              </span>
            ))}
            {unmatched.length > 3 ? (
              <button type="button" className="inbox-text-action" onClick={() => setShowAllUnmatched((v) => !v)}>
                {showAllUnmatched ? '收起' : `其余 ${unmatched.length - 3} 个`}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      <ClaimSenderDialog
        companyId={companyId}
        email={claimEmail}
        customers={customers}
        onClose={() => setClaimEmail('')}
        onClaimed={(customerId) => {
          onSynced();
          onClaimedCustomer(customerId);
        }}
      />
    </section>
  );
}
