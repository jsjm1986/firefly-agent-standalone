import { createHash, randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { unzipSync } from 'fflate';
import { z } from 'zod';
import { defineWorkflow, type WorkflowDefinition } from '@firefly/durable';
import { parseDocument, type SourceContentExtractor } from '@firefly/domain';
import { AppError, notFound, type Principal } from '@firefly/shared';
import type { HarnessStore } from '@firefly/harness';
import type { Claim, ProfileVersion, Repository } from '../db/types.js';
import { chunkText, type UploadStorage, type WebsiteSourceFetcherLike } from '../routes/sources.js';
import type { WorkflowRunner } from './runner.js';

export const MATERIALS_WORKFLOW = 'source_extraction';
export const MATERIALS_REVIEW_STEP = 'review-materials';
export const MAX_MATERIAL_FILE_BYTES = 25 * 1024 * 1024;
const MAX_ARCHIVE_CONTENT_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 60;
const mimeTypes: Readonly<Record<string, string>> = {
  '.txt': 'text/plain',
  '.md': 'text/plain',
  '.csv': 'text/csv',
  '.tsv': 'text/plain',
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.doc': 'application/msword',
  '.rtf': 'application/rtf',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xls': 'application/vnd.ms-excel',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.mpeg': 'audio/mpeg',
  '.mpga': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm',
};

const uuid = z.string().uuid();
const materialsContext = z.object({
  threadId: uuid,
  userId: uuid,
  filename: z.string().min(1).max(240),
});
export const materialsUrl = z.url({ protocol: /^https?$/ }).max(2000);
export const materialsInput = z.union([
  materialsContext.extend({ storageKey: z.string().min(1) }),
  materialsContext.extend({ url: materialsUrl }),
]);
export type MaterialsInput = z.infer<typeof materialsInput>;
export const materialsTarget = z.discriminatedUnion('type', [
  z.object({ type: z.literal('existing'), companyId: uuid }),
  z.object({
    type: z.literal('new'),
    legalName: z.string().trim().min(2).max(200),
    displayName: z.string().trim().min(2).max(100).optional(),
  }),
]);
export const materialsSelection = z.array(z.number().int().nonnegative()).min(1).max(MAX_FILES).optional();
const signal = z.discriminatedUnion('type', [
  z.object({ type: z.literal('confirm'), userId: uuid, target: materialsTarget, entryIds: materialsSelection }),
  z.object({ type: z.literal('replace'), entryId: z.number().int(), filename: z.string(), storageKey: z.string() }),
]);
const storageInput = z.object({ filename: z.string(), storageKey: z.string(), sha256: z.string() });
type FileInput = z.infer<typeof storageInput>;
type FileResult = { id: number; name: string } & (
  | { state: 'ready'; file: FileInput; mimeType: string; text: string; warning?: string; warnings?: string[]; sourceUrl?: string }
  | { state: 'failed' | 'skipped' | 'duplicate'; reason: string }
);
type StagedFile = { id: number; name: string } & (
  | { state: 'staged'; file: FileInput }
  | Extract<FileResult, { state: 'failed' | 'skipped' | 'duplicate' }>
);
export type MaterialsReview = {
  revision: number;
  suggestedNames: string[];
  entries: Array<{ id: number; name: string; state: FileResult['state']; detail?: string }>;
};
export type MaterialsOutput = {
  companyId: string;
  profile: ProfileVersion;
  claims: Claim[];
  sources: Array<{ id: string; title: string }>;
  clarificationRunId?: string;
  warnings?: string[];
};

type Dependencies = {
  repository: Repository;
  harnessStore: HarnessStore;
  storage: UploadStorage;
  extractor: SourceContentExtractor;
  websiteFetcher?: WebsiteSourceFetcherLike | undefined;
  startClarification?: (
    p: Principal,
    input: { companyId: string; threadId: string; profileId: string; preferredProduct?: string },
  ) => Promise<string>;
};

export const materialsSignalName = (revision: number) => 'materials-review-' + revision;
export const materialMimeType = (filename: string) => mimeTypes[extname(filename).toLowerCase()];
export const isMaterialsArchive = (filename: string) => extname(filename).toLowerCase() === '.zip';
const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

export async function startCompanyMaterials(
  runner: WorkflowRunner,
  repository: Repository,
  principal: Principal,
  input: MaterialsInput,
  sourceKey: string,
) {
  const key = input.threadId + ':' + ('url' in input ? 'url:' + digest(Buffer.from(sourceKey)) : sourceKey);
  let run = await runner.startWorkflow(MATERIALS_WORKFLOW, input, { tenantId: principal.tenantId, idempotencyKey: key });
  while (run.alreadyExisted && ['failed', 'cancelled'].includes(run.status)) {
    run = await runner.startWorkflow(MATERIALS_WORKFLOW, input, { tenantId: principal.tenantId, idempotencyKey: key + ':' + run.runId });
  }
  if (!run.alreadyExisted)
    await repository.appendAudit(principal, {
      action: 'COMPANY_MATERIALS_UPLOADED',
      entityType: 'workflow_run',
      entityId: run.runId,
      after: { threadId: input.threadId, filename: input.filename },
    });
  return run;
}

export const websiteMaterialsInput = (principal: Principal, threadId: string, url: string): MaterialsInput => ({
  threadId,
  userId: principal.userId,
  filename: new URL(url).hostname.slice(0, 240),
  url,
});

function isPrivateMaterial(name: string): boolean {
  return /客户(?:名单|名录|研究)|内部报价|订单|合同|(?:^|[/_-])(?:customers?|orders?|contracts?)(?:[./_-]|$)/i.test(name);
}

function normalizedPath(name: string): string {
  return name.replaceAll('\\', '/').normalize('NFC');
}

function materialFilename(name: string): string {
  return normalizedPath(name).split('/').at(-1) ?? '';
}

async function stageArchive(storage: UploadStorage, key: string): Promise<StagedFile[]> {
  const archive = await storage.get(key);
  const index: Array<{ name: string; reason?: string }> = [];
  const visited = new Set<string>();
  let totalSize = 0;
  let entryCount = 0;
  let contents: Record<string, Uint8Array>;
  try {
    contents = unzipSync(archive, {
      filter(entry) {
        const path = normalizedPath(entry.name);
        if (++entryCount > MAX_FILES * 4) throw new AppError(422, 'MATERIALS_ARCHIVE_LIMIT', 'ZIP 条目过多，请按企业或主题分包上传');
        if (path.endsWith('/') || path.split('/').some((part) => part === '__MACOSX' || (part.startsWith('.') && part !== '..')))
          return false;
        if (index.length >= MAX_FILES) throw new AppError(422, 'MATERIALS_ARCHIVE_LIMIT', '每个 ZIP 最多处理 60 份资料，请分包上传');
        if (
          path.length > 240 ||
          /[\u0000-\u001f\u007f]/.test(path) ||
          path.startsWith('/') ||
          /^[A-Za-z]:/.test(path) ||
          path.split('/').includes('..') ||
          ((entry.attrs >>> 28) & 15) === 10
        ) {
          throw new AppError(422, 'MATERIALS_ARCHIVE_PATH', 'ZIP 内含无效的文件路径或链接，请重新打包');
        }
        let reason: string | undefined;
        if (visited.has(path)) reason = '压缩包内已有同名文件';
        else if (isPrivateMaterial(path)) reason = '识别为客户或交易资料，暂不用于企业画像';
        else if (!materialMimeType(path)) reason = '该格式暂未用于批量画像，请换成 PDF、Word、Excel、文本或支持的图片';
        else if (entry.compression !== 0 && entry.compression !== 8) reason = '暂不支持该文件的压缩方式，请单独补交';
        else if (entry.originalSize === 0) reason = '文件为空';
        else if (entry.originalSize > MAX_MATERIAL_FILE_BYTES) reason = '文件解压后超过 25 MB';
        visited.add(path);
        index.push({ name: entry.name, ...(reason ? { reason } : {}) });
        if (reason) return false;
        totalSize += Math.max(entry.originalSize, entry.compression === 0 ? entry.size : 0);
        if (totalSize > MAX_ARCHIVE_CONTENT_BYTES)
          throw new AppError(422, 'MATERIALS_ARCHIVE_LIMIT', 'ZIP 解压后的资料超过 64 MB，请分包上传');
        return true;
      },
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(422, 'MATERIALS_INVALID_ZIP', '无法读取 ZIP，请检查文件是否完整或需要密码');
  }
  if (!index.length) throw new AppError(422, 'MATERIALS_EMPTY_ZIP', 'ZIP 内没有可处理的文件');

  const staged: StagedFile[] = [];
  const seen = new Set<string>();
  for (const [id, entry] of index.entries()) {
    const name = normalizedPath(entry.name);
    const bytes = contents[entry.name];
    if (entry.reason || !bytes?.length) {
      staged.push({ id, name, state: 'skipped', reason: entry.reason ?? '无法读取文件内容' });
      continue;
    }
    const sha256 = digest(bytes);
    if (seen.has(sha256)) {
      staged.push({ id, name, state: 'duplicate', reason: '资料包内已有相同内容' });
      continue;
    }
    seen.add(sha256);
    const filename = materialFilename(name);
    const storageKey = await storage.put(filename, Buffer.from(bytes));
    staged.push({ id, name, state: 'staged', file: { filename, storageKey, sha256 } });
  }
  return staged;
}

export async function parseMaterialFile(
  deps: Pick<Dependencies, 'storage' | 'extractor'>,
  id: number,
  name: string,
  file: FileInput,
): Promise<FileResult> {
  const mimeType = materialMimeType(file.filename);
  if (!mimeType || isPrivateMaterial(file.filename)) return { id, name, state: 'skipped', reason: '该文件暂不用于企业画像' };
  const data = await deps.storage.get(file.storageKey);
  try {
    const input = { filename: file.filename, mimeType, data };
    let parsed;
    try {
      parsed = await parseDocument(input);
    } catch (error) {
      if (!(error instanceof AppError) || !['SOURCE_TEXT_TOO_SHORT', 'PDF_PARSE_FAILED', 'UNSUPPORTED_DOCUMENT_TYPE'].includes(error.code))
        throw error;
      parsed = await deps.extractor.extract(input);
    }
    return {
      id,
      name,
      state: 'ready',
      file,
      mimeType,
      text: parsed.text,
      ...(parsed.warnings[0] ? { warning: parsed.warnings[0], warnings: parsed.warnings } : {}),
    };
  } catch (error) {
    return { id, name, state: 'failed', reason: error instanceof AppError ? error.message : '文件解析失败，请单独补交可读版本' };
  }
}

function buildReview(files: FileResult[], revision: number): MaterialsReview {
  const names = new Set<string>();
  for (const file of files) {
    if (file.state !== 'ready') continue;
    for (const line of file.text.slice(0, 6000).split(/\r?\n/)) {
      const labeledName = line.match(/^\s*(?:企业名称|公司名称|法定名称|company name|legal name)\s*[:：]\s*(.{2,120})$/i)?.[1];
      const companyHeading = line.trim().match(/^[\p{L}\p{N}（）()·& .-]{2,70}(?:股份有限公司|有限责任公司|有限公司)$/u)?.[0];
      const name = (labeledName ?? companyHeading)?.trim();
      if (name) names.add(name);
    }
  }
  return {
    revision,
    suggestedNames: [...names].slice(0, 8),
    entries: files.map((f) => ({
      id: f.id,
      name: f.name,
      state: f.state,
      ...(f.state === 'ready' ? (f.warning ? { detail: f.warning } : {}) : { detail: f.reason }),
    })),
  };
}

export async function activeWriter(repository: Repository, tenantId: string, userId: string): Promise<Principal> {
  const scope: Principal = { tenantId, userId, email: '', role: 'OWNER' };
  const member = (await repository.listTenantMembers(scope)).find((m) => m.id === userId && m.status === 'ACTIVE');
  if (!member || !['OWNER', 'ADMIN', 'OPERATOR'].includes(member.role)) {
    throw new AppError(403, 'MATERIALS_WRITE_FORBIDDEN', '当前成员无权保存企业资料，请由有权限的同事发起任务');
  }
  return { ...scope, email: member.email, role: member.role };
}

export function defineSourceIntake(
  deps: Dependencies,
  profileAnalysis: WorkflowDefinition<
    { companyId: string; userId: string; profileId?: string },
    { profile: ProfileVersion; claims: Claim[] }
  >,
) {
  return defineWorkflow({
    name: MATERIALS_WORKFLOW,
    inputSchema: materialsInput,
    async run(ctx, input): Promise<MaterialsOutput> {
      await ctx.step('check-uploader', () => activeWriter(deps.repository, ctx.tenantId, input.userId));
      const files: FileResult[] = [];
      if ('url' in input) {
        files.push(
          await ctx.step('read-company-website', async () => {
            if (!deps.websiteFetcher) throw new AppError(503, 'WEBSITE_FETCH_UNAVAILABLE', '官网资料读取尚未配置');
            const page = await deps.websiteFetcher.fetch(input.url);
            const name = page.title.slice(0, 240) || input.filename;
            return {
              id: 0,
              name,
              state: 'ready',
              mimeType: 'text/html',
              text: page.text,
              sourceUrl: page.canonicalUrl,
              file: { filename: name, storageKey: '', sha256: digest(Buffer.from(page.canonicalUrl + '\n' + page.text)) },
              ...(page.warnings[0] ? { warning: page.warnings[0], warnings: page.warnings } : {}),
            };
          }),
        );
      } else {
        const staged: StagedFile[] = isMaterialsArchive(input.filename)
          ? await ctx.step('unpack-archive', () => stageArchive(deps.storage, input.storageKey))
          : await ctx.step('stage-file', async () => [
              {
                id: 0,
                name: input.filename,
                state: 'staged',
                file: { filename: input.filename, storageKey: input.storageKey, sha256: digest(await deps.storage.get(input.storageKey)) },
              },
            ]);
        for (const entry of staged) {
          files.push(
            entry.state === 'staged'
              ? await ctx.step('parse-file-' + entry.id, () => parseMaterialFile(deps, entry.id, entry.name, entry.file))
              : entry,
          );
        }
      }
      let choice: Extract<z.infer<typeof signal>, { type: 'confirm' }>;
      for (let revision = 0; ; revision += 1) {
        await ctx.step(MATERIALS_REVIEW_STEP, () => buildReview(files, revision));
        const decision = signal.parse(await ctx.waitSignal(materialsSignalName(revision)));
        if (decision.type === 'confirm') {
          choice = decision;
          break;
        }
        const index = files.findIndex((file) => file.id === decision.entryId && file.state !== 'ready');
        if (index < 0) continue;
        const prior = files[index]!;
        files[index] = await ctx.step('replace-file-' + revision, async () => {
          const sha256 = digest(await deps.storage.get(decision.storageKey));
          const duplicate = files.some((file) => file.state === 'ready' && file.file.sha256 === sha256);
          if (duplicate) return { id: prior.id, name: decision.filename, state: 'duplicate' as const, reason: '资料包已有相同内容' };
          return parseMaterialFile(deps, prior.id, decision.filename, {
            filename: decision.filename,
            storageKey: decision.storageKey,
            sha256,
          });
        });
      }

      const selected = choice.entryIds ? new Set(choice.entryIds) : null;
      const ready = files.filter(
        (file): file is Extract<FileResult, { state: 'ready' }> => file.state === 'ready' && (!selected || selected.has(file.id)),
      );
      if (!ready.length) throw new AppError(422, 'MATERIALS_NO_READABLE_FILES', '请补交至少一份可读资料');
      const principal = await ctx.step('check-materials-permission', () => activeWriter(deps.repository, ctx.tenantId, choice.userId));
      const company = await ctx.step('save-materials-company', async () => {
        const thread = await deps.harnessStore.getThread(input.threadId);
        if (!thread || thread.tenantId !== ctx.tenantId || thread.status === 'archived') throw notFound('活动会话');
        const target = choice.target;
        if (
          thread.companyId &&
          (target.type !== 'existing' || thread.companyId !== target.companyId) &&
          !(target.type === 'new' && thread.companyId === ctx.runId)
        ) {
          throw new AppError(409, 'MATERIALS_COMPANY_CHANGED', '会话已绑定其他企业，请核对资料归属');
        }
        const company =
          target.type === 'existing'
            ? await deps.repository.getCompany(principal, target.companyId)
            : await deps.repository.createCompany(principal, {
                id: ctx.runId,
                bindThreadId: input.threadId,
                legalName: target.legalName,
                displayName: target.displayName ?? target.legalName.slice(0, 100),
              });
        if (!company) throw notFound('企业档案');
        if (!(await deps.harnessStore.bindThreadCompany(input.threadId, company.id))) {
          throw new AppError(409, 'MATERIALS_COMPANY_CHANGED', '会话企业已变更，请核对资料归属');
        }
        return company;
      });
      const sources: MaterialsOutput['sources'] = [];
      for (const file of ready) {
        const source = await ctx.step('save-source-' + file.id, async () => {
          const doc = await deps.repository.createSource(
            principal,
            {
              companyId: company.id,
              title: file.name,
              kind: file.sourceUrl ? 'website' : 'other',
              sha256: file.file.sha256,
              mimeType: file.mimeType,
              extractedText: file.text,
              ...(file.sourceUrl ? { sourceUrl: file.sourceUrl } : { storageKey: file.file.storageKey }),
              ...(file.state === 'ready' && file.warnings?.length ? { parseWarnings: file.warnings } : {}),
            },
            chunkText(file.text),
          );
          return { id: doc.id, title: doc.title };
        });
        sources.push(source);
      }
      await ctx.step('audit-materials', () =>
        deps.repository.appendAudit(principal, {
          action: 'COMPANY_MATERIALS_IMPORTED',
          entityType: 'company',
          entityId: company.id,
          requestId: ctx.stepIdempotencyKey('audit-materials'),
          after: { runId: ctx.runId, sourceIds: sources.map((source) => source.id) },
        }),
      );
      const profileId = await ctx.step('reserve-materials-profile', () => randomUUID());
      const result = await profileAnalysis.run(ctx, { companyId: company.id, userId: principal.userId, profileId });
      const clarificationRunId =
        deps.startClarification &&
        (await ctx.step('prepare-profile-clarification', () =>
          deps.startClarification!(principal, { companyId: company.id, threadId: input.threadId, profileId }),
        ));
      return { companyId: company.id, sources, ...result, ...(clarificationRunId ? { clarificationRunId } : {}) };
    },
  });
}
