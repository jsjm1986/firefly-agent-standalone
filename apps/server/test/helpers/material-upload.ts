import { zipSync } from 'fflate';
import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import type { BuiltServer } from '../../src/server.js';

export function materialUpload(server: BuiltServer, headers: Record<string, string>, thread: { id: string }) {
  const base = `/api/v1/threads/${thread.id}/materials`;
  const upload = async (files: Record<string, string>, target: unknown) => {
    const zip = zipSync(Object.fromEntries(Object.entries(files).map(([key, value]) => [key, Buffer.from(value)])));
    const boundary = randomUUID();
    const payload = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="factory.zip"\r\nContent-Type: application/zip\r\n\r\n`,
      ),
      Buffer.from(zip),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const response = await server.inject({
      method: 'POST',
      url: base,
      headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload,
    });
    expect(response.statusCode, response.body).toBe(202);
    const url = `${base}/${response.json().runId}`;
    const view = async () => (await server.inject({ url, headers })).json();
    const pending = await vi.waitFor(
      async () => {
        const item = await view();
        expect(item.status).toBe('waiting');
        return item;
      },
      // 预算对齐 testTimeout(20s)：queued→waiting 依赖 PG 耐用运行器轮询节拍，
      // 全量串行负载下 8s/15s 均曾实测不足（非产品超时，是装置预算假象——隔离复跑恒绿）。
      { timeout: 19_000, interval: 100 },
    );
    const confirmed = await server.inject({
      method: 'POST',
      url: `${url}/confirm`,
      headers,
      payload: { target, revision: pending.review.revision },
    });
    expect(confirmed.statusCode, confirmed.body).toBe(202);
    return vi.waitFor(
      async () => {
        const item = await view();
        expect(item.status, item.error).toBe('completed');
        return item;
      },
      { timeout: 8_000, interval: 100 },
    );
  };
  return upload;
}
