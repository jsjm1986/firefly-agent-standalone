/**
 * 中央任务清单（BE-09）——Monitor「大脑后台运行任务」面板的真实任务区。
 * 此前该面板只有三张固定语义卡，不反映任何真实运行实体；本组件把 durable
 * 后台任务投影上屏：活跃任务优先（可取消），终态任务带状态与错误。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { cancelTask, fetchTasks, type TaskItem } from '../api/tasks';

const STATUS_ZH: Record<TaskItem['status'], string> = {
  queued: '排队中',
  running: '运行中',
  sleeping: '等待唤醒',
  waiting: '等待输入',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

const STATUS_COLOR: Record<TaskItem['status'], string> = {
  queued: '#2563eb',
  running: '#2563eb',
  sleeping: '#2563eb',
  waiting: '#d97706',
  completed: '#16a34a',
  failed: '#dc2626',
  cancelled: '#64748b',
};

function elapsed(from: string): string {
  const ms = Date.now() - Date.parse(from);
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} 秒`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} 分钟`;
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)} 小时`;
  return `${Math.round(ms / 86_400_000)} 天`;
}

export function TaskList({ refreshKey }: { refreshKey?: number }) {
  const [tasks, setTasks] = useState<TaskItem[] | null>(null);
  const [notice, setNotice] = useState<string>('');
  const [cancelling, setCancelling] = useState<string>('');
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetchTasks(30);
      setTasks(res.tasks);
    } catch {
      // 静默：面板级失败不打扰，下一轮轮询自愈
    }
  }, []);

  useEffect(() => {
    void load();
    timer.current = setInterval(() => void load(), 20_000);
    return () => {
      if (timer.current) clearInterval(timer.current);
    };
  }, [load, refreshKey]);

  const onCancel = async (task: TaskItem) => {
    setCancelling(task.runId);
    setNotice('');
    try {
      const res = await cancelTask(task.runId);
      setNotice(res.message);
    } catch {
      setNotice('取消失败，请稍后重试');
    } finally {
      setCancelling('');
      void load();
    }
  };

  if (!tasks) return null;
  const active = tasks.filter((t) => t.active);
  const terminal = tasks.filter((t) => !t.active).slice(0, 5);
  const shown = [...active, ...terminal];

  return (
    <div className="space-y-2">
      {notice ? <div className="text-[11.5px] text-slate-500 leading-snug">{notice}</div> : null}
      {shown.length === 0 ? (
        <div className="text-[12px] text-slate-400 py-1">暂无后台任务——从对话或页面发起的勘探、巡检、研究会列在这里。</div>
      ) : (
        shown.map((task) => (
          <div key={task.runId} className="flex items-start justify-between gap-2 py-1.5 border-b border-slate-100 last:border-0">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span
                  className={task.active ? 'inline-block w-1.5 h-1.5 rounded-full animate-pulse' : 'inline-block w-1.5 h-1.5 rounded-full'}
                  style={{ background: STATUS_COLOR[task.status] }}
                />
                <span className="text-[12.5px] font-medium text-slate-800 truncate">{task.label}</span>
                <span className="text-[11px] shrink-0" style={{ color: STATUS_COLOR[task.status] }}>
                  {STATUS_ZH[task.status]}
                </span>
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5 truncate pl-3">
                {task.status === 'failed' && task.error
                  ? task.error
                  : task.active
                    ? `已进行 ${elapsed(task.createdAt)}${task.stepSeq > 0 ? ` · 第 ${task.stepSeq} 步` : ''}`
                    : `${elapsed(task.updatedAt)}前结束`}
              </div>
            </div>
            {task.cancellable ? (
              <button
                className="text-[11.5px] text-slate-500 hover:text-red-600 shrink-0 disabled:opacity-40"
                disabled={cancelling === task.runId}
                onClick={() => void onCancel(task)}
              >
                {cancelling === task.runId ? '取消中…' : '取消'}
              </button>
            ) : null}
          </div>
        ))
      )}
    </div>
  );
}
