import { z } from 'zod';

export const assetCategories = ['品牌独立站', 'B2B 平台', '海外社媒主页', 'WhatsApp 官号', '企业域名邮箱'] as const;
export const digitalAssetInput = z.object({
  type: z.enum(assetCategories),
  name: z.string().trim().min(1).max(100),
  address: z.string().trim().min(2).max(400),
  note: z.string().trim().max(400).default(''),
  revision: z.number().int().min(0).default(0).describe('首次归档填 0，编辑时传读取到的版本'),
  inactive: z.boolean().default(false),
});
export type DigitalAsset = z.infer<typeof digitalAssetInput>;
