/**
 * 外贸能力评估软联动提示条：
 * 在选市场（/market）、报价构建（/quotation）与自动托管策略页柔和呈现来自最新评估报告的建议与红线提醒，
 * 不强制拦截用户操作，点击即可直达《一企一档》完整评估报告。
 */
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type { AssessmentSoftLinkage, TradeCapabilityAssessment } from '@firefly/shared';
import { apiRequest } from '../api/client';

type LinkageTarget = keyof AssessmentSoftLinkage;

export function AssessmentLinkageNote({ companyId, target }: { companyId: string | undefined; target: LinkageTarget }) {
  const [searchParams] = useSearchParams();
  const threadId = searchParams.get('thread') || '';
  const [data, setData] = useState<{ hint: string; redline: boolean } | null>(null);

  useEffect(() => {
    if (!companyId) return;
    let active = true;
    void apiRequest<{ latest: TradeCapabilityAssessment | null; softLinkage: AssessmentSoftLinkage | null }>(
      `/companies/${encodeURIComponent(companyId)}/trade-assessment`,
    )
      .then((res) => {
        if (!active) return;
        const hint = res.softLinkage?.[target];
        if (hint) {
          setData({ hint, redline: Boolean(res.latest?.redlineTriggered) });
        } else {
          setData(null);
        }
      })
      .catch(() => {
        if (active) setData(null);
      });
    return () => {
      active = false;
    };
  }, [companyId, target]);

  if (!data || !companyId) return null;
  const qs = new URLSearchParams({ company: companyId, ...(threadId ? { thread: threadId } : {}) }).toString();
  return (
    <div className={`ta-linkage-note${data.redline ? ' ta-linkage-note-red' : ''}`} role="status">
      <span>{data.hint}</span>
      <Link to={`/assessment?${qs}`}>查看外贸能力评估报告</Link>
    </div>
  );
}
