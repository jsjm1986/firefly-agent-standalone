/**
 * 企业外贸能力诊断评估页（/assessment）—— 四川贸产融合政企定制版 · 六力模型。
 *
 * 严格遵循 apps/web/DESIGN.md「靛蓝印泥·单证室」风格：
 * - 暖象牙纸面、纯白单证卡、1px 细线分隔、深靛蓝主动作、朱砂印泥红仅用于红线与高优先堵点；
 * - 全宽自适应布局，内置纯 SVG 六力雷达图（支持历史版本虚线叠加对比）、24 项二级指标原文溯源、
 *   T1–T8 堵点与四川经信/商务政策适配、首单路径与 12 个月路线图、8 题快答一键升级及正式 PDF 报告导出。
 */
import { DownloadOutlined, EditOutlined, ReloadOutlined, SafetyCertificateOutlined } from '@ant-design/icons';
import { App, Drawer } from 'antd';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ENTERPRISE_HONOR_LABELS,
  ENTERPRISE_HONOR_OPTIONS,
  SICHUAN_INDUSTRY_PROFILES,
  type AssessedDimension,
  type SichuanIndustryCode,
  type TradeAssessmentSupplement,
  type TradeCapabilityAssessment,
} from '@firefly/shared';
import { useWorkspace } from '../WorkspaceScope';
import { apiRequest, getToken } from '../api/client';
import { formatFullTime } from '../utils/time';
import { PageShell } from './PageShell';
import { AssessmentDirectivesPanel } from '../components/AssessmentDirectivesPanel';

type AssessmentStateResponse = {
  latest: TradeCapabilityAssessment | null;
  versions: TradeCapabilityAssessment[];
  supplement: TradeAssessmentSupplement | null;
};

type HonorCode = (typeof ENTERPRISE_HONOR_OPTIONS)[number];

const ANNUAL_EXPORT_OPTIONS = [
  { value: 'ZERO', label: '零实绩（从未直接出口）' },
  { value: 'UNDER_1M', label: '100 万元以下（破零种子层）' },
  { value: 'BETWEEN_1M_20M', label: '100 万–2000 万元（成长骨干层）' },
  { value: 'OVER_20M', label: '2000 万元以上（行业领军层）' },
] as const;

const CUSTOMS_OPTIONS = [
  { value: 'BOTH_READY', label: '已办齐进出口经营权与海关备案' },
  { value: 'IN_PROGRESS', label: '正在办理中' },
  { value: 'NONE', label: '尚未办理（可先走外综服代理）' },
] as const;

const TEAM_OPTIONS = [
  { value: 'DEDICATED_TEAM', label: '已有专职外贸岗位/团队' },
  { value: 'PART_TIME', label: '老板或内贸人员兼职跟进' },
  { value: 'NONE', label: '暂无外贸专职人员' },
] as const;

const COMMITMENT_OPTIONS = [
  { value: 'STRONG', label: '一把手明确推进，愿投入认证/样单资源' },
  { value: 'CAUTIOUS', label: '审慎试探，希望低成本低风险试单' },
  { value: 'LOW', label: '暂无明确出海计划，先观望评估' },
] as const;

const CAPACITY_OPTIONS = [
  { value: 'AMPLE_FLEXIBLE', label: '产能富余，支持小批量多批次试单' },
  { value: 'MODERATE', label: '产能适中，可调剂部分出口排产' },
  { value: 'SATURATED', label: '国内订单基本饱和，短期富余产能少' },
] as const;

const FINANCE_OPTIONS = [
  { value: 'STRONG_INSURED', label: '现金流充裕，或已投保出口信保' },
  { value: 'MODERATE_NEED_TT', label: '周转一般，需坚持 T/T 预付款保护' },
  { value: 'TIGHT', label: '应收/存货占压偏紧，难承受长账期' },
] as const;

const CONTROL_OPTIONS = [
  { value: 'NONE', label: '不涉及出口管制与两用物项' },
  { value: 'UNCERTAIN', label: '暂不确定，需海关/商务核验归类' },
  { value: 'CONTROLLED', label: '可能涉及两用物项或出口管制清单' },
] as const;

