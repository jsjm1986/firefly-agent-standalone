/**
 * 三重去重语义裁决回归（2026-12-19 定版）：
 * 公司名归一化+国家为主键；域名仅在名称兼容时佐证，绝不单独构成合并依据。
 * 集团不同法人共用官网（Siemens Energy vs Siemens Healthineers）不得误并——
 * 宁可保留疑似重复供人工复核，也不制造不可逆错误合并。
 */
import { describe, expect, it } from 'vitest';
import { MemoryRepository } from '../src/db/memory-repository.js';
import { buildServer } from '../src/server.js';
import { testEnv } from '../src/env.js';
import { registerUser } from './helpers/app.js';
import { intakeNamesCompatible } from '../src/db/customer-intake.js';

describe('名称兼容判定', () => {
  it('相等/包含关系兼容；集团兄弟法人不兼容', () => {
    expect(intakeNamesCompatible('Siemens', 'Siemens Energy')).toBe(true);
    expect(intakeNamesCompatible('Siemens Energy', 'Siemens Energy')).toBe(true);
    expect(intakeNamesCompatible('SIEMENS ENERGY', 'siemens energy')).toBe(true);
    expect(intakeNamesCompatible('Siemens Energy', 'Siemens Healthineers')).toBe(false);
    expect(intakeNamesCompatible('Alpha Glass', 'Beta Windows')).toBe(false);
  });
});

describe('入池去重统一语义', () => {
  it('域名相同+名称不兼容 → 独立实体不合并且留复核标注；名称兼容才合并', async () => {
    const repository = new MemoryRepository();
    const app = await buildServer({ env: testEnv(), repository, seedAnboDemo: false });
    const user = await registerUser(app, 'dedupe-owner@anbo.test');
    const company = await repository.createCompany(user.principal as never, { legalName: '测试企业', displayName: '测试' });
    const p = user.principal as never;

    // 第一家：Siemens Healthineers（siemens.example）
    await repository.createCustomerIntake(
      p,
      company.id,
      [{ legalName: 'Siemens Healthineers AG', countryCode: 'DE', domain: 'siemens.example', source: '测试' }],
      false,
    );

    // 集团兄弟法人：同域名不同名——不得合并
    const result1 = await repository.createCustomerIntake(
      p,
      company.id,
      [{ legalName: 'Siemens Energy AG', countryCode: 'DE', domain: 'siemens.example', source: '测试' }],
      false,
    );
    expect(result1[0]?.action).toBe('CREATE');
    const customers = await repository.listCustomers(p, company.id);
    expect(customers).toHaveLength(2);
    const energy = customers.find((c) => c.legalName === 'Siemens Energy AG');
    expect(String(energy?.profile?.['sharedDomainNote'] ?? '')).toContain('未自动合并');
    expect(energy?.profile?.['sharedDomainWithCustomerId']).toBeTruthy();

    // 同域名+名称兼容（缩写变体）——应合并进既有户
    const result2 = await repository.createCustomerIntake(
      p,
      company.id,
      [{ legalName: 'Siemens Energy', countryCode: 'DE', domain: 'siemens.example', source: '测试' }],
      false,
    );
    expect(result2[0]?.action).not.toBe('CREATE');
    expect(await repository.listCustomers(p, company.id)).toHaveLength(2);

    // 名+国主键：不同域名同名同国 —— 仍合并（主键语义不变）
    const result3 = await repository.createCustomerIntake(
      p,
      company.id,
      [{ legalName: 'Siemens Energy AG', countryCode: 'DE', domain: 'siemens-energy.example', source: '测试' }],
      false,
    );
    expect(result3[0]?.action).not.toBe('CREATE');
    expect(await repository.listCustomers(p, company.id)).toHaveLength(2);

    await app.close();
  });
});
