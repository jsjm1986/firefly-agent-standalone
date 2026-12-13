# 萤火 AI · Agent 原生版（firefly-agent）

面向中国 B2B 制造企业的 AI 客户获客与经营系统。**对话是系统的一等公民**：用户通过「对话 + 受控动态 UI + 少量确定性配置页」完成全部工作——企业画像 → 全球市场 → 精准获客 → 客户经营 → 统一会话 → 内容/复盘 → 报价单证。

## 快速开始
```sh
npm install
cp .env.example .env   # fake 模型模式开箱即用
npm run db:up && npm run migrate
npm run dev            # http://127.0.0.1:8787
```
本地演示账号：`egoint / testpass123`（安玻电力玻璃绝缘子全链路案例）。该账号仅用于本地演练；任何公开部署都必须修改或关闭演示登录与默认密钥。

新工作区可直接在对话中上传 ZIP 企业资料包。可补交解析失败的文件，确认资料归属后，系统在当前对话生成企业画像草稿并提供原件与事实复核。每包最多 60 份资料，上传上限 25 MB，所处理文件的解压总量上限 64 MB。配置 PostgreSQL 后，资料任务支持服务重启后继续。

## 验证
```sh
npm run typecheck
npm test               # 串行运行后端、PostgreSQL 集成与前端 jsdom 测试
npm run format:check
```

PostgreSQL 集成测试默认连接 `127.0.0.1:5433/firefly_test`；测试库不存在时会按现有机制跳过。需要本地完整跑集成测试时创建一次：

```sh
docker compose exec postgres psql -U firefly -d firefly -c 'CREATE DATABASE firefly_test;'
```

## 架构
- `apps/web` React 19 + AntD：对话主界面、组件注册表渲染器、确定性页面（/inbox /library /market /portfolio /quotation /content /integrations /settings）
- `apps/server` Fastify 5：控制面 REST/SSE、agent 工具装配、durable 工作流
- `packages/harness` 自研 agent 运行时（transcript/审批门/steer/崩溃恢复）
- `packages/durable` 嵌入式持久工作流引擎（step 检查点/重试/at-least-once）
- `packages/domain` 业务逻辑（报价引擎/模型网关/状态机/安玻种子）
- `packages/shared` 契约层（组件注册表/事件协议/错误协议）

详见 docs/ARCHITECTURE.md。
