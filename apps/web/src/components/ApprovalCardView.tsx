/**
 * 审批卡视图：流内审批项（approval.request 事件）与注册表 ApprovalCard 组件共用。
 *
 * 决策走契约 REST：POST /api/v1/approvals/:id/decision { decision, edits? }。
 * 风险级别 external（对外副作用）使用更强的警示呈现。
 */
import { CheckOutlined, CloseOutlined, ExclamationCircleOutlined, SafetyOutlined } from '@ant-design/icons';
import { App } from 'antd';
import { useState } from 'react';
import { ApiError, apiRequest } from '../api/client';
import { RISK_ZH, TOOL_ZH } from '../utils/zh';

export type ApprovalCardViewProps = {
  approvalId: string;
  title?: string;
  tool?: string;
  description: string;
  args?: unknown;
  riskLevel: 'write' | 'external';
  payloadPreview?: string;
  decision?: 'approved' | 'rejected' | 'edited';
  /** 决策成功后的回调（流内用于乐观更新）。 */
  onDecided?: (decision: 'approved' | 'rejected') => void;
};

const HIDDEN_ARG_KEYS = new Set([
  'companyId',
  'companyName',
  'quoteId',
  'versionId',
  'customerId',
  'channelId',
  'conversationId',
  'draftId',
  'opportunityId',
  'idempotencyKey',
  'targetMarketId',
  'reportId',
  'analysisId',
  'marketAnalysisId',
  'jobId',
  'runId',
  'frontierKey',
  'prospectId',
  'profileVersionId',
  'orderId',
]);

const ARG_KEY_ZH: Record<string, string> = {
  type: '单证类型',
  orderRef: '订单号',
  shipmentRef: '出运号',
  packages: '件数',
  grossKg: '毛重 (kg)',
  netKg: '净重 (kg)',
  marks: '唛头',
  terms: '合同条款',
  bank: '收款银行',
  productName: '产品名称',
  product: '产品',
  hsCode: '海关编码 (HS)',
  currency: '币种',
  unit: '计价单位',
  exwUnitPrice: '单位成本（不含利）',
  defaultMarginPct: '建议毛利率 (%)',
  moq: '最小起订量',
  leadTime: '交货周期',
  paymentTerms: '付款方式',
  loadingPort: '起运港',
  unitsPerPackage: '每箱数量',
  packageGrossKg: '单箱毛重 (kg)',
  packageNetKg: '单箱净重 (kg)',
  packageCbm: '单箱体积 (m³)',
  countryCode: '目标国家',
  countries: '目标国家',
  addCountries: '新增目标国',
  removeCountries: '移除国家',
  excludeCountries: '排除国家',
  rolloutMode: '拓展模式',
  action: '操作类型',
  enabled: '是否启用',
  mode: '托管模式',
  dailySendCap: '每日发信上限',
  to: '收件人',
  subject: '邮件主题',
  note: '备注说明',
  text: '补充说明',
  url: '网址',
  term: '贸易条款',
  incoterm: '贸易条款',
  quantity: '数量',
  unitCost: '单价成本',
  freight: '国际运费',
  marginPct: '目标毛利率 (%)',
  validUntil: '有效期至',
  attachPdf: '附带 PDF 单证',
  documentType: '附带单证',
  goods: '货物明细',
  packingIncluded: '含出口包装',
  floorUnitPrice: '最低售价地板',
  beneficiary: '受益人',
  bankName: '开户行',
  swift: 'SWIFT/BIC',
  account: '收款账号',
  extra: '补充行',
  margin: '毛利',
  payment: '付款条件',
  notes: '备注',
  validDays: '有效天数',
  originCharges: '起运港费用',
  insuranceRate: '保险费率 (%)',
  insurancePremium: '保费',
  destinationPort: '目的港/地',
  serviceScope: '服务范围',
  confirmation: '订单确认依据',
  shipDueAt: '出运期限',
  paymentDueAt: '收款期限',
  repurchaseAt: '复购提醒',
  reason: '理由',
  reference: '参考号/水单号',
  occurredOn: '发生日期',
  amount: '金额',
  final: '是否最后一批',
  items: '货物行明细',
  decisions: '批量决议',
  externalReference: '外部单号',
  executionNote: '执行备注',
  body: '正文内容',
  localizedText: '外语正文',
  chineseText: '中文原文',
  regenerate: '重新生成',
  customerName: '客户',
  payload: '完整载荷',
  description: '产品描述',
  quantityUnit: '数量单位',
  source: '依据来源',
  preview: '仅预览不入库',
  rows: '客户行',
};

