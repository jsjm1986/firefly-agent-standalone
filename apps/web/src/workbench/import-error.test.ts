/**
 * 导入校验反馈行为锁——行级细节必须翻译成用户可行动的中文定位，
 * 不得退回笼统的「请求参数校验失败」让操作者在数百行里盲找。
 */
import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/client';
import { describeImportError } from './import-error';

describe('describeImportError', () => {
  it('把缺列错误翻译为行号+中文字段', () => {
    const err = new ApiError(422, 'VALIDATION_ERROR', '请求参数校验失败', [
      { path: 'rows.0.countryCode', message: 'Invalid input: expected string, received undefined' },
    ]);
    expect(describeImportError(err)).toBe('请求参数校验失败：第 1 行缺少国家');
  });

  it('多行错误逐条列明并标注余量', () => {
    const err = new ApiError(422, 'VALIDATION_ERROR', '请求参数校验失败', [
      { path: 'rows.2.legalName', message: 'Invalid input: expected string, received undefined' },
      { path: 'rows.4.email', message: 'Invalid input: expected string, received undefined' },
      { path: 'rows.7.countryCode', message: 'Invalid input: expected string, received null' },
      { path: 'rows.9.countryCode', message: 'Invalid input: expected string, received undefined' },
    ]);
    const text = describeImportError(err);
    expect(text).toContain('第 3 行缺少企业名称');
    expect(text).toContain('第 5 行缺少邮箱');
    expect(text).toContain('第 8 行的国家为空');
    expect(text).toContain('另有 1 处待修正');
  });

  it('非校验错误原样透传不画蛇添足', () => {
    expect(describeImportError(new Error('网络异常'))).toBe('网络异常');
    const noDetails = new ApiError(500, 'INTERNAL', '服务暂不可用');
    expect(describeImportError(noDetails)).toBe('服务暂不可用');
  });
});
