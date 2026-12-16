import { createHash } from 'node:crypto';
import { AppError, digitalAssetInput, type Principal, type DigitalAsset } from '@firefly/shared';
import { z } from 'zod';
import type { Repository } from '../db/types.js';

function normalize({ type, address }: DigitalAsset) {
  if (type === '企业域名邮箱') {
    if (!z.email().safeParse(address).success) throw new AppError(422, 'INVALID_EMAIL', '请填写完整的企业邮箱地址');
    return address.toLowerCase();
  }
  if (type === 'WhatsApp 官号') {
    const phone = address.replace(/[\s()-]/g, '');
    if (!/^\+[1-9]\d{6,14}$/.test(phone)) throw new AppError(422, 'INVALID_PHONE', '请填写带 + 和国家码的 WhatsApp 号码');
    return phone;
  }
  if (type === '海外社媒主页' && /^@[\p{L}\d._-]{1,100}$/u.test(address)) return address;
  const url = URL.parse(address);
  if (
    !url ||
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.hostname.includes('.')
  )
    throw new AppError(422, 'INVALID_ASSET_URL', '请填写公开主页的完整网址，去掉登录信息、查询参数和片段');
  return url.href;
}

export async function listDigitalAssets(repo: Repository, p: Principal, companyId: string) {
  if (!(await repo.getCompany(p, companyId))) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
  const rows = await repo.listWorkspaceRecords(p, companyId, 'DIGITAL_ASSET');
  return rows.map((r) => digitalAssetInput.parse(r.data));
}

export async function saveDigitalAsset(repo: Repository, p: Principal, companyId: string, raw: unknown) {
  if (!['OWNER', 'ADMIN', 'OPERATOR'].includes(p.role)) throw new AppError(403, 'FORBIDDEN', '无权维护企业资产');
  if (!(await repo.getCompany(p, companyId))) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
  const asset = digitalAssetInput.parse(raw);
  if (!asset.revision && asset.inactive) throw new AppError(422, 'ARCHIVE_MISSING', '只能停用已有记录');
  const address = normalize(asset);
  const key = createHash('sha256')
    .update(asset.type + '|' + address)
    .digest('hex');
  const row = await repo.writeWorkspaceRevision(p, companyId, 'DIGITAL_ASSET', key, asset.revision, { ...asset, address });
  if (!row) throw new AppError(409, 'ASSET_CHANGED', '该地址已归档或版本已更新，请刷新后编辑原记录');
  await repo.appendAudit(p, {
    action: 'DIGITAL_ASSET_UPDATED',
    entityType: 'company',
    entityId: companyId,
    after: { assetId: row.id, type: asset.type, revision: asset.revision + 1, inactive: asset.inactive },
  });
  return digitalAssetInput.parse(row.data);
}
