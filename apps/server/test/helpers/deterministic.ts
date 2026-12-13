/** 确定性路由测试装配：buildServer + 手工挂载本批路由；仍使用 MemoryRepository 与 app.inject。 */
import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { DisabledSourceContentExtractor } from '@firefly/domain';
import { testEnv, type ServerEnv } from '../../src/env.js';
import type { EmailDnsResolver } from '../../src/routes/email-connections.js';
import { registerEmailConnectionRoutes } from '../../src/routes/email-connections.js';
import { registerQuotationRoutes } from '../../src/routes/quotations.js';
import { registerSourceRoutes, type UploadStorage } from '../../src/routes/sources.js';
import { registerTradeDocumentRoutes } from '../../src/routes/trade-documents.js';
import { createTestApp, type TestApp } from './app.js';

export class MemoryUploadStorage implements UploadStorage {
  files = new Map<string, Buffer>();

  async put(originalName: string, data: Buffer): Promise<string> {
    const key = `${randomUUID()}${extname(originalName)
      .toLowerCase()
      .replace(/[^a-z0-9.]/g, '')
      .slice(0, 10)}`;
    this.files.set(key, Buffer.from(data));
    return key;
  }

  async get(key: string): Promise<Buffer> {
    const found = this.files.get(key);
    if (!found) throw new Error('missing test upload');
    return Buffer.from(found);
  }
}

export const passingDns: EmailDnsResolver = {
  resolveMx: async () => [
    { exchange: 'mx.zoho.com', priority: 10 },
    { exchange: 'mx2.zoho.com', priority: 20 },
    { exchange: 'mx3.zoho.com', priority: 50 },
  ],
  resolveTxt: async (name) => {
    if (name.startsWith('_dmarc.')) return [['v=DMARC1; p=none']];
    if (name.startsWith('zmail._domainkey.')) return [['v=DKIM1; k=rsa; p=test-key']];
    return [['zoho-verification=test.zmverify.zoho.com'], ['v=spf1 include:zohomail.com ~all']];
  },
};

export type FetchCall = { url: string; init?: RequestInit };
export type FetchHandler = (url: string, init?: RequestInit) => Promise<Response> | Response;

export type FetchRecorder = {
  fetchFn: typeof fetch;
  calls: FetchCall[];
  setHandler(handler: FetchHandler): void;
};

export function createFetchRecorder(
  handler: FetchHandler = () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
): FetchRecorder {
  const calls: FetchCall[] = [];
  let current = handler;
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, ...(init ? { init } : {}) });
    return current(url, init);
  }) as typeof fetch;
  return {
    fetchFn,
    calls,
    setHandler(next) {
      current = next;
    },
  };
}

export type DeterministicTestApp = TestApp & {
  env: ServerEnv;
  storage: MemoryUploadStorage;
  emailDns: EmailDnsResolver;
  fetcher: FetchRecorder;
};

export async function createDeterministicTestApp(envOverrides: Partial<ServerEnv> = {}): Promise<DeterministicTestApp> {
  const env = testEnv(envOverrides);
  const storage = new MemoryUploadStorage();
  const fetcher = createFetchRecorder();
  const base = await createTestApp(envOverrides, {
    emailDns: passingDns,
    fetchFn: fetcher.fetchFn,
    uploadStorage: storage,
    sourceContentExtractorOverride: new DisabledSourceContentExtractor(),
    websiteSourceFetcherOverride: {
      fetch: async (url: string) => ({
        title: '测试网页',
        canonicalUrl: url,
        text: '这是一个用于测试的网页正文。'.repeat(8),
        warnings: [],
      }),
    },
  });
  return { ...base, env, storage, emailDns: passingDns, fetcher };
}
