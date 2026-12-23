import { randomUUID } from 'node:crypto';

/**
 * BE-10 · 模型单价登记簿（model_price_book 表）。
 * 按 供应商+模型 维度登记输入/输出单价（每百万 tokens），BE-12 计量计费以本表折算成本。
 * 系统级数据（模型价格是部署级事实），memory/pg 双实现。
 */

export type ModelPriceEntry = {
  /** 行级 uuid——审计实体引用（audit_events.entity_id 为 uuid 类型）与留痕锚点。 */
  id: string;
  provider: string;
  model: string;
  inputPricePerMillion: number;
  outputPricePerMillion: number;
  /** 按分钟单价（美元）：音视频转写等时长计量模型专用，与 token 单价互斥——登记即生效。 */
  pricePerMinute?: number | null;
  /** 按次单价（美元）：Search/Fetch 类无 token usage 的工具 API 专用（模型键按部署约定登记，如 deepseek-web-search）。 */
  pricePerCall?: number | null;
  currency: string;
  updatedAt: string;
};

export interface ModelPriceBook {
  list(): Promise<ModelPriceEntry[]>;
  upsert(entry: Omit<ModelPriceEntry, 'id' | 'updatedAt'>): Promise<ModelPriceEntry>;
}

export function createMemoryModelPriceBook(): ModelPriceBook {
  const rows = new Map<string, ModelPriceEntry>();
  return {
    async list() {
      return [...rows.values()].sort((a, b) => (a.provider + a.model).localeCompare(b.provider + b.model));
    },
    async upsert(entry) {
      const key = `${entry.provider}/${entry.model}`;
      const row: ModelPriceEntry = { ...entry, id: rows.get(key)?.id ?? randomUUID(), updatedAt: new Date().toISOString() };
      rows.set(key, row);
      return row;
    },
  };
}

type Queryable = { query(text: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }> };

export function createPostgresModelPriceBook(pool: Queryable): ModelPriceBook {
  const mapRow = (row: Record<string, unknown>): ModelPriceEntry => ({
    id: String(row.id),
    provider: String(row.provider),
    model: String(row.model),
    inputPricePerMillion: Number(row.input_price_per_million ?? 0),
    outputPricePerMillion: Number(row.output_price_per_million ?? 0),
    pricePerMinute: row.price_per_minute == null ? null : Number(row.price_per_minute),
    pricePerCall: row.price_per_call == null ? null : Number(row.price_per_call),
    currency: String(row.currency ?? 'USD'),
    updatedAt: new Date(String(row.updated_at)).toISOString(),
  });
  return {
    async list() {
      const res = await pool.query('SELECT * FROM model_price_book ORDER BY provider, model');
      return res.rows.map(mapRow);
    },
    async upsert(entry) {
      const res = await pool.query(
        `INSERT INTO model_price_book(provider, model, input_price_per_million, output_price_per_million, price_per_minute, price_per_call, currency, updated_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,now())
         ON CONFLICT(provider, model) DO UPDATE SET
           input_price_per_million = EXCLUDED.input_price_per_million,
           output_price_per_million = EXCLUDED.output_price_per_million,
           price_per_minute = EXCLUDED.price_per_minute,
           price_per_call = EXCLUDED.price_per_call,
           currency = EXCLUDED.currency,
           updated_at = now()
         RETURNING *`,
        [
          entry.provider,
          entry.model,
          entry.inputPricePerMillion,
          entry.outputPricePerMillion,
          entry.pricePerMinute ?? null,
          entry.pricePerCall ?? null,
          entry.currency,
        ],
      );
      return mapRow(res.rows[0]!);
    },
  };
}
