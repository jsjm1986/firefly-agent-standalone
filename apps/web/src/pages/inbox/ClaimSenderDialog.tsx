/**
 * 认领未归属发件邮箱弹窗（MailCenterBar 与未归属渠道视图共用）：
 * 支持「归入已有客户」或「新建客户档案」，后端自动导入并翻译该发件人历史来信。
 */
import { LinkOutlined, UserAddOutlined } from '@ant-design/icons';
import { App, Button, Input, Modal, Select, Space } from 'antd';
import { useEffect, useMemo, useState } from 'react';
import type { InboxCustomer } from '../../api/inbox';
import { claimUnmatchedSender } from '../../api/mail-center';

export function ClaimSenderDialog({
  companyId,
  email,
  customers,
  onClose,
  onClaimed,
}: {
  companyId: string;
  /** 非空时弹窗打开。 */
  email: string;
  customers: InboxCustomer[];
  onClose: () => void;
  onClaimed: (customerId: string) => void;
}) {
  const { message } = App.useApp();
  const [claimMode, setClaimMode] = useState<'EXISTING_CUSTOMER' | 'NEW_CUSTOMER'>('NEW_CUSTOMER');
  const [claimCustomerId, setClaimCustomerId] = useState<string | undefined>(undefined);
  const [claimLegalName, setClaimLegalName] = useState('');
  const [claimCountry, setClaimCountry] = useState('US');
  const [claiming, setClaiming] = useState(false);

  useEffect(() => {
    if (!email) return;
    setClaimMode(customers.length > 0 ? 'EXISTING_CUSTOMER' : 'NEW_CUSTOMER');
    setClaimCustomerId(undefined);
    setClaimLegalName('');
    setClaimCountry('US');
    setClaiming(false);
  }, [email, customers.length]);

  const customerOptions = useMemo(
    () =>
      customers.map((c) => ({
        value: c.id,
        label: c.countryCode ? `${c.legalName} (${c.countryCode})` : c.legalName,
      })),
    [customers],
  );

  const submitClaim = async () => {
    if (!email) return;
    if (claimMode === 'EXISTING_CUSTOMER' && !claimCustomerId) {
      message.warning('请选择要关联的已有客户');
      return;
    }
    setClaiming(true);
    try {
      const res = await claimUnmatchedSender(companyId, {
        email,
        mode: claimMode,
        ...(claimMode === 'EXISTING_CUSTOMER' ? { customerId: claimCustomerId } : {}),
        ...(claimMode === 'NEW_CUSTOMER' && claimLegalName.trim() ? { legalName: claimLegalName.trim() } : {}),
        ...(claimMode === 'NEW_CUSTOMER' ? { countryCode: claimCountry || 'US' } : {}),
      });
      const imported = res.importedMessages ?? 0;
      const translated = res.translatedMessages ?? 0;
      const actionNote =
        imported > 0
          ? `，已自动导入 ${imported} 封来信${translated > 0 ? `并译为中文（${translated} 封）` : ''}`
          : '，下次同步将自动归入该客户';
      message.success(
        res.createdCustomer
          ? `已新建「${res.legalName}」并绑定 ${res.email}${actionNote}`
          : `已将 ${res.email} 绑定到「${res.legalName}」${actionNote}`,
      );
      onClose();
      onClaimed(res.customerId);
    } catch (error) {
      message.error(error instanceof Error ? error.message : '认领发件人失败');
    } finally {
      setClaiming(false);
    }
  };

  return (
    <Modal
      open={Boolean(email)}
      title="认领未归属发件邮箱"
      okText="确认认领"
      cancelText="取消"
      confirmLoading={claiming}
      onOk={() => void submitClaim()}
      onCancel={onClose}
      destroyOnHidden
    >
      <div className="mc-claim-modal">
        <p className="mc-claim-desc">
          发件邮箱：<strong>{email}</strong>。认领后系统会自动将该发件人已同步的历史来信归入客户会话并译为中文。
        </p>
        <Space size={8} className="mc-claim-mode">
          <Button
            size="small"
            type={claimMode === 'EXISTING_CUSTOMER' ? 'primary' : 'default'}
            icon={<LinkOutlined />}
            onClick={() => setClaimMode('EXISTING_CUSTOMER')}
          >
            归入已有客户
          </Button>
          <Button
            size="small"
            type={claimMode === 'NEW_CUSTOMER' ? 'primary' : 'default'}
            icon={<UserAddOutlined />}
            onClick={() => setClaimMode('NEW_CUSTOMER')}
          >
            新建客户档案
          </Button>
        </Space>

        {claimMode === 'EXISTING_CUSTOMER' ? (
          <div className="mc-claim-field">
            <label>选择已有客户</label>
            <Select
              showSearch
              optionFilterProp="label"
              placeholder="搜索客户名称"
              style={{ width: '100%' }}
              value={claimCustomerId}
              onChange={setClaimCustomerId}
              options={customerOptions}
            />
          </div>
        ) : (
          <div className="mc-claim-new-grid">
            <div className="mc-claim-field">
              <label>客户公司名称（留空则按邮箱域名自动命名）</label>
              <Input placeholder="例如：Nordic Grid Supply AB" value={claimLegalName} onChange={(e) => setClaimLegalName(e.target.value)} />
            </div>
            <div className="mc-claim-field">
              <label>国家代码</label>
              <Input
                placeholder="US / DE / BR / VN"
                maxLength={8}
                value={claimCountry}
                onChange={(e) => setClaimCountry(e.target.value.toUpperCase())}
              />
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
