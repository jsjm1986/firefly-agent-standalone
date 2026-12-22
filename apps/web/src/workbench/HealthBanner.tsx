/**
 * 系统健康工作面横幅——健康面原先只埋在设置页自检 tab，用户在指挥台/获客/沟通面
 * 作业时对「AI 供应商双灭」「全租户急停」「任务死信」零感知，撞墙才发现（余额
 * 耗尽事故的实证教训）。此处把 CRITICAL/WARNING 聚合前置到工作区顶栏下方：
 * 红色=致命（AI 瘫痪/急停/死信），琥珀=警告（余额低位/降级中/通道异常），
 * 点击直达设置页自检面处置。数据全是服务端真实状态聚合，60 秒轮询。
 */
import { useEffect, useState } from 'react';
import { AlertTriangle, ShieldAlert, ChevronRight } from 'lucide-react';
import { apiRequest } from '../api/client';

type HealthSummary = {
  ok: boolean;
  summary: { critical: number; warning: number };
  items: { key: string; severity: 'CRITICAL' | 'WARNING'; title: string }[];
};

export function HealthBanner({ companyId, onGo }: { companyId: string; onGo: (to: string) => void }) {
  const [health, setHealth] = useState<HealthSummary | null>(null);
  useEffect(() => {
    if (!companyId) {
      setHealth(null);
      return;
    }
    let alive = true;
    const load = () => {
      void apiRequest<HealthSummary>('/companies/' + encodeURIComponent(companyId) + '/system-health')
        .then((res) => {
          if (alive) setHealth(res);
        })
        .catch(() => {
          // 健康面自身失败不呈报—— banner 的失败不该再惊扰用户
        });
    };
    load();
    const timer = setInterval(load, 60000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [companyId]);

  if (!health || health.ok) return null;
  const critical = health.items.find((item) => item.severity === 'CRITICAL');
  const first = critical ?? health.items[0];
  if (!first) return null;
  const total = health.summary.critical + health.summary.warning;
  const isCritical = Boolean(critical);
  return (
    <button
      className={
        'wb-ui w-full flex items-center gap-2 px-4 lg:px-6 py-1.5 text-left text-[12.5px] border-b shrink-0 ' +
        (isCritical
          ? 'bg-red-50 border-red-200 text-red-800 hover:bg-red-100/70'
          : 'bg-amber-50 border-amber-200 text-amber-800 hover:bg-amber-100/70')
      }
      onClick={() => onGo('/settings?tab=health')}
      aria-label="系统健康告警，点击查看处置"
    >
      {isCritical ? <ShieldAlert size={14} className="shrink-0" /> : <AlertTriangle size={14} className="shrink-0" />}
      <span className="font-medium truncate">{first.title}</span>
      {total > 1 ? <span className="shrink-0 opacity-75">+{total - 1} 项</span> : null}
      <span className="ml-auto shrink-0 inline-flex items-center gap-0.5 text-[12px] opacity-80">
        查看处置
        <ChevronRight size={13} />
      </span>
    </button>
  );
}
