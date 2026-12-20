import { createHash } from 'node:crypto';
import { AppError, type Principal } from '@firefly/shared';
import type { Repository } from '../db/types.js';
import type { MailAttachment } from './smtp-imap.js';
import type { UploadStorage } from '../routes/sources.js';

export async function attachmentManifest(repo: Repository, p: Principal, companyId: string, ids: string[]) {
  if (!ids.length) return [];
  const sources = await repo.listSources(p, companyId);
  return ids.map((id) => {
    const file = sources.find((s) => s.id === id && s.status === 'READY' && s.storageKey);
    return { id, title: file?.title ?? '资料不可用', version: file?.version ?? 0, sha256: file?.sha256 ?? '' };
  });
}

export async function loadLibraryAttachments(
  repo: Repository,
  p: Principal,
  companyId: string,
  storage: UploadStorage | undefined,
  sourceIds?: string[],
): Promise<MailAttachment[]> {
  if (!sourceIds?.length) return [];
  if (sourceIds.length > 3) throw new AppError(409, 'ATTACHMENT_LIMIT', '请选定不超过三份附件');
  if (!storage) throw new AppError(409, 'ATTACHMENT_UNAVAILABLE', '附件存储不可用，邮件未发出。');
  const sources = await repo.listSources(p, companyId);
  const facts = await repo.listCompanyClaims(p, companyId);
  if (facts.some((row) => row.sensitive && row.evidenceSourceId && sourceIds.includes(row.evidenceSourceId)))
    throw new AppError(409, 'RESTRICTED_ATTACHMENT', '附件包含标为敏感的事实，请改用脱敏公开版本。');
  const out: MailAttachment[] = [];
  for (const sid of sourceIds.slice(0, 3)) {
    const src = sources.find((s) => s.id === sid && s.storageKey && s.status === 'READY');
    if (!src?.storageKey) throw new AppError(409, 'ATTACHMENT_UNAVAILABLE', '所选资料不存在或尚未就绪，邮件未发出。');
    try {
      const content = await storage.get(src.storageKey);
      if (src.sha256 && createHash('sha256').update(content).digest('hex') !== src.sha256)
        throw new AppError(409, 'ATTACHMENT_CHANGED', '附件内容与入库版本不一致，请重新上传并审核。');
      if (!content.byteLength || content.byteLength > 10 * 1024 * 1024) throw new Error();
      const safeName = src.title.includes('.') ? src.title : `${src.title}.pdf`;
      out.push({
        filename: safeName,
        contentType: src.mimeType || 'application/octet-stream',
        content,
      });
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(409, 'ATTACHMENT_UNAVAILABLE', '附件不可读、为空或超过 10 MB，邮件未发出。');
    }
  }
  return out;
}
