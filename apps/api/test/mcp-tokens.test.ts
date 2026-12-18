import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { McpTokenDto } from '@devtodo/contracts';
import { uuidv7 } from '@devtodo/contracts';
import argon2 from 'argon2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { McpOAuthService } from '../src/mcp/oauth.js';
import { buildServer } from '../src/server.js';
import { MemoryStore } from '../src/store.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const tsxBin = resolve(root, 'node_modules/.bin/tsx');
const apiSource = resolve(root, 'apps/api/src/main.ts');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

function firstText(result: unknown): string {
  if (!isRecord(result) || !Array.isArray(result['content']))
    throw new Error('missing tool content');
  const first = result['content'][0];
  if (!isRecord(first) || typeof first['text'] !== 'string') throw new Error('missing tool text');
  return first['text'];
}

function toolData(result: unknown): Record<string, unknown> {
  const parsed: unknown = JSON.parse(firstText(result));
  if (!isRecord(parsed)) throw new Error('tool result is not an object');
  return parsed;
}

function isErrorResult(result: unknown): boolean {
  return isRecord(result) && result['isError'] === true;
}

let port: number;
let base: string;
let store: MemoryStore;
let app: Awaited<ReturnType<typeof buildServer>>['app'];
let ownerAccessToken: string;
let secondAccessToken: string;

async function login(username: string, password: string): Promise<string> {
  const response = await fetch(`${base}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password, deviceName: `test-${username}` }),
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { accessToken: string }).accessToken;
}

async function v2<T>(
  path: string,
  accessToken: string,
  init: RequestInit = {},
): Promise<{ response: Response; body: T }> {
  const response = await fetch(`${base}/api/v2${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: 'application/json',
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
  });
  const body = (await response.json()) as T;
  return { response, body };
}

async function createToken(
  accessToken: string,
  input: Record<string, unknown>,
): Promise<{ response: Response; body: { token: string; item: McpTokenDto } }> {
  return v2<{ token: string; item: McpTokenDto }>('/mcp/tokens', accessToken, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

async function connectSdkAt(
  url: string,
  token: string,
  era: 'modern' | 'legacy',
  label = 'test',
): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const client = new Client(
    { name: `token-${era}-${label}`, version: '1.0.0' },
    era === 'modern'
      ? { versionNegotiation: { mode: { pin: '2026-07-28' } } }
      : { versionNegotiation: { mode: 'legacy' } },
  );
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    authProvider: { token: async () => token },
  });
  await client.connect(transport);
  return { client, transport };
}

