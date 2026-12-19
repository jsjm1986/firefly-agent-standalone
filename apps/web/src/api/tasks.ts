/**
 * 中央任务清单（BE-09）——durable 后台任务的租户级投影。
 */
import { apiRequest } from './client';

export type TaskItem = {
  runId: string;
  workflow: string;
  label: string;
  status: 'queued' | 'running' | 'sleeping' | 'waiting' | 'completed' | 'failed' | 'cancelled';
  active: boolean;
  error: string | null;
  stepSeq: number;
  wakeAt: string | null;
  createdAt: string;
  updatedAt: string;
  cancellable: boolean;
  retryable: boolean;
};

export type TaskList = {
  tasks: TaskItem[];
  counts: { active: number; failed: number; total: number };
};

export function fetchTasks(limit = 50): Promise<TaskList> {
  return apiRequest<TaskList>(`/tasks?limit=${limit}`);
}

export function cancelTask(runId: string): Promise<{ runId: string; status: string; alreadyTerminal: boolean; message: string }> {
  return apiRequest(`/tasks/${encodeURIComponent(runId)}/cancel`, { method: 'POST' });
}
