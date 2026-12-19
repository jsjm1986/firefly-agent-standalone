/**
 * 计量接线静态核验（审查整改：OpenAiResponsesProvider 未接线事故的结构性防复发）。
 *
 * 事故回顾：主对话车道 provider 完全未接线计量/余额闸，enforcement 表象下最大流量
 * 车道实质免费无账——测试全绿、生产无声，直到人工审查才揭出。
 *
 * 本测试以源码静态核验永久关闭此类敞口：任何直接调用 LLM HTTP 端点
 * （/responses、/chat/completions、/audio/transcriptions）的源文件，
 * 必须同时调用 assertModelCallAllowed（调用前余额闸）与 emitModelUsage（用量上报）。
 * 新增第七个 provider/网关而未接线时，本测试即时变红。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (['node_modules', 'dist', '.git'].includes(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (full.endsWith('.ts') && !full.endsWith('.test.ts') && !full.includes('/test/')) out.push(full);
  }
  return out;
}

const LLM_ENDPOINT_PATTERN = /\/(responses|chat\/completions|audio\/transcriptions)['"`]/;

describe('计量接线静态核验', () => {
  it('所有 LLM HTTP 调用点所在文件必须接线余额闸与用量上报', () => {
    const files = [...walk(join(ROOT, 'packages/harness/src')), ...walk(join(ROOT, 'packages/domain/src'))];
    const violators: string[] = [];
    const wired: string[] = [];
    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      if (!LLM_ENDPOINT_PATTERN.test(src)) continue;
      const rel = file.replace(ROOT + '/', '');
      const hasGate = src.includes('assertModelCallAllowed');
      const hasEmit = src.includes('emitModelUsage');
      if (!hasGate || !hasEmit) violators.push(`${rel} (闸:${hasGate ? '有' : '无'} 计量:${hasEmit ? '有' : '无'})`);
      else wired.push(rel);
    }
    // 正向锚定：当前已知的接线边界必须全部在册——防测试本身因重构漂移而空转
    expect(wired.length).toBeGreaterThanOrEqual(4);
    expect(violators).toEqual([]);
  });

  it('deepseek-search 拆词链路（chat/completions 字面量经模板拼接）接线核验', () => {
    // deepseek-search 的端点以 `${baseUrl}/chat/completions` 模板形式拼接——
    // 上方正则可能遗漏，单独锚定该文件的接线事实。
    const src = readFileSync(join(ROOT, 'packages/domain/src/intelligence/deepseek-search.ts'), 'utf8');
    expect(src).toContain('/chat/completions');
    expect(src).toContain('assertModelCallAllowed');
    expect(src).toContain('emitModelUsage');
    // 余额闸必须穿透 catch 降级——降级静默吞掉 402 会让拦截形同虚设
    expect(src).toContain('INSUFFICIENT_BALANCE');
  });
});