function modernRpcCall(
  token: string,
  method: string,
  params: Record<string, unknown>,
  toolName?: string,
  url = `${base}/mcp`,
): Promise<Response> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${token}`,
    'mcp-protocol-version': '2026-07-28',
    'mcp-method': method,
  };
  if (toolName) headers['mcp-name'] = toolName;
  return fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'raw-token-test', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  });
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function childEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...extra };
}

async function waitForHttp(url: string): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      /* child may still be compiling or binding the port */
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 200));
  }
  throw new Error(`server did not become ready: ${url}`);
}

function waitForExit(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolveExit) => child.once('exit', () => resolveExit()));
}

beforeAll(async () => {
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  store = new MemoryStore();
  const built = await buildServer({
    store,
    config: {
      appOrigin: base,
      mcpPublicOrigin: base,
      webRoot: '/tmp/devtodo-no-web',
      logLevel: 'error',
      authLoginRateLimit: 100,
    },
  });
  app = built.app;
  await app.listen({ host: '127.0.0.1', port });
  const bootstrap = await fetch(`${base}/api/v1/bootstrap`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      token: built.config.bootstrapToken,
      username: 'owner',
      password: '123456',
    }),
  });
  expect(bootstrap.status).toBe(201);
  ownerAccessToken = await login('owner', '123456');

  const secondOwnerId = uuidv7();
  const now = new Date().toISOString();
  store.state.users.set(secondOwnerId, {
    id: secondOwnerId,
    username: 'second',
    passwordHash: await argon2.hash('secondpass', {
      type: argon2.argon2id,
      memoryCost: 19_456,
      timeCost: 2,
      parallelism: 1,
    }),
    nextMiscTaskNumber: 1,
    createdAt: now,
    updatedAt: now,
    disabledAt: null,
  });
  store.state.settings.set(secondOwnerId, {
    ownerId: secondOwnerId,
    timezone: 'Asia/Shanghai',
    weekStartsOn: 1,
    defaultCaptureTarget: 'ROOT',
    version: 1,
    updatedAt: now,
    createdAt: now,
    deletedAt: null,
  });
  secondAccessToken = await login('second', 'secondpass');
});

afterAll(async () => {
  await app.close();
});

describe('MCP dedicated tokens', () => {
  it('creates named owner-bound tokens with default read-only scope and secrets only in the creation response', async () => {
    const created = await createToken(ownerAccessToken, { name: '  NAS MCPHub  ' });
    expect(created.response.status).toBe(201);
    expect(created.response.headers.get('cache-control')).toContain('no-store');
    expect(created.body.token).toMatch(/^tdm_[A-Za-z0-9_-]{43}$/);
    expect(created.body.item.name).toBe('NAS MCPHub');
    expect(created.body.item.scopes).toEqual(['tasks:read']);
    expect(created.body.item.revokedAt).toBeNull();
    expect(created.body.item.lastUsedAt).toBeNull();
    const expiresMs = new Date(created.body.item.expiresAt).getTime();
    expect(expiresMs).toBeGreaterThan(Date.now() + 89 * 86_400_000);
    expect(expiresMs).toBeLessThan(Date.now() + 91 * 86_400_000);
    expect(created.body.item).not.toHaveProperty('tokenHash');
    expect(created.body.item).not.toHaveProperty('token');

    const listed = await v2<{ items: McpTokenDto[]; endpoint: string }>(
      '/mcp/tokens',
      ownerAccessToken,
    );
    expect(listed.response.status).toBe(200);
    expect(listed.body.endpoint).toBe(`${base}/mcp`);
    const listedItem = listed.body.items.find((item) => item.id === created.body.item.id);
    expect(listedItem).toMatchObject({
      id: created.body.item.id,
      name: 'NAS MCPHub',
      scopes: ['tasks:read'],
    });
    const listedJson = JSON.stringify(listed.body);
    expect(listedJson).not.toContain(created.body.token);
    expect(listedJson).not.toContain(tokenHash(created.body.token));
    expect(listedJson).not.toContain('tokenHash');

    const serializedStore = inspect(store.state, { depth: null, maxStringLength: null });
    expect(serializedStore).not.toContain(created.body.token);
    expect(store.state.mcpAccessTokens.get(created.body.item.id)?.tokenHash).toBe(
      tokenHash(created.body.token),
    );
    const audit = await store.listMcpAuditEvents(
      store.state.mcpAccessTokens.get(created.body.item.id)!.ownerId,
      500,
    );
    expect(audit.some((event) => event.event === 'mcp.token_created')).toBe(true);
    expect(JSON.stringify(audit)).not.toContain(created.body.token);

    const readWrite = await createToken(ownerAccessToken, {
      name: 'NAS MCPHub write',
      scopes: ['tasks:write', 'tasks:read'],
      expiresInDays: 30,
    });
    expect(readWrite.response.status).toBe(201);
    expect(readWrite.body.item.scopes).toEqual(['tasks:read', 'tasks:write']);
    expect(readWrite.body.token).not.toBe(created.body.token);

    for (const badBody of [
      { name: ' ' },
      { name: 'bad-write-only', scopes: ['tasks:write'] },
      { name: 'bad-scope', scopes: ['tasks:read', 'admin'] },
      { name: 'bad-days', expiresInDays: 0 },
      { name: 'bad-days-long', expiresInDays: 366 },
      { name: 'bad-extra', extra: true },
    ]) {
      const rejected = await createToken(ownerAccessToken, badBody);
      expect(rejected.response.status, JSON.stringify(badBody)).toBe(400);
    }
  });

  it('accepts dedicated tokens only at the MCP endpoint and keeps read-only tokens unable to write', async () => {
    const created = await createToken(ownerAccessToken, { name: 'Read-only Hub' });
    expect(created.response.status).toBe(201);
    expect(created.body.item.scopes).toEqual(['tasks:read']);

    const sdk = await connectSdkAt(`${base}/mcp`, created.body.token, 'modern', 'read-only');
    const tools = await sdk.client.listTools();
    const names = tools.tools.map((tool) => tool.name);
    expect(names).toContain('search_tasks');
    expect(names).toContain('update_task');
    expect(names).not.toContain('delete_task');
    expect(names).not.toContain('delete_folder');
    const search = await sdk.client.callTool({ name: 'search_tasks', arguments: {} });
    expect(isErrorResult(search)).toBe(false);
    await sdk.client.close();

    const denied = await modernRpcCall(
      created.body.token,
      'tools/call',
      { name: 'create_task', arguments: { title: 'Read-only must not create' } },
      'create_task',
    );
    expect(denied.status).toBe(403);
    const challenge = denied.headers.get('www-authenticate') ?? '';
    expect(challenge).toContain('insufficient_scope');
    expect(challenge).toContain('tasks:write');
    expect(challenge).toContain('resource_metadata=');
    const afterDenied = await connectSdkAt(
      `${base}/mcp`,
      created.body.token,
      'modern',
      'read-after',
    );
    const afterSearch = toolData(
      await afterDenied.client.callTool({
        name: 'search_tasks',
        arguments: { query: 'Read-only must not create' },
      }),
    ) as { total: number };
    expect(afterSearch.total).toBe(0);
    await afterDenied.client.close();

    const normalTokenAtMcp = await modernRpcCall(ownerAccessToken, 'tools/list', {});
    expect(normalTokenAtMcp.status).toBe(401);
    const dedicatedAtApi = await fetch(`${base}/api/v2/settings`, {
      headers: { authorization: `Bearer ${created.body.token}` },
    });
    expect(dedicatedAtApi.status).toBe(401);
    const dedicatedAtTokenList = await fetch(`${base}/api/v2/mcp/tokens`, {
      headers: { authorization: `Bearer ${created.body.token}` },
    });
    expect(dedicatedAtTokenList.status).toBe(401);
  });

  it('lets a read-write token manage its owner tasks from two independent protocol connections', async () => {
    const created = await createToken(ownerAccessToken, {
      name: 'Read-write Hub',
      scopes: ['tasks:read', 'tasks:write'],
      expiresInDays: 90,
    });
    expect(created.response.status).toBe(201);
    expect(created.body.item.scopes).toEqual(['tasks:read', 'tasks:write']);
    const modern = await connectSdkAt(`${base}/mcp`, created.body.token, 'modern', 'hub-modern');
    const legacy = await connectSdkAt(`${base}/mcp`, created.body.token, 'legacy', 'hub-legacy');
    const createdTool = await modern.client.callTool({
      name: 'create_task',
      arguments: { title: 'Hub shared task', idempotencyKey: 'hub-shared-create' },
    });
    expect(isErrorResult(createdTool)).toBe(false);
    const createdData = toolData(createdTool) as {
      task: { id: string; referenceId: string; status: string; version: number };
    };
    expect(createdData.task.status).toBe('TODO');
    expect(createdData.task.referenceId).toMatch(/^TASK-\d+$/);

    const search = toolData(
      await legacy.client.callTool({
        name: 'search_tasks',
        arguments: { query: 'Hub shared task' },
      }),
    ) as { total: number; items: Array<{ id: string }> };
    expect(search.total).toBe(1);
    expect(search.items[0]!.id).toBe(createdData.task.id);
    const completed = await legacy.client.callTool({
      name: 'update_task',
      arguments: {
        taskId: createdData.task.id,
        baseVersion: createdData.task.version,
        status: 'DONE',
      },
    });
    expect(isErrorResult(completed)).toBe(false);
    expect(toolData(completed)).toMatchObject({ status: 'DONE' });
    await modern.client.close();
    await legacy.client.close();

    const rest = await v2<{ task: { status: string } }>(
      `/tasks/${createdData.task.id}`,
      ownerAccessToken,
    );
    expect(rest.response.status).toBe(200);
    expect(rest.body.task.status).toBe('DONE');
  });

  it('hides tokens from other owners, rejects their revocation, and isolates task data', async () => {
    const ownerToken = await createToken(ownerAccessToken, {
      name: 'Owner-only Hub',
      scopes: ['tasks:read', 'tasks:write'],
    });
    expect(ownerToken.response.status).toBe(201);
    const secondList = await v2<{ items: McpTokenDto[] }>('/mcp/tokens', secondAccessToken);
    expect(secondList.response.status).toBe(200);
    expect(secondList.body.items.some((item) => item.id === ownerToken.body.item.id)).toBe(false);

    const crossRevoke = await fetch(
      `${base}/api/v2/mcp/tokens/${encodeURIComponent(ownerToken.body.item.id)}`,
      { method: 'DELETE', headers: { authorization: `Bearer ${secondAccessToken}` } },
    );
    expect(crossRevoke.status).toBe(404);
    const stillWorks = await modernRpcCall(ownerToken.body.token, 'tools/list', {});
    expect(stillWorks.status).toBe(200);

    const secondToken = await createToken(secondAccessToken, {
      name: 'Second owner Hub',
      scopes: ['tasks:read', 'tasks:write'],
    });
    expect(secondToken.response.status).toBe(201);
    const ownerList = await v2<{ items: McpTokenDto[] }>('/mcp/tokens', ownerAccessToken);
    expect(ownerList.body.items.some((item) => item.id === secondToken.body.item.id)).toBe(false);
    const crossRevokeSecond = await fetch(
      `${base}/api/v2/mcp/tokens/${encodeURIComponent(secondToken.body.item.id)}`,
      { method: 'DELETE', headers: { authorization: `Bearer ${ownerAccessToken}` } },
    );
    expect(crossRevokeSecond.status).toBe(404);

    const ownerMcp = await connectSdkAt(`${base}/mcp`, ownerToken.body.token, 'modern', 'owner');
    const secondMcp = await connectSdkAt(`${base}/mcp`, secondToken.body.token, 'modern', 'second');
    const secondTask = toolData(
      await secondMcp.client.callTool({
        name: 'create_task',
        arguments: { title: 'Second owner Hub task', idempotencyKey: 'second-hub-task' },
      }),
    ) as { task: { id: string } };
    const secondSearch = toolData(
      await secondMcp.client.callTool({
        name: 'search_tasks',
        arguments: { query: 'Second owner Hub task' },
      }),
    ) as { total: number };
    expect(secondSearch.total).toBe(1);
    const ownerSearch = toolData(
      await ownerMcp.client.callTool({
        name: 'search_tasks',
        arguments: { query: 'Second owner Hub task' },
      }),
    ) as { total: number };
    expect(ownerSearch.total).toBe(0);
    const crossRead = await ownerMcp.client.callTool({
      name: 'get_task',
      arguments: { taskId: secondTask.task.id },
    });
    expect(isErrorResult(crossRead)).toBe(true);
    await ownerMcp.client.close();
    await secondMcp.client.close();
  });

  it('invalidates a token immediately on revocation and rejects expired tokens', async () => {
    const revocable = await createToken(ownerAccessToken, {
      name: 'Revocable Hub',
      scopes: ['tasks:read', 'tasks:write'],
    });
    expect((await modernRpcCall(revocable.body.token, 'tools/list', {})).status).toBe(200);
    const revoke = await v2<{ ok: true }>(
      `/mcp/tokens/${encodeURIComponent(revocable.body.item.id)}`,
      ownerAccessToken,
      { method: 'DELETE' },
    );
    expect(revoke.response.status).toBe(200);
    expect((await modernRpcCall(revocable.body.token, 'tools/list', {})).status).toBe(401);
    const listed = await v2<{ items: McpTokenDto[] }>('/mcp/tokens', ownerAccessToken);
    expect(
      listed.body.items.find((item) => item.id === revocable.body.item.id)?.revokedAt,
    ).not.toBeNull();

    const expiring = await createToken(ownerAccessToken, {
      name: 'Expiring Hub',
      scopes: ['tasks:read'],
      expiresInDays: 30,
    });
    expect((await modernRpcCall(expiring.body.token, 'tools/list', {})).status).toBe(200);
    const stored = store.state.mcpAccessTokens.get(expiring.body.item.id);
    expect(stored).toBeTruthy();
    stored!.expiresAt = new Date(Date.now() - 60_000).toISOString();
    expect((await modernRpcCall(expiring.body.token, 'tools/list', {})).status).toBe(401);
  });

  it('keeps the raw dedicated token out of real API process logs', async () => {
    const logPort = await freePort();
    const logBase = `http://127.0.0.1:${logPort}`;
    const child = spawn(tsxBin, [apiSource], {
      cwd: root,
      env: childEnv({
        APP_PORT: String(logPort),
        APP_ORIGIN: logBase,
        MCP_PUBLIC_ORIGIN: logBase,
        DEV_MEMORY_STORE: 'true',
        LOG_LEVEL: 'info',
        WEB_ROOT: '/tmp/devtodo-no-web',
        BOOTSTRAP_TOKEN: 'log-test-bootstrap-token-that-is-long-enough',
        ACCESS_TOKEN_SECRET: 'log-test-access-secret-that-is-long-enough-123456',
        REFRESH_TOKEN_PEPPER: 'log-test-refresh-pepper-that-is-long-enough-123456',
        AUTH_LOGIN_RATE_LIMIT: '100',
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    try {
      await waitForHttp(`${logBase}/health/live`);
      const bootstrap = await fetch(`${logBase}/api/v1/bootstrap`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: 'log-test-bootstrap-token-that-is-long-enough',
          username: 'log-owner',
          password: '123456',
        }),
      });
      expect(bootstrap.status).toBe(201);
      const login = await fetch(`${logBase}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'log-owner', password: '123456', deviceName: 'log' }),
      });
      expect(login.status).toBe(200);
      const accessToken = ((await login.json()) as { accessToken: string }).accessToken;
      const created = await fetch(`${logBase}/api/v2/mcp/tokens`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name: 'Log test Hub' }),
      });
      expect(created.status).toBe(201);
      const token = ((await created.json()) as { token: string }).token;
      const rpc = await modernRpcCall(token, 'tools/list', {}, undefined, `${logBase}/mcp`);
      expect(rpc.status).toBe(200);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
      expect(output).not.toContain(token);
      expect(output).not.toContain('Log test Hub');
    } finally {
      child.kill('SIGTERM');
      await Promise.race([
        waitForExit(child),
        new Promise((resolveDelay) => setTimeout(resolveDelay, 5_000)),
      ]);
      if (child.exitCode === null) child.kill('SIGKILL');
      child.stdout.destroy();
      child.stderr.destroy();
    }
  });

  it('keeps the production HTTPS boundary for dedicated tokens', async () => {
    const built = await buildServer({
      store: new MemoryStore(),
      config: {
        nodeEnv: 'production',
        webRoot: '/tmp/devtodo-no-web',
        logLevel: 'error',
        bootstrapToken: 'test-bootstrap-token-that-is-long-enough-mcp-token-https',
        accessTokenSecret: 'test-access-secret-that-is-long-enough-1234567890',
        refreshTokenPepper: 'test-refresh-pepper-that-is-long-enough-1234567890',
        databaseUrl: 'postgres://devtodo:password@localhost:5432/devtodo',
        devMemoryStore: false,
        appOrigin: 'http://tasks.example.com',
        mcpPublicOrigin: 'http://tasks.example.com',
        corsAllowedOrigins: ['http://tasks.example.com'],
        nativeAllowedOrigins: ['capacitor://localhost', 'https://localhost'],
      },
    });
    const response = await built.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer tdm_${'a'.repeat(43)}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: '{}',
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ code: 'MCP_REQUIRES_HTTPS' });
    await built.app.close();
  });

  it('stores only a hash and keeps the raw token out of service logs and audit events', async () => {
    const logs: unknown[] = [];
    const serviceStore = new MemoryStore();
    const owner = await serviceStore.withMutation(() =>
      serviceStore.createOwner('token-log-owner', 'not-a-real-hash'),
    );
    const service = new McpOAuthService(
      serviceStore,
      {
        nodeEnv: 'test',
        appOrigin: base,
        mcpPublicOrigin: base,
        accessTokenSecret: 'x'.repeat(48),
        mcpAccessTokenTtlSeconds: 900,
        mcpRefreshTokenTtlDays: 30,
      },
      { log: (entry) => logs.push(entry) },
    );
    const created = await service.createMcpToken(owner.id, {
      name: 'NAS MCPHub',
      scopes: ['tasks:read'],
      expiresInDays: 30,
    });
    const raw = created.token;
    const hash = tokenHash(raw);
    const serializedStore = inspect(serviceStore.state, { depth: null, maxStringLength: null });
    expect(serializedStore).not.toContain(raw);
    expect(serializedStore).toContain(hash);
    expect(JSON.stringify(await service.listMcpTokens(owner.id))).not.toContain(raw);
    expect(JSON.stringify(logs)).not.toContain(raw);
    expect(JSON.stringify(serviceStore.state.mcpAuditEvents)).not.toContain(raw);
    const authInfo = await service.verifyMcpToken(raw);
    expect(authInfo.extra?.['ownerId']).toBe(owner.id);
    expect(authInfo.scopes).toEqual(['tasks:read']);
    await service.revokeMcpToken(owner.id, created.item.id);
    await expect(service.verifyMcpToken(raw)).rejects.toThrow();
    expect(JSON.stringify(logs)).not.toContain(raw);
  });

  it('serves one private Hub identity through two harness connections without exposing the upstream token', async () => {
    const created = await createToken(ownerAccessToken, {
      name: 'Private Hub upstream',
      scopes: ['tasks:read', 'tasks:write'],
    });
    expect(created.response.status).toBe(201);
    const upstreamToken = created.body.token;
    const hubOwnerIdentity = 'hub-owner-identity-test-secret';
    const hubOtherIdentity = 'hub-other-identity-test-secret';
    const captured = {
      requestCount: 0,
      responseBodies: [] as string[],
      responseHeaders: [] as string[],
    };

    const hub = createHttpServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        void (async () => {
          const url = new URL(request.url ?? '/', 'http://127.0.0.1');
          if (url.pathname !== '/hub/private/mcp') {
            response.writeHead(404, { 'content-type': 'application/json' });
            response.end('{}');
            return;
          }
          const authorization = request.headers.authorization ?? '';
          const identity = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
          if (identity !== hubOwnerIdentity) {
            response.writeHead(401, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ error: 'invalid_token' }));
            return;
          }
          captured.requestCount += 1;
          const headers: Record<string, string> = {
            authorization: `Bearer ${upstreamToken}`,
          };
          for (const name of [
            'content-type',
            'accept',
            'mcp-protocol-version',
            'mcp-method',
            'mcp-name',
          ]) {
            const value = request.headers[name];
            if (typeof value === 'string') headers[name] = value;
          }
          const upstream = await fetch(`${base}/mcp`, {
            method: request.method ?? 'POST',
            headers,
            body: chunks.length ? Buffer.concat(chunks) : undefined,
          });
          const body = Buffer.from(await upstream.arrayBuffer());
          const contentType = upstream.headers.get('content-type');
          if (contentType) response.setHeader('content-type', contentType);
          captured.responseBodies.push(body.toString('utf8'));
          captured.responseHeaders.push(JSON.stringify([...upstream.headers.entries()]));
          response.writeHead(upstream.status);
          response.end(body);
        })().catch(() => {
          response.writeHead(502, { 'content-type': 'application/json' });
          response.end('{}');
        });
      });
    });
    await new Promise<void>((resolve, reject) => {
      hub.once('error', reject);
      hub.listen(0, '127.0.0.1', () => resolve());
    });
    const hubAddress = hub.address() as AddressInfo;
    const hubUrl = `http://127.0.0.1:${hubAddress.port}/hub/private/mcp`;
    try {
      const denied = await fetch(hubUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${hubOtherIdentity}`,
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': 'tools/list',
        },
        body: '{}',
      });
      expect(denied.status).toBe(401);
      expect(captured.requestCount).toBe(0);

      const harnessA = await connectSdkAt(hubUrl, hubOwnerIdentity, 'modern', 'harness-a');
      const harnessB = await connectSdkAt(hubUrl, hubOwnerIdentity, 'legacy', 'harness-b');
      const toolsA = await harnessA.client.listTools();
      expect(toolsA.tools.some((tool) => tool.name === 'create_task')).toBe(true);
      const createdTool = await harnessA.client.callTool({
        name: 'create_task',
        arguments: { title: 'Private Hub task', idempotencyKey: 'private-hub-create' },
      });
      expect(isErrorResult(createdTool)).toBe(false);
      const taskData = toolData(createdTool) as { task: { id: string } };
      const search = toolData(
        await harnessB.client.callTool({
          name: 'search_tasks',
          arguments: { query: 'Private Hub task' },
        }),
      ) as { total: number; items: Array<{ id: string }> };
      expect(search.total).toBe(1);
      expect(search.items[0]!.id).toBe(taskData.task.id);
      await harnessA.client.close();
      await harnessB.client.close();

      expect(captured.requestCount).toBeGreaterThan(0);
      const exposed = [
        captured.responseBodies.join('\n'),
        captured.responseHeaders.join('\n'),
      ].join('\n');
      expect(exposed).not.toContain(upstreamToken);
      expect(exposed).not.toContain(hubOwnerIdentity);
    } finally {
      hub.closeAllConnections();
      await new Promise<void>((resolve) => hub.close(() => resolve()));
    }
  });
});
