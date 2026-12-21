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
  /** 失败性质：guardrail=业务护栏正确拦截（中性呈现）；system=系统故障。非失败运行为 null。 */
  failureKind?: 'guardrail' | 'system' | null;
  stepSeq: number;
  wakeAt: string | null;
  createdAt: string;
  updatedAt: string;
  cancellable: boolean;
  retryable: boolean;
  deadLetter?: boolean;
};

export type TaskList = {
  tasks: TaskItem[];
  counts: { active: number; failed: number; deadLetter?: number; total: number };
};

export function fetchTasks(limit = 50): Promise<TaskList> {
  return apiRequest<TaskList>(`/tasks?limit=${limit}`);
}

export type TaskStep = {
  seq: number;
  name: string;
  status: 'completed' | 'failed' | 'running' | 'pending';
  attempts: number;
  error: string | null;
};

export type TaskDetail = TaskItem & {
  currentStep: string | null;
  steps: TaskStep[];
};

export function fetchTaskDetail(runId: string): Promise<TaskDetail> {
  return apiRequest<TaskDetail>(`/tasks/${encodeURIComponent(runId)}`);
}

export function cancelTask(runId: string): Promise<{ runId: string; status: string; alreadyTerminal: boolean; message: string }> {
  return apiRequest(`/tasks/${encodeURIComponent(runId)}/cancel`, { method: 'POST' });
}
