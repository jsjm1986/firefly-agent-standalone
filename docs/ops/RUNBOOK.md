# 萤火生产运维手册（runbook）

> 适用环境：Mac mini 单机生产（firefly-agent-prod，launchd `com.maycran.firefly-server`），
> 公网经 cloudflared 隧道暴露 `https://firefly.maycran.com`。每次运维结构变化后更新本册。

## 一、断电/重启后的自动恢复链

```
电源恢复 → macOS 启动 → 【断点1: FileVault 解锁】→ 自动登录 →
Docker Desktop 自启 → PG 容器自启（unless-stopped）→
launchd 拉起萤火服务（runatload）→ cloudflared 隧道 → 公网恢复
```

| 环节 | 现状 | 断电后是否自动 |
|---|---|---|
| FileVault 磁盘加密 | 若开启，开机必须人工输密码才能进系统 | **❌ 断点——整机停摆** |
| 自动登录 | 系统设置 → 用户与群组 | 需确认已开启 |
| Docker Desktop | 登录项自启 | ✅（需登录会话） |
| PG 容器 | `unless-stopped` | ✅ 随 Docker 恢复 |
| 萤火服务 | launchd `runatload` | ✅ 随登录恢复 |
| cloudflared | 隧道服务 | ✅ 随登录恢复 |

**断电恢复 SOP**：
1. 机器重新上电后若 10 分钟公网未恢复，远程或现场检查是否卡在 FileVault 解锁界面
2. 登录后确认 Docker Desktop 已启动（菜单栏图标）
3. 验证链：`curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:8791/api/v1/health` 应为 200；
   公网 `curl -s -o /dev/null -w "%{http_code}" https://firefly.maycran.com/api/v1/health` 应为 200
4. 仍异常看日志：`tail -50 /Users/a1234/Desktop/开发项目/wm/firefly-agent-prod/logs/server.err`

**建议（未实施，需机主决策）**：关闭 FileVault 或配置自动登录——否则每次断电都是人工到场事件。

## 二、生产重启标准工序（精密版——教训沉淀）

**严禁** `pkill -f main.ts` 类宽泛模式——dev/prod 同机三层进程同名，会团灭双环境。

```sh
# 1. 精确锁定生产进程（8791 端口树）
ps -eo pid,command | grep "firefly-agent-prod" | grep -v grep

# 2. 杀生产树（用查到的真实 PID）
kill -9 <PID>

# 3. launchd 重新拉起
launchctl kickstart -k gui/$(id -u)/com.maycran.firefly-server

# 4. 验证（6 秒内双 200）
sleep 6
curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:8791/api/v1/health
curl -s -o /dev/null -w "%{http_code}" https://firefly.maycran.com/api/v1/health
```

## 三、部署工序（从 dev 同步）

1. **备份先行**：`pg_dump -Fc` 到 `~/backups/firefly/`（每日 04:10 自动备份已由 launchd 作业执行）
2. 精确复制变更文件（不用 git pull——生产仓是文件镜像）
3. **迁移必须先于重启**：以高权限身份 `DATABASE_URL=postgres://firefly:firefly@127.0.0.1:5433/firefly npx tsx apps/server/src/db/migrate-cli.ts`（生产 `RUN_MIGRATIONS_ON_BOOT=false`，服务启动不跑迁移）
4. 若 `npm install` 后必须复查 `npx tsx --version` 与 `@fastify/rate-limit` 存在（曾发生依赖被误删事故）
5. 前端改动：dev 先 build 再同步 `apps/web/src`+`apps/web/dist` 双份——只同步 dist 会埋「重新 build 即回退」的雷
6. 重启验证链：本地健康 → 公网健康 → `smoke-production.py` 52 项 → 错误日志零新增

## 四、备份与恢复

- **每日自动**：launchd `com.maycran.firefly-backup` 04:10——pg_dump（pg_restore 校验）+ uploads + env 副本，滚动 10 天，`~/backups/firefly/`
- **致命缺口**：备份同机同盘——SSD 死亡=数据+备份同灭。异地备份介质挂载后第一时间接入
- **恢复演练**（每季度应做一次）：`pg_restore -l <dump>` 验完整性；恢复至临时库比对行数

## 四之半、模型供应商额度事故（2026-12-19 实证入库）

**体征**：市场研究/画像/获客类步骤 `call-model` 连续失败，错误含「账户余额不足」或 `credit_balance_exhausted`；12-12 曾真实发生一次（重试耗尽 run 终败）。

**当前状态如实记录**：2026-12-19 探测实证 OpenAI 平台账户 **credit_balance_exhausted（零额度）**。系统经 hybrid 网关自动降级 DeepSeek 车道继续服务（10 分钟冷却近乎无感，当日全链彩排实证可用）——**业务不死，但智能车道（画像/市场/获客）全押 DeepSeek 单供应商**。

**处置两选**：
1. OpenAI 平台充值（platform.openai.com → Billing）——恢复双供应商冗余；
2. 接受 DeepSeek 单押——则须密切盯 DeepSeek 余额（deepseek.com 控制台），它是此时唯一命脉。

**探测口令**（零成本最小验证）：
```sh
curl -s https://api.openai.com/v1/chat/completions -H "Authorization: Bearer $OPENAI_API_KEY" \
  -H 'Content-Type: application/json' -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"ping"}],"max_tokens":1}' | head -c 200
```

## 五、密钥轮换工序

OpenAI/DeepSeek key 更换后：编辑 prod `.env` → 按第二节工序重启 → 用一笔真实小额任务验证计量链。
SMTP/社媒令牌加密密钥（EMAIL_TOKEN_ENCRYPTION_KEY 等）**不可轮换即改**——已加密数据会全部不可解，需重加密迁移。

## 六、常见事故体征速查

| 体征 | 首查 |
|---|---|
| 公网 502/530 | cloudflared 是否活：`ps aux \| grep cloudflared` |
| 健康 200 但登录 401 全灭 | JWT_SECRET 是否被改/时区漂移 |
| 审批/后台任务全停 | durable 引擎：`grep durable logs/server.err` 尾部 |
| 上传资料报错 | PG 容器：`docker ps \| grep postgres` |

## 试用部署的外发限制 · 2026-12-20

生产 .env 保留 FIREFLY_OUTBOUND_MODE=simulate。重启后确认本次启动日志 outboundMode 为 simulate，沟通中心显示「模拟外发」。此项适用于全部租户，不能用前端开关替代。若回退至缺少该保护的历史版本，先隔离所有发信、发布和通知通道，不能直接启用旧服务。生产真实外发须另行授权，先核查待发送队列及定时任务。不要将演练数据库、开发环境密钥或测试收件箱复制到生产。
