/**
 * SMTP 结局不确定窗口标注（安全终审 Wave 1 重复冷邮件整改）：
 * DATA 结束符离开发送缓冲后的超时/断连——服务器可能已签收排队，结局不确定。
 * 传输层必须打标 smtpOutcomeUncertain，调用方据此拒绝回退可重发状态。
 * 测试用真实 TCP 假 SMTP 服务器——不 mock 传输层本身，否则测的是空气。
 */
import { describe, expect, it } from 'vitest';
import net from 'node:net';
import { defaultSmtpTransport } from '../src/mail/smtp-imap.js';

type Script = 'drop-after-data-content' | 'reject-rcpt' | 'drop-before-data' | 'accept-clean';

/** 迷你 SMTP 服务器脚本化应答：覆盖四个关键相位。 */
async function withFakeSmtp(script: Script, run: (port: number) => Promise<void>) {
  let dataPhase = false;
  const server = net.createServer((sock) => {
    sock.on('error', (err: NodeJS.ErrnoException) => {
      // A deliberately disconnected client can close before the fixture finishes writing.
      if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET') throw err;
    });
    let buffer = '';
    sock.write('220 fixture.example ESMTP ready\r\n');
    sock.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      // 行驱动应答
      while (buffer.includes('\r\n')) {
        const idx = buffer.indexOf('\r\n');
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (!dataPhase) {
          if (line.startsWith('EHLO') || line.startsWith('HELO')) {
            sock.write('250-fixture.example\r\n250 AUTH PLAIN\r\n');
          } else if (line.startsWith('AUTH')) {
            sock.write('235 2.7.0 authenticated\r\n');
          } else if (line.startsWith('MAIL FROM')) {
            sock.write('250 2.1.0 ok\r\n');
          } else if (line.startsWith('RCPT TO')) {
            if (script === 'reject-rcpt') sock.write('550 5.1.1 no such user\r\n');
            else sock.write('250 2.1.5 ok\r\n');
          } else if (line === 'DATA') {
            if (script === 'drop-before-data') {
              sock.destroy(); // DATA 之前的断连：正文从未传输
              return;
            }
            sock.write('354 end data with <cr><lf>.<cr><lf>\r\n');
            dataPhase = true;
          } else {
            sock.write('250 ok\r\n');
          }
        } else {
          // 正文相位：等到结束符再按脚本行动
          if (buffer.includes('\r\n.\r\n') || line === '.') {
            if (script === 'drop-after-data-content') {
              sock.destroy(); // 结束符已到达但不应答——客户端视角：结局不确定
              return;
            }
            sock.write('250 2.0.0 queued\r\n');
            dataPhase = false;
          }
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  try {
    await run(port);
  } finally {
    server.close();
  }
}

const baseRequest = (port: number) => ({
  host: '127.0.0.1',
  port,
  secure: false,
  user: 'fixture',
  password: 'fixture',
  from: 'sales@manufacturer.example',
  to: 'buyer@buyer.example',
  subject: 'catalogue',
  body: 'Hello, may I send a catalogue?',
});

describe('SMTP 结局不确定窗口标注（真实 TCP 假服务器）', () => {
  it('结束符到达后断连：打标 smtpOutcomeUncertain——服务器可能已签收', async () => {
    await withFakeSmtp('drop-after-data-content', async (port) => {
      const error = await defaultSmtpTransport.send(baseRequest(port)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as { smtpOutcomeUncertain?: boolean }).smtpOutcomeUncertain).toBe(true);
    });
  });

  it('RCPT 明确 550 拒收：不打标——确定性拒绝可安全重试', async () => {
    await withFakeSmtp('reject-rcpt', async (port) => {
      const error = await defaultSmtpTransport.send(baseRequest(port)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as { smtpOutcomeUncertain?: boolean }).smtpOutcomeUncertain).toBeUndefined();
    });
  });

  it('DATA 之前断连：不打标——正文从未离开，邮件物理上不可能投递', async () => {
    await withFakeSmtp('drop-before-data', async (port) => {
      const error = await defaultSmtpTransport.send(baseRequest(port)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as { smtpOutcomeUncertain?: boolean }).smtpOutcomeUncertain).toBeUndefined();
    });
  });

  it('干净签收：正常返回 messageId 无错误', async () => {
    await withFakeSmtp('accept-clean', async (port) => {
      const result = await defaultSmtpTransport.send(baseRequest(port));
      expect(result.messageId).toContain('@manufacturer.example');
    });
  });
});
