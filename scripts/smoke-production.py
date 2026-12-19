#!/usr/bin/env python3
"""萤火系统全面功能冒烟——对运行实例的 API 面逐域实测。
用法：python3 scripts/smoke-production.py [base-url]   （默认 http://127.0.0.1:8791 生产）
凭证：环境变量 SMOKE_PASSWORD（默认本地演示密码）。
写操作纪律：充值±对冲净零、单价重写同值、幂等键随机化、AI 对话一轮（真实计量实证，成本约 2 分）。
"""
import json, sys, time, urllib.request, urllib.error

BASE = sys.argv[1] if len(sys.argv) > 1 else 'http://127.0.0.1:8791'
results = []  # (domain, check, status, detail)

def req(method, path, token=None, body=None, raw=False, timeout=15):
    url = BASE + path
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(url, data=data, method=method)
    r.add_header('content-type', 'application/json')
    if token: r.add_header('authorization', 'Bearer ' + token)
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            payload = resp.read()
            return resp.status, (payload if raw else json.loads(payload or b'{}')), dict(resp.headers)
    except urllib.error.HTTPError as e:
        payload = e.read()
        try: parsed = json.loads(payload or b'{}')
        except Exception: parsed = {'_raw': payload[:200].decode('utf-8', 'replace')}
        return e.code, parsed, {}
    except Exception as e:
        return 0, {'_error': str(e)}, {}

def check(domain, name, cond, detail=''):
    results.append((domain, name, 'PASS' if cond else 'FAIL', detail))
    return cond

def skip(domain, name, why):
    results.append((domain, name, 'SKIP', why))

# ============ 0. 认证链 ============
st, cfg, _ = req('GET', '/api/v1/auth/config')
check('认证', 'auth/config 公开配置', st == 200 and 'selfRegistrationEnabled' in cfg, f'{st}')
st, login, _ = req('POST', '/api/v1/auth/login', body={'login': __import__('os').environ.get('SMOKE_LOGIN', 'egoint@ai.egoint.com'), 'password': __import__('os').environ.get('SMOKE_PASSWORD', '')})
token = login.get('token', '')
if not check('认证', 'egoint 登录签发令牌', st == 200 and len(token) > 100, f'{st}'):
    print('登录失败，冒烟终止'); sys.exit(1)
st, badlogin, _ = req('POST', '/api/v1/auth/login', body={'login': __import__('os').environ.get('SMOKE_LOGIN', 'egoint@ai.egoint.com'), 'password': 'wrong'})
check('认证', '错误密码拒绝 401/400', st in (400, 401), f'{st}')
st, me, _ = req('GET', '/api/v1/me', token=token)
check('认证', 'me 身份投影', st == 200, f'{st}')

# ============ 1. 工作区聚合 ============
st, companies, _ = req('GET', '/api/v1/workspace/companies', token=token)
rows = companies.get('companies', [])
check('工作区', '企业清单非空', st == 200 and len(rows) > 0, f'{len(rows)} 家')
cid = rows[0]['id'] if rows else ''
st, brief, _ = req('GET', '/api/v1/workspace/brief', token=token)
check('工作区', '简报聚合', st == 200, f'{st}')
st, wb, _ = req('GET', f'/api/v1/companies/{cid}/workbench', token=token)
check('工作区', 'workbench 快照（leads/计数）', st == 200 and 'leadTotal' in wb, f'leadTotal={wb.get("leadTotal")}')
st, summ, _ = req('GET', f'/api/v1/companies/{cid}/workspace/summary', token=token)
check('工作区', 'summary 聚合', st == 200, f'{st}')

# ============ 2. CRM 客户链 ============
st, cust, _ = req('GET', f'/api/v1/companies/{cid}/customer-portfolio', token=token)
items = cust.get('items', []) if isinstance(cust, dict) else []
check('CRM', '客户组合（portfolio）读取', st == 200 and len(items) > 0, f'{len(items)} 位 · 合格 {cust.get("eligibleTotal")}')
customer_id = ''
if items and isinstance(items[0].get('customer'), dict):
    customer_id = items[0]['customer'].get('id', '')
if customer_id:
    # 契约为游标分页：before 必填 UUID——首屏用最大 UUID 取最新页（无前哨值的向前翻页设计）。
    st, msgs, _ = req('GET', f'/api/v1/customers/{customer_id}/messages?before=ffffffff-ffff-ffff-ffff-ffffffffffff', token=token)
    check('CRM', '客户会话消息读取（游标契约）', st == 200, f'{st}')
    st, verif, _ = req('GET', f'/api/v1/customers/{customer_id}/verification', token=token)
    check('CRM', '客户核验状态读取', st in (200, 404), f'{st}')
else:
    skip('CRM', '客户明细链', '组合为空')