function SixForceRadar({
  dimensions,
  previousDimensions,
}: {
  dimensions: AssessedDimension[];
  previousDimensions?: AssessedDimension[] | undefined;
}) {
  const cx = 230;
  const cy = 178;
  const radius = 104;
  const count = dimensions.length || 6;

  const pointAt = (index: number, ratio: number): [number, number] => {
    const angle = -Math.PI / 2 + (index * 2 * Math.PI) / count;
    return [cx + radius * ratio * Math.cos(angle), cy + radius * ratio * Math.sin(angle)];
  };

  const polygonPoints = (dims: AssessedDimension[]) =>
    dims
      .map((d, i) =>
        pointAt(i, Math.max(0.06, Math.min(1, d.score / 100)))
          .map((n) => n.toFixed(1))
          .join(','),
      )
      .join(' ');

  return (
    <div className="ta-radar-box">
      <svg viewBox="0 0 460 360" className="ta-radar-svg" role="img" aria-label="企业外贸能力六维雷达图">
        {[0.2, 0.4, 0.6, 0.8, 1].map((r) => (
          <polygon
            key={r}
            points={Array.from({ length: count }, (_, i) =>
              pointAt(i, r)
                .map((n) => n.toFixed(1))
                .join(','),
            ).join(' ')}
            className="ta-radar-ring"
          />
        ))}
        {Array.from({ length: count }, (_, i) => {
          const [x, y] = pointAt(i, 1);
          return <line key={i} x1={cx} y1={cy} x2={x.toFixed(1)} y2={y.toFixed(1)} className="ta-radar-axis" />;
        })}
        {previousDimensions && previousDimensions.length === count ? (
          <polygon points={polygonPoints(previousDimensions)} className="ta-radar-prev" />
        ) : null}
        <polygon points={polygonPoints(dimensions)} className="ta-radar-area" />
        {dimensions.map((d, i) => {
          const [dx, dy] = pointAt(i, Math.max(0.06, Math.min(1, d.score / 100)));
          const [lx, ly] = pointAt(i, 1.22);
          const anchor = Math.abs(lx - cx) < 12 ? 'middle' : lx > cx ? 'start' : 'end';
          return (
            <g key={d.code}>
              <circle cx={dx.toFixed(1)} cy={dy.toFixed(1)} r="3.6" className="ta-radar-dot" />
              <text x={lx.toFixed(1)} y={(ly - 3).toFixed(1)} textAnchor={anchor} className="ta-radar-label">
                {d.label}
              </text>
              <text x={lx.toFixed(1)} y={(ly + 13).toFixed(1)} textAnchor={anchor} className="ta-radar-score">
                {d.score} 分 · 权重 {d.weight}%
              </text>
            </g>
          );
        })}
      </svg>
      <div className="ta-radar-legend">
        <span>
          <i className="ta-legend-line ta-legend-cur" /> 当前版本得分
        </span>
        {previousDimensions ? (
          <span>
            <i className="ta-legend-line ta-legend-prev" /> 上一版本对比
          </span>
        ) : null}
      </div>
    </div>
  );
}

