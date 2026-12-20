import { assertOutboundAllowed } from '../mail/outbound-guard.js';
import { createHash } from 'node:crypto';
import { AppError, type Principal } from '@firefly/shared';
import type { Repository } from '../db/types.js';

/** 在调用通道前提交占位。网络超时或进程中断不能被重试解释为未发送。 */
export async function dispatchOnce<T extends { messageId: string }>(
  repo: Repository,
  principal: Principal,
  companyId: string,
  customerId: string,
  intent: unknown[],
  send: () => Promise<T>,
): Promise<T> {
  await assertOutboundAllowed(repo, principal);
  const key =
    'mail:' +
    createHash('sha256')
      .update(JSON.stringify([customerId, ...intent]))
      .digest('hex');
  const previous = (await repo.listWorkspaceRecords(principal, companyId, 'DISPATCH', key)).find((row) => row.recordKey === key);
  const revision = previous?.data['state'] === 'REJECTED' ? Number(previous.data['revision']) : 0;
  const lock = await repo.writeWorkspaceRevision(principal, companyId, 'DISPATCH', key, revision, {
    customerId,
    state: 'SENDING',
    startedAt: new Date().toISOString(),
  });
  if (!lock) throw new AppError(409, 'DUPLICATE_MAIL', '该内容已提交发送，请先核对发送记录与通道回执，避免重复发送。');
  let result: T;
  try {
    result = await send();
  } catch (error) {
    // 仅明确的本地校验拒绝可重试。通道异常保留占位供核对。
    const rejected =
      error instanceof AppError &&
      error.statusCode >= 400 &&
      error.statusCode < 500 &&
      !['OUTREACH_STATE_CONFLICT', 'DISPATCH_CHANGED'].includes(error.code);
    await repo
      .writeWorkspaceRevision(principal, companyId, 'DISPATCH', key, revision + 1, {
        customerId,
        state: rejected ? 'REJECTED' : 'UNCERTAIN',
      })
      .catch(() => null);
    throw error;
  }
  await repo.writeWorkspaceRevision(principal, companyId, 'DISPATCH', key, revision + 1, {
    customerId,
    state: 'EXECUTED',
    receipt: result.messageId,
  });
  return result;
}