const VALUE_ZH: Record<string, string> = {
  QUOTATION: '正式报价单',
  PI: '形式发票 (PI)',
  INVOICE: '商业发票 (CI)',
  PACKING: '装箱单 (PL)',
  CONTRACT: '销售合同',
  SUPERVISED_BATCH: '我批了才发（L1）',
  FULL_AUTOPILOT: '全自动（L3）',
  L0_ADVISORY: '只提建议（L0）',
  L1_DRAFT_REVIEW: '我批了才发（L1）',
  L2_WHITELIST_AUTO: '信任国家自动发（L2）',
  L3_FULL_AUTO: '全自动（L3）',
  GLOBAL_AUTO: '全球自动滚动拓展',
  CURATED_LIST: '指定国家清单',
};

export function cleanApprovalDescription(raw: string): string {
  return raw
    .replace(/^即将执行(?:写|对外)操作：[a-z0-9_]+——/i, '')
    .replace(/[^。]*(?:[a-zA-Z_]+=(?:true|false)|传\s*(?:true|false))[^。]*。?/g, '')
    .replace(/。{2,}/g, '。')
    .replace(/^操作企业为/, '企业：')
    .trim();
}

function formatReadableArgs(args: unknown): Array<{ label: string; value: string }> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return [];
  const rows: Array<{ label: string; value: string }> = [];
  for (const [key, val] of Object.entries(args as Record<string, unknown>)) {
    if (HIDDEN_ARG_KEYS.has(key)) continue;
    if (val === undefined || val === null || val === '') continue;
    if (Array.isArray(val) && val.length === 0) continue;
    const label = ARG_KEY_ZH[key] ?? key;
    let formatted: string;
    if (typeof val === 'boolean') {
      formatted = val ? '是' : '否';
    } else if (typeof val === 'string') {
      formatted = VALUE_ZH[val] ?? val;
    } else if (typeof val === 'number') {
      formatted = String(val);
    } else if (Array.isArray(val)) {
      // 货物明细类对象数组按行业务可读化（描述×数量+单位成本）——不再 JSON 裸串
      const isGoodsRows = val.every(
        (item) =>
          item && typeof item === 'object' && !Array.isArray(item) && typeof (item as Record<string, unknown>)['description'] === 'string',
      );
      const isImportRows = val.every(
        (item) =>
          item && typeof item === 'object' && !Array.isArray(item) && typeof (item as Record<string, unknown>)['legalName'] === 'string',
      );
      if (isImportRows) {
        formatted = (val as Array<Record<string, unknown>>)
          .slice(0, 6)
          .map((item) => {
            const parts = [String(item['legalName'])];
            if (typeof item['countryCode'] === 'string') parts.push(String(item['countryCode']));
            if (typeof item['email'] === 'string' && item['email']) parts.push(String(item['email']));
            else if (typeof item['contactName'] === 'string' && item['contactName']) parts.push(String(item['contactName']));
            return parts.join(' · ');
          })
          .join('；')
          .concat(val.length > 6 ? ` 等 ${val.length} 家` : '');
      } else if (isGoodsRows) {
        formatted = (val as Array<Record<string, unknown>>)
          .slice(0, 6)
          .map((item) => {
            const qty = item['quantity'] !== undefined ? ` ×${item['quantity']}` : '';
            const unit = typeof item['unit'] === 'string' ? String(item['unit']) : '';
            const cost = item['unitCost'] !== undefined ? `（成本 ${item['unitCost']}）` : '';
            return `${item['description']}${qty}${unit}${cost}`;
          })
          .join('；')
          .concat(val.length > 6 ? ` 等 ${val.length} 行` : '');
      } else {
        formatted = val
          .slice(0, 6)
          .map((item) =>
            typeof item === 'string' || typeof item === 'number' ? String(VALUE_ZH[String(item)] ?? item) : JSON.stringify(item),
          )
          .join('、')
          .concat(val.length > 6 ? ` 等 ${val.length} 项` : '');
      }
    } else {
      const json = JSON.stringify(val);
      formatted = json.length > 160 ? `${json.slice(0, 160)}…` : json;
    }
    if (formatted.length > 220) formatted = `${formatted.slice(0, 220)}…`;
    rows.push({ label, value: formatted });
  }
  return rows.slice(0, 12);
}