export function TradeAssessmentPage() {
  const { message } = App.useApp();
  const [params] = useSearchParams();
  const { companies, role } = useWorkspace();
  const canWrite = ['OWNER', 'ADMIN', 'OPERATOR'].includes(role);

  const companyId = useMemo(() => {
    const q = params.get('company');
    if (q && companies.some((c) => c.id === q)) return q;
    return companies[0]?.id ?? '';
  }, [params, companies]);
  const threadId = params.get('thread') ?? undefined;

  const [state, setState] = useState<AssessmentStateResponse | null>(null);
  const [selectedId, setSelectedId] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState<'run' | 'save' | 'export' | null>(null);
  const [showSupplement, setShowSupplement] = useState(false);
  const [indicatorFilter, setIndicatorFilter] = useState<'ALL' | 'EVIDENCE' | 'MISSING'>('ALL');
  const [selectedIndustry, setSelectedIndustry] = useState<SichuanIndustryCode | ''>('');

  const [form, setForm] = useState<TradeAssessmentSupplement>({
    industry: undefined,
    annualExportBand: undefined,
    enterpriseHonors: [],
    customsAndLicense: undefined,
    tradeTeamSetup: undefined,
    leadershipCommitment: undefined,
    capacitySpare: undefined,
    financeRiskReadiness: undefined,
    certificationsNote: '',
    exportControlRisk: undefined,
    extraNote: '',
  });

  const hydrateForm = useCallback((sup: TradeAssessmentSupplement | null) => {
    if (!sup) return;
    setForm({
      industry: sup.industry,
      annualExportBand: sup.annualExportBand,
      enterpriseHonors: sup.enterpriseHonors ?? [],
      customsAndLicense: sup.customsAndLicense,
      tradeTeamSetup: sup.tradeTeamSetup,
      leadershipCommitment: sup.leadershipCommitment,
      capacitySpare: sup.capacitySpare,
      financeRiskReadiness: sup.financeRiskReadiness,
      certificationsNote: sup.certificationsNote ?? '',
      exportControlRisk: sup.exportControlRisk,
      extraNote: sup.extraNote ?? '',
    });
    if (sup.industry) setSelectedIndustry(sup.industry);
  }, []);

  const load = useCallback(async () => {
    if (!companyId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError('');
    try {
      const res = await apiRequest<AssessmentStateResponse>(`/companies/${encodeURIComponent(companyId)}/trade-assessment`);
      setState(res);
      if (res.latest) {
        setSelectedId((prev) => (prev && res.versions.some((v) => v.id === prev) ? prev : res.latest!.id));
      }
      hydrateForm(res.supplement);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '读取外贸能力评估失败';
      setLoadError(msg);
      message.error(msg);
    } finally {
      setLoading(false);
    }
  }, [companyId, hydrateForm, message]);

  useEffect(() => {
    void load();
  }, [load]);

  const current = useMemo(() => {
    if (!state?.versions.length) return null;
    return state.versions.find((v) => v.id === selectedId) ?? state.latest ?? state.versions[0] ?? null;
  }, [state, selectedId]);

  const previousVersion = useMemo(() => {
    if (!state?.versions.length || !current) return undefined;
    return state.versions.find((v) => v.version === current.version - 1);
  }, [state, current]);
  const isSichuan = (current?.regionScope ?? 'SICHUAN') === 'SICHUAN';

  const scopedLink = (path: string) => {
    const [base, existingQuery] = path.split('?');
    const qs = new URLSearchParams(existingQuery ?? '');
    if (companyId) qs.set('company', companyId);
    if (threadId) qs.set('thread', threadId);
    return `${base}?${qs.toString()}`;
  };

  const runAssessment = async () => {
    if (!companyId || busy) return;
    setBusy('run');
    try {
      const res = await apiRequest<{
        assessment: TradeCapabilityAssessment;
        versions: TradeCapabilityAssessment[];
        supplement: TradeAssessmentSupplement | null;
      }>(`/companies/${encodeURIComponent(companyId)}/trade-assessment/run`, {
        method: 'POST',
        body: selectedIndustry ? { industry: selectedIndustry } : {},
      });
      setState({ latest: res.assessment, versions: res.versions, supplement: res.supplement });
      setSelectedId(res.assessment.id);
      hydrateForm(res.supplement);
      message.success(
        `已完成外贸能力诊断评估 V${res.assessment.version}（${res.assessment.totalScore} 分 · ${res.assessment.gradeLabel}）`,
      );
    } catch (err) {
      message.error(err instanceof Error ? err.message : '执行外贸能力评估失败');
    } finally {
      setBusy(null);
    }
  };

  const saveSupplementAndRerun = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!companyId || busy) return;
    setBusy('save');
    try {
      const payload: Record<string, unknown> = {
        rerun: true,
        enterpriseHonors: form.enterpriseHonors ?? [],
        certificationsNote: (form.certificationsNote ?? '').trim(),
        extraNote: (form.extraNote ?? '').trim(),
      };
      if (form.industry) payload['industry'] = form.industry;
      if (form.annualExportBand) payload['annualExportBand'] = form.annualExportBand;
      if (form.customsAndLicense) payload['customsAndLicense'] = form.customsAndLicense;
      if (form.tradeTeamSetup) payload['tradeTeamSetup'] = form.tradeTeamSetup;
      if (form.leadershipCommitment) payload['leadershipCommitment'] = form.leadershipCommitment;
      if (form.capacitySpare) payload['capacitySpare'] = form.capacitySpare;
      if (form.financeRiskReadiness) payload['financeRiskReadiness'] = form.financeRiskReadiness;
      if (form.exportControlRisk) payload['exportControlRisk'] = form.exportControlRisk;

      const res = await apiRequest<{
        assessment: TradeCapabilityAssessment;
        versions: TradeCapabilityAssessment[];
        supplement: TradeAssessmentSupplement | null;
      }>(`/companies/${encodeURIComponent(companyId)}/trade-assessment/supplement`, {
        method: 'PUT',
        body: payload,
      });
      setState({ latest: res.assessment, versions: res.versions, supplement: res.supplement });
      setSelectedId(res.assessment.id);
      hydrateForm(res.supplement);
      setShowSupplement(false);
      message.success(
        `补充快答已保存并重算升级至 V${res.assessment.version}（${res.assessment.totalScore} 分 · ${res.assessment.gradeLabel}）`,
      );
    } catch (err) {
      message.error(err instanceof Error ? err.message : '保存补充快答并重算失败');
    } finally {
      setBusy(null);
    }
  };

  const exportFormalReport = async () => {
    if (!companyId || !current || busy) return;
    setBusy('export');
    try {
      const token = getToken();
      const res = await fetch(
        `/api/v1/companies/${encodeURIComponent(companyId)}/trade-assessment/${encodeURIComponent(current.id)}/export`,
        { headers: token ? { authorization: `Bearer ${token}` } : {} },
      );
      if (!res.ok) throw new Error('导出正式诊断报告失败');
      const html = await res.text();
      const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const win = window.open(url, '_blank', 'noopener');
      if (!win) {
        const a = document.createElement('a');
        a.href = url;
        a.download = `${current.companyName}-外贸能力诊断报告-V${current.version}.html`;
        a.click();
      }
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '导出报告失败');
    } finally {
      setBusy(null);
    }
  };

  const toggleHonor = (code: HonorCode) => {
    setForm((prev) => {
      const list = prev.enterpriseHonors ?? [];
      const exists = list.includes(code);
      return { ...prev, enterpriseHonors: exists ? list.filter((x) => x !== code) : [...list, code] };
    });
  };

  const allIndicators = useMemo(() => {
    if (!current) return [];
    const flat = current.dimensions.flatMap((d) => d.indicators.map((ind) => ({ ...ind, dimLabel: d.label })));
    if (indicatorFilter === 'EVIDENCE') return flat.filter((i) => i.status === 'EVIDENCE');
    if (indicatorFilter === 'MISSING') return flat.filter((i) => i.status === 'MISSING');
    return flat;
  }, [current, indicatorFilter]);

  const actions = (
    <div className="ta-head-actions">
      <select
        className="ta-industry-select"
        aria-label="选择重点产业权重模板"
        value={selectedIndustry || current?.industry || ''}
        disabled={!canWrite || busy !== null}
        onChange={(e) => setSelectedIndustry(e.target.value as SichuanIndustryCode | '')}
      >
        <option value="">自动识别所属产业</option>
        {Object.values(SICHUAN_INDUSTRY_PROFILES).map((p) => (
          <option key={p.code} value={p.code}>
            {p.shortLabel}
          </option>
        ))}
      </select>
      {canWrite ? (
        <button type="button" className="rg-btn" disabled={busy !== null} onClick={() => setShowSupplement((v) => !v)}>
          <EditOutlined /> {showSupplement ? '收起快答' : '8 题快答补全'}
        </button>
      ) : null}
      {current ? (
        <button type="button" className="rg-btn" disabled={busy !== null} onClick={() => void exportFormalReport()}>
          <DownloadOutlined /> {busy === 'export' ? '导出中…' : '导出报告（可打印 PDF）'}
        </button>
      ) : null}
      {canWrite ? (
        <button type="button" className="rg-btn rg-btn-primary" disabled={busy !== null} onClick={() => void runAssessment()}>
          <ReloadOutlined /> {busy === 'run' ? '评估计算中…' : current ? '重新评估' : '开始外贸能力评估'}
        </button>
      ) : null}
    </div>
  );

  return (
    <PageShell
      title="企业外贸能力评估"
      subtitle={
        current && !isSichuan
          ? '依据工业企业外贸能力六力模型（6 维度 · 24 指标 · T1–T8 堵点 · 梯度培育），结合全部企业资料库与画像出具《一企一档》诊断报告。'
          : '依据贸产融合六力模型（6 维度 · 24 指标 · T1–T8 堵点 · 梯度培育），结合全部企业资料库与画像出具《一企一档》诊断报告。'
      }
      actions={actions}
      wide
    >
      {loading ? (
        <div className="context-skeleton page-skeleton">
          <span />
          <span />
          <span />
        </div>
      ) : !companyId ? (
        <div className="ta-empty">
          <p>请先创建或选择本方企业，再开展外贸能力诊断评估。</p>
        </div>
      ) : (
        <div className="ta-layout">
          {/* 极简 8 题补充快答侧抽屉（独立吸顶/吸底，不再插入顶部打乱当前滚动位置） */}
          <Drawer
            open={showSupplement && canWrite}
            title="补充快答（8 题 · 约 1 分钟升级为完整深度诊断）"
            size="min(700px, 100vw)"
            onClose={() => setShowSupplement(false)}
            footer={
              <div className="ta-drawer-footer">
                <button type="submit" form="ta-supplement-form" className="rg-btn rg-btn-primary" disabled={busy !== null}>
                  {busy === 'save' ? '正在重算升级…' : '保存快答并立即升级重算报告'}
                </button>
                <button type="button" className="rg-btn" onClick={() => setShowSupplement(false)}>
                  取消
                </button>
              </div>
            }
          >
            <p className="ta-supplement-intro">
              企业画册与认证通常不含外贸实绩、海关备案、外贸团队与资金账期信息；勾选后立即重算六力得分并生成新版本《一企一档》。
            </p>
            <form id="ta-supplement-form" onSubmit={(e) => void saveSupplementAndRerun(e)}>
              <div className="hs-form-grid">
                <label className="hs-field">
                  <span>1. 所属制造产业赛道</span>
                  <select
                    value={form.industry ?? ''}
                    onChange={(e) => {
                      const val = (e.target.value || undefined) as SichuanIndustryCode | undefined;
                      setForm((prev) => ({ ...prev, industry: val }));
                      setSelectedIndustry(val ?? '');
                    }}
                  >
                    <option value="">自动识别（按资料库内容匹配）</option>
                    {Object.values(SICHUAN_INDUSTRY_PROFILES).map((p) => (
                      <option key={p.code} value={p.code}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="hs-field">
                  <span>2. 上年度外贸进出口实绩规模</span>
                  <select
                    value={form.annualExportBand ?? ''}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        annualExportBand: (e.target.value || undefined) as TradeAssessmentSupplement['annualExportBand'],
                      }))
                    }
                  >
                    <option value="">请选择</option>
                    {ANNUAL_EXPORT_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="hs-field">
                  <span>3. 进出口经营权与海关备案状态</span>
                  <select
                    value={form.customsAndLicense ?? ''}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        customsAndLicense: (e.target.value || undefined) as TradeAssessmentSupplement['customsAndLicense'],
                      }))
                    }
                  >
                    <option value="">请选择</option>
                    {CUSTOMS_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="hs-field">
                  <span>4. 外贸岗位与团队配置</span>
                  <select
                    value={form.tradeTeamSetup ?? ''}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        tradeTeamSetup: (e.target.value || undefined) as TradeAssessmentSupplement['tradeTeamSetup'],
                      }))
                    }
                  >
                    <option value="">请选择</option>
                    {TEAM_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="hs-field">
                  <span>5. 企业负责人出海意愿与战略承诺</span>
                  <select
                    value={form.leadershipCommitment ?? ''}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        leadershipCommitment: (e.target.value || undefined) as TradeAssessmentSupplement['leadershipCommitment'],
                      }))
                    }
                  >
                    <option value="">请选择</option>
                    {COMMITMENT_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="hs-field">
                  <span>6. 现有产能富余度与小单柔性</span>
                  <select
                    value={form.capacitySpare ?? ''}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        capacitySpare: (e.target.value || undefined) as TradeAssessmentSupplement['capacitySpare'],
                      }))
                    }
                  >
                    <option value="">请选择</option>
                    {CAPACITY_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="hs-field">
                  <span>7. 财务账期承受度与出口信保准备</span>
                  <select
                    value={form.financeRiskReadiness ?? ''}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        financeRiskReadiness: (e.target.value || undefined) as TradeAssessmentSupplement['financeRiskReadiness'],
                      }))
                    }
                  >
                    <option value="">请选择</option>
                    {FINANCE_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="hs-field">
                  <span>8. 出口管制与两用物项合规自检</span>
                  <select
                    value={form.exportControlRisk ?? ''}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        exportControlRisk: (e.target.value || undefined) as TradeAssessmentSupplement['exportControlRisk'],
                      }))
                    }
                  >
                    <option value="">请选择</option>
                    {CONTROL_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="ta-honors-field">
                <span className="ta-honors-label">企业梯度荣誉资质（可多选，衔接经信梯度培育体系）</span>
                <div className="ta-honors-list">
                  {ENTERPRISE_HONOR_OPTIONS.map((code) => {
                    const active = (form.enterpriseHonors ?? []).includes(code);
                    return (
                      <button
                        key={code}
                        type="button"
                        className={`hs-preset-btn${active ? ' active' : ''}`}
                        onClick={() => toggleHonor(code)}
                      >
                        {ENTERPRISE_HONOR_LABELS[code]}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="hs-form-grid ta-extra-grid">
                <label className="hs-field">
                  <span>已持有或办理中的国际认证（选填，如 CE / UL / IEC / FDA）</span>
                  <input
                    value={form.certificationsNote ?? ''}
                    placeholder="例如：ISO 9001、IEC 60383 型式试验报告，计划申请 CE"
                    onChange={(e) => setForm((prev) => ({ ...prev, certificationsNote: e.target.value }))}
                  />
                </label>
                <label className="hs-field">
                  <span>其他出海诉求或约束补充（选填）</span>
                  <input
                    value={form.extraNote ?? ''}
                    placeholder="例如：希望优先开拓东南亚和拉美电力总包客户"
                    onChange={(e) => setForm((prev) => ({ ...prev, extraNote: e.target.value }))}
                  />
                </label>
              </div>
            </form>
          </Drawer>

          {loadError && !current ? (
            <div className="page-error">
              <p>{loadError}</p>
              <button type="button" className="rg-btn rg-btn-sm" onClick={() => void load()}>
                重试加载
              </button>
            </div>
          ) : !current ? (
            <section className="hs-block ta-empty-card">
              <SafetyCertificateOutlined className="ta-empty-icon" />
              <h2>尚未生成《企业外贸能力诊断报告》</h2>
              <p>
                系统将自动汇总您已上传的全部企业资料库、企业画像、基础价目表与市场调研数据，按外贸能力「六力模型」（6 大维度、24
                项指标、T1–T8 堵点与政策匹配）生成《一企一档》外贸能力评估报告。
              </p>
              <div className="ta-empty-actions">
                {canWrite ? (
                  <>
                    <button type="button" className="rg-btn rg-btn-primary" disabled={busy !== null} onClick={() => void runAssessment()}>
                      {busy === 'run' ? '评估计算中…' : '立即基于资料库一键初诊'}
                    </button>
                    <button type="button" className="rg-btn" onClick={() => setShowSupplement(true)}>
                      先填 8 题补充快答再出完整报告
                    </button>
                  </>
                ) : (
                  <span className="settings-note">请联系工作区管理员或运营发起外贸能力评估。</span>
                )}
              </div>
            </section>
          ) : (
            <>
              {/* 版本切换条 */}
              {state && state.versions.length > 0 ? (
                <div className="ta-version-bar" role="tablist" aria-label="历史评估版本">
                  {state.versions.map((v) => {
                    const prev = state.versions.find((x) => x.version === v.version - 1);
                    const delta = prev ? v.totalScore - prev.totalScore : null;
                    return (
                      <button
                        key={v.id}
                        type="button"
                        role="tab"
                        aria-selected={v.id === current.id}
                        className={`ta-version-card${v.id === current.id ? ' active' : ''}`}
                        onClick={() => setSelectedId(v.id)}
                      >
                        <div className="ta-version-top">
                          <strong>V{v.version}</strong>
                          <span className="ta-version-mode">{v.mode === 'COMPLETE_WITH_SUPPLEMENT' ? '完整诊断' : '线上初诊'}</span>
                        </div>
                        <div className="ta-version-score">
                          <span>{v.totalScore} 分</span>
                          <small>{v.gradeLabel.split('·')[0]}</small>
                          {delta !== null && delta !== 0 ? (
                            <em className={delta > 0 ? 'ta-delta-up' : 'ta-delta-down'}>{delta > 0 ? `+${delta}` : delta}</em>
                          ) : null}
                        </div>
                        <div className="ta-version-date">{formatFullTime(v.assessedAt)}</div>
                      </button>
                    );
                  })}
                </div>
              ) : null}

              {/* 合规红线警示横幅 */}
              {current.redlineTriggered ? (
                <div className="ta-redline-banner" role="alert">
                  <strong>合规红线一票警示（分档封顶不超过 C 类）：</strong>
                  <span>{current.redlineReason}</span>
                </div>
              ) : null}

              {/* 初诊引导补答横幅 */}
              {current.mode === 'INITIAL_AUTO' && canWrite ? (
                <div className="ta-upgrade-banner">
                  <div>
                    <strong>当前为基于资料库与画像的线上初诊（证据覆盖率 {current.dataCoveragePct}%）</strong>
                    <p>
                      资料库尚未体现 {current.supplementQuestionsPending.length} 项组织/财务/实绩信息（
                      {current.supplementQuestionsPending.slice(0, 3).join('、')}等），补齐 8 题快答即可一键重算升级为完整《一企一档》报告。
                    </p>
                  </div>
                  <button type="button" className="rg-btn rg-btn-primary" onClick={() => setShowSupplement(true)}>
                    立即补答升级（1 分钟）
                  </button>
                </div>
              ) : null}

              {/* 一、总评印章 + 三层递进结论（首屏直达） */}
              <section className="hs-block ta-hero-block">
                <div className={`ta-grade-seal${current.redlineTriggered ? ' ta-grade-seal-red' : ''}`}>
                  <span className="ta-grade-code">{current.grade} 类</span>
                  <strong className="ta-grade-score">{current.totalScore}</strong>
                  <span className="ta-grade-label">{current.gradeLabel}</span>
                  <span className="ta-grade-tier">{current.cultivationTierLabel}</span>
                </div>

                <div className="ta-hero-body">
                  <div className="ta-meta-pills">
                    <span className="ap-tag">产业口径：{current.industryLabel}</span>
                    <span className="ap-tag">
                      证据覆盖率：{current.dataCoveragePct}%（实证 {current.evidenceCount} / 推断 {current.inferenceCount} / 待补{' '}
                      {current.missingCount}）
                    </span>
                    <span className="ap-tag">
                      依据资料：{current.sourceCount} 份原件 · {current.approvedClaimCount} 条核准事实
                    </span>
                    {current.enterpriseHonors.map((h) => (
                      <span key={h} className="ap-tag">
                        {h}
                      </span>
                    ))}
                  </div>

                  <div className="ta-layers-grid">
                    <div className="ta-layer-card">
                      <strong>第一层 · 潜力评估（有没有可能）</strong>
                      <p>{current.threeLayerDiagnosis.potency}</p>
                    </div>
                    <div className="ta-layer-card">
                      <strong>第二层 · 能力评估（现在能不能）</strong>
                      <p>{current.threeLayerDiagnosis.capability}</p>
                    </div>
                    <div className="ta-layer-card">
                      <strong>第三层 · 堵点归因（卡在哪一环）</strong>
                      <p>{current.threeLayerDiagnosis.bottleneckSummary}</p>
                    </div>
                  </div>

                  <div className="ta-disposal-row">
                    <span>
                      <strong>分档处置方向：</strong>
                      {current.disposalDirection}
                    </span>
                    <span>
                      <strong>{isSichuan ? '四川产业施策重点：' : '行业出海施策重点：'}</strong>
                      {current.industryFocus}
                    </span>
                  </div>
                </div>
              </section>

              {/* 给 AI 用的外贸评估执行护栏（默认紧凑摘要条，点击可展开明细或编辑锁定） */}
              <AssessmentDirectivesPanel
                companyId={companyId}
                canWrite={canWrite}
                hasSupplement={Boolean(current.supplementSnapshot)}
                versionKey={current.version}
                defaultCollapsed
              />

              {/* 二、六力模型雷达图 + 六维评分表 */}
              <section className="hs-block">
                <div className="hs-block-head">
                  <div>
                    <h2>六维「六力模型」雷达图与行业差异化加权得分</h2>
                    <p>已按「{current.industryLabel}」专属权重自动加权计算（总权重 100%）；所有得分由服务端确定性公式汇总，非主观估算。</p>
                  </div>
                </div>
                <div className="ta-radar-split">
                  <SixForceRadar dimensions={current.dimensions} previousDimensions={previousVersion?.dimensions} />
                  <div className="hs-table-wrap">
                    <table className="hs-table">
                      <thead>
                        <tr>
                          <th>一级维度</th>
                          <th className="hs-num">行业权重</th>
                          <th className="hs-num">维度得分</th>
                          <th className="hs-num">加权分</th>
                          <th>诊断说明</th>
                        </tr>
                      </thead>
                      <tbody>
                        {current.dimensions.map((d) => (
                          <tr key={d.code}>
                            <td>
                              <strong>{d.label}</strong>
                            </td>
                            <td className="hs-num">{d.weight}%</td>
                            <td className="hs-num">
                              <strong>{d.score}</strong>
                            </td>
                            <td className="hs-num">{d.weightedScore.toFixed(1)}</td>
                            <td>{d.summary}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </section>

              {/* 三、堵点归因（T1-T8）与四川政企政策适配 */}
              <section className="hs-block">
                <div className="hs-block-head">
                  <div>
                    <h2>{isSichuan ? '核心堵点归因标签（T1–T8）与四川政企政策适配' : '核心堵点归因标签（T1–T8）与出口政策工具适配'}</h2>
                    <p>
                      {isSichuan
                        ? '每户精准锁定 1–3 个最核心卡点，直接挂钩四川省经信厅 / 商务厅 / 成都海关专项政策工具与系统自动化抓手。'
                        : '每户精准锁定 1–3 个最核心卡点，直接挂钩地方商务 / 工信 / 海关专项政策工具与系统自动化抓手。'}
                    </p>
                  </div>
                </div>

                <div className="ta-bottleneck-grid">
                  {current.bottlenecks.map((b) => (
                    <article key={b.code} className="ta-bottleneck-card">
                      <div className="ta-bottleneck-head">
                        <span className={b.severity === 'HIGH' ? 'ap-tag ap-tag-redline' : 'ap-tag'}>
                          {b.code} · {b.severity === 'HIGH' ? '首要堵点' : '重点短板'}
                        </span>
                        <strong>{b.label}</strong>
                      </div>
                      <p className="ta-bottleneck-reason">{b.evidenceReason}</p>
                      <div className="ta-bottleneck-policy">
                        <div>
                          <span>适配政策工具：</span>
                          {b.policyTools.join('；')}
                        </div>
                        <div>
                          <span>对接主管部门：</span>
                          {b.authorities.join(' / ')}
                        </div>
                      </div>
                      <div className="ta-bottleneck-foot">
                        <span>{b.fireflyAction}</span>
                        <Link to={scopedLink(b.fireflyRoute)} className="rg-btn rg-btn-sm">
                          立即落地
                        </Link>
                      </div>
                    </article>
                  ))}
                </div>

                <div className="hs-table-wrap" style={{ marginTop: 16 }}>
                  <table className="hs-table">
                    <thead>
                      <tr>
                        <th>{isSichuan ? '四川适配政策 / 梯度培育项目' : '出口适配政策 / 梯度培育项目'}</th>
                        <th>主管部门</th>
                        <th>匹配依据</th>
                        <th>申报与执行抓手</th>
                      </tr>
                    </thead>
                    <tbody>
                      {current.policyMatches.map((p, idx) => (
                        <tr key={idx}>
                          <td>
                            <strong>{p.policyName}</strong>
                          </td>
                          <td>{p.authority}</td>
                          <td>{p.matchReason}</td>
                          <td>{p.actionTip}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              {/* 四、首单路径建议 + 目标市场建议 + 12 个月行动路线 */}
              <div className="ta-two-col">
                <section className="hs-block">
                  <div className="hs-block-head">
                    <div>
                      <h2>首单路径与梯队培育方案</h2>
                      <p>
                        {current.cultivationTierLabel}（{current.cultivationThreshold}）
                      </p>
                    </div>
                  </div>
                  <div className="ta-path-highlight">
                    <span className="ap-tag">推荐首单路径</span>
                    <strong>{current.firstOrderPath.label}</strong>
                    <p>{current.firstOrderPath.rationale}</p>
                    <small>备选路径：{current.firstOrderPath.alternatives.join('；')}</small>
                  </div>
                  <ul className="ta-measures-list">
                    {current.cultivationMeasures.map((m, i) => (
                      <li key={i}>{m}</li>
                    ))}
                  </ul>
                </section>

                <section className="hs-block">
                  <div className="hs-block-head">
                    <div>
                      <h2>目标市场切入建议</h2>
                      <p>结合本工作区市场研究、HS 适贸特征与目标国准入壁垒生成。</p>
                    </div>
                    <Link to={scopedLink('/market')} className="rg-btn rg-btn-sm">
                      进入全球市场页
                    </Link>
                  </div>
                  <div className="hs-table-wrap">
                    <table className="hs-table">
                      <thead>
                        <tr>
                          <th>建议国别 / 区域</th>
                          <th>适配理由</th>
                          <th>准入与首单要点</th>
                        </tr>
                      </thead>
                      <tbody>
                        {current.targetMarketAdvice.map((m, i) => (
                          <tr key={i}>
                            <td>
                              <strong>{m.regionOrCountry}</strong>
                            </td>
                            <td>{m.fitReason}</td>
                            <td>{m.entryRequirement}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              </div>

              <section className="hs-block">
                <div className="hs-block-head">
                  <div>
                    <h2>12 个月分阶段跟踪路线图与考核 KPI</h2>
                    <p>按季度拆解资质补齐、首单破零、渠道放量与年度复评跃升目标。</p>
                  </div>
                </div>
                <div className="ta-roadmap-grid">
                  {current.roadmap12Months.map((phase) => (
                    <div key={phase.timeframe} className="ta-roadmap-card">
                      <div className="ta-roadmap-head">
                        <span className="ap-tag">{phase.timeframe}</span>
                        <strong>{phase.phase}</strong>
                      </div>
                      <p className="ta-roadmap-obj">{phase.objective}</p>
                      <ul>
                        {phase.milestones.map((m, i) => (
                          <li key={i}>{m}</li>
                        ))}
                      </ul>
                      <div className="ta-roadmap-kpi">
                        <strong>跟踪 KPI：</strong>
                        {phase.kpi}
                      </div>
                    </div>
                  ))}
                </div>
              </section>

              {/* 五、24 项二级指标逐条取证明细 */}
              <section className="hs-block">
                <div className="hs-block-head">
                  <div>
                    <h2>24 项二级指标逐条取证明细（资料库原文溯源）</h2>
                    <p>严格区分「资料实证」「合理推断」与「待补充」，杜绝无依据虚高打分。</p>
                  </div>
                  <div className="ta-filter-group" role="group" aria-label="按证据状态筛选指标">
                    <button
                      type="button"
                      className={`hs-preset-btn${indicatorFilter === 'ALL' ? ' active' : ''}`}
                      onClick={() => setIndicatorFilter('ALL')}
                    >
                      全部 24 项
                    </button>
                    <button
                      type="button"
                      className={`hs-preset-btn${indicatorFilter === 'EVIDENCE' ? ' active' : ''}`}
                      onClick={() => setIndicatorFilter('EVIDENCE')}
                    >
                      资料实证（{current.evidenceCount}）
                    </button>
                    <button
                      type="button"
                      className={`hs-preset-btn${indicatorFilter === 'MISSING' ? ' active' : ''}`}
                      onClick={() => setIndicatorFilter('MISSING')}
                    >
                      待补充（{current.missingCount}）
                    </button>
                  </div>
                </div>

                <div className="hs-table-wrap">
                  <table className="hs-table">
                    <thead>
                      <tr>
                        <th>编号</th>
                        <th>一级维度</th>
                        <th>二级指标</th>
                        <th className="hs-num">得分</th>
                        <th>证据状态</th>
                        <th>评估依据与资料原文摘录</th>
                      </tr>
                    </thead>
                    <tbody>
                      {allIndicators.map((ind) => (
                        <tr key={ind.code}>
                          <td>
                            <code>{ind.code}</code>
                          </td>
                          <td>{ind.dimLabel}</td>
                          <td>
                            <strong>{ind.label}</strong>
                          </td>
                          <td className="hs-num">
                            <strong>{ind.score}</strong>
                          </td>
                          <td>
                            <span
                              className={`hs-dns-badge ${
                                ind.status === 'EVIDENCE' ? 'hs-dns-good' : ind.status === 'INFERENCE' ? 'hs-dns-warn' : 'ta-badge-missing'
                              }`}
                            >
                              {ind.status === 'EVIDENCE' ? '资料实证' : ind.status === 'INFERENCE' ? '合理推断' : '待补充'}
                            </span>
                          </td>
                          <td>
                            <div>{ind.rationale}</div>
                            {ind.evidenceExcerpt ? (
                              <div className="ta-excerpt">
                                <span>{ind.evidenceSourceTitle || '资料原文'}：</span>
                                {ind.evidenceExcerpt}
                              </div>
                            ) : null}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            </>
          )}
        </div>
      )}
    </PageShell>
  );
}
