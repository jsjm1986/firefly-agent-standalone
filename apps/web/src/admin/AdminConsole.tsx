/**
 * 平台运营控制台（/admin）——独立于业务工作台的运营入口。
 *
 * 独立性语义：
 * - 在业务登录闸之前分流（main.tsx 按路径裁决）：不进 WorkspaceScope、不加载
 *   任何企业/业务上下文，运营人员与业务工作台是两个世界；
 * - 自己的登录闸：共用 /auth/login 与 token 存储（同一 SSO），但登录后须过
 *   名册核验（/me.platformOperator）——非名册账号诚实拒绝，不进控制台；
 * - 自己的外壳：深色顶栏与工作台浅色体系视觉区隔——操作员在任何时刻都
 *   应清楚自己正身处「能处置他租户数据」的界面，这是安全提示不是装饰；
 * - 登出只回到控制台登录页，不跌入业务登录页。
 */
import { useCallback, useEffect, useState } from 'react';
import { App as AntdApp, Button, ConfigProvider, Input } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { ShieldCheck, LogOut } from 'lucide-react';
import { ApiError, apiRequest, clearToken, getToken, setToken, setUnauthorizedHandler } from '../api/client';
import { theme } from '../theme';
import PlatformAdminPage from '../pages/PlatformAdminPage';

type GateState = { phase: 'boot' } | { phase: 'login' } | { phase: 'denied'; email: string } | { phase: 'ready'; email: string };

function ConsoleLogin({ onSuccess }: { onSuccess: () => void }) {
  const { message } = AntdApp.useApp();
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!login.trim() || !password) {
      message.error('请填写账号与密码');
      return;
    }
    setBusy(true);
    try {
      const result = await apiRequest<{ token: string }>('/auth/login', {
        method: 'POST',
        body: { login: login.trim(), password },
        anonymous: true,
      });
      setToken(result.token);
      // 名册核验统一由外层 verify 裁决（ready/denied）——登录成功不等于进台
      onSuccess();
    } catch (cause) {
      const text = cause instanceof ApiError ? cause.message : '登录失败，请核对账号与密码';
      message.error(text);
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="console-gate">
      <section className="console-gate-card">
        <div className="console-gate-brand">
          <span className="console-gate-mark">
            <ShieldCheck className="w-5 h-5" />
          </span>
          <div>
            <h1>萤火 · 平台运营控制台</h1>
            <p>跨租户账号管理 · 仅平台操作员</p>
          </div>
        </div>
        <label className="console-gate-label">
          账号或邮箱
          <Input
            value={login}
            onChange={(e) => setLogin(e.target.value)}
            placeholder="平台操作员账号"
            autoFocus
            onPressEnter={() => void submit()}
          />
        </label>
        <label className="console-gate-label">
          密码
          <Input.Password
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="请输入密码"
            onPressEnter={() => void submit()}
          />
        </label>
        <Button type="primary" block loading={busy} onClick={() => void submit()}>
          进入控制台
        </Button>
        <p className="console-gate-note">此入口不进入业务工作台；业务客户请访问主站登录。</p>
      </section>
    </main>
  );
}

function ConsoleDenied({ email, onSwitch }: { email: string; onSwitch: () => void }) {
  return (
    <main className="console-gate">
      <section className="console-gate-card">
        <div className="console-gate-brand">
          <span className="console-gate-mark console-gate-mark-denied">
            <ShieldCheck className="w-5 h-5" />
          </span>
          <div>
            <h1>无控制台权限</h1>
            <p>{email} 不在平台操作员名册内</p>
          </div>
        </div>
        <p className="console-gate-note" style={{ marginTop: 0 }}>
          平台运营控制台仅向名册内账号开放。若你应具权限，请联系平台运维将账号录入 PLATFORM_OPERATOR_EMAILS。
        </p>
        <Button block onClick={onSwitch}>
          切换账号
        </Button>
      </section>
    </main>
  );
}

function ConsoleShell({ email, onLogout }: { email: string; onLogout: () => void }) {
  return (
    <div className="console-shell">
      <header className="console-topbar">
        <div className="console-topbar-brand">
          <ShieldCheck className="w-4 h-4" />
          <span className="console-topbar-title">萤火 · 平台运营控制台</span>
          <span className="console-topbar-divider" />
          <span className="console-topbar-hint">跨租户账号管理——此处操作影响他租户数据</span>
        </div>
        <div className="console-topbar-user">
          <span className="console-topbar-email">{email}</span>
          <button className="console-topbar-logout" onClick={onLogout} title="退出控制台">
            <LogOut className="w-3.5 h-3.5" />
            退出
          </button>
        </div>
      </header>
      <div className="console-body">
        <PlatformAdminPage />
      </div>
    </div>
  );
}

export function AdminConsole() {
  const [gate, setGate] = useState<GateState>({ phase: 'boot' });

  const verify = useCallback(async () => {
    if (!getToken()) {
      setGate({ phase: 'login' });
      return;
    }
    try {
      const me = await apiRequest<{ principal: { email: string }; platformOperator?: boolean }>('/me');
      if (me.platformOperator) {
        setGate({ phase: 'ready', email: me.principal.email });
      } else {
        setGate({ phase: 'denied', email: me.principal.email });
      }
    } catch {
      // token 失效/腐败——回到控制台登录页而非业务登录页
      clearToken();
      setGate({ phase: 'login' });
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      clearToken();
      setGate({ phase: 'login' });
    });
    void verify();
  }, [verify]);

  const logout = () => {
    clearToken();
    setGate({ phase: 'login' });
  };

  return (
    <ConfigProvider locale={zhCN} theme={theme}>
      <AntdApp>
        {gate.phase === 'boot' ? (
          <main className="console-gate">
            <p className="console-gate-note">正在核验操作员身份…</p>
          </main>
        ) : gate.phase === 'login' ? (
          <ConsoleLogin onSuccess={() => void verify()} />
        ) : gate.phase === 'denied' ? (
          <ConsoleDenied email={gate.email} onSwitch={logout} />
        ) : (
          <ConsoleShell email={gate.email} onLogout={logout} />
        )}
      </AntdApp>
    </ConfigProvider>
  );
}
