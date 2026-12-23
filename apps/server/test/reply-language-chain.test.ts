/**
 * 回复语言链三级裁决接线守卫（安全终审 Wave 2）。
 *
 * 事故背景：回复语言此前只看国码窄映射——ES 之外的西语世界（MX/AR/CL/CO/PE）
 * 买家用西语写信收到英语回复；俄语压根没有映射。国码是注册地猜测，来信语言
 * 才是沟通事实。三级裁决：人工明确设置 > 来信检测 > 国码回落。
 * 检测模块行为由 packages/domain/test/letter-language.test.ts 10 例锁定。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { detectLetterLanguage } from '@firefly/domain';

describe('回复语言链接线守卫', () => {
  it('autopilot 收件回复车道：检测夹在人工设置与国码回落之间', () => {
    const src = readFileSync(join(__dirname, '../src/workflows/autopilot.ts'), 'utf8');
    expect(src).toContain('detectLetterLanguage');
    // 裁决顺序契约：overrideLanguage ?? detectedLanguage ?? inferReplyLanguage
    expect(src).toMatch(/overrideLanguage\s*\?\?\s*detectedLanguage\s*\?\?\s*inferReplyLanguage/);
  });

  it('durable 回复车道同纪律接线', () => {
    const src = readFileSync(join(__dirname, '../src/workflows/definitions.ts'), 'utf8');
    expect(src).toMatch(/overrideLanguage\s*\?\?\s*detectedLanguage\s*\?\?\s*inferReplyLanguage/);
  });

  it('端到端语义：西语来信买家（MX 国码）检测优先于窄映射', () => {
    // 窄映射下 MX → English（盲区实证）；检测层直接看文字 → Spanish
    const letter =
      'Estimado señor, estamos interesados en sus termistores PTC para nuestra línea de producción. Por favor envíenos su mejor precio y cotización. Gracias.';
    expect(detectLetterLanguage(letter)).toBe('Spanish');
  });

  it('mail-center 作曲车道同纪律接线（越南语来信回英语缺陷原位）', () => {
    // 缺陷史：GUI 作曲器预填 VN→English 静态映射并冒充显式选择上报，
    // 服务端信任后跳过一切推断；检测层缺失+越南语零指纹双重放大。
    const src = readFileSync(join(__dirname, '../src/routes/mail-center.ts'), 'utf8');
    expect(src).toContain('detectLetterLanguage');
    expect(src).toMatch(/overrideLanguage\s*\|\|\s*detectedLanguage\s*\|\|\s*inferOutreachLanguage/);
  });

  it('mail-center 服务端边界 token 归一（防母语/英文 token 分裂）', () => {
    // 客户端选择器值是母语名，落库必须归一为英文正统——否则同会话前后草稿
    // token 分裂（生产实证：首触 Vietnamese vs 回复 Tiếng Việt 混存），
    // reusableReply 等值匹配失效。
    const src = readFileSync(join(__dirname, '../src/routes/mail-center.ts'), 'utf8');
    expect(src).toContain('canonicalMailLanguage');
    expect(src).toMatch(/canonicalMailLanguage\(body\.targetLanguage\)/);
  });

  it('端到端语义：越南语来信检测命中（PTC1 真实样本特征）', () => {
    const letter =
      'Kính gửi Quý Công ty, chúng tôi đã nhận được thư của Quý Công ty. ' +
      'Đợt mua sắm cách điện đường dây tiếp theo dự kiến trong tháng 3/2027. ' +
      'Đề nghị Quý Công ty gửi hồ sơ năng lực nhà cung cấp và báo cáo thử nghiệm kiểu loại.';
    expect(detectLetterLanguage(letter)).toBe('Vietnamese');
  });

  it('客户端作曲器不拿预填冒充显式选择（dirty-tracking 契约）', () => {
    const src = readFileSync(join(__dirname, '../../web/src/pages/inbox/MailComposer.tsx'), 'utf8');
    expect(src).toContain('langTouched');
    expect(src).toMatch(/langTouched \? \{ targetLanguage \} : \{\}/);
  });
});
