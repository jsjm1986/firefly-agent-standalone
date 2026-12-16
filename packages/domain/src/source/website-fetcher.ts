import { decodeHTMLStrict as decodeEntities } from 'entities';
/** SSRF 防护网站抓取器 —— 逐行语义移植自旧系统 `source/website-source-fetcher.js`。 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { AppError } from '../errors.js';

export interface WebsiteFetchResult {
  title: string;
  canonicalUrl: string;
  text: string;
  warnings: string[];
  publishedMail?: { label: string; address: string }[];
  supplierHelp?: { email: string; excerpt: string }[];
  links?: Array<{ url: string; label: string }>;
}

// 子页只允许官方站点的公开路径。跳转同样检查，不把查询参数和令牌带到下一次读取。
export function publicSubpage(raw: string, anchor: URL): URL | null {
  try {
    const url = new URL(raw, anchor);
    const host = (u: URL) => u.hostname.replace(/^www\./i, '');
    if (
      anchor.protocol !== 'https:' ||
      url.protocol !== 'https:' ||
      host(anchor) !== host(url) ||
      url.username ||
      url.password ||
      url.port ||
      url.search ||
      url.pathname.length > 480
    )
      return null;
    const path = decodeURIComponent(url.pathname);
    if (
      /login|log[-_]?out|sign[-_]?(?:in|out)|unsubscribe|opt[-_]?out|token|credential|password|delete|remove|captcha|checkout|admin|\.php\/|[\s?#\\]/iu.test(
        path,
      )
    )
      return null;
    url.hash = '';
    return url;
  } catch {
    return null;
  }
}

// 仅在已核定官网内读取标准站点地图，避免把任意 XML、站点管理接口或带查询参数的链接当作地图。
export function publicSitemapPath(url: URL) {
  return (
    !url.search &&
    !url.hash &&
    /^\/(?:(?:post|page|wp)[-_])?sitemap(?:[-_](?:index|posts?|pages?|posts-(?:post|page)))?[-_]?\d{0,3}\.xml$/i.test(url.pathname)
  );
}

function researchLinks(html: string, page: URL) {
  const links = new Map<string, string>();
  for (const match of visibleHtml(html).matchAll(/<a\b([^>]{1,2000})>([\s\S]{0,1500}?)<\/a\s*>/gi)) {
    const href = /\shref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'<>]+))/i.exec(match[1]!);
    const raw = decodeEntities(href?.[1] ?? href?.[2] ?? href?.[3] ?? '').trim();
    if (!raw || raw.startsWith('#')) continue;
    const url = publicSubpage(raw, page);
    if (!url || url.href === page.href) continue;
    const label = decodeEntities(stripTags(match[2]!)).trim().replace(/\s+/g, ' ').slice(0, 140);
    if (!links.has(url.href) || !links.get(url.href)) links.set(url.href, label);
    if (links.size === 200) break;
  }
  return [...links].map(([url, label]) => ({ url, label }));
}

// 研究资料常见于采购附件和厂商目录。限制的是解压后的实际字节数，不能只看响应头。
async function readLimited(response: Response, maxBytes: number) {
  const reader = response.body?.getReader();
  const exceeded = async () => {
    await reader?.cancel().catch(() => undefined);
    throw new AppError(413, 'WEBSITE_TOO_LARGE', '资料超过 ' + maxBytes / 1024 / 1024 + 'MB，无法安全读取');
  };
  if (Number(response.headers.get('content-length')) > maxBytes) await exceeded();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) await exceeded();
    chunks.push(value);
  }
  return Buffer.concat(chunks, size);
}

export class SafeWebsiteSourceFetcher {
  async fetch(
    rawUrl: string,
    signal = AbortSignal.timeout(30_000),
    options: {
      readStaffMail?: boolean;
      allowPdf?: boolean;
      publicParent?: string;
      allowSitemap?: boolean;
      supplierHelp?: boolean;
      directoryLinks?: boolean;
    } = {},
  ): Promise<WebsiteFetchResult> {
    let current = new URL(rawUrl);
    const parent = options.publicParent ? new URL(options.publicParent) : null;
    for (let redirects = 0; redirects <= 5; redirects += 1) {
      if ((options.allowSitemap && (!parent || !publicSitemapPath(current))) || (parent && !publicSubpage(current.href, parent)))
        throw new AppError(422, 'WEBSITE_OUTSIDE_PARENT', '此入口跳转到其他站点或非公开路径，需单独核实。');
      await assertPublicHttpUrl(current);
      let response: Response;
      try {
        response = await fetch(current, {
          redirect: 'manual',
          headers: {
            'user-agent': 'FireflyAI-V9-Enterprise-Knowledge/0.2.6',
            accept: options.allowSitemap
              ? 'application/xml,text/xml'
              : 'text/html,application/xhtml+xml,text/plain,application/json;q=0.8' + (options.allowPdf ? ',application/pdf' : ''),
          },
          signal,
        });
      } catch {
        throw new AppError(502, 'WEBSITE_FETCH_FAILED', '无法访问该网址，请检查网址、网络或网站访问限制');
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        const location = response.headers.get('location');
        if (!location) throw new AppError(502, 'WEBSITE_REDIRECT_INVALID', '网站返回了无效跳转');
        current = new URL(location, current);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new AppError(422, 'WEBSITE_HTTP_ERROR', `网站返回 HTTP ${response.status}，无法导入`);
      }
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
      if (options.allowSitemap) {
        if (!/^(?:application|text)\/xml\s*(?:;|$)/.test(contentType)) {
          await response.body?.cancel().catch(() => undefined);
          throw new AppError(415, 'WEBSITE_CONTENT_UNSUPPORTED', '此页面不是公开站点地图');
        }
        // 只读 URL 列表，不解析 DTD、外部实体、样式表或附件。
        const text = (await readLimited(response, 512 * 1024)).toString('utf8');
        if (!/<(?:sitemapindex|urlset)(?:\s|>)/i.test(text) || /<!DOCTYPE|<!ENTITY/i.test(text))
          throw new AppError(415, 'WEBSITE_CONTENT_UNSUPPORTED', '站点地图格式无效');
        return { text, canonicalUrl: current.href, title: current.hostname, warnings: [] };
      }
      const pdf = options.allowPdf && /^application\/pdf\s*(;|$)/.test(contentType);
      if (!pdf && !/text\/html|application\/xhtml\+xml|text\/plain|application\/json/.test(contentType)) {
        await response.body?.cancel().catch(() => undefined);
        throw new AppError(415, 'WEBSITE_CONTENT_UNSUPPORTED', '此网址暂时无法读取，请下载后使用文件导入');
      }
      const buffer = await readLimited(response, (pdf ? 12 : 3) * 1024 * 1024);
      if (pdf) {
        const { parseDocument } = await import('./document-parser.js');
        const result = await parseDocument({ data: buffer, filename: 'research.pdf', mimeType: 'application/pdf', signal });
        return { text: result.text, title: current.hostname, canonicalUrl: current.toString(), warnings: result.warnings };
      }
      const encoding = contentType.match(/charset\s*=\s*["']?([a-z0-9_-]+)/i)?.[1] ?? 'utf-8';
      let raw: string;
      try {
        raw = new TextDecoder(encoding).decode(buffer);
      } catch {
        raw = buffer.toString('utf8');
      }
      const title = extractTitle(raw) || current.hostname;
      const html = contentType.includes('html') || /<html[\s>]/i.test(raw);
      const text = html ? htmlToText(raw) : normalizeText(raw);
      if (text.length < 50) {
        throw new AppError(422, 'WEBSITE_TEXT_TOO_SHORT', '网页没有提取到足够正文；可能需要登录、由脚本动态加载，或网站阻止自动访问');
      }
      return {
        title,
        canonicalUrl: current.toString(),
        ...(options.readStaffMail && parent && html ? { publishedMail: publicMailLinks(raw) } : {}),
        ...(options.supplierHelp && parent && html ? { supplierHelp: supplierHelp(raw, current), links: researchLinks(raw, current) } : {}),
        ...(((options.allowPdf && !parent) || (options.directoryLinks && parent)) && html ? { links: researchLinks(raw, current) } : {}),
        text: text.slice(0, 500_000),
        warnings: text.length > 500_000 ? ['网页正文超过 500000 字符，已截断'] : [],
      };
    }
    throw new AppError(422, 'WEBSITE_TOO_MANY_REDIRECTS', '网站跳转次数过多，无法导入');
  }
}

/** SSRF 防护：协议/凭证/本机/内网/保留地址逐一拦截，DNS 解析结果全部校验。 */
export async function assertPublicHttpUrl(url: URL): Promise<void> {
  if (!['http:', 'https:'].includes(url.protocol)) throw new AppError(400, 'WEBSITE_URL_PROTOCOL', '网址只支持 http 或 https');
  if (url.username || url.password) throw new AppError(400, 'WEBSITE_URL_CREDENTIALS', '网址不能包含账号或密码');
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new AppError(400, 'WEBSITE_PRIVATE_ADDRESS', '不能导入本机或内网网址');
  }
  let addresses: string[];
  if (isIP(host)) addresses = [host];
  else {
    try {
      addresses = (await lookup(host, { all: true, verbatim: true })).map((item) => item.address);
    } catch {
      throw new AppError(422, 'WEBSITE_DNS_FAILED', '网址域名无法解析');
    }
  }
  if (!addresses.length || addresses.some(isPrivateAddress)) {
    throw new AppError(400, 'WEBSITE_PRIVATE_ADDRESS', '不能导入本机、内网或保留地址');
  }
}

