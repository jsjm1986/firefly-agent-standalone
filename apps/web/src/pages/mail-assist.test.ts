/** 邮箱配置协助出口（试点生死墙）解释器契约锁。 */
import { describe, expect, it } from 'vitest';
import { interpretMailFailure } from './HostingSettingsPanels';

describe('邮箱失败大白话解读', () => {
  it('535 认证失败指向客户端专用密码', () => {
    const r = interpretMailFailure('535 Login authentication failed');
    expect(r.diagnosis).toContain('专用密码');
    expect(r.nextStep).toContain('设置');
  });
  it('超时指向主机/端口/网络三因', () => {
    const r = interpretMailFailure('Connection timeout ETIMEDOUT');
    expect(r.diagnosis).toContain('超时');
    expect(r.nextStep).toContain('465');
  });
  it('主机不存在指向拼写核对', () => {
    const r = interpretMailFailure('getaddrinfo ENOTFOUND smtp.wrong.com');
    expect(r.diagnosis).toContain('拼错');
  });
  it('证书错误指向 SSL 开关', () => {
    const r = interpretMailFailure('certificate verify failed TLS');
    expect(r.nextStep).toContain('SSL');
  });
  it('未知错误兜底给实施顾问出口', () => {
    const r = interpretMailFailure('some exotic error xyz');
    expect(r.nextStep).toContain('实施顾问');
  });
});
