/** 测试装配：MemoryRepository + MemoryHarnessStore + FakeChatProvider + MemoryWorkflowRunner，无网络。 */
import { MemoryHarnessStore, FakeChatProvider } from '@firefly/harness';
import { FakeModelGateway, hashPassword } from '@firefly/domain';
import { MemoryRepository } from '../../src/db/memory-repository.js';
import { MemoryWorkflowRunner } from '../../src/workflows/runner.js';
import { buildServer, type BuiltServer } from '../../src/server.js';
import { testEnv, type ServerEnv } from '../../src/env.js';

export type TestApp = {
  app: BuiltServer;
  repository: MemoryRepository;
  workflowRunner: MemoryWorkflowRunner;
};

export async function createTestApp(envOverrides: Partial<ServerEnv> = {}, overrides?: Record<string, unknown>): Promise<TestApp> {
  const repository = new MemoryRepository();
  const modelGateway = new FakeModelGateway();
  // 不在此预注册裸定义、也不把 runner 传给 buildServer：server 内部装配才会用完整依赖
  // （autopilot/discoveryFrontier 等）注册全部工作流——预注册裸定义的 runner 会导致
  // frontier_explore_round / autopilot_cycle_once 等条件注册的工作流在测试中根本不存在。
  const app = await buildServer({
    env: testEnv(envOverrides),
    repository,
    harnessStore: new MemoryHarnessStore(),
    chatProvider: new FakeChatProvider(),
    modelGateway,
    runMigrations: false,
    ...(overrides ?? {}),
  });
  return { app, repository, workflowRunner: app.workflowRunner as unknown as MemoryWorkflowRunner };
}

/** 仅复现升级前还没有企业的租户。自助注册始终使用下面的真实注册接口。 */
export async function legacyOwner(app: BuiltServer, email: string) {
  const { principal } = await app.repository.registerTenantOwner({
    email,
    tenantName: '历史工作区',
    displayName: '测试员',
    passwordHash: await hashPassword('passw0rd123'),
  });
  await app.repository.ensureTrialSubscription(principal, 14);
  return { principal, token: app.jwt.sign(principal) };
}

export async function registerUser(app: BuiltServer, email = 'owner@example.com', tenantName = '测试企业') {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { tenantName, displayName: '测试员', email, password: 'passw0rd123' },
  });
  if (response.statusCode !== 201) throw new Error(`注册失败：${response.body}`);
  return response.json() as {
    token: string;
    company: import('../../src/db/types.js').Company;
    principal: { tenantId: string; userId: string; email: string; role: string };
  };
}

export const auth = (token: string) => ({ authorization: `Bearer ${token}` });
