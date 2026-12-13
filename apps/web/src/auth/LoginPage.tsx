import { useEffect, useId, useState } from 'react';
import { ApiError, apiRequest, setToken } from '../api/client';
import type { AuthResult } from '../contracts/types';
import { saveAuthenticatedUser } from './session';

type Mode = 'login' | 'register' | 'invite';
type Props = {
  invitation: string | null;
  currentSession: boolean;
  onLogout: () => void;
  onDismissInvitation: () => void;
  onSuccess: (token: string) => void;
};

const submitLabels = {
  login: ['登录工作区', '正在登录…'],
  register: ['创建工作区', '正在创建工作区…'],
  invite: ['接受邀请并加入', '正在加入工作区…'],
};

export function LoginPage({ invitation, currentSession, onLogout, onDismissInvitation, onSuccess }: Props) {
  const [mode, setMode] = useState<Mode>(invitation ? 'invite' : 'login');
  const [registrationEnabled, setRegistrationEnabled] = useState(false);
  const [tenantName, setTenantName] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const passwordId = useId();

  useEffect(() => {
    const controller = new AbortController();
    void apiRequest<{ selfRegistrationEnabled: boolean }>('/auth/config', { anonymous: true, signal: controller.signal })
      .then((config) => setRegistrationEnabled(config.selfRegistrationEnabled))
      .catch(() => {});
    return () => controller.abort();
  }, []);

  const switchMode = (next: Mode) => {
    if (pending) return;
    setMode(next);
    setError('');
    setPassword('');
    setShowPassword(false);
  };

  const validate = (): string => {
    if (mode === 'login') {
      if (!login.trim()) return '请填写账号或工作邮箱';
      if (!password) return '请填写密码';
      return '';
    }
    if (mode === 'register') {
      if (tenantName.trim().length < 2) return '请填写企业名称（至少两个字）';
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(login.trim())) return '请填写有效的工作邮箱';
    }
    if (displayName.trim().length < 2) return '请填写你的姓名（至少两个字）';
    if (password.length < 10 || password.length > 128 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
      return '密码需为 10 至 128 位，至少含一个字母和一个数字';
    }
    return '';
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending || currentSession) return;
    const issue = validate();
    if (issue) {
      setError(issue);
      return;
    }
    setPending(true);
    setError('');
    const name = displayName.trim();
    const account = login.trim();
    const path = { login: '/auth/login', register: '/auth/register', invite: '/auth/accept-invitation' }[mode];
    const body =
      mode === 'login'
        ? { login: account, password }
        : mode === 'register'
          ? { tenantName: tenantName.trim(), displayName: name, email: account, password }
          : { token: invitation, displayName: name, password };
    try {
      const result = await apiRequest<AuthResult>(path, { method: 'POST', body, anonymous: true });
      if (!result || typeof result.token !== 'string' || result.token.length === 0) {
        throw new ApiError(0, 'BAD_RESPONSE', '服务响应异常，请稍后重试');
      }
      setToken(result.token);
      saveAuthenticatedUser(result, account);
      if (invitation) onDismissInvitation();
      onSuccess(result.token);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '暂时无法连接，请稍后重试');
      setPending(false);
    }
  };

  return (
    <div className="login-page">
      <div className="login-card">
        <div className="login-brand">
          <span className="login-mark">萤</span>
          <div>
            <h1>萤火 AI</h1>
            <p>B2B 外贸业务助手</p>
          </div>
        </div>

        {invitation ? (
          <h2 className="login-invitation-title">加入企业工作区</h2>
        ) : registrationEnabled ? (
          <div className="login-switch" role="tablist" aria-label="账号入口">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'login'}
              className={mode === 'login' ? 'active' : ''}
              onClick={() => switchMode('login')}
            >
              登录
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'register'}
              className={mode === 'register' ? 'active' : ''}
              onClick={() => switchMode('register')}
            >
              创建企业账号
            </button>
          </div>
        ) : null}

        {currentSession ? (
          <div className="login-form">
            <p>你已登录另一个账号。退出后可使用此邀请加入工作区。</p>
            <button type="button" className="login-submit" onClick={onLogout}>
              退出当前账号并继续
            </button>
            <button type="button" className="rg-btn" onClick={onDismissInvitation}>
              返回当前工作区
            </button>
          </div>
        ) : (
          <form className="login-form" onSubmit={(event) => void submit(event)} noValidate>
            {mode === 'register' ? (
              <label className="login-field">
                <span>企业名称</span>
                <input
                  value={tenantName}
                  onChange={(event) => setTenantName(event.target.value)}
                  placeholder="本方企业全称"
                  autoComplete="organization"
                  disabled={pending}
                />
              </label>
            ) : null}
            {mode !== 'login' ? (
              <label className="login-field">
                <span>你的姓名</span>
                <input
                  value={displayName}
                  onChange={(event) => setDisplayName(event.target.value)}
                  placeholder="用于工作区内展示"
                  autoComplete="name"
                  disabled={pending}
                />
              </label>
            ) : null}
            {mode !== 'invite' ? (
              <label className="login-field">
                <span>{mode === 'register' ? '工作邮箱' : '账号或邮箱'}</span>
                <input
                  value={login}
                  onChange={(event) => setLogin(event.target.value)}
                  placeholder={mode === 'register' ? 'name@company.com' : '输入账号或工作邮箱'}
                  autoComplete={mode === 'register' ? 'email' : 'username'}
                  disabled={pending}
                />
              </label>
            ) : null}
            <div className="login-field">
              <label htmlFor={passwordId}>密码</label>
              <div className="login-password">
                <input
                  id={passwordId}
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  placeholder={mode === 'login' ? '请输入密码' : '至少 10 位，含字母和数字'}
                  autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                  disabled={pending}
                />
                <button
                  type="button"
                  className="login-reveal"
                  onClick={() => setShowPassword((value) => !value)}
                  aria-pressed={showPassword}
                >
                  {showPassword ? '隐藏' : '显示'}
                </button>
              </div>
            </div>
            {error ? (
              <p className="login-error" role="alert">
                {error}
              </p>
            ) : null}
            <button type="submit" className="login-submit" disabled={pending}>
              {submitLabels[mode][pending ? 1 : 0]}
            </button>
            {invitation ? (
              <button type="button" className="rg-btn" disabled={pending} onClick={onDismissInvitation}>
                返回登录
              </button>
            ) : null}
          </form>
        )}

        {mode === 'register' && <p className="login-footnote">注册后将直接以这家企业开展业务。同事可通过邀请加入。</p>}
        <p className="login-footnote">登录即代表同意企业服务协议。数据按工作区隔离保存。</p>
      </div>
    </div>
  );
}
