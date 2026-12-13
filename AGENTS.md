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

## 架构单一事实来源

`docs/ARCHITECTURE.md`——改接口/工作流/工具前先读它，改完后同步更新它。