export function isPrivateAddress(address: string): boolean {
  const value = address.toLowerCase();
  const kind = isIP(value);
  if (kind === 4) return isPrivateIPv4(value);
  if (kind === 6) return isPrivateIPv6(value);
  return false;
}

function isPrivateIPv4(value: string): boolean {
  const parts = value.split('.').map(Number);
  return isPrivateIPv4Parts(parts[0] ?? 0, parts[1] ?? 0);
}

function isPrivateIPv4Parts(a: number, b: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    a >= 224
  );
}

/** IPv6 私有段判定：先展开为 8 个 16 位组，再按段比对——等价形式（压缩/点分内嵌/十六进制内嵌）展开后一致。 */
function isPrivateIPv6(address: string): boolean {
  const groups = expandIPv6Groups(address);
  if (!groups) return false;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  // 内嵌 IPv4：映射段 ::ffff:0.0.0.0/96（::ffff:a.b.c.d 及其全部十六进制/压缩等价形）
  // 与兼容段 ::0.0.0.0/96（已废弃但仍按嵌套 IPv4 判定；:: 与 ::1 也落在此段，按 0.x.x.x 拦截）
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0)) {
    return isPrivateIPv4Parts(g6 >> 8, g6 & 0xff);
  }
  // NAT64 通用前缀 64:ff9b::/96（RFC 6052）：末 32 位即被转换的 IPv4，在 NAT64 网络中等价于直连该地址
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isPrivateIPv4Parts(g6 >> 8, g6 & 0xff);
  }
  // 唯一本地地址 fc00::/7
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // 链路本地 fe80::/10（覆盖 fe80–febf，不止 fe80: 前缀）
  if ((g0 & 0xffc0) === 0xfe80) return true;
  // 组播 ff00::/8 不可作为单播抓取目标
  if ((g0 & 0xff00) === 0xff00) return true;
  return false;
}

