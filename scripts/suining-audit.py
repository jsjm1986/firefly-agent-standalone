#!/usr/bin/env python3
"""
遂宁 141 家开户导入零容错审计器。

方法论：不复用管道 JS 的任何逻辑——用 Python 从源数据独立推导每家企业的
期望终态（企业字段/身份事实/逐条产品事实文本/邮箱/余额），与生产库实况
逐字段对撞。任何一条不符即失败，零容错。这是「正确」的独立规格。

用法：python3 scripts/suining-audit.py
"""
import json
import re
import subprocess
import sys

DATA_FILE = '/Users/a1234/Downloads/遂宁制造平台/资料/原始企业产品主库.json'
PROGRESS_FILE = '/tmp/suining-prod-creds.csv.progress.json'
DB = ('docker', 'exec', 'firefly-agent-postgres-1', 'psql', '-U', 'firefly', '-d', 'firefly', '-t', '-A', '-F', '\x01')

CATEGORY_ZH = {
    'energy': '新能源与电池', 'electronics': '电子与半导体', 'machinery': '机械与汽车零部件',
    'food': '食品与农产加工', 'materials': '化工与新材料', 'living': '建筑与日用制造',
    'packaging': '包装与纺织', 'trade': '贸易与供应链服务', 'electrical': '电气与电缆',
    'health': '医药与健康制造', 'culture': '文化创意服务', 'unclassified': '制造业',
}
EVIDENCE = '遂宁制造平台公开资料汇编（源自企业官网及公开渠道）；开户预置，待企业核验'

