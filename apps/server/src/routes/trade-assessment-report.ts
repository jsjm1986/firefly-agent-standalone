/**
 * 《工业企业外贸能力诊断报告（一企一档）》A4 可打印 HTML / 导出 PDF 构建器。
 *
 * 严格承接四川经信/商务贸产融合诊断交付物规范：
 * 1. 封面与三层递进诊断结论；
 * 2. 六维“六力模型”矢量 SVG 雷达图与加权得分明细；
 * 3. T1–T8 堵点归因与四川政企政策适配清单；
 * 4. 目标市场建议、首单路径建议与 12 个月分阶段跟踪路线图；
 * 5. 24 项二级指标逐条资料取证与来源摘录表。
 */
import type { AssessedDimension, TradeCapabilityAssessment } from '@firefly/shared';

function esc(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function buildRadarSvg(dimensions: AssessedDimension[]): string {
  const cx = 220;
  const cy = 175;
  const radius = 100;
  const count = dimensions.length || 6;
  const pointAt = (index: number, ratio: number): [number, number] => {
    const angle = -Math.PI / 2 + (index * 2 * Math.PI) / count;
    return [cx + radius * ratio * Math.cos(angle), cy + radius * ratio * Math.sin(angle)];
  };

  const rings = [0.2, 0.4, 0.6, 0.8, 1]
    .map((r) => {
      const pts = Array.from({ length: count }, (_, i) =>
        pointAt(i, r)
          .map((v) => v.toFixed(1))
          .join(','),
      ).join(' ');
      return `<polygon points="${pts}" fill="none" stroke="#E2DDD3" stroke-width="1" />`;
    })
    .join('');

  const axes = Array.from({ length: count }, (_, i) => {
    const [x, y] = pointAt(i, 1);
    return `<line x1="${cx}" y1="${cy}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" stroke="#E2DDD3" stroke-width="1" />`;
  }).join('');

  const dataPts = dimensions
    .map((d, i) =>
      pointAt(i, Math.max(0.05, Math.min(1, d.score / 100)))
        .map((v) => v.toFixed(1))
        .join(','),
    )
    .join(' ');

  const dots = dimensions
    .map((d, i) => {
      const [x, y] = pointAt(i, Math.max(0.05, Math.min(1, d.score / 100)));
      return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.5" fill="#243B82" />`;
    })
    .join('');

  const labels = dimensions
    .map((d, i) => {
      const [x, y] = pointAt(i, 1.22);
      const anchor = Math.abs(x - cx) < 10 ? 'middle' : x > cx ? 'start' : 'end';
      return `<text x="${x.toFixed(1)}" y="${(y - 2).toFixed(1)}" text-anchor="${anchor}" font-size="11.5" font-weight="600" fill="#171717">${esc(d.label)}</text>
      <text x="${x.toFixed(1)}" y="${(y + 13).toFixed(1)}" text-anchor="${anchor}" font-size="10.5" fill="#243B82">${d.score}分 (${d.weight}%)</text>`;
    })
    .join('');

  return `<svg viewBox="0 0 440 350" width="420" height="335" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="六力模型雷达图">
    ${rings}
    ${axes}
    <polygon points="${dataPts}" fill="rgba(36, 59, 130, 0.14)" stroke="#243B82" stroke-width="2" />
    ${dots}
    ${labels}
  </svg>`;
}

export function buildTradeAssessmentReportHtml(report: TradeCapabilityAssessment): string {
  const isSichuan = (report.regionScope ?? 'SICHUAN') === 'SICHUAN';
  const modeLabel = report.mode === 'COMPLETE_WITH_SUPPLEMENT' ? '完整深度诊断（含补充快答）' : '线上初诊（基于资料库与企业画像）';
  const dateStr = report.assessedAt.slice(0, 10);

  const dimRows = report.dimensions
    .map(
      (d) => `<tr>
        <td><strong>${esc(d.label)}</strong></td>
        <td class="num">${d.weight}%</td>
        <td class="num"><strong>${d.score}</strong></td>
        <td class="num">${d.weightedScore.toFixed(1)}</td>
        <td>${esc(d.summary)}</td>
      </tr>`,
    )
    .join('');

  const bottleneckCards = report.bottlenecks
    .map(
      (b) => `<div class="card">
        <div class="card-head">
          <strong>${esc(b.code)} · ${esc(b.label)}</strong>
          <span class="badge ${b.severity === 'HIGH' ? 'badge-red' : 'badge-warn'}">${b.severity === 'HIGH' ? '高优先堵点' : '重点短板'}</span>
        </div>
        <p class="muted">${esc(b.evidenceReason)}</p>
        <p><strong>${isSichuan ? '适配四川政策工具' : '适配出口政策工具'}：</strong>${esc(b.policyTools.join('；'))}</p>
        <p><strong>对接主管部门：</strong>${esc(b.authorities.join(' / '))}</p>
        <p><strong>系统落地抓手：</strong>${esc(b.fireflyAction)}</p>
      </div>`,
    )
    .join('');

  const marketRows = report.targetMarketAdvice
    .map(
      (m) => `<tr>
        <td><strong>${esc(m.regionOrCountry)}</strong></td>
        <td>${esc(m.fitReason)}</td>
        <td>${esc(m.entryRequirement)}</td>
      </tr>`,
    )
    .join('');

  const policyRows = report.policyMatches
    .map(
      (p) => `<tr>
        <td><strong>${esc(p.policyName)}</strong></td>
        <td>${esc(p.authority)}</td>
        <td>${esc(p.matchReason)}</td>
        <td>${esc(p.actionTip)}</td>
      </tr>`,
    )
    .join('');

  const roadmapRows = report.roadmap12Months
    .map(
      (r) => `<tr>
        <td><strong>${esc(r.timeframe)}</strong><br/><span class="muted">${esc(r.phase)}</span></td>
        <td>${esc(r.objective)}</td>
        <td><ul>${r.milestones.map((m) => `<li>${esc(m)}</li>`).join('')}</ul></td>
        <td>${esc(r.kpi)}</td>
      </tr>`,
    )
    .join('');

  const indicatorRows = report.dimensions
    .flatMap((d) =>
      d.indicators.map(
        (ind) => `<tr>
          <td><code>${esc(ind.code)}</code></td>
          <td>${esc(d.label)}</td>
          <td><strong>${esc(ind.label)}</strong></td>
          <td class="num">${ind.score}</td>
          <td><span class="badge ${ind.status === 'EVIDENCE' ? 'badge-ok' : ind.status === 'INFERENCE' ? 'badge-warn' : 'badge-muted'}">${
            ind.status === 'EVIDENCE' ? '资料实证' : ind.status === 'INFERENCE' ? '合理推断' : '待补充'
          }</span></td>
          <td>${esc(ind.rationale)}${ind.evidenceExcerpt ? `<div class="excerpt">原文参考（${esc(ind.evidenceSourceTitle || '企业资料')}）：${esc(ind.evidenceExcerpt)}</div>` : ''}</td>
        </tr>`,
      ),
    )
    .join('');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${esc(report.companyName)} · 企业外贸能力诊断报告（V${report.version}）</title>
  <style>
    :root { --canvas: #F7F5F0; --surface: #FFFFFF; --ink: #171717; --soft: #4B4A46; --muted: #76736C; --line: #DDD7CC; --accent: #243B82; --seal: #B83B2A; --ok: #1E6B4B; --warn: #9A5B13; }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--canvas); color: var(--ink); font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif; line-height: 1.6; font-size: 13px; }
    .toolbar { position: sticky; top: 0; z-index: 10; background: #171717; color: #fff; padding: 10px 24px; display: flex; justify-content: space-between; align-items: center; }
    .toolbar button { background: #243B82; color: #fff; border: 0; padding: 7px 16px; border-radius: 2px; font-size: 13px; cursor: pointer; font-weight: 600; }
    .page { max-width: 1040px; margin: 20px auto 40px; background: var(--surface); border: 1px solid var(--line); padding: 34px 38px; }
    header { border-bottom: 2px solid var(--accent); padding-bottom: 16px; margin-bottom: 20px; display: flex; justify-content: space-between; gap: 20px; align-items: flex-end; }
    h1 { margin: 0 0 6px; font-size: 22px; color: var(--ink); }
    h2 { margin: 24px 0 10px; font-size: 15.5px; color: var(--accent); border-left: 3px solid var(--accent); padding-left: 9px; }
    .meta { color: var(--muted); font-size: 12px; }
    .seal-box { border: 1.5px solid var(--accent); padding: 10px 16px; text-align: center; min-width: 150px; }
    .seal-box.redline { border-color: var(--seal); }
    .seal-score { font-size: 28px; font-weight: 700; color: var(--accent); font-variant-numeric: tabular-nums; line-height: 1.1; }
    .seal-box.redline .seal-score { color: var(--seal); }
    .redline-banner { border: 1px solid var(--seal); background: #FDF3F2; color: var(--seal); padding: 10px 14px; margin-bottom: 16px; font-weight: 600; }
    .grid-3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-bottom: 16px; }
    .layer-card { border: 1px solid var(--line); background: var(--canvas); padding: 12px 14px; }
    .layer-card strong { display: block; color: var(--accent); margin-bottom: 4px; font-size: 12.5px; }
    .radar-wrap { display: grid; grid-template-columns: 360px 1fr; gap: 20px; align-items: center; }
    table { width: 100%; border-collapse: collapse; margin-top: 8px; font-size: 12.5px; }
    th, td { border: 1px solid var(--line); padding: 7px 9px; text-align: left; vertical-align: top; }
    th { background: var(--canvas); color: var(--soft); font-weight: 600; }
    .num { text-align: right; font-variant-numeric: tabular-nums; }
    .cards { display: grid; gap: 10px; }
    .card { border: 1px solid var(--line); padding: 12px 14px; background: #fff; }
    .card-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-bottom: 6px; }
    .card p { margin: 4px 0; }
    .muted { color: var(--muted); }
    .badge { display: inline-block; padding: 1px 7px; border-radius: 2px; font-size: 11px; font-weight: 600; border: 1px solid var(--line); }
    .badge-red { border-color: var(--seal); color: var(--seal); background: #FDF3F2; }
    .badge-ok { border-color: var(--ok); color: var(--ok); }
    .badge-warn { border-color: var(--warn); color: var(--warn); }
    .badge-muted { color: var(--muted); }
    .excerpt { margin-top: 4px; padding: 4px 8px; background: var(--canvas); border-left: 2px solid var(--line); font-size: 11.5px; color: var(--soft); }
    ul { margin: 0; padding-left: 16px; }
    footer { margin-top: 26px; padding-top: 12px; border-top: 1px solid var(--line); color: var(--muted); font-size: 11.5px; display: flex; justify-content: space-between; }
    @media print {
      body { background: #fff; }
      .toolbar { display: none; }
      .page { border: 0; margin: 0; padding: 0; max-width: none; }
      .radar-wrap { grid-template-columns: 310px 1fr; }
    }
  </style>
</head>
<body>
  <div class="toolbar">
    <span>《企业外贸能力诊断报告（一企一档）》 · ${esc(report.companyName)} · V${report.version}</span>
    <button type="button" onclick="window.print()">打印 / 导出 PDF</button>
  </div>
  <main class="page">
    <header>
      <div>
        <div class="meta">${isSichuan ? '四川省贸产融合工业企业外贸能力诊断 · 一企一档（依据川商发〔2025〕16号）' : '工业企业外贸能力诊断 · 一企一档（全国通用六力模型）'}</div>
        <h1>${esc(report.companyName)} · 外贸能力诊断报告</h1>
        <div class="meta">
          评估版本：V${report.version}（${esc(modeLabel)}） ｜ 评估日期：${esc(dateStr)} ｜ 所属产业：${esc(report.industryLabel)}
          <br/>培育梯队：${esc(report.cultivationTierLabel)}（${esc(report.cultivationThreshold)}） ｜ 资料证据覆盖率：${report.dataCoveragePct}%（实证 ${report.evidenceCount} / 推断 ${report.inferenceCount} / 待补 ${report.missingCount}）
        </div>
      </div>
      <div class="seal-box${report.redlineTriggered ? ' redline' : ''}">
        <div class="seal-score">${report.totalScore}</div>
        <div><strong>${esc(report.gradeLabel)}</strong></div>
        <div class="meta">${report.redlineTriggered ? '触发合规红线封顶' : '六力加权总分'}</div>
      </div>
    </header>

    ${report.redlineTriggered ? `<div class="redline-banner">合规红线警示：${esc(report.redlineReason)}</div>` : ''}

    <h2>一、三层递进诊断结论（潜力 → 能力 → 堵点）</h2>
    <div class="grid-3">
      <div class="layer-card"><strong>第一层 · 潜力评估（Potency）</strong>${esc(report.threeLayerDiagnosis.potency)}</div>
      <div class="layer-card"><strong>第二层 · 能力评估（Capability）</strong>${esc(report.threeLayerDiagnosis.capability)}</div>
      <div class="layer-card"><strong>第三层 · 堵点归因（Bottleneck）</strong>${esc(report.threeLayerDiagnosis.bottleneckSummary)}</div>
    </div>
    <p><strong>分档处置方向：</strong>${esc(report.disposalDirection)}</p>
    <p><strong>${isSichuan ? '四川产业施策导向' : '行业出海施策导向'}：</strong>${esc(report.industryStatus)} ${esc(report.industryFocus)}</p>

    <h2>二、六维「六力模型」雷达图与加权评分</h2>
    <div class="radar-wrap">
      <div>${buildRadarSvg(report.dimensions)}</div>
      <table>
        <thead><tr><th>一级维度</th><th class="num">行业权重</th><th class="num">维度得分</th><th class="num">加权分</th><th>诊断评语</th></tr></thead>
        <tbody>${dimRows}</tbody>
      </table>
    </div>

    <h2>三、核心堵点归因标签（T1–T8）与应对抓手</h2>
    <div class="cards">${bottleneckCards}</div>

    <h2>四、首单路径建议与目标市场建议</h2>
    <div class="card" style="margin-bottom: 12px;">
      <p><strong>推荐首单路径：</strong>${esc(report.firstOrderPath.label)}</p>
      <p>${esc(report.firstOrderPath.rationale)}</p>
      <p class="muted"><strong>备选路径：</strong>${esc(report.firstOrderPath.alternatives.join('；'))}</p>
    </div>
    <table>
      <thead><tr><th>建议目标市场 / 区域</th><th>适配理由</th><th>准入与首单要点</th></tr></thead>
      <tbody>${marketRows}</tbody>
    </table>

    <h2>五、${isSichuan ? '四川经信 / 商务政策适配清单与梯队培育措施' : '出口政策工具适配清单与梯度培育措施'}</h2>
    <table>
      <thead><tr><th>适配政策 / 专项工具</th><th>主管部门</th><th>匹配依据</th><th>建议申报与落地动作</th></tr></thead>
      <tbody>${policyRows}</tbody>
    </table>

    <h2>六、12 个月分阶段跟踪指标与行动路线</h2>
    <table>
      <thead><tr><th>阶段与周期</th><th>阶段目标</th><th>关键动作</th><th>跟踪考核 KPI</th></tr></thead>
      <tbody>${roadmapRows}</tbody>
    </table>

    <h2>附表：24 项二级指标逐条取证与资料溯源</h2>
    <table>
      <thead><tr><th>编号</th><th>所属维度</th><th>二级指标</th><th class="num">得分</th><th>证据状态</th><th>评估依据与资料原文摘录</th></tr></thead>
      <tbody>${indicatorRows}</tbody>
    </table>

    <footer>
      <span>生成引擎：萤火 AI 工业企业外贸能力评估（${esc(report.modelProvider)} / ${esc(report.modelName)}）</span>
      <span>本报告仅供企业出海决策与政企培育参考，缺失项请补齐资料后重新评估</span>
    </footer>
  </main>
</body>
</html>`;
}