/** 把合法 IPv6 字面量展开为 8 个 16 位组；isIP 已校验格式，此处只做展开，异常输入返回 null。 */
function expandIPv6Groups(address: string): number[] | null {
  if (isIP(address) !== 6) return null;
  let value = address.toLowerCase();
  // 尾部内嵌点分 IPv4（如 ::ffff:127.0.0.1）占两个 16 位组
  let v4Groups: number[] = [];
  const v4match = value.match(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4match && v4match.index !== undefined) {
    v4Groups = [(Number(v4match[1]) << 8) | Number(v4match[2]), (Number(v4match[3]) << 8) | Number(v4match[4])];
    value = value.slice(0, v4match.index);
  }
  const hexGroupsNeeded = 8 - v4Groups.length;
  const compressionIndex = value.indexOf('::');
  const parseGroups = (text: string) =>
    text
      .split(':')
      .filter((part) => part.length > 0)
      .map((part) => Number.parseInt(part, 16));
  if (compressionIndex >= 0) {
    const head = parseGroups(value.slice(0, compressionIndex));
    const tail = parseGroups(value.slice(compressionIndex + 2));
    const zeros = hexGroupsNeeded - head.length - tail.length;
    if (zeros < 0) return null;
    return [...head, ...new Array<number>(zeros).fill(0), ...tail, ...v4Groups];
  }
  const parts = parseGroups(value);
  if (parts.length !== hexGroupsNeeded) return null;
  return [...parts, ...v4Groups];
}

