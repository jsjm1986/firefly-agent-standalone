/**
 * 社媒账号令牌 AES-256-GCM 加解密——与邮箱连接器同级的静态保护。
 * 密钥回退链：SOCIAL_TOKEN_ENCRYPTION_KEY → EMAIL_TOKEN_ENCRYPTION_KEY
 * （同一部署密钥域，运维无需为新模块单独配密钥；显式社媒密钥优先便于分离轮换）。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { AppError } from '@firefly/shared';

function encryptionKey(env: Record<string, string | undefined>): Buffer {
  const raw = env['SOCIAL_TOKEN_ENCRYPTION_KEY'] || env['EMAIL_TOKEN_ENCRYPTION_KEY'];
  if (!raw) throw new AppError(409, 'SOCIAL_TOKEN_KEY_MISSING', '社媒账号令牌加密密钥未配置，无法安全保存授权');
  return createHash('sha256').update(raw).digest();
}

export function encryptSocialToken(env: Record<string, string | undefined>, text: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(env), iv);
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString('base64url')).join('.');
}

export function decryptSocialToken(env: Record<string, string | undefined>, value: string): string {
  const [ivText, tagText, dataText] = value.split('.');
  if (!ivText || !tagText || !dataText) throw new AppError(500, 'SOCIAL_TOKEN_CORRUPT', '社媒授权密文格式损坏');
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(env), Buffer.from(ivText, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagText, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(dataText, 'base64url')), decipher.final()]).toString('utf8');
}