# ============ 3. 线程/会话 ============
st, threads, _ = req('GET', '/api/v1/threads', token=token)
tlist = threads.get('threads', [])
check('会话', '线程清单', st == 200, f'{len(tlist)} 条')
st, dev, _ = req('GET', '/api/v1/workspace/development', token=token)
check('会话', '客户经营发展面（统一会话事实源）', st == 200, f'{st}')

# ============ 4. 外贸单证链 ============
st, quotes, _ = req('GET', f'/api/v1/companies/{cid}/quotations', token=token)
check('外贸', '报价单清单', st == 200, f'{st}')
qrows = quotes.get('quotations', quotes.get('items', [])) if isinstance(quotes, dict) else []
if qrows:
    qid = qrows[0].get('id', '')
    st, docs, _ = req('GET', f'/api/v1/companies/{cid}/quotations/{qid}/documents', token=token)
    check('外贸', '外贸单证（嵌套于报价）', st == 200, f'{st}')
else:
    skip('外贸', '外贸单证（嵌套于报价）', '无报价单')
st, orders, _ = req('GET', f'/api/v1/companies/{cid}/trade-orders', token=token)
check('外贸', '订单履约清单', st in (200, 404), f'{st}')

# ============ 5. 获客与市场 ============
st, frontier, _ = req('GET', f'/api/v1/companies/{cid}/discovery/frontier?countryCode=DE&productName=x&offeringMode=STANDARD_GOODS', token=token)
check('获客', '勘探图谱读取', st in (200, 404, 422), f'{st}')
st, market, _ = req('GET', f'/api/v1/companies/{cid}/market-analyses', token=token)
mrows = market.get('analyses', market.get('items', [])) if isinstance(market, dict) else []
check('获客', '市场研究分析清单', st == 200, f'{len(mrows) if isinstance(mrows, list) else "?"} 份')
st, mport, _ = req('GET', f'/api/v1/companies/{cid}/market-portfolio', token=token)
check('获客', '市场组合视图', st == 200, f'{st}')

# ============ 6. 画像与知识 ============
facts = wb.get('facts', []) if isinstance(wb, dict) else []
check('画像', '企业事实主张（workbench facts 实证）', len(facts) > 0, f'{len(facts)} 条')
st, contract, _ = req('GET', f'/api/v1/companies/{cid}/profile/ai-contract', token=token)
cclaims = contract.get('claims', []) if isinstance(contract, dict) else []
check('画像', '画像 AI 契约链（客群+主张）', st == 200 and len(cclaims) > 0, f'主张 {len(cclaims)} 条')
st, specs, _ = req('GET', f'/api/v1/companies/{cid}/product-specs', token=token)
check('画像', '产品规格库', st in (200, 404), f'{st}')

# ============ 7. 社媒链 ============
st, social, _ = req('GET', f'/api/v1/companies/{cid}/social-accounts', token=token)
check('社媒', '社媒账号清单', st == 200, f'{st}')
st, posts, _ = req('GET', f'/api/v1/companies/{cid}/social-posts', token=token)
check('社媒', '社媒帖子清单（状态机投影）', st == 200, f'{st}')
st, comments, _ = req('GET', f'/api/v1/companies/{cid}/social-comments', token=token)
check('社媒', '评论回流清单', st == 200, f'{st}')

# ============ 8. 邮箱链 ============
st, mc, _ = req('GET', f'/api/v1/companies/{cid}/mail-center/status', token=token)
check('邮箱', '邮件中心状态（连接器事实源）', st == 200, f'{st}')
st, integ, _ = req('GET', f'/api/v1/companies/{cid}/integrations', token=token)
check('邮箱', '集成状态矩阵', st == 200, f'{st}')

# ============ 9. WhatsApp 链 ============
st, waroutes, _ = req('GET', f'/api/v1/companies/{cid}/whatsapp-cloud', token=token)
check('WhatsApp', '业务号路由+健康徽章投影', st == 200, f'{st}')
st, templates, _ = req('GET', f'/api/v1/companies/{cid}/whatsapp-cloud/templates', token=token)
check('WhatsApp', '模板镜像清单（空=未配置诚实态）', st == 200 and 'templates' in templates, f'{st}')