const DECISION_ZH: Record<string, string> = {
  approved: '已批准',
  rejected: '已拒绝',
  edited: '已修改后批准',
};

export function ApprovalCardView({
  approvalId,
  title,
  tool,
  description,
  args,
  riskLevel,
  payloadPreview,
  decision,
  onDecided,
}: ApprovalCardViewProps) {
  const { message } = App.useApp();
  const [busy, setBusy] = useState<'approved' | 'rejected' | null>(null);
  const [localDecision, setLocalDecision] = useState<'approved' | 'rejected'>();
  const currentDecision = decision ?? localDecision;
  const resolved = currentDecision !== undefined;
  const readableArgs = formatReadableArgs(args);
  const heading = title ?? ((tool && TOOL_ZH[tool]) || '确认操作');
  const displayDesc = cleanApprovalDescription(description);

  const decide = async (next: 'approved' | 'rejected') => {
    if (busy || resolved) return;
    setBusy(next);
    try {
      await apiRequest(`/approvals/${encodeURIComponent(approvalId)}/decision`, {
        method: 'POST',
        body: { decision: next },
      });
      setLocalDecision(next);
      onDecided?.(next);
      message.success(next === 'approved' ? '已批准，操作将继续执行' : '已拒绝，原因将反馈给助手');
    } catch (cause) {
      const text = cause instanceof ApiError ? cause.message : '操作失败，请稍后重试';
      message.error(text);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section
      className={`rg-block approval-card${riskLevel === 'external' ? ' approval-external' : ''}${resolved ? ' approval-resolved' : ''}`}
    >
      <header className="approval-head">
        <span className={`approval-risk approval-risk-${riskLevel}`}>
          {riskLevel === 'external' ? <ExclamationCircleOutlined /> : <SafetyOutlined />}
          {resolved ? (riskLevel === 'external' ? '对外操作' : '写入操作') : (RISK_ZH[riskLevel] ?? riskLevel)}
        </span>
        {resolved ? (
          <span className={`approval-result approval-result-${currentDecision}`}>
            {DECISION_ZH[currentDecision ?? ''] ?? currentDecision}
          </span>
        ) : (
          <span className="approval-pending-dot">等待审批</span>
        )}
      </header>
      <h5 className="approval-title">{heading}</h5>
      <p className="approval-desc">{displayDesc}</p>
      {payloadPreview ? <pre className="approval-preview">{payloadPreview}</pre> : null}
      {!payloadPreview && readableArgs.length > 0 ? (
        <details className="approval-args" open={!resolved && readableArgs.length <= 5}>
          <summary>核对关键参数（{readableArgs.length} 项）</summary>
          <dl className="approval-args-list">
            {readableArgs.map((row) => (
              <div className="approval-args-row" key={row.label}>
                <dt>{row.label}</dt>
                <dd>{row.value}</dd>
              </div>
            ))}
          </dl>
        </details>
      ) : null}
      {!resolved ? (
        <div className="approval-actions">
          {riskLevel === 'write' && <small>也可以回复“确认执行”或“拒绝执行”</small>}
          <button type="button" className="rg-btn rg-btn-primary" disabled={busy !== null} onClick={() => void decide('approved')}>
            <CheckOutlined aria-hidden="true" /> {busy === 'approved' ? '正在批准…' : '批准执行'}
          </button>
          <button type="button" className="rg-btn rg-btn-ghost-danger" disabled={busy !== null} onClick={() => void decide('rejected')}>
            <CloseOutlined aria-hidden="true" /> {busy === 'rejected' ? '正在拒绝…' : '拒绝'}
          </button>
        </div>
      ) : null}
    </section>
  );
}
