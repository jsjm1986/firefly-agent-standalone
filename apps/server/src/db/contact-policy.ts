import { AppError, type Principal } from '@firefly/shared';
import { z } from 'zod';
import type { Repository } from './types.js';

const kind = 'CONTACT_PREFERENCE';
// 同时覆盖历史导入及新来信。数据库先筛选候选，只有客户本人写的明确请求才会触发。
export const optOutMarkers =
  '退订|停止|联系|来信|邮件|unsubscribe|contact|remove|stop|enviar|envie|cancelar|baja|désabonn|abmeld|schreiben|descadastr|hủy đăng ký';
export function requestsNoContact(text: string) {
  const own = text
    .split(
      /^(?:>+|On .+wrote:|Em .+escreveu:|Am .+schrieb:|Le .+a écrit\s*:|From:|De:|发件人[:：]|原始邮件[:：]?|-+ *Original Message|-+ *原始邮件|---+\s*$|___+\s*$|--\s*$)/im,
      1,
    )[0]!
    .split(/\r?\n/)
    .filter((line) => !/^\s*>/.test(line))
    .join('\n')
    .trim();
  return (
    /^(?:subject:\s*)?(?:(?:please\s+)?unsubscribe(?:\s+(?:me|us))?|(?:请)?退订)\s*[,，。;；.!！]/imu.test(own) ||
    /^(?:请)?[「"'“”«]?(?:退订|停止|unsubscribe(?: me)?|stop|cancelar|descadastrar|dar de baja|baja|abmelden|hủy đăng ký)[」"'“”».。!！\s]*$/iu.test(
      own,
    ) ||
    /(?:请勿|请不要|不要|别|停止)(?:再|继续)?(?:联系(?:我|我们)?|给(?:我|我们)?发(?:送)?邮件|发送邮件|来信)|(?:请帮我|我要|请)退订/u.test(
      own,
    ) ||
    /\b(?:please (?:unsubscribe me|remove (?:me|us) from (?:your|the) (?:mailing |email )?list)|(?:do not|don['’]t|never) contact (?:me|us)|stop (?:contacting|emailing) (?:me|us)|remove (?:me|us) from your (?:mailing |email )?list|não (?:me |nos )?(?:contacte|contate|envie mais)|no (?:me |nos )?contacte(?:n)?|bitte nicht mehr schreiben|merci de me désabonner)\b/iu.test(
      own,
    )
  );
}

export type Restriction = { action: 'pause' | 'stop'; reason: string; until: string | null };
type Preference = {
  revision: number;
  action: 'pause' | 'stop' | 'resume';
  reason: string;
  until: string | null;
  acknowledged: string | null;
};
export async function contactPolicies(repo: Repository, p: Principal, companyId: string, customerId?: string) {
  // These may share a single transaction client during the final delivery check.
  const records = await repo.listWorkspaceRecords(p, companyId, kind, customerId);
  const requests = await repo.listContactOptOuts(p, companyId, customerId);
  const preferences = new Map(records.map((row) => [row.recordKey, row.data as Preference]));
  const blocked = new Map<string, Restriction>();
  for (const [id, item] of preferences) {
    if (item.action === 'stop' || (item.action === 'pause' && item.until && Date.parse(item.until) > Date.now()))
      blocked.set(id, { action: item.action, reason: item.reason, until: item.until });
  }
  for (const [id, message] of requests) {
    if (preferences.get(id)?.acknowledged !== message)
      blocked.set(id, { action: 'stop', reason: '客户曾明确要求停止联系。恢复前需核实客户重新同意的依据。', until: null });
  }
  return { blocked, preferences, requests };
}

export const preferenceRequest = z.object({
  customerId: z.string().uuid(),
  action: z.enum(['pause', 'stop', 'resume']),
  reason: z.string().trim().min(2).max(400).describe('记录客户要求或业务理由。恢复联系必须注明重新同意的依据'),
  until: z.string().datetime({ offset: true }).optional().describe('暂停到此时间，必须包含时区'),
  revision: z.number().int().nonnegative().optional(),
  acknowledged: z.string().uuid().nullable().optional(),
});
type Request = z.infer<typeof preferenceRequest>;
const changed = () => new AppError(409, 'PREFERENCE_CHANGED', '客户的联系要求已变化，请重新查看并确认。');
export async function preparePreference(repo: Repository, p: Principal, companyId: string, input: Request) {
  const customer = await repo.getCustomer(p, input.customerId);
  if (!customer || customer.companyId !== companyId) throw new AppError(404, 'CUSTOMER_NOT_FOUND', '客户不存在');
  const { blocked, preferences, requests } = await contactPolicies(repo, p, companyId, customer.id);
  const previous = blocked.get(customer.id);
  const revision = preferences.get(customer.id)?.revision ?? 0;
  const acknowledged = requests.get(customer.id) ?? null;
  if (
    (input.revision !== undefined && input.revision !== revision) ||
    (input.acknowledged !== undefined && input.acknowledged !== acknowledged)
  )
    throw changed();
  if (input.action === 'pause' && (!input.until || Date.parse(input.until) <= Date.now()))
    throw new AppError(400, 'PAUSE_UNTIL_REQUIRED', '请指定未来的恢复时间及所在时区。');
  if (input.action === 'pause' && previous?.action === 'stop')
    throw new AppError(409, 'CONTACT_STOPPED', '已停止联系，不能改为到期自动恢复。请先确认客户重新同意。');
  if (input.action === 'resume' && !previous) throw changed();
  const args = {
    customerId: customer.id,
    action: input.action,
    reason: input.reason,
    ...(input.action === 'pause' ? { until: input.until! } : {}),
    revision,
    acknowledged,
  };
  const verb =
    input.action === 'stop'
      ? '停止联系，直到客户重新同意'
      : input.action === 'pause'
        ? '暂停联系至 ' + input.until
        : '恢复联系，确认已取得客户同意';
  return { args, userSummary: customer.legalName + ' · ' + verb + '。' + input.reason + '。适用于本客户所有渠道，不发送消息。' };
}

export async function savePreference(repo: Repository, p: Principal, companyId: string, input: Request) {
  if (input.revision === undefined || input.acknowledged === undefined) throw changed();
  return repo.atomic(p, 'delivery:' + input.customerId, () => persistPreference(repo, p, companyId, input));
}
// 已在导入事务中。只接受停联，不允许通过覆盖备注解除既有客户限制。
export async function stopImportedContact(repo: Repository, p: Principal, companyId: string, customerId: string) {
  const { blocked, preferences, requests } = await contactPolicies(repo, p, companyId, customerId);
  if (blocked.get(customerId)?.action === 'stop') return;
  return persistPreference(repo, p, companyId, {
    customerId,
    action: 'stop',
    reason: '导入的历史备注标明停止联系，恢复前请确认客户重新同意。',
    revision: preferences.get(customerId)?.revision ?? 0,
    acknowledged: requests.get(customerId) ?? null,
  });
}
async function persistPreference(repo: Repository, p: Principal, companyId: string, input: Request) {
  const { args, userSummary } = await preparePreference(repo, p, companyId, input);
  const saved = await repo.writeWorkspaceRevision(p, companyId, kind, input.customerId, args.revision, {
    ...args,
    until: args.until ?? null,
  });
  if (!saved) throw changed();
  await repo.appendAudit(p, {
    action: 'CONTACT_' + args.action.toUpperCase(),
    entityType: 'workspace_record',
    entityId: saved.id,
    after: saved.data,
  });
  return { summary: userSummary, output: saved.data };
}