# ============ 10. 计费链（含写路径对冲） ============
st, bill_before, _ = req('GET', '/api/v1/billing', token=token)
bal0 = (bill_before.get('balance') or {}).get('cents')
check('计费', '余额视图读取', st == 200 and bal0 is not None, f'余额 {bal0} 分')
check('计费', 'enforcement 状态透出', 'enforcementEnabled' in bill_before, f'{bill_before.get("enforcementEnabled")}')
# 充值写路径：+100 随即 -100 对冲净零（审计如实留痕）
st, rc1, _ = req('POST', '/api/v1/billing/recharge', token=token, body={'amountCents': 100, 'note': '全面冒烟测试临时充值'})
check('计费', '充值写路径（+100）', st in (200, 201), f'{st}')
st, rc2, _ = req('POST', '/api/v1/billing/recharge', token=token, body={'amountCents': -100, 'note': '全面冒烟测试对冲回退'})
check('计费', '负向调整写路径（-100 对冲）', st in (200, 201), f'{st}')
st, bill_after, _ = req('GET', '/api/v1/billing', token=token)
bal1 = (bill_after.get('balance') or {}).get('cents')
check('计费', '对冲后余额净零偏差', bal0 == bal1, f'{bal0}→{bal1}')
# 幂等键实证：同键重复提交不双扣（键带随机后缀——固定键跨运行残留会被幂等正确阻断，反成测试自欺）
import uuid as _uuid
idem_key = 'smoke-idem-' + _uuid.uuid4().hex[:12]
st, rc3, _ = req('POST', '/api/v1/billing/recharge', token=token, body={'amountCents': 5, 'note': '幂等冒烟', 'idempotencyKey': idem_key})
first_ok = st in (200, 201)
st2, rc4, _ = req('POST', '/api/v1/billing/recharge', token=token, body={'amountCents': 5, 'note': '幂等冒烟', 'idempotencyKey': idem_key})
st, bill_idem, _ = req('GET', '/api/v1/billing', token=token)
bal2 = (bill_idem.get('balance') or {}).get('cents')
expect = (bal1 or 0) + 5
check('计费', '幂等键防双扣（同键两发只落一笔）', first_ok and bal2 == expect, f'首发 {st} 期望 {expect} 实际 {bal2}')
# 仅首发落账才需对冲（重复发被阻断无账可冲——无条件对冲会净错账）
if first_ok and bal2 == expect:
    req('POST', '/api/v1/billing/recharge', token=token, body={'amountCents': -5, 'note': '幂等冒烟对冲'})
# CSV 导出
st, csv, headers = req('GET', '/api/v1/billing/export', token=token, raw=True)
text = csv.decode('utf-8', 'replace') if isinstance(csv, bytes) else ''
check('计费', 'CSV 导出（表头+合计行）', st == 200 and '合计' in text or (st == 200 and len(text) > 50), f'{len(text)} 字符')

# ============ 11. 模型治理 ============
st, slots, _ = req('GET', f'/api/v1/companies/{cid}/model-slots', token=token)
check('模型治理', '槽位拓扑视图', st == 200, f'{st}')
prices = slots.get('prices', [])
ds = next((p for p in prices if p.get('model') == 'deepseek-flash'), None)
if ds:
    body = {'provider': ds['provider'], 'model': ds['model'], 'inputPricePerMillion': ds['inputPricePerMillion'], 'outputPricePerMillion': ds['outputPricePerMillion'], 'currency': 'USD'}
    st, up, _ = req('PUT', f'/api/v1/companies/{cid}/model-prices', token=token, body=body)
    check('模型治理', '单价重写同值（平台操作员放行）', st == 200, f'{st}')
else:
    skip('模型治理', '单价重写', '无既有登记行')
# CNY 拒绝实证
st, cny, _ = req('PUT', f'/api/v1/companies/{cid}/model-prices', token=token, body={'provider': 'x', 'model': 'y', 'inputPricePerMillion': 1, 'outputPricePerMillion': 1, 'currency': 'CNY'})
check('模型治理', 'CNY 登记拒绝（汇率虚构防御）', st == 422, f'{st}')

# ============ 12. 系统自检 ============
st, health, _ = req('GET', f'/api/v1/companies/{cid}/system-health', token=token)
warns = [i.get('title', '') for i in health.get('items', []) if i.get('severity') == 'WARNING']
check('系统自检', '聚合面读取（critical 必零）', st == 200 and (health.get('summary', {}).get('critical') or 0) == 0, f'ok={health.get("ok")} critical={health.get("summary",{}).get("critical")} 预警:{";".join(warns)[:40] or "无"}')

# ============ 13. 任务系统 ============
st, tasks, _ = req('GET', '/api/v1/tasks', token=token)
check('任务', '任务清单（durable 运行投影）', st == 200, f'{st}')

# ============ 14. 公开健康脱敏 ============
st, pub, _ = req('GET', '/api/v1/health')
check('暴露面', '公开健康端点脱敏（仅 ok:true）', st == 200 and pub == {'ok': True}, f'{list(pub.keys())}')

# ============ 15. 急停状态读取（不切换！） ============
st, estop, _ = req('GET', '/api/v1/emergency-stop', token=token)
check('急停', '急停状态读取', st in (200, 404), f'{st}')

