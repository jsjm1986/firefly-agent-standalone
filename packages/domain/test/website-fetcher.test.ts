/** SSRF 防护测试：IPv6 等价形式 / 内嵌 IPv4 / 特殊进制 IPv4 / 内网保留段必须全部拒绝。 */
import { describe, expect, it, vi } from 'vitest';
import { assertPublicHttpUrl, isPrivateAddress, SafeWebsiteSourceFetcher } from '../src/source/website-fetcher.js';

describe('isPrivateAddress IPv6 规范化', () => {
  const privateCases: Array<[string, string]> = [
    // IPv4 映射段 ::ffff:a.b.c.d 的全部等价形式
    ['::ffff:127.0.0.1', '映射点分形式'],
    ['::ffff:7f00:1', '映射十六进制压缩形式（WHATWG URL 归一化结果）'],
    ['::ffff:0a0a:101', '映射十六进制 10.10.1.1'],
    ['::ffff:a9fe:a9fe', '映射十六进制 169.254.169.254 云元数据'],
    ['::ffff:169.254.169.254', '映射点分云元数据'],
    ['0:0:0:0:0:ffff:127.0.0.1', '映射全展开点分形式'],
    ['0:0:0:0:0:ffff:7f00:1', '映射全展开十六进制形式'],
    ['::ffff:c0a8:101', '映射 192.168.1.1'],
    ['::ffff:ac10:1', '映射 172.16.0.1'],
    ['::ffff:6440:1', '映射 100.64.0.1 CGNAT'],
    // IPv4 兼容段 ::a.b.c.d（已废弃，仍按嵌套判定）
    ['::127.0.0.1', '兼容点分形式'],
    ['::7f00:1', '兼容十六进制形式（WHATWG URL 归一化结果）'],
    // 环回与未指定
    ['::1', '环回'],
    ['::', '未指定'],
    // 唯一本地 fc00::/7
    ['fc00::1', 'fc00 唯一本地'],
    ['fd00::1', 'fd00 唯一本地'],
    ['fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'fdff 唯一本地边界'],
    // 链路本地 fe80::/10 —— 覆盖 fe80–febf，不止 fe80: 前缀
    ['fe80::1', 'fe80 链路本地'],
    ['fe90::1', 'fe90 链路本地'],
    ['fea0:1234::1', 'fea0 链路本地'],
    ['febf:ffff::1', 'febf 链路本地边界'],
    // NAT64 通用前缀 64:ff9b::/96（RFC 6052）内嵌私网 IPv4
    ['64:ff9b::127.0.0.1', 'NAT64 内嵌环回'],
    ['64:ff9b::7f00:1', 'NAT64 内嵌环回十六进制'],
    ['64:ff9b::a9fe:a9fe', 'NAT64 内嵌云元数据'],
    // 组播 ff00::/8
    ['ff02::1', '组播'],
    // IPv4 对照
    ['127.0.0.1', 'IPv4 环回'],
    ['169.254.169.254', 'IPv4 云元数据'],
    ['10.0.0.1', 'IPv4 私网'],
    ['192.168.0.1', 'IPv4 私网'],
    ['100.100.100.200', '阿里云元数据 CGNAT 段'],
  ];
  it.each(privateCases)('%s（%s）判定为私有', (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });

  const publicCases: Array<[string, string]> = [
    ['8.8.8.8', 'IPv4 公网'],
    ['1.1.1.1', 'IPv4 公网'],
    ['2001:4860:4860::8888', 'Google DNS IPv6'],
    ['2606:4700:4700::1111', 'Cloudflare DNS IPv6'],
    ['::ffff:8.8.8.8', '映射公网 IPv4 不误伤'],
    ['::ffff:808:808', '映射公网 IPv4 十六进制不误伤'],
    ['::8.8.8.8', '兼容段公网 IPv4 不误伤'],
    ['64:ff9b::8.8.8.8', 'NAT64 前缀非内嵌段不误伤'],
  ];
  it.each(publicCases)('%s（%s）判定为公网', (address) => {
    expect(isPrivateAddress(address)).toBe(false);
  });

  it('非 IP 字符串返回 false', () => {
    expect(isPrivateAddress('example.com')).toBe(false);
    expect(isPrivateAddress('')).toBe(false);
    expect(isPrivateAddress('::ffff:999.1.1.1')).toBe(false);
  });
});

describe('assertPublicHttpUrl SSRF 拦截（字面量 IP 不经 DNS，离线可测）', () => {
  const rejected: Array<[string, string]> = [
    ['http://[::ffff:127.0.0.1]:8791/', '映射点分带端口'],
    ['http://[::ffff:7f00:1]:8791/', '映射十六进制压缩带端口'],
    ['http://[::ffff:a9fe:a9fe]/', '云元数据映射十六进制'],
    ['http://[::ffff:169.254.169.254]/', '云元数据映射点分'],
    ['http://[0:0:0:0:0:ffff:127.0.0.1]/', '映射全展开'],
    ['http://[::127.0.0.1]/', '兼容段点分'],
    ['http://[::7f00:1]/', '兼容段十六进制'],
    ['http://2130706433/', '十进制 IPv4'],
    ['http://0x7f000001/', '十六进制 IPv4'],
    ['http://127.1/', '缩写 IPv4'],
    ['http://0177.0.0.1/', '八进制 IPv4'],
    ['http://127.0.0.1/', '点分环回'],
    ['http://169.254.169.254/latest/meta-data', '云元数据点分'],
    ['http://[::1]/', 'IPv6 环回'],
    ['http://[fe80::1]/', 'fe80 链路本地'],
    ['http://[fe90::1]/', 'fe90 链路本地（fe80::/10 上段）'],
    ['http://[febf::ffff]/', 'febf 链路本地边界'],
    ['http://[64:ff9b::7f00:1]/', 'NAT64 内嵌环回'],
    ['http://[fc00::1]/', 'fc00 唯一本地'],
    ['http://[fd00::1]/', 'fd00 唯一本地'],
    ['http://[ff02::1]/', '组播'],
    ['http://localhost:8791/', 'localhost'],
    ['http://foo.localhost/', '.localhost 后缀'],
    ['http://printer.local/', '.local 后缀'],
  ];
  it.each(rejected)('%s（%s）被拒绝', async (rawUrl) => {
    await expect(assertPublicHttpUrl(new URL(rawUrl))).rejects.toMatchObject({
      code: 'WEBSITE_PRIVATE_ADDRESS',
      statusCode: 400,
    });
  });

  it('非 http/https 协议拒绝', async () => {
    await expect(assertPublicHttpUrl(new URL('ftp://8.8.8.8/'))).rejects.toMatchObject({ code: 'WEBSITE_URL_PROTOCOL' });
    await expect(assertPublicHttpUrl(new URL('file:///etc/passwd'))).rejects.toMatchObject({ code: 'WEBSITE_URL_PROTOCOL' });
  });

  it('带凭证网址拒绝', async () => {
    await expect(assertPublicHttpUrl(new URL('http://user:pass@8.8.8.8/'))).rejects.toMatchObject({ code: 'WEBSITE_URL_CREDENTIALS' });
  });

  it('公网字面量 IP 放行（isIP 直通，无需 DNS）', async () => {
    await expect(assertPublicHttpUrl(new URL('http://8.8.8.8/'))).resolves.toBeUndefined();
    await expect(assertPublicHttpUrl(new URL('http://[2001:4860:4860::8888]/'))).resolves.toBeUndefined();
    await expect(assertPublicHttpUrl(new URL('http://[::ffff:8.8.8.8]/'))).resolves.toBeUndefined();
  });
});

describe('公开研究原文读取', () => {
  it('仅显式同站地图模式支持受限 XML，每次重定向均核对路径，禁止外部实体及超限响应', async () => {
    const reader = new SafeWebsiteSourceFetcher();
    const publicParent = 'https://192.0.2.11/';
    const options = { publicParent, allowSitemap: true };
    const url = publicParent + 'sitemap.xml';
    const body = '<urlset><url><loc>https://192.0.2.11/sourcing/</loc></url></urlset>';
    const xml = (text: string) => new Response(text, { headers: { 'Content-Type': 'application/xml; charset=UTF-8' } });
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(xml(body))
      .mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: '/sitemap_index.xml' } }))
      .mockResolvedValueOnce(xml(body))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: '/account.xml' } }))
      .mockResolvedValueOnce(xml('<!DOCTYPE foo>' + body))
      .mockResolvedValueOnce(xml(body + ' '.repeat(512 * 1024)));
    vi.stubGlobal('fetch', fetch);
    try {
      for (const path of ['private.xml', 'admin/sitemap.xml', 'sitemap.xml?key=abc']) {
        await expect(reader.fetch(publicParent + path, undefined, options)).rejects.toMatchObject({ code: 'WEBSITE_OUTSIDE_PARENT' });
      }
      await expect(reader.fetch(url, undefined, { allowSitemap: true })).rejects.toMatchObject({ code: 'WEBSITE_OUTSIDE_PARENT' });
      await expect(reader.fetch('https://192.0.2.12/sitemap.xml', undefined, options)).rejects.toMatchObject({
        code: 'WEBSITE_OUTSIDE_PARENT',
      });
      expect(fetch).not.toHaveBeenCalled();
      await expect(reader.fetch(url, undefined, { publicParent })).rejects.toMatchObject({ code: 'WEBSITE_CONTENT_UNSUPPORTED' });
      await expect(reader.fetch(url, undefined, options)).resolves.toMatchObject({
        text: body,
        canonicalUrl: publicParent + 'sitemap_index.xml',
      });
      await expect(reader.fetch(url, undefined, options)).rejects.toMatchObject({ code: 'WEBSITE_OUTSIDE_PARENT' });
      await expect(reader.fetch(url, undefined, options)).rejects.toMatchObject({ code: 'WEBSITE_CONTENT_UNSUPPORTED' });
      await expect(reader.fetch(url, undefined, options)).rejects.toMatchObject({ code: 'WEBSITE_TOO_LARGE' });
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('企业导入与研究链接分开，研究只保留本网站公开入口，跳转重新核验', async () => {
    const html =
      '<html><title>Company</title><p>Supplier registration instructions for business partners are available below.</p>' +
      '<a href="/procurement/"><strong>Supplier</strong> registration</a><a href="/procurement/#faq">FAQ</a>' +
      '<a href="https://elsewhere.example/team">Team</a><a href="/contact?code=abc">Contact</a>' +
      '<script><a href="/hidden">Hidden</a></script><a href="/logout">Sign out</a></html>';
    const response = () => new Response(html, { headers: { 'Content-Type': 'text/html' } });
    const url = 'https://192.0.2.11/research';
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response())
      .mockResolvedValueOnce(response())
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://192.0.2.12/contact' } }));
    vi.stubGlobal('fetch', fetch);
    try {
      const reader = new SafeWebsiteSourceFetcher();
      expect((await reader.fetch(url)).links).toBeUndefined();
      const page = await reader.fetch(url, undefined, { allowPdf: true });
      expect(page.links).toEqual([{ url: 'https://192.0.2.11/procurement/', label: 'Supplier registration' }]);
      await expect(reader.fetch(page.links![0]!.url, undefined, { publicParent: url })).rejects.toMatchObject({
        code: 'WEBSITE_OUTSIDE_PARENT',
      });
      expect(fetch).toHaveBeenCalledTimes(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('仅研究模式读取 PDF 正文，保留原网页导入边界，流式检查体积和文件签名', async () => {
    const { PDFDocument } = await import('pdf-lib');
    const document = await PDFDocument.create();
    const excerpt = 'Cooling water equipment - factory upgrade report';
    document.addPage().drawText(excerpt);
    const bytes = await document.save();
    const pdf = (data: Uint8Array) => new Response(Buffer.from(data), { headers: { 'Content-Type': 'application/pdf' } });
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(pdf(bytes))
      .mockResolvedValueOnce(pdf(bytes))
      .mockResolvedValueOnce(pdf(Buffer.from('not a PDF')))
      .mockResolvedValueOnce(pdf(new Uint8Array(12 * 1024 * 1024 + 1)));
    vi.stubGlobal('fetch', fetch);
    try {
      const reader = new SafeWebsiteSourceFetcher();
      const url = 'https://192.0.2.11/research';
      await expect(reader.fetch(url)).rejects.toMatchObject({ code: 'WEBSITE_CONTENT_UNSUPPORTED' });
      const research = () => reader.fetch(url, AbortSignal.timeout(8000), { allowPdf: true });
      expect((await research()).text).toContain(excerpt);
      await expect(research()).rejects.toMatchObject({ code: 'FILE_SIGNATURE_MISMATCH' });
      await expect(research()).rejects.toMatchObject({ code: 'WEBSITE_TOO_LARGE' });
      await expect(reader.fetch('http://localhost/private', undefined, { allowPdf: true })).rejects.toMatchObject({
        code: 'WEBSITE_PRIVATE_ADDRESS',
      });
      expect(fetch).toHaveBeenCalledTimes(4);
    } finally {
      vi.unstubAllGlobals();
    }
  }, 10000);
});
