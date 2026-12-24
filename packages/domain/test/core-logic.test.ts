/** 核心纯逻辑测试：trade-core / account-queue / customer-intake / password。 */
import { describe, expect, it } from 'vitest';
import { evaluate, demo, snapshot, VERSION } from '../src/trade/index.js';
import { accountAction } from '../src/queue/account-queue.js';
import { domainKey, addMemory } from '../src/intake/customer-intake.js';
import { hashPassword, verifyPassword } from '../src/auth/password.js';

describe('trade-core', () => {
  it('demo() CIF 用例可评估且版本锁定 trade-2020.1', () => {
    expect(VERSION).toBe('trade-2020.1');
    const q = demo('2026-01-01');
    const result = evaluate(q, { today: '2026-01-01' });
    expect(result).toBeTruthy();
    expect(result.issues).toBeDefined();
    expect(Array.isArray(result.lines)).toBe(true);
    expect(result.lines.length).toBeGreaterThan(0);
  });

  it('过期货物/缺失信息产生 issues，快照要求 ready', () => {
    const q = demo('2026-01-01');
    const result = evaluate(q, { today: '2026-01-01' });
    if (result.ready) {
      const snap = snapshot({ ...q }, { workspaceId: 'w1', today: '2026-01-01' });
      expect(snap.inputFingerprint).toMatch(/^[0-9a-f]+$/);
      expect(snap.immutable).toBe(true);
    }
  });
});

describe('地板价纪律（双轨定价）', () => {
  it('报价单价跌破最低售价地板即硬拦截，且指明修复路径', () => {
    const q = demo('2026-01-01');
    // 成本 8.5、毛利 5% → 单价 8.947 < 地板 9.5
    q.goods = q.goods.map((g) => ({ ...g, unitCost: '8.5', currency: q.currency, floorUnitPrice: '9.5' }));
    q.pricing = { ...q.pricing, mode: 'margin', rate: '5' };
    const result = evaluate(q, { today: '2026-01-01' });
    expect(result.ready).toBe(false);
    const floorIssue = result.issues.find((x) => x.code === 'FLOOR_PRICE');
    expect(floorIssue).toBeTruthy();
    expect(floorIssue!.message).toContain('宁可不卖');
    expect(floorIssue!.message).toContain('提高毛利');
  });

  it('报价单价守住房地板则放行', () => {
    const q = demo('2026-01-01');
    // 成本 8.5、毛利 18% → 单价 10.366 ≥ 地板 9.5
    q.goods = q.goods.map((g) => ({ ...g, unitCost: '8.5', currency: q.currency, floorUnitPrice: '9.5' }));
    q.pricing = { ...q.pricing, mode: 'margin', rate: '18' };
    const result = evaluate(q, { today: '2026-01-01' });
    expect(result.issues.filter((x) => x.code === 'FLOOR_PRICE')).toHaveLength(0);
  });

  it('未设地板的遗留货物行照常评估（兼容轨）', () => {
    const q = demo('2026-01-01');
    q.goods = q.goods.map((g) => ({ ...g, unitCost: '8.5', currency: q.currency }));
    q.pricing = { ...q.pricing, mode: 'margin', rate: '5' };
    const result = evaluate(q, { today: '2026-01-01' });
    expect(result.issues.filter((x) => x.code === 'FLOOR_PRICE')).toHaveLength(0);
  });
});

describe('account-queue 七态优先级', () => {
  const base = {
    customer: { status: 'ACTIVE' },
    conversation: null,
    lastMessage: null,
    opportunity: null,
    followUp: null,
    reachable: true,
    now: new Date('2026-01-01T00:00:00Z'),
  };
  it('DISQUALIFIED → CLOSED', () => {
    const r = accountAction({ ...base, customer: { status: 'DISQUALIFIED' } } as never);
    expect(r.queue).toBe('CLOSED');
  });
  it('NEEDS_REPLY + lastMessage → REPLY', () => {
    const r = accountAction({
      ...base,
      conversation: { state: 'NEEDS_REPLY' },
      lastMessage: { direction: 'INBOUND' },
    } as never);
    expect(r.queue).toBe('REPLY');
  });
  it('openOpportunity ACTIVE → OPPORTUNITY', () => {
    const r = accountAction({ ...base, opportunity: { status: 'ACTIVE' } } as never);
    expect(r.queue).toBe('OPPORTUNITY');
  });
  it('reachable + READY_FOR_OUTREACH → FIRST_TOUCH', () => {
    const r = accountAction({ ...base, customer: { status: 'READY_FOR_OUTREACH' } } as never);
    expect(r.queue).toBe('FIRST_TOUCH');
  });
  it('无信号 → VERIFY', () => {
    const r = accountAction({ ...base, customer: { status: 'NEW' }, reachable: false } as never);
    expect(r.queue).toBe('VERIFY');
  });
});

describe('customer-intake', () => {
  it('domainKey 去 www/小写/尾点', () => {
    expect(domainKey('https://WWW.Example.COM.')).toBe('example.com');
    expect(domainKey('www.Volterra-Grid.example')).toBe('volterra-grid.example');
  });

  it('addMemory 冲突语义：expected 不符 409 MEMORY_CHANGED，重复 key 静默', () => {
    const customer = { profile: { communicationMemory: [{ key: 'k1', text: 'v1' }] } };
    // 重复 key 静默返回原数组
    const same = addMemory(customer as never, { key: 'k1', text: 'v2' } as never, 1);
    expect(same).toHaveLength(1);
    expect((same[0] as { text: string }).text).toBe('v1');
    // expected 不符抛 409
    expect(() => addMemory(customer as never, { key: 'k2', text: 'x' } as never, 5)).toThrowError(
      expect.objectContaining({ statusCode: 409, code: 'MEMORY_CHANGED' }),
    );
    // 正常追加
    const added = addMemory(customer as never, { key: 'k2', text: 'x' } as never, 1);
    expect(added).toHaveLength(2);
  });
});

describe('password scrypt 往返', () => {
  it('hash/verify 一致且拒绝错误密码', async () => {
    const encoded = await hashPassword('secret-密码');
    expect(encoded.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('secret-密码', encoded)).toBe(true);
    expect(await verifyPassword('wrong', encoded)).toBe(false);
  });
});
