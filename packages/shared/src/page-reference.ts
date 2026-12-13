import { z } from 'zod';

const id = z.string().uuid();
const code = z.string().regex(/^[A-Z]{2}$/);
export const pageReferenceSchema = z.discriminatedUnion('page', [
  z.object({ page: z.literal('portfolio'), rows: z.array(z.object({ id, updatedAt: z.string().max(40) })).max(100) }),
  z.object({
    page: z.literal('market'),
    reportId: id,
    version: z.number().int(),
    rows: z.array(code).max(300),
    selected: z.array(code).max(30),
  }),
  z.object({ page: z.literal('inbox'), customerId: id }),
  z.object({ page: z.literal('quotation'), versionId: id }),
  z.object({ page: z.literal('library'), sourceId: id.optional() }),
]);
export type PageReference = z.infer<typeof pageReferenceSchema>;
