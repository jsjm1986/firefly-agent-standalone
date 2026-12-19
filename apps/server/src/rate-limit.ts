/** 限流键提取（安全终审 Wave 1）：部署拓扑为 cloudflared 隧道→127.0.0.1 回源（服务仅绑 loopback），
 *  remoteAddress 恒为 127.0.0.1 无区分度；真实客户端 IP 由 Cloudflare 边缘写入
 *  cf-connecting-ip（边缘覆写语义——客户端自带值不被信任），x-forwarded-for 首跳为次选。
 *  服务绑定 loopback 意味着到达即过隧道，头部可信。 */
import { createHash } from 'node:crypto';

type KeyRequest = { headers: Record<string, unknown>; ip: string };

export function rateLimitKey(request: KeyRequest): string {
  const cf = request.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.trim()) return `ip:${cf.trim()}`;
  const xff = request.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return `ip:${xff.split(',')[0]!.trim()}`;
  return `ip:${request.ip}`;
}

/** 对话消息端点限流键：认证持有者按票根分桶（sha256 截断——不作存储只作分桶），
 *  无票根回退 IP——被盗令牌的成本放大不再能借用整网 IP 余量。 */
export function rateLimitIdentityKey(request: KeyRequest): string {
  const authz = request.headers['authorization'];
  if (typeof authz === 'string' && authz.startsWith('Bearer ')) {
    return `tok:${createHash('sha256').update(authz.slice(7)).digest('hex').slice(0, 24)}`;
  }
  return rateLimitKey(request);
}

/** errorResponseBuilder 工厂：插件语义是「返回的 Error 会被 throw」——必须携带
 *  statusCode+code 才能被 server.ts 的 isStructuredAppError 识别并以 429+信封形状上浮；
 *  返回普通对象会被错误处理器归一为 500（事故级假阴性，专项测试锁死）。 */
export function rateLimitErrorBuilder(message: string) {
  return () => {
    const err = new Error(message) as Error & { statusCode: number; code: string };
    err.statusCode = 429;
    err.code = 'RATE_LIMITED';
    return err;
  };
}
