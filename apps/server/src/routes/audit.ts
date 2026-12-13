/**
 * 审计事件查询 API —— 逐行语义移植旧系统 routes/audit.js。
 * limit 上限 200，缺省 50；任何已登录角色可读（仅 authenticate，不做角色收紧）。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Repository } from '../db/types.js';
import { authenticate } from '../auth/index.js';

const querySchema = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) });

export async function registerAuditRoutes(app: FastifyInstance, context: { repository: Repository }): Promise<void> {
  app.get('/api/v1/audit-events', { preHandler: authenticate }, async (request) => {
    const { limit } = querySchema.parse(request.query);
    return { items: await context.repository.listAudit(request.user, limit) };
  });
}