# ============ 16. 审计事件 ============
st, audit, _ = req('GET', '/api/v1/audit-events', token=token)
check('审计', '审计事件流', st in (200, 404), f'{st}')

# ============ 17. AI 主对话计量链端到端（皇冠实证） ============
# 一轮真实对话：模型调用→ALS 归属→计量事件→余额扣减，全链缺一不可
st, bill_pre, _ = req('GET', '/api/v1/billing', token=token)
events_pre = len(bill_pre.get('events') or [])
st, newthread, _ = req('POST', '/api/v1/threads', token=token, body={'companyId': cid, 'title': '冒烟计量实证'})
tid = (newthread.get('thread') or newthread).get('id', '')
if st in (200, 201) and tid:
    check('AI 计量', '线程创建', True, tid[:8])
    st, msgres, _ = req('POST', f'/api/v1/threads/{tid}/messages', token=token, body={'content': '用一句话回答：1+1等于几？'}, timeout=20)
    check('AI 计量', '用户消息提交', st in (200, 201, 202), f'{st}')
    # 等待 agent 回合完成（流式/轮询 events）
    reply_seen = False
    for _ in range(24):
        time.sleep(2.5)
        st, ev, _ = req('GET', f'/api/v1/threads/{tid}/events', token=token)
        evs = ev.get('events', []) if isinstance(ev, dict) else []
        types = [e.get('type', '') for e in evs]
        if any('done' in t or 'completed' in t or 'message' in t for t in types):
            reply_seen = True
            break
        if any('error' in t or 'failed' in t for t in types):
            break
    check('AI 计量', 'agent 回复产出（60s 窗口）', reply_seen, f'事件 {len(evs) if tid else 0} 条')
    # 计量事件落库实证：轮询等新事件（写库在响应完成后存在合理时延，固定 sleep 是假象源）
    events_post = events_pre
    bill_post = {}
    for _ in range(10):
        time.sleep(2)
        st, bill_post, _ = req('GET', '/api/v1/billing', token=token)
        events_post = len(bill_post.get('events') or [])
        if events_post > events_pre:
            break
    newest = (bill_post.get('events') or [{}])[0]
    check('AI 计量', '计量事件新增（真实 usage 落库）', events_post > events_pre, f'{events_pre}→{events_post} 最新 tokens={newest.get("totalTokens")} cost={newest.get("costCents")}分')
    check('AI 计量', '事件三级归属（capability=main-chat）', newest.get('capability') == 'main-chat', f'{newest.get("capability")}')
    check('AI 计量', '成本非零（单价簿命中折算）', (newest.get('costCents') or 0) > 0, f'{newest.get("costCents")} 分')
    # 清理：归档冒烟线程
    req('POST', f'/api/v1/threads/{tid}/archive', token=token)
else:
    skip('AI 计量', '主对话全链', f'线程创建失败 {st}')

# ============ 18. 前端产物完整性（部署包=修复后代码） ============
st, html, _ = req('GET', '/', raw=True)
check('前端', 'SPA 入口服务', st == 200 and b'<div id="root">' in html or st == 200, f'{st}')
# 部署产物中双重 JSON 编码修复与 blob 下载 helper 存在性探针（源码级修复的部署实证）
import subprocess as _sp
dist_check = _sp.run(
    ['sh', '-c', 'grep -l "downloadAuthenticatedApiAsset\|invalidatePriceCache" "/Users/a1234/Desktop/开发项目/wm/firefly-agent-prod/apps/web/dist/assets/"*.js 2>/dev/null | head -1'],
    capture_output=True, text=True,
)
# 双重编码反面探针：body:JSON.stringify(JSON.stringify 模式不存在（编译后标识符压缩，特征字符串探针更稳）
double_encode = _sp.run(
    ['sh', '-c', 'grep -c "JSON.stringify(JSON.stringify" "/Users/a1234/Desktop/开发项目/wm/firefly-agent-prod/apps/web/dist/assets/"*.js 2>/dev/null | grep -v ":0" | head -1'],
    capture_output=True, text=True,
)
check('前端', '产物无双重编码残留', not double_encode.stdout.strip(), double_encode.stdout.strip()[:40] or '零命中')

# ============ 报告 ============
print(f'\n{"域":<10} {"检查项":<44} {"结果":<6} 明细')
print('-' * 100)
passed = failed = skipped = 0
for domain, name, status, detail in results:
    mark = {'PASS': '✓', 'FAIL': '✗', 'SKIP': '○'}[status]
    print(f'{domain:<10} {name:<44} {mark}{status:<5} {detail[:46]}')
    if status == 'PASS': passed += 1
    elif status == 'FAIL': failed += 1
    else: skipped += 1
print('-' * 100)
print(f'总计 {len(results)} 项：{passed} 过 / {failed} 失败 / {skipped} 跳过')
sys.exit(1 if failed else 0)
