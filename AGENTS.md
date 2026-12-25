# 萤火 Agent · 仓库操作手册

## 版本控制纪律

- 提交前钩子自动校验暂存文件排版（prettier）。克隆后执行一次：`git config core.hooksPath .githooks`
- `.env`、日志、`dist`、上传文件永不入库；密钥扫描每次提交前自查
- 提交信息写「为什么」而非「是什么」；大功能一次一提交，格式化与功能改动不混提

## 验证命令（改动后必跑）

```sh
npm run typecheck      # 全仓 5 包 + server；web 构建会再执行 web typecheck
npm test               # vitest 串行全量；PostgreSQL 集成测试共享持久工作流库，不能并行
npm run format:check   # 排版一致性
```

全量测试如遇失败，必须先 `npm test 2>&1 | tee /tmp/test-full.log` 保全量输出再排查——曾有一例偶发失败（2026-12-25，未复现/未定位）因只存 tail 而丢失证据。时序敏感测试集中在 source-intake/threads/automation-journey，flaky 优先查它们。

前端注册表冒烟测试已并入 `npm test`；也可单独运行：

```sh
npx vitest run --config apps/web/src/components/registry/vitest.smoke.config.ts --maxWorkers=1
```

## 本地运行

```sh
npm install
cp .env.example .env
npm run db:up
npm run migrate
npm run dev          # 后端默认 127.0.0.1:8787
npm run dev:web      # 可选：Vite 前端开发服务
```

- 前端生产改动须 `npm run build --workspace @firefly/web`，后端可直接服务 `apps/web/dist`
- PostgreSQL 由 `docker compose` 提供，默认映射 `127.0.0.1:5433`
- 本地演示账号为 `egoint`；密码由 `.env` 的 `DEMO_LOGIN_PASSWORD` 控制。公开部署必须修改或关闭演示登录与默认密钥

## 双环境部署（2026-12-17 起）

- **开发环境 8787**：本仓库目录直接 `npm run dev`（tsx watch 热加载），数据库 `firefly_workbench`
- **数据库拓扑实证（2026-12-25 厘清）**：开发与演示库同驻 `firefly-agent-postgres-1` 容器（5433 映射），分库逻辑隔离——`firefly_workbench`（开发）与 `firefly`（演示）。`firefly-agent-standalone-postgres-1` 容器无宿主端口映射、内部为空库，系历史残留死重，任何 psql 对照必须打 `firefly-agent-postgres-1`
- **演示环境 8791**：独立干净克隆 `~/Desktop/开发项目/wm/firefly-agent-prod`，launchd 服务 `com.maycran.firefly-server`，数据库 `firefly`（与开发库隔离，含客户演示数据）
- 更新演示环境：`cd firefly-agent-prod && git pull && npm install && npm run build --workspace @firefly/web && launchctl kickstart -k gui/$(id -u)/com.maycran.firefly-server`
- **演示库迁移须手动执行**（2026-12-23 实证）：prod `.env` 设 `RUN_MIGRATIONS_ON_BOOT=false`，且 `DATABASE_URL` 为受限 firefly_app 用户无 schema 写权限——迁移不会自动应用。正确姿势：`DATABASE_URL="postgres://firefly:firefly@127.0.0.1:5433/firefly" npm run migrate`（docker 内 firefly 超级用户是表属主）。漏跑实例：20261280/20261281 曾因不知情而滞留未应用
- 重启后验证：`curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8791/` 应为 200，错误日志在 `firefly-agent-prod/logs/server.err`
- 演示库结构变更前必须 `pg_dump` 备份（备份在 `~/backups/firefly-migration/`）
- 旧私有工作区 `glownex/firefly-agent` 已停用封存，未提交内容在 `archive/uncommitted-20261217` 分支，不再改动

## 架构单一事实来源

`docs/ARCHITECTURE.md`——改接口/工作流/工具前先读它，改完后同步更新它。
