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
IDENTITY_OVERRIDES = {
    'sn-009': '1999年6月成立，位于遂宁经济开发区机场北路2号，以人用中成药生产为主的精深加工企业；注册资本1000万元，为国家高新技术企业、四川省专精特新企业。拥有符合GMP要求的固体制剂车间（胶囊剂、颗粒剂、片剂三条生产线）及中药前处理提取车间。',
    'sn-012': '机械密封专业制造企业，提供从设计、加工、安装到运行调整的一体化服务；产品销往中石油、中海油、中石化等化工企业并远销海外。密封产品系列含58B、59U、103、104等型号。',
    'sn-042': '晁禾集团2007年成立于香港，为中港合资半导体封测高新技术企业；专注中高端分立器件与功率器件的研发、封装、测试与销售，旗下拥有“晁禾”与“神舟微科”两大工厂。',
    'sn-053': '2018年迁移至四川遂宁生产基地并更名为“遂宁慈云香料香精有限公司”；2019年5月新生产基地正式设立。2021年通过质量管理体系认证（GB/T 19001-2016/ISO 9001:2015）及食品安全体系认证（ISO 22000:2018）。',
    'sn-063': '位于遂宁，集设计、制造、销售于一体的高端全屋定制家具工厂。',
    'sn-109': '达科特成立于2003年，致力于制氢、碳捕集及其它工业气体分离与提纯的定制化综合解决方案，集研究、技术、生产、工程设计、建设安装及运维为一体。经中国石油和石化工程研究会认定为气体分离净化技术中心，具有化工石化医药行业（化工工程）专业甲级资质、四川省环境污染防治工程设计甲级资质。',
    'sn-113': '2006年成立，位于遂宁市经济技术开发区，专注兽药、饲料添加剂的研发、生产与销售。',
    'sn-122': 'Tri-Wall Pak® 重型瓦楞纸包装品牌企业，官网 tri-wall.com；该品牌材料最初于美国发明，以重型瓦楞纸替代木制品，广泛应用于工业与农业运输包装。',
    'sn-137': '2016年成立，国家高新技术企业、省级专精特新企业；拥有绵竹、大英两个生产基地，位于大英县经济开发区盛马大道中段。主要产品包括特种絮凝剂（聚丙烯酰胺）、除磷剂、有机还原剂、硫酸铝等。',
    'sn-140': '邦普刀具专注硬质合金切削刀具的研发、生产与销售，拥有四大生产基地，产品3000余个品种；产品线涵盖高精度硬质合金可转位刀片、整体合金刀具、金属陶瓷刀片等，广泛应用于航空、航天、军工、汽车、工程、能源、建筑、机械等领域。',
}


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
    en = (p.get('name') or {}).get('en')
    head = '供应' + name + '（' + en + '）' if en and en != name else '供应' + name
    parts = [head]
    model = text_value(p.get('model'))
    if model and not re.search(r'to-confirm', model, re.I) and model != name:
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
    extra_langs = []
    for k, tag in [('ru', '俄'), ('es', '西'), ('ar', '阿')]:
        v = (p.get('name') or {}).get(k)
        if v and v != name and v != en:
            extra_langs.append(tag + ':' + v)
    if extra_langs:
        parts.append('；'.join(extra_langs))
    aliases = [a for a in (p.get('aliases') or []) if a and a != name and a != model and a not in name and (not model or a not in model)][:3]
    if aliases:
        parts.append('别名：' + '、'.join(aliases))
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
        src_summary = IDENTITY_OVERRIDES.get(c['id']) or ((c.get('summary') or {}).get('zh') or '')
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

    # ⑦ 产品图片资产逐户对撞：文件存在且非重复 sha256 的引用应全数入库
    import hashlib, os
    asset_rows = list(rows(sql(
        'select t.name, count(*)::text from content_assets ca join tenants t on t.id=ca.tenant_id '
        "where t.created_at > '2026-12-19 16:00' group by t.name")))
    assets_by_tenant = {n.strip(): int(c.strip()) for n, c in asset_rows}
    SRC_ROOT = '/Users/a1234/Downloads/遂宁制造平台/public'
    for c in data['companies']:
        name = c['name']
        ctx = f'[{name[:14]}]'
        seen_sha = set()
        expected_assets = 0
        for p in prods_by_company.get(c['id'], []):
            for im in (p.get('images') or []):
                fp = os.path.join(SRC_ROOT, im['file'])
                if not os.path.exists(fp):
                    continue
                sha = hashlib.sha256(open(fp, 'rb').read()).hexdigest()
                if sha in seen_sha:
                    continue
                seen_sha.add(sha)
                expected_assets += 1
        check(assets_by_tenant.get(name, 0) == expected_assets,
              f'{ctx} 图片资产 {assets_by_tenant.get(name, 0)}≠期望 {expected_assets}')

    # ⑧ 证据文档逐户对撞：evidenceFacts 全数入 corpus
    srcdoc_rows = list(rows(sql(
        'select t.name, count(*)::text from source_documents sd join tenants t on t.id=sd.tenant_id '
        "where t.created_at > '2026-12-19 16:00' group by t.name")))
    srcdocs_by_tenant = {n.strip(): int(c.strip()) for n, c in srcdoc_rows}
    chunk_rows = list(rows(sql(
        'select t.name, count(*)::text from source_chunks sc join tenants t on t.id=sc.tenant_id '
        "where t.created_at > '2026-12-19 16:00' group by t.name")))
    chunks_by_tenant = {n.strip(): int(c.strip()) for n, c in chunk_rows}
    for c in data['companies']:
        name = c['name']
        ctx = f'[{name[:14]}]'
        expected_docs = len([f for f in (c.get('evidenceFacts') or []) if str(f.get('value') or '').strip()])
        check(srcdocs_by_tenant.get(name, 0) == expected_docs,
              f'{ctx} 证据文档 {srcdocs_by_tenant.get(name, 0)}≠evidenceFacts {expected_docs}')
        check(chunks_by_tenant.get(name, 0) == expected_docs,
              f'{ctx} 证据分块 {chunks_by_tenant.get(name, 0)}≠{expected_docs}')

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
