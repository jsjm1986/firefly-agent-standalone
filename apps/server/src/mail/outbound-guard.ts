import { AppError, type Principal } from '@firefly/shared';
import type { Repository } from '../db/types.js';

// 部署级限制，所有租户和后台任务共用，不允许请求参数解除。未知配置按模拟处理。
export function outboundSimulation() {
  const mode = process.env['FIREFLY_OUTBOUND_MODE'];
  return mode !== undefined ? mode !== 'live' : process.env['NODE_ENV'] === 'production';
}

export async function assertNotStopped(repo: Repository, p: Principal) {
  const stop = await repo.getTenantEmergencyStop(p).catch(() => {
    throw new AppError(503, 'STOP_STATUS_UNKNOWN', '无法确认急停状态，本次不外发。请恢复连接后复查。');
  });
  if (stop) throw new AppError(423, 'EMERGENCY_STOP_ENGAGED', '企业已急停，未提交发送。请管理员解除后重新核对。');
}

export async function assertOutboundAllowed(repo: Repository, p: Principal) {
  await assertNotStopped(repo, p);
  if (outboundSimulation()) throw new AppError(409, 'OUTBOUND_SIMULATED', '当前为模拟外发，未提交到外部通道。可在沟通中心模拟发送邮件。');
}
