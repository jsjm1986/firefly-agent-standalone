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
});