function extractTitle(html: string): string {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match?.[1] ? decodeEntities(stripTags(match[1])).trim().slice(0, 200) : '';
}

function visibleHtml(html: string) {
  return html.replace(/<!--([\s\S]*?)-->/g, ' ').replace(/<(script|style|noscript|template|svg|canvas)[^>]*>[\s\S]*?<\/\1>/gi, ' ');
}

// The visible name and exact mailto href must belong to the same link.
export function publicMailLinks(html: string) {
  const result: { label: string; address: string }[] = [];
  for (const a of visibleHtml(html)
    .slice(0, 1500000)
    .matchAll(/<a\b([^>]{1,660})>([\s\S]{1,240}?)<\/a\s*>/gi)) {
    const href = /\shref\s*=\s*["']mailto:([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,63})(?:\?subject=[^&"'<>]{0,100})?["']/i.exec(a[1]!);
    const label = normalizeText(decodeEntities(stripTags(a[2]!)));
    if (!href || !label || label.includes('@') || label.length > 65 || /<a\b/i.test(a[2]!) || /\bhidden\b|display\s*:\s*none/i.test(a[0]))
      continue;
    result.push({ label, address: href[1]!.toLowerCase() });
    if (result.length >= 160) break;
  }
  return result;
}
export function htmlToText(html: string): string {
  const cleaned = visibleHtml(html)
    .replace(/<br\b[^>]*\/?>|<\/(?:td|th|dt|dd)>/gi, '\n')
    .replace(/<(\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article|\/header|\/footer)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return normalizeText(decodeEntities(cleaned));
}

function stripTags(value: string): string {
  return value.replace(/<[^>]+>/g, ' ');
}

function normalizeText(value: string): string {
  return value
    .replace(/\u0000/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Only explicitly published help contacts on a supplier subpage. Never infer an address from a name.
export function supplierHelp(raw: string, page: URL) {
  const data = visibleHtml(raw).slice(0, 500000);
  const matches = new Map<string, string>();
  for (const match of data.matchAll(/<(li|p|td)\b[^>]{0,200}>([\s\S]{1,560}?)<\/\1\s*>/gi)) {
    const block = match[2]!;
    const addresses = [...block.matchAll(/\shref\s*=\s*["']mailto:([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,63})["']/gi)];
    if (addresses.length !== 1) continue;
    const email = addresses[0]![1]!.toLowerCase();
    if (
      email.split('@')[1] !== page.hostname.replace(/^www\./i, '') ||
      /^(?:privacy|hr|marketing|sales|jobs|dpo|abuse|noreply)@/.test(email)
    )
      continue;
    const excerpt = htmlToText(block).trim().replace(/\s+/g, ' ');
    const context = htmlToText(data.slice(Math.max(0, match.index - 250), match.index)).slice(-150) + ' ' + excerpt;
    if (
      !/(?:dúvidas|contact (?:us|person)|enquiries|questions|咨询|联系人|疑问|liên hệ|dudas|consultas|anfragen|contato com)/iu.test(
        context,
      ) ||
      /privacy|data protection|recruit|vagas|sales team|投诉|招聘|隐私/iu.test(context) ||
      !excerpt ||
      excerpt.match(/[\w.+-]+@[\w.-]+/gi)?.some((a) => a.toLowerCase() !== email)
    )
      continue;
    matches.set(email, excerpt.slice(0, 260));
    if (matches.size >= 2) break;
  }
  return [...matches].map(([email, excerpt]) => ({ email, excerpt }));
}
