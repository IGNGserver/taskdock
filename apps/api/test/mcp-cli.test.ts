import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildServer } from '../src/server.js';
import { MemoryStore } from '../src/store.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const tsxBin = resolve(root, 'node_modules/.bin/tsx');
const cliSource = resolve(root, 'apps/mcp/src/cli.ts');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolvePort(port));
    });
  });
}

function updateCookies(response: Response, cookies: Map<string, string>): void {
  for (const header of response.headers.getSetCookie()) {
    const [pair] = header.split(';');
    if (!pair) continue;
    const separator = pair.indexOf('=');
    if (separator < 0) continue;
    const name = pair.slice(0, separator);
    const value = pair.slice(separator + 1);
    if (!value) cookies.delete(name);
    else cookies.set(name, value);
  }
}

function cookieHeader(cookies: Map<string, string>): string {
  return [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
}

function childEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...extra };
}

function waitForAuthorizeUrl(child: ChildProcessWithoutNullStreams): Promise<string> {
  return new Promise((resolveUrl, reject) => {
    let buffer = '';
    const timer = setTimeout(
      () => reject(new Error('timed out waiting for CLI authorize URL')),
      20_000,
    );
    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString();
      const match = /TASKDOCK_MCP_AUTHORIZE_URL=(\S+)/.exec(buffer);
      if (match) {
        clearTimeout(timer);
        resolveUrl(match[1]!);
      }
    };
    child.stdout.on('data', onData);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`CLI login exited early with code ${code ?? 'signal'}`));
    });
  });
}

function waitForExit(child: ChildProcessWithoutNullStreams): Promise<number> {
  child.stderr.resume();
  return new Promise((resolveExit, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolveExit(code ?? 1));
  });
}

let port: number;
let base: string;
let app: Awaited<ReturnType<typeof buildServer>>['app'];
let configPath: string;
let tempDir: string;
let ownerAccessToken: string;

