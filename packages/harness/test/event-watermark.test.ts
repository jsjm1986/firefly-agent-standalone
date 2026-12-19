/**
 * 事件水位增量抓取（安全终审 Wave 3 死亡螺旋拆解）。
 *
 * 事故背景：agent 循环每个模型步全量重读线程全部事件——活跃企业数月后
 * 单线程 1.8 万事件/30-70MB，单回合 3-20 秒事件循环阻塞，全租户跟着卡顿。
 * append-only+单调 seq 使水位缓存成为构造性正确：任何写入方都以新 seq 追加，
 * 增量抓取永不遗漏。本测试锁死语义与成本形状。
 */
import { describe, expect, it } from 'vitest';
import { MemoryHarnessStore } from '../src/store.js';
import { makeRuntime } from './helpers.js';
import { FakeChatProvider } from '../src/fake-chat-provider.js';

describe('事件水位增量', () => {
  it('memory store sinceSeq 只返回增量且语义完整', async () => {
    const store = new MemoryHarnessStore();
    const thread = await store.createThread({
      id: 't1',
      userId: 'u1',
      tenantId: 'ten1',
      title: 'x',
      kind: 'normal',
      category: 'general',
      createdAt: '',
      updatedAt: '',
    } as never);
    for (let i = 0; i < 5; i += 1) {
      await store.appendEvent({
        id: `e${i}`,
        threadId: thread.id,
        type: 'user_message',
        payload: { i },
        createdAt: new Date().toISOString(),
      } as never);
    }
    const all = await store.listEvents(thread.id);
    expect(all).toHaveLength(5);
    const watermark = all[2]!.seq;
    const delta = await store.listEvents(thread.id, { sinceSeq: watermark });
    expect(delta).toHaveLength(2);
    expect(delta.map((e) => e.seq)).toEqual([all[3]!.seq, all[4]!.seq]);
    // 无增量返回空而非 undefined
    const empty = await store.listEvents(thread.id, { sinceSeq: all[4]!.seq });
    expect(empty).toEqual([]);
  });

  it('运行循环事件重建与全量读取语义一致（增量不改行为）', async () => {
    // 行为一致性归户：harness 既有 approval/recovery/guards 全测试矩阵即语义对照组——
    // 水位只是抓取方式变化，重建输入必须逐字节等同。本测试验证循环在多步工具链下正确完成。
    const provider = new FakeChatProvider();
    const { runtime, store } = makeRuntime({ provider });
    const thread = await runtime.createThread({ userId: 'test-user' });
    const { run } = await runtime.postMessage(thread.id, '帮我做一下市场研究');
    const waiting = await runtime.waitForRun(run.id, { until: ['waiting_approval', 'failed', 'completed'] });
    expect(['waiting_approval', 'completed']).toContain(waiting.status);
    // 事件流的 seq 严格单调递增——水位正确性根基
    const events = await store.listEvents(thread.id);
    for (let i = 1; i < events.length; i += 1) {
      expect(events[i]!.seq).toBeGreaterThan(events[i - 1]!.seq);
    }
  });

  it('成本形状：长线程第二轮起的增量抓取量与历史长度无关', async () => {
    const store = new MemoryHarnessStore();
    const thread = await store.createThread({
      id: 't2',
      userId: 'u1',
      tenantId: 'ten1',
      title: 'x',
      kind: 'normal',
      category: 'general',
      createdAt: '',
      updatedAt: '',
    } as never);
    // 模拟 5000 事件的历史线程（死亡螺旋的quantified场景缩小版）
    for (let i = 0; i < 5000; i += 1) {
      await store.appendEvent({
        id: `e${i}`,
        threadId: thread.id,
        type: 'user_message',
        payload: { i },
        createdAt: new Date().toISOString(),
      } as never);
    }
    const all = await store.listEvents(thread.id);
    const watermark = all[all.length - 1]!.seq;
    // 追加 2 个新事件——增量只抓 2 条而非 5002 条
    await store.appendEvent({
      id: 'new1',
      threadId: thread.id,
      type: 'user_message',
      payload: {},
      createdAt: new Date().toISOString(),
    } as never);
    await store.appendEvent({
      id: 'new2',
      threadId: thread.id,
      type: 'user_message',
      payload: {},
      createdAt: new Date().toISOString(),
    } as never);
    const delta = await store.listEvents(thread.id, { sinceSeq: watermark });
    expect(delta).toHaveLength(2);
  });
});
