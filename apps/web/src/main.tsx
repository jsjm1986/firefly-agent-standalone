/**
 * 应用入口：无 token 渲染登录/注册页（不进 React 路由），有 token 进入主界面。
 * 401 自动登出（api client 经 setUnauthorizedHandler 回调到此处）。
 */
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { AdminConsole } from './admin/AdminConsole';
import { clearToken, getToken, setUnauthorizedHandler } from './api/client';
import { clearSessionUser } from './auth/session';
import { LoginPage } from './auth/LoginPage';
import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-sans/500.css';
import '@fontsource/ibm-plex-sans/600.css';
import '@fontsource/ibm-plex-sans/700.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import './styles/global.css';
import './styles/auth.css';
import './styles/registry.css';
import './styles/conversation.css';
import './styles/shell.css';
import './styles/pages.css';
import './styles/autopilot.css';
import './styles/assessment.css';
import './styles/mail-center.css';
import './workbench/bench.css';

function readInvitation(): string | null {
  return new URLSearchParams(window.location.hash.slice(1)).get('invite') || null;
}

function isConsolePath(): boolean {
  // 平台运营控制台独立入口：/admin 为正典路径，/platform-admin 为旧路径兼容——
  // 同在业务登录闸之前分流，不进入工作台世界。
  const pathname = window.location.pathname;
  return (
    pathname === '/admin' || pathname.startsWith('/admin/') || pathname === '/platform-admin' || pathname.startsWith('/platform-admin/')
  );
}

function Root() {
  const [consoleMode] = useState(isConsolePath);
  const [token, setToken] = useState<string | null>(() => getToken());
  const [invitation, setInvitation] = useState(readInvitation);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      clearToken();
      clearSessionUser();
      setToken(null);
    });
    const updateInvitation = () => setInvitation(readInvitation());
    window.addEventListener('hashchange', updateInvitation);
    return () => window.removeEventListener('hashchange', updateInvitation);
  }, []);

  const logout = () => {
    clearToken();
    clearSessionUser();
    setToken(null);
  };

  const dismissInvitation = () => {
    window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
    setInvitation(null);
  };

  if (consoleMode) {
    return <AdminConsole />;
  }

  if (!token || invitation) {
    return (
      <LoginPage
        key={invitation ?? 'login'}
        invitation={invitation}
        currentSession={Boolean(token)}
        onLogout={logout}
        onDismissInvitation={dismissInvitation}
        onSuccess={setToken}
      />
    );
  }
  return <App onLogout={logout} />;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