beforeAll(async () => {
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const built = await buildServer({
    store: new MemoryStore(),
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
  const login = await fetch(`${base}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password: '123456', deviceName: 'cli-test' }),
  });
  ownerAccessToken = ((await login.json()) as { accessToken: string }).accessToken;
  tempDir = await mkdtemp(join(tmpdir(), 'taskdock-mcp-cli-'));
  configPath = join(tempDir, 'config.json');
});

afterAll(async () => {
  await app.close();
  await rm(tempDir, { recursive: true, force: true });
});

describe('TaskDock MCP stdio bridge CLI', () => {
  it('logs in with OAuth in a browser-less flow, stores 0600 tokens, refreshes, and proxies stdio MCP', async () => {
    const login = spawn(tsxBin, [cliSource, 'login', '--url', `${base}/mcp`, '--no-browser'], {
      cwd: root,
      env: childEnv({ TASKDOCK_MCP_CONFIG: configPath }),
      stdio: ['ignore', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    let loginStdout = '';
    login.stdout.on('data', (chunk: Buffer) => {
      loginStdout += chunk.toString();
    });
    const authorizeUrl = new URL(await waitForAuthorizeUrl(login));
    expect(authorizeUrl.origin).toBe(base);
    const cookies = new Map<string, string>();
    let response = await fetch(authorizeUrl);
    expect(response.status).toBe(200);
    updateCookies(response, cookies);
    let html = await response.text();
    const loginCsrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
    expect(loginCsrf).toBeTruthy();
    const loginBody = new URLSearchParams({
      csrf: loginCsrf!,
      username: 'owner',
      password: '123456',
    });
    for (const [key, value] of authorizeUrl.searchParams) loginBody.set(key, value);
    response = await fetch(`${base}/oauth/authorize/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: cookieHeader(cookies),
      },
      body: loginBody,
      redirect: 'manual',
    });
    expect(response.status).toBe(303);
    updateCookies(response, cookies);
    response = await fetch(new URL(response.headers.get('location')!, base), {
      headers: { cookie: cookieHeader(cookies) },
    });
    expect(response.status).toBe(200);
    updateCookies(response, cookies);
    html = await response.text();
    expect(html).toContain('允许访问');
    const consentCsrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
    expect(consentCsrf).toBeTruthy();
    const decisionBody = new URLSearchParams({ csrf: consentCsrf!, decision: 'approve' });
    for (const [key, value] of authorizeUrl.searchParams) decisionBody.set(key, value);
    response = await fetch(`${base}/oauth/authorize/decision`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: cookieHeader(cookies),
      },
      body: decisionBody,
      redirect: 'manual',
    });
    expect(response.status).toBe(302);
    const callbackUrl = response.headers.get('location')!;
    const callbackResponse = await fetch(callbackUrl);
    expect(callbackResponse.status).toBe(200);
    expect(await waitForExit(login)).toBe(0);
    expect(loginStdout).toContain('已保存 TaskDock MCP 连接配置');

    const mode = (await stat(configPath)).mode & 0o777;
    expect(mode).toBe(0o600);
    const rawConfig = await readFile(configPath, 'utf8');
    const stored = JSON.parse(rawConfig) as {
      tokens: { accessToken: string; refreshToken: string; expiresAt: string };
      serverUrl: string;
    };
    expect(stored.serverUrl).toBe(`${base}/mcp`);
    expect(stored.tokens.accessToken.length).toBeGreaterThan(20);
    expect(stored.tokens.refreshToken.length).toBeGreaterThan(20);
    expect(loginStdout).not.toContain(stored.tokens.accessToken);
    expect(loginStdout).not.toContain(stored.tokens.refreshToken);

    // Force access-token expiry; the stdio process must refresh via OAuth and
    // persist the rotated public-client refresh token before connecting.
    const originalAccessToken = stored.tokens.accessToken;
    const originalRefreshToken = stored.tokens.refreshToken;
    stored.tokens.expiresAt = new Date(Date.now() - 60_000).toISOString();
    await writeFile(configPath, `${JSON.stringify(stored, null, 2)}\n`);
    await chmod(configPath, 0o600);

    const env = childEnv({ TASKDOCK_MCP_CONFIG: configPath });
    const transport = new StdioClientTransport({
      command: tsxBin,
      args: [cliSource, 'stdio'],
      env,
      cwd: root,
      stderr: 'pipe',
    });
    const client = new Client(
      { name: 'cli-e2e-legacy', version: '1.0.0' },
      { versionNegotiation: { mode: 'legacy' } },
    );
    await client.connect(transport);
    const tools = await client.listTools();
    const names = tools.tools.map((tool) => tool.name);
    expect(names).toContain('create_task');
    expect(names).toContain('search_tasks');
    expect(names.length).toBe(14);
    const createTool = tools.tools.find((tool) => tool.name === 'create_task');
    expect(createTool?.inputSchema.type).toBe('object');
    expect(Object.keys(createTool?.inputSchema.properties ?? {})).toContain('title');

    const created = await client.callTool({
      name: 'create_task',
      arguments: { title: 'Created through stdio CLI', idempotencyKey: 'cli-create-1' },
    });
    expect(isRecord(created) && created['isError']).not.toBe(true);
    const content =
      isRecord(created) && Array.isArray(created['content']) ? created['content'][0] : undefined;
    expect(isRecord(content) && typeof content['text'] === 'string').toBe(true);
    const createdData = JSON.parse((content as { text: string }).text) as {
      task: { id: string; referenceId: string };
    };
    expect(createdData.task.referenceId).toMatch(/^TASK-\d+$/);

    const search = await client.callTool({
      name: 'search_tasks',
      arguments: { query: 'Created through stdio CLI' },
    });
    const searchText =
      isRecord(search) && Array.isArray(search['content'])
        ? (search['content'][0] as { text?: string } | undefined)?.text
        : undefined;
    expect(searchText).toContain(createdData.task.id);

    const rest = await fetch(`${base}/api/v2/tasks?q=Created%20through%20stdio%20CLI`, {
      headers: { authorization: `Bearer ${ownerAccessToken}` },
    });
    expect(rest.status).toBe(200);
    const restBody = (await rest.json()) as { items: Array<{ id: string }> };
    expect(restBody.items.some((task) => task.id === createdData.task.id)).toBe(true);
    await client.close();

    const refreshed = JSON.parse(await readFile(configPath, 'utf8')) as {
      tokens: { accessToken: string; refreshToken: string };
    };
    expect(refreshed.tokens.accessToken).not.toBe(originalAccessToken);
    expect(refreshed.tokens.refreshToken).not.toBe(originalRefreshToken);
  }, 30_000);

  it('supports a local modern-era stdio client against the same bridge', async () => {
    const transport = new StdioClientTransport({
      command: tsxBin,
      args: [cliSource, 'stdio'],
      env: childEnv({ TASKDOCK_MCP_CONFIG: configPath }),
      cwd: root,
      stderr: 'pipe',
    });
    const client = new Client(
      { name: 'cli-e2e-modern', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    await client.connect(transport);
    expect(client.getProtocolEra()).toBe('modern');
    const tools = await client.listTools();
    expect(tools.tools.length).toBe(14);
    const result = await client.callTool({ name: 'list_folders', arguments: {} });
    expect(isRecord(result) && result['isError']).not.toBe(true);
    await client.close();
  }, 30_000);
});
