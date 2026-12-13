import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { auth, registerUser } from './helpers/app.js';
import { createDeterministicTestApp } from './helpers/deterministic.js';
import type { Principal } from '../src/db/types.js';

type RegisteredUser = Awaited<ReturnType<typeof registerUser>>;
const principalOf = (user: RegisteredUser): Principal => ({ ...user.principal, role: user.principal.role as Principal['role'] });

function multipartFile(filename: string, mimeType: string, content: string | Buffer): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----firefly-test-${randomUUID().replace(/-/g, '')}`;
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const payload = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
      'utf8',
    ),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
  ]);
  return {
    payload,
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'content-length': String(payload.length),
    },
  };
}

const longText = '萤火 AI 企业资料库测试文本，包含产品规格、认证编号和可复核事实。';

describe('企业资料库 API', () => {
  it('文本资料入库、分块、compact 列表与详情；sha256 去重', async () => {
    const { app, repository } = await createDeterministicTestApp();
    const user = await registerUser(app);
    const company = await repository.createCompany(principalOf(user), { legalName: '资料测试制造有限公司', displayName: '资料测试' });
    const payload = { kind: 'product_catalog', title: '产品目录', text: longText, sourceUrl: 'https://example.com/catalog' };

    const created = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/sources/text`,
      headers: auth(user.token),
      payload,
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().source.kind).toBe('product_catalog');
    expect(created.json().source.mimeType).toBe('text/plain');
    expect(created.json().source.sha256).toBe(createHash('sha256').update(longText).digest('hex'));
    expect(created.json().source.status).toBe('READY');

    const repeated = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/sources/text`,
      headers: auth(user.token),
      payload,
    });
    expect(repeated.statusCode).toBe(201);
    expect(repeated.json().source.id).toBe(created.json().source.id);

    const chunks = await repository.listSourceChunks(principalOf(user), company.id);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks[0]?.content).toContain('萤火 AI');
    expect(chunks[0]?.tokenEstimate).toBe(Math.ceil((chunks[0]?.content.length ?? 0) / 3));

    const compact = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/sources?compact=1`,
      headers: auth(user.token),
    });
    expect(compact.statusCode).toBe(200);
    expect(compact.json().items).toHaveLength(1);
    expect(compact.json().items[0].extractedText).toBeUndefined();
    expect(compact.json().items[0].characters).toBe(longText.length);

    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/sources/${created.json().source.id}/detail`,
      headers: auth(user.token),
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().source.extractedText).toBe(longText);
    const auditRows = await repository.listAudit(principalOf(user), 20);
    expect(auditRows.some((row) => row.action === 'source.ingested')).toBe(true);
    await app.close();
  });

  it('multipart 上传 txt/md 可解析、原文存储并下载；二进制 sha256 去重', async () => {
    const { app, repository, storage } = await createDeterministicTestApp();
    const user = await registerUser(app);
    const company = await repository.createCompany(principalOf(user), { legalName: '上传测试制造有限公司', displayName: '上传测试' });

    for (const [filename, mimeType, text] of [
      ['specs.txt', 'text/plain', 'TXT 产品规格书：型号 U70BL，额定机电破坏负荷 70kN，附带测试条件。'],
      ['notes.md', 'text/markdown', '# 认证资料\n\nISO 证书编号 ABC-123，有效期与适用范围需要人工复核。'],
    ] as const) {
      const file = multipartFile(filename, mimeType, text);
      const response = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${company.id}/sources/file`,
        headers: { ...auth(user.token), ...file.headers },
        payload: file.payload,
      });
      expect(response.statusCode).toBe(201);
      expect(response.json().parser).toBe('text');
      expect(response.json().source.title).toBe(filename);
      expect(response.json().source.mimeType).toBe(mimeType);
      expect(response.json().source.storageKey).toMatch(/^[a-f0-9-]{36}\.[a-z0-9]{1,9}$/);
      expect(response.json().source.sha256).toBe(createHash('sha256').update(Buffer.from(text)).digest('hex'));
      expect(storage.files.has(response.json().source.storageKey)).toBe(true);

      const download = await app.inject({
        method: 'GET',
        url: `/api/v1/companies/${company.id}/sources/${response.json().source.id}/original`,
        headers: auth(user.token),
      });
      expect(download.statusCode).toBe(200);
      expect(download.headers['cache-control']).toBe('private, no-store');
      expect(String(download.headers['content-disposition'])).toContain(encodeURIComponent(filename));
      expect(download.body).toBe(text);
    }

    const duplicateText = '重复内容用于验证二进制 sha256 去重。';
    const firstFile = multipartFile('first.txt', 'text/plain', duplicateText);
    const first = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/sources/file`,
      headers: { ...auth(user.token), ...firstFile.headers },
      payload: firstFile.payload,
    });
    const secondFile = multipartFile('second.txt', 'text/plain', duplicateText);
    const second = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/sources/file`,
      headers: { ...auth(user.token), ...secondFile.headers },
      payload: secondFile.payload,
    });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(second.json().source.id).toBe(first.json().source.id);
    const sources = await repository.listSources(principalOf(user), company.id);
    expect(sources.filter((item) => item.sha256 === createHash('sha256').update(Buffer.from(duplicateText)).digest('hex'))).toHaveLength(1);
    await app.close();
  });

  it('URL 导入走 websiteSourceFetcher 并保留 canonicalUrl/ warnings 审计', async () => {
    const { app, repository } = await createDeterministicTestApp();
    const user = await registerUser(app);
    const company = await repository.createCompany(principalOf(user), { legalName: '网页测试制造有限公司', displayName: '网页测试' });
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/sources/url`,
      headers: auth(user.token),
      payload: { url: 'https://example.com/about' },
    });
    expect(response.statusCode).toBe(201);
    expect(response.json().parser).toBe('website');
    expect(response.json().source.kind).toBe('website');
    expect(response.json().source.sourceUrl).toBe('https://example.com/about');
    const auditRows = await repository.listAudit(principalOf(user), 20);
    expect(auditRows.some((row) => row.action === 'source.website_ingested')).toBe(true);
    await app.close();
  });

  it('跨租户资料列表/详情/原件均为 404；文件为空与过短按中文错误拒绝', async () => {
    const { app, repository } = await createDeterministicTestApp();
    const user = await registerUser(app);
    const other = await registerUser(app, 'other@example.com');
    const company = await repository.createCompany(principalOf(user), { legalName: '隔离测试制造有限公司', displayName: '隔离测试' });
    const created = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/sources/text`,
      headers: auth(user.token),
      payload: { kind: 'other', title: '隔离资料', text: longText },
    });
    expect(created.statusCode).toBe(201);
    const sourceId = created.json().source.id as string;

    expect(
      (await app.inject({ method: 'GET', url: `/api/v1/companies/${company.id}/sources`, headers: auth(other.token) })).statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ method: 'GET', url: `/api/v1/companies/${company.id}/sources/${sourceId}/detail`, headers: auth(other.token) }))
        .statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ method: 'GET', url: `/api/v1/companies/${company.id}/sources/${sourceId}/original`, headers: auth(other.token) }))
        .statusCode,
    ).toBe(404);

    const emptyFile = multipartFile('empty.txt', 'text/plain', '');
    const empty = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/sources/file`,
      headers: { ...auth(user.token), ...emptyFile.headers },
      payload: emptyFile.payload,
    });
    expect(empty.statusCode).toBe(422);
    expect(empty.json().error.code).toBe('SOURCE_FILE_EMPTY');

    const shortFile = multipartFile('short.txt', 'text/plain', '太短');
    const short = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/sources/file`,
      headers: { ...auth(user.token), ...shortFile.headers },
      payload: shortFile.payload,
    });
    expect(short.statusCode).toBe(503);
    expect(short.json().error.code).toBe('SOURCE_AI_EXTRACTION_UNAVAILABLE');
    await app.close();
  });

  it('权限边界：VIEWER 不可导入企业资料，OPERATOR 可以导入文本资料', async () => {
    const { app, repository } = await createDeterministicTestApp();
    const user = await registerUser(app);
    const company = await repository.createCompany(principalOf(user), { legalName: '角色测试制造有限公司', displayName: '角色测试' });
    const viewer = app.jwt.sign({ tenantId: user.principal.tenantId, userId: randomUUID(), email: 'viewer@example.com', role: 'VIEWER' });
    const denied = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/sources/text`,
      headers: auth(viewer),
      payload: { kind: 'other', title: '观察者导入', text: longText },
    });
    expect(denied.statusCode).toBe(403);
    const operator = app.jwt.sign({ tenantId: user.principal.tenantId, userId: randomUUID(), email: 'op@example.com', role: 'OPERATOR' });
    const allowed = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/sources/text`,
      headers: auth(operator),
      payload: { kind: 'other', title: '业务员导入', text: longText },
    });
    expect(allowed.statusCode).toBe(201);
    await app.close();
  });
});
