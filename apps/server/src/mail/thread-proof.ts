import { createHash } from 'node:crypto';
import type { Principal } from '@firefly/shared';
import type { ConversationMessage, Repository } from '../db/types.js';
import { hasCustomerReply } from '../workflows/response-strategy.js';

// A thread ID can be forwarded. Record who the SMTP transport actually addressed,
// without persisting an extra plaintext recipient or trusting the current CRM address.
const outboundKind = 'SMTP_RECIPIENT_PROOF';
const signature = (...fields: string[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const validId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}@[a-z0-9.-]{1,253}$/i;
export async function recordRecipient(repo: Repository, p: Principal, companyId: string, id: string, to: string) {
  const address = to.trim().toLowerCase();
  if (!validId.test(id) || !/^[^\s@,;<>]+@[^\s@,;<>]+$/.test(address)) return;
  const key = signature(p.tenantId, companyId, id);
  await repo.updateWorkspaceRecord(p, companyId, outboundKind, key, { digest: signature(key, address), sentAt: new Date().toISOString() });
}

// Delivery is a transport observation only, never a customer reply.
async function envelope(repo: Repository, p: Principal, companyId: string, to: string, id: string) {
  if (!validId.test(id)) return;
  const key = signature(p.tenantId, companyId, id);
  const rows = (await repo.listWorkspaceRecords(p, companyId, outboundKind, key)).filter(
    (r) => r.kind === outboundKind && r.recordKey === key && r.tenantId === p.tenantId && r.companyId === companyId,
  );
  const row = rows[0];
  if (rows.length === 1 && row?.data['digest'] === signature(key, to.trim().toLowerCase())) return row;
}
export async function recordDeliveryReport(repo: Repository, p: Principal, companyId: string, to: string, id: string, at: string) {
  const stamp = Date.parse(at);
  if (!(stamp <= Date.now() && stamp >= Date.now() - 30 * 86400000)) return false;
  const row = await envelope(repo, p, companyId, to, id);
  if (!row || !(stamp >= Date.parse(String(row.data['sentAt'])))) return false;
  if (!row.data['deliveredAt']) await repo.updateWorkspaceRecord(p, companyId, outboundKind, row.recordKey, { deliveredAt: at });
  return true;
}
export async function deliveryReport(
  repo: Repository,
  p: Principal,
  companyId: string,
  customerId: string,
  channelId: string,
  to: string,
  history: ConversationMessage[],
  now: number,
) {
  const latest = history
    .filter(
      (m) =>
        m.tenantId === p.tenantId &&
        m.companyId === companyId &&
        m.customerId === customerId &&
        m.channelId === channelId &&
        m.channelType === 'EMAIL' &&
        m.origin === 'SMTP_API' &&
        m.direction === 'OUTBOUND',
    )
    .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));
  const out = latest[0],
    id = out?.externalReference?.startsWith('smtp:') ? out.externalReference.slice(5) : '';
  if (
    !out ||
    latest[1]?.occurredAt === out.occurredAt ||
    !(Date.parse(out.occurredAt) <= now && Date.parse(out.occurredAt) >= now - 30 * 86400000)
  )
    return;
  const proof = (await envelope(repo, p, companyId, to, id))?.data;
  if (!proof) return;
  const at = String(proof['deliveredAt']),
    stamp = Date.parse(at);
  if (stamp >= Date.parse(String(proof['sentAt'])) && stamp <= now && stamp >= now - 30 * 86400000) return at;
}

const kind = 'IMAP_REPLY_LINK';
function digest(m: ConversationMessage, address: string, reference: string) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        m.tenantId,
        m.companyId,
        m.customerId,
        m.conversationId,
        m.channelId,
        m.id,
        m.externalReference,
        address.trim().toLowerCase(),
        reference,
      ]),
    )
    .digest('hex');
}

// Only keep a one-way digest of a direct reply to an ID issued by our SMTP
// transport. References lists, quoted text and subject matches are insufficient.
export async function recordThreadHeader(repo: Repository, p: Principal, m: ConversationMessage, sender: string, header?: string) {
  const ref = header?.trim().replace(/^<([^<>]+)>$/, '$1');
  if (!ref || !validId.test(ref) || p.tenantId !== m.tenantId || m.origin !== 'IMAP_SYNC' || !hasCustomerReply(m, sender)) return;
  await repo.updateWorkspaceRecord(p, m.companyId, kind, m.id, { digest: digest(m, sender, ref) });
}

export async function linkedReply(
  repo: Repository,
  p: Principal,
  companyId: string,
  address: string,
  m: ConversationMessage,
  history: ConversationMessage[],
  now: number,
) {
  const stamp = Date.parse(m.occurredAt);
  if (
    m.tenantId !== p.tenantId ||
    m.companyId !== companyId ||
    m.origin !== 'IMAP_SYNC' ||
    !hasCustomerReply(m, address) ||
    !(stamp <= now && stamp >= now - 90 * 86400000)
  )
    return;
  const sent = history.filter(
    (s) =>
      s.tenantId === p.tenantId &&
      s.companyId === companyId &&
      s.customerId === m.customerId &&
      s.channelId === m.channelId &&
      s.conversationId === m.conversationId &&
      s.channelType === 'EMAIL' &&
      s.origin === 'SMTP_API' &&
      s.direction === 'OUTBOUND' &&
      s.externalReference?.startsWith('smtp:') &&
      Date.parse(s.occurredAt) < stamp &&
      Date.parse(s.occurredAt) >= now - 90 * 86400000,
  );
  if (!sent.length) return;
  const rows = await repo.listWorkspaceRecords(p, companyId, kind, m.id);
  const link = rows.find((r) => r.kind === kind && r.recordKey === m.id && r.companyId === companyId && r.tenantId === p.tenantId);
  if (!link) return;
  const matched = sent.filter((s) => digest(m, address, s.externalReference!.slice(5)) === link.data['digest']);
  if (matched.length !== 1) return;
  const sentId = matched[0]!.externalReference!.slice(5);
  const key = signature(p.tenantId, companyId, sentId);
  const evidence = (await repo.listWorkspaceRecords(p, companyId, outboundKind, key)).filter(
    (r) => r.kind === outboundKind && r.recordKey === key && r.companyId === companyId && r.tenantId === p.tenantId,
  );
  if (evidence.length && (evidence.length !== 1 || evidence[0]!.data['digest'] !== signature(key, address.trim().toLowerCase()))) return;
  return { outbound: matched[0]!.id, inbound: m.id, at: m.occurredAt, ...(evidence.length ? { recipientMatched: true } : {}) };
}
