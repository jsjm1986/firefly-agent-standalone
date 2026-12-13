/**
 * 新租户第一步：创建企业档案。
 *
 * 服务端契约（POST /api/v1/companies）：
 * legalName 2-200、displayName 2-100、countryCode 可选两位代码、industry 可选、websiteUrl 可选 URL。
 * 表单在 ContextPanel 空态与欢迎引导区复用；创建成功后派发全局事件让两处快照同步刷新。
 */
import { useCallback, useEffect, useState } from 'react';
import { apiRequest } from '../api/client';
import { asArray, asString, isRecord, pick } from '../utils/parse';

export const COMPANY_CREATED_EVENT = 'firefly:company-created';

type CreatedCompany = {
  id?: string;
  legalName?: string;
  displayName?: string;
};

type FormState = {
  legalName: string;
  displayName: string;
  countryCode: string;
  industry: string;
  websiteUrl: string;
};

const INITIAL_FORM: FormState = {
  legalName: '',
  displayName: '',
  countryCode: 'CN',
  industry: '',
  websiteUrl: '',
};

function emitCompanyCreated(company: unknown): void {
  window.dispatchEvent(new CustomEvent(COMPANY_CREATED_EVENT, { detail: { company } }));
}

function validate(input: FormState): string {
  if (input.legalName.trim().length < 2) return '请填写企业法定名称（至少两个字）';
  if (input.displayName.trim().length < 2) return '请填写企业展示名称（至少两个字）';
  if (input.countryCode.trim() && !/^[A-Za-z]{2}$/.test(input.countryCode.trim())) return '国家/地区代码请填写两位字母，如 CN';
  if (input.industry.trim().length > 100) return '行业描述不能超过 100 字';
  const website = input.websiteUrl.trim();
  if (website) {
    try {
      const url = new URL(website);
      if (!['http:', 'https:'].includes(url.protocol)) return '官网地址请以 http 或 https 开头';
    } catch {
      return '请填写有效的官网地址，或留空';
    }
  }
  return '';
}

export function CompanyCreateForm({
  variant = 'panel',
  onCreated,
}: {
  variant?: 'panel' | 'welcome';
  onCreated?: (company: CreatedCompany | undefined) => void;
}) {
  const [form, setForm] = useState<FormState>(INITIAL_FORM);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);

  const setField = (key: keyof FormState, value: string) => {
    setForm((previous) => ({ ...previous, [key]: value }));
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    const issue = validate(form);
    if (issue) {
      setError(issue);
      return;
    }
    setPending(true);
    setError('');
    try {
      const body: Record<string, string> = {
        legalName: form.legalName.trim(),
        displayName: form.displayName.trim(),
      };
      if (form.countryCode.trim()) body['countryCode'] = form.countryCode.trim().toUpperCase();
      if (form.industry.trim()) body['industry'] = form.industry.trim();
      if (form.websiteUrl.trim()) body['websiteUrl'] = form.websiteUrl.trim();
      const payload = await apiRequest<{ company?: CreatedCompany }>('/companies', { method: 'POST', body });
      setForm(INITIAL_FORM);
      emitCompanyCreated(payload?.company);
      onCreated?.(payload?.company);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '创建企业失败，请稍后重试');
    } finally {
      setPending(false);
    }
  };

  return (
    <section className={`company-create company-create-${variant}`} aria-label="创建企业档案">
      <span className="company-create-kicker">第一步</span>
      <h3>先创建企业档案</h3>
      <p>企业画像、市场研究、获客与报价都挂在企业档案下。只需一分钟，之后萤火助手就能开始推进。</p>
      <form className="company-create-form" onSubmit={(event) => void submit(event)} noValidate>
        <label>
          <span>
            法定名称 <em>*</em>
          </span>
          <input
            value={form.legalName}
            onChange={(event) => setField('legalName', event.target.value)}
            placeholder="如：杭州安玻玻璃制品有限公司"
            autoComplete="organization"
            disabled={pending}
          />
        </label>
        <label>
          <span>
            展示名称 <em>*</em>
          </span>
          <input
            value={form.displayName}
            onChange={(event) => setField('displayName', event.target.value)}
            placeholder="如：安玻 ANBO"
            disabled={pending}
          />
        </label>
        <label>
          <span>国家/地区代码</span>
          <input
            value={form.countryCode}
            onChange={(event) => setField('countryCode', event.target.value.toUpperCase())}
            placeholder="CN"
            maxLength={2}
            disabled={pending}
          />
        </label>
        <label>
          <span>行业</span>
          <input
            value={form.industry}
            onChange={(event) => setField('industry', event.target.value)}
            placeholder="如：玻璃绝缘子制造"
            disabled={pending}
          />
        </label>
        <label className="company-create-wide">
          <span>官网地址</span>
          <input
            value={form.websiteUrl}
            onChange={(event) => setField('websiteUrl', event.target.value)}
            placeholder="https://example.com（可留空）"
            inputMode="url"
            disabled={pending}
          />
        </label>
        {error ? (
          <p className="company-create-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="company-create-actions">
          <button type="submit" className="rg-btn rg-btn-primary" disabled={pending}>
            {pending ? '正在创建…' : '创建企业并继续'}
          </button>
        </div>
      </form>
    </section>
  );
}

/** 欢迎引导区用：自行读取 workspace/open，只有空企业租户才渲染创建表单。 */
export function CompanyOnboardingCard() {
  const [state, setState] = useState<'loading' | 'empty' | 'ready' | 'error'>('loading');
  const [errorText, setErrorText] = useState('');

  const load = useCallback(async () => {
    try {
      const payload = await apiRequest('/workspace/open', { method: 'POST', body: {} });
      const company = pick(payload, 'company');
      const companies = asArray(pick(payload, 'companies'));
      const hasCompany = (isRecord(company) && Object.keys(company).length > 0) || companies.length > 0;
      setState(hasCompany ? 'ready' : 'empty');
    } catch (cause) {
      setErrorText(cause instanceof Error ? cause.message : '企业状态读取失败');
      setState('error');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const refresh = () => void load();
    window.addEventListener(COMPANY_CREATED_EVENT, refresh);
    return () => window.removeEventListener(COMPANY_CREATED_EVENT, refresh);
  }, [load]);

  if (state === 'ready' || state === 'loading') return null;
  if (state === 'error') {
    return (
      <div className="company-onboarding-error">
        <span>{asString(errorText, '企业状态读取失败')}</span>
        <button type="button" className="rg-btn rg-btn-sm" onClick={() => void load()}>
          重试
        </button>
      </div>
    );
  }
  return <CompanyCreateForm variant="welcome" />;
}