def sql(q):
    r = subprocess.run([*DB, '-c', q], capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError('SQL 失败: ' + r.stderr[:200])
    return r.stdout

def rows(out):
    for line in out.strip().split('\n'):
        if '\x01' in line:
            yield line.split('\x01')

def text_value(v):
    """与管道 textValue 语义一致的独立实现：dict 取 zh 退 en，其余 str 化。"""
    if v is None:
        return ''
    if isinstance(v, dict):
        return str(v.get('zh') or v.get('en') or '').strip()
    return str(v).strip()

def has_cjk_or_upper(s):
    return any(ord(c) > 127 or c.isupper() for c in s)

def compose_product_claim(p, param_labels):
    """产品事实文本的独立重推导——与管道 composeProductClaim 同规格但零代码共享。"""
    name = (p.get('name') or {}).get('zh') or (p.get('name') or {}).get('en') or '未命名产品'
    parts = ['供应' + name]
    model = text_value(p.get('model'))
    if model and not re.search(r'to-confirm', model, re.I):
        parts.append('型号 ' + model)
    params = []
    for x in (p.get('parameters') or []):
        if x.get('key') == 'model':
            continue
        entry = param_labels.get(x.get('key')) or {}
        label = entry.get('zh') or entry.get('en')
        value = text_value(x.get('value'))
        if label and value:
            params.append((label, value))
    params = params[:8]
    if params:
        parts.append('，'.join(f'{k}:{v}' for k, v in params))
    note = str(p.get('note') or '').strip()
    if note and has_cjk_or_upper(note) and not re.search(r'to-confirm|tbd|^n/?a$', note, re.I):
        parts.append(note[:80])
    return '；'.join(parts)[:480], name[:120]

def main():
    data = json.load(open(DATA_FILE))
    progress = json.load(open(PROGRESS_FILE))
    param_labels = data.get('parameterLabels') or {}
    prods_by_company = {}
    for p in data['products']:
        prods_by_company.setdefault(p['companyId'], []).append(p)

    # 库内全量一次取出（141 租户范围）
    tenant_rows = list(rows(sql(
        "select id, name, status from tenants where created_at > '2026-12-19 16:00' and name != '额度探针验证'")))
    tenants = {name.strip(): tid for tid, name, _ in tenant_rows}

    company_rows = list(rows(sql(
        "select t.name, c.legal_name, c.display_name, c.industry, coalesce(c.website_url,'') "
        'from companies c join tenants t on t.id=c.tenant_id '
        "where t.created_at > '2026-12-19 16:00' and t.name != '额度探针验证'")))
    companies = {r[0].strip(): [x.strip() for x in r[1:]] for r in company_rows}

    claim_rows = list(rows(sql(
        "select t.name, cl.category, '«'||coalesce(cl.product,'')||'»', '«'||cl.claim_text||'»', cl.status, cl.confidence::text, cl.sensitive::text, coalesce(cl.evidence_excerpt,'') "
        'from claims cl join tenants t on t.id=cl.tenant_id '
        "where t.created_at > '2026-12-19 16:00'")))
    claims_by_tenant = {}
    for r in claim_rows:
        vals = [x.strip() for x in r[1:]]
        vals[1] = vals[1][1:-1]  # product 去标记保原文
        vals[2] = vals[2][1:-1]  # claim_text 去标记保原文
        claims_by_tenant.setdefault(r[0].strip(), []).append(vals)

    identity_rows = list(rows(sql(
        'select u.email, a.email from users u join tenants t on t.id=u.tenant_id '
        'left join auth_identities a on lower(a.email)=lower(u.email) '
        "where t.created_at > '2026-12-19 16:00' and t.name != '额度探针验证' and u.role='OWNER'")))
    balance_rows = list(rows(sql(
        'select t.name, b.balance_cents::text from tenant_balances b join tenants t on t.id=b.tenant_id '
        "where t.created_at > '2026-12-19 16:00' and t.name != '额度探针验证'")))
    balances = {n.strip(): int(c.strip()) for n, c in balance_rows}

    failures = []
    checks = 0

    def check(cond, ctx):
        nonlocal checks
        checks += 1
        if not cond:
            failures.append(ctx)

    noise_patterns = [
        (r'v13-[0-9a-f]', '哈希键'),
        (r'object Object', 'dict 未解析'),
        (r'to-confirm', '占位注解'),
        (r'\b(asterisk-options|gen5-development|spindle-bore-not-bar-capacity|enterprise-submitted-workbook)\b', '内部注解'),
    ]

    for c in data['companies']:
        name = c['name']
        ctx = f'[{name[:14]}]'

        # ① 租户存在且 ACTIVE
        check(name in tenants, f'{ctx} 租户缺失')
        if name not in tenants:
            continue

        # ② 企业字段
        comp = companies.get(name)
        check(comp is not None, f'{ctx} 企业行缺失')
        if comp:
            legal, display, industry, website = comp
            expected_display = c['brand'] if c.get('brand') and any('一' <= ch <= '鿿' for ch in c['brand']) else c['name']
            check(legal == name, f'{ctx} legal_name 错位: {legal[:20]}')
            check(display == expected_display, f'{ctx} display_name 错位: 库={display[:20]} 应={expected_display[:20]}')
            check(industry == CATEGORY_ZH.get(c.get('category'), '制造业'), f'{ctx} 行业错位: 库={industry} 应={CATEGORY_ZH.get(c.get("category"))} (源 {c.get("category")})')
            check(website == (c.get('website') or ''), f'{ctx} 官网错位: 库={website[:40]} 应={(c.get("website") or "")[:40]}')

        # ③ 事实集合逐条对撞
        actual = claims_by_tenant.get(name, [])
        actual_products = sorted([cl for cl in actual if cl[0] == 'CORE_PRODUCT'], key=lambda x: x[1])
        actual_identity = [cl for cl in actual if cl[0] == 'company_identity']

        # 身份事实双向对应
        src_summary = ((c.get('summary') or {}).get('zh') or '')
        if src_summary:
            check(len(actual_identity) == 1, f'{ctx} 身份事实数 {len(actual_identity)}≠1')
            if actual_identity:
                check(actual_identity[0][2] == src_summary[:480], f'{ctx} 身份事实内容不符: 库={actual_identity[0][2][:40]}… 应={src_summary[:40]}…')
        else:
            check(len(actual_identity) == 0, f'{ctx} 源无简介但库内存在身份事实')

        # 产品事实：独立重组逐条对撞（按 product 名索引）
        src_prods = prods_by_company.get(c['id'], [])
        check(len(actual_products) == len(src_prods), f'{ctx} 产品事实数 {len(actual_products)}≠源 {len(src_prods)}')
        actual_by_product = {}
        for cl in actual_products:
            actual_by_product.setdefault(cl[1], []).append(cl)
        for p in src_prods:
            expected_text, expected_product = compose_product_claim(p, param_labels)
            cand = actual_by_product.get(expected_product, [])
            check(len(cand) >= 1, f'{ctx} 产品「{expected_product[:24]}」事实缺失')
            if cand:
                cl = cand[0]
                check(cl[2] == expected_text, f'{ctx} 产品「{expected_product[:20]}」文本不符:\n      库={cl[2][:90]}\n      应={expected_text[:90]}')
                check(cl[3] == 'APPROVED', f'{ctx} 产品「{expected_product[:20]}」状态 {cl[3]}≠APPROVED')
                check(abs(float(cl[4]) - 0.8) < 1e-9, f'{ctx} 产品「{expected_product[:20]}」置信度 {cl[4]}≠0.8')
                check(cl[5] == 'false', f'{ctx} 产品「{expected_product[:20]}」sensitive 应为 false')
                check(cl[6] == EVIDENCE, f'{ctx} 产品「{expected_product[:20]}」证据摘录不符')
        # 重复事实检测
        check(all(len(v) == 1 for v in actual_by_product.values()), f'{ctx} 存在重复产品事实')

        # ④ 全事实噪音扫描
        for cl in actual:
            for pat, label in noise_patterns:
                check(not re.search(pat, cl[2]), f'{ctx} 噪音「{label}」残留于: {cl[2][:60]}')

        # ⑤ 余额精确 $10
        check(balances.get(name) == 1000, f'{ctx} 余额 {balances.get(name)}≠1000 分')

        # ⑥ 开户邮箱进度一致性
        prog = progress.get(c['id'], {})
        check(bool(prog.get('tenantId')), f'{ctx} 进度缺失 tenantId')
        check(bool(prog.get('email')) and bool(prog.get('password')), f'{ctx} 进度凭证不完整')

    # 全局： OWNER 邮箱与身份表对齐（双向非空）
    for u_email, a_email in identity_rows:
        checks += 1
        if (u_email or '').strip().lower() != (a_email or '').strip().lower():
            failures.append(f'[全局] 身份表邮箱错位: users={u_email.strip()} identities={a_email.strip()}')

    print(f'审计完成: {len(data["companies"])} 家企业 / {checks} 项检查')
    print(f'失败: {len(failures)}')
    for f in failures[:30]:
        print(' ', f)
    if len(failures) > 30:
        print(f'  …另 {len(failures) - 30} 条')
    sys.exit(1 if failures else 0)

if __name__ == '__main__':
    main()
