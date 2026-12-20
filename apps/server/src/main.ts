/** 服务启动入口。 */
import { existsSync } from 'node:fs';
import { loadEnv } from './env.js';
import { outboundSimulation } from './mail/outbound-guard.js';
import { buildServer } from './server.js';

// 加载仓库根目录 .env（若存在）；已设置的环境变量优先，不被覆盖。
for (const candidate of ['.env', '../../.env']) {
  if (existsSync(candidate)) {
    process.loadEnvFile(candidate);
    break;
  }
}

const env = loadEnv();
const app = await buildServer({ env });
await app.listen({ host: env.HOST, port: env.PORT });
app.log.info({ outboundMode: outboundSimulation() ? 'simulate' : 'live' }, `萤火 AI server 已启动：http://${env.HOST}:${env.PORT}`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void app.close().then(() => process.exit(0));
  });
}
