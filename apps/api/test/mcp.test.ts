import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { McpConnectionDto } from '@devtodo/contracts';
import { uuidv7 } from '@devtodo/contracts';
import argon2 from 'argon2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildServer } from '../src/server.js';
import { MemoryStore } from '../src/store.js';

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

interface OAuthTestClient {
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  verifier: string;
  tokens: {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    scope: string;
    token_type: string;
  };
}

interface AuthorizeOptions {
  scope?: string;
  username?: string;
  password?: string;
  clientName?: string;
  redirectUri?: string;
  tokenMethod?: 'none' | 'client_secret_basic' | 'client_secret_post';
}

let port: number;
let base: string;
let store: MemoryStore;
let ownerAccessToken: string;
let ownerId: string;
let secondOwnerId: string;
let app: Awaited<ReturnType<typeof buildServer>>['app'];
let swapCode: string;
let swapRedirectUri: string;
let swapTokens: OAuthTestClient['tokens'];

async function authorizeConnection(options: AuthorizeOptions = {}): Promise<OAuthTestClient> {
  const redirectUri = options.redirectUri ?? 'http://127.0.0.1:5555/callback';
  const tokenMethod = options.tokenMethod ?? 'none';
  const registration = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      redirect_uris: [redirectUri],
      client_name: options.clientName ?? 'Test client',
      application_type: redirectUri.startsWith('http://127.0.0.1:') ? 'native' : 'web',
      token_endpoint_auth_method: tokenMethod,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  });
  expect(registration.status).toBe(201);
  const client = (await registration.json()) as {
    client_id: string;
    client_secret?: string;
  };
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('base64url');
  const authorizeParams = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirectUri,
    scope: options.scope ?? 'tasks:read tasks:write',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    resource: `${base}/mcp`,
  });
  const cookies = new Map<string, string>();
  let response = await fetch(`${base}/oauth/authorize?${authorizeParams}`);
  expect(response.status).toBe(200);
  updateCookies(response, cookies);
  let html = await response.text();
  const loginCsrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
  expect(loginCsrf).toBeTruthy();
  const loginBody = new URLSearchParams({
    csrf: loginCsrf!,
    username: options.username ?? 'owner',
    password: options.password ?? '123456',
  });
  for (const [key, value] of authorizeParams) loginBody.set(key, value);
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
  response = await fetch(`${base}/oauth/authorize?${authorizeParams}`, {
    headers: { cookie: cookieHeader(cookies) },
  });
  expect(response.status).toBe(200);
  updateCookies(response, cookies);
  html = await response.text();
  expect(html).toContain('允许访问');
  const consentCsrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
  expect(consentCsrf).toBeTruthy();
  const decisionBody = new URLSearchParams({ csrf: consentCsrf!, decision: 'approve' });
  for (const [key, value] of authorizeParams) decisionBody.set(key, value);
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
  const location = response.headers.get('location');
  expect(location).toBeTruthy();
  const callback = new URL(location!);
  expect(callback.searchParams.get('state')).toBe(state);
  expect(callback.searchParams.get('iss')).toBe(base);
  const code = callback.searchParams.get('code');
  expect(code).toBeTruthy();
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code: code!,
    redirect_uri: redirectUri,
    client_id: client.client_id,
    code_verifier: verifier,
    resource: `${base}/mcp`,
  });
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
  };
  if (client.client_secret && tokenMethod === 'client_secret_basic') {
    headers['authorization'] = `Basic ${Buffer.from(
      `${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret)}`,
    ).toString('base64')}`;
  } else if (client.client_secret && tokenMethod === 'client_secret_post') {
    form.set('client_secret', client.client_secret);
  }
  response = await fetch(`${base}/oauth/token`, { method: 'POST', headers, body: form });
  const tokenBody = (await response.json()) as Record<string, unknown>;
  expect(response.status, JSON.stringify(tokenBody)).toBe(200);
  return {
    clientId: client.client_id,
    ...(client.client_secret ? { clientSecret: client.client_secret } : {}),
    redirectUri,
    verifier,
    tokens: tokenBody as unknown as OAuthTestClient['tokens'],
  };
}

async function connectSdk(
  token: string,
  era: 'modern' | 'legacy',
): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const client = new Client(
    { name: `test-${era}`, version: '1.0.0' },
    era === 'modern'
      ? { versionNegotiation: { mode: { pin: '2026-07-28' } } }
      : { versionNegotiation: { mode: 'legacy' } },
  );
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    authProvider: { token: async () => token },
  });
  await client.connect(transport);
  return { client, transport };
}

async function ownerApi<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${base}/api/v2${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${ownerAccessToken}`,
      accept: 'application/json',
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
  });
  const body = (await response.json()) as unknown;
  if (!response.ok)
    throw new Error(`API ${path} failed: ${response.status} ${JSON.stringify(body)}`);
  return body as T;
}

function modernRpcCall(
  token: string,
  method: string,
  params: Record<string, unknown>,
  toolName?: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${token}`,
    'mcp-protocol-version': '2026-07-28',
    'mcp-method': method,
  };
  if (toolName) headers['mcp-name'] = toolName;
  return fetch(`${base}/mcp`, {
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
          'io.modelcontextprotocol/clientInfo': { name: 'raw-test', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  });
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
  const owner = (await bootstrap.json()) as { user: { id: string } };
  ownerId = owner.user.id;
  const login = await fetch(`${base}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password: '123456', deviceName: 'test' }),
  });
  expect(login.status).toBe(200);
  ownerAccessToken = ((await login.json()) as { accessToken: string }).accessToken;

  // TaskDock is a single-owner product, but every table is owner-scoped. Seed
  // a second synthetic account directly to verify MCP cannot cross owners.
  secondOwnerId = uuidv7();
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
});

afterAll(async () => {
  await app.close();
});

describe('TaskDock MCP discovery and OAuth 2.1', () => {
  it('publishes RFC 9728/8414 metadata and challenges unauthenticated MCP requests', async () => {
    const resourceResponse = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
    expect(resourceResponse.status).toBe(200);
    const resource = (await resourceResponse.json()) as Record<string, unknown>;
    expect(resource['resource']).toBe(`${base}/mcp`);
    expect(resource['authorization_servers']).toEqual([base]);
    expect(resource['scopes_supported']).toEqual(['tasks:read', 'tasks:write']);
    expect(resourceResponse.headers.get('access-control-allow-origin')).toBe('*');

    const metadataResponse = await fetch(`${base}/.well-known/oauth-authorization-server`);
    expect(metadataResponse.status).toBe(200);
    const metadata = (await metadataResponse.json()) as Record<string, unknown>;
    expect(metadata['issuer']).toBe(base);
    expect(metadata['authorization_endpoint']).toBe(`${base}/oauth/authorize`);
    expect(metadata['token_endpoint']).toBe(`${base}/oauth/token`);
    expect(metadata['registration_endpoint']).toBe(`${base}/oauth/register`);
    expect(metadata['code_challenge_methods_supported']).toEqual(['S256']);
    expect(metadata['response_types_supported']).toEqual(['code']);
    expect(metadata['grant_types_supported']).toEqual(['authorization_code', 'refresh_token']);
    expect(metadata['authorization_response_iss_parameter_supported']).toBe(true);

    const challenge = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: '{}',
    });
    expect(challenge.status).toBe(401);
    const header = challenge.headers.get('www-authenticate') ?? '';
    expect(header).toContain('Bearer');
    expect(header).toContain(
      `resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect((await challenge.json()) as { error: string }).toMatchObject({ error: 'invalid_token' });
  });

  it('supports DCR validation and rejects unsafe redirect URIs', async () => {
    for (const redirectUri of [
      'http://evil.example/callback',
      'javascript:alert(1)',
      'https://example.com/cb#fragment',
    ]) {
      const response = await fetch(`${base}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [redirectUri], application_type: 'web' }),
      });
      expect(response.status, redirectUri).toBe(400);
    }
    const google = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        redirect_uris: ['https://oauth-redirect.googleusercontent.com/r/taskdock-test'],
        client_name: 'Gemini test shape',
        application_type: 'web',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    });
    expect(google.status).toBe(201);
    const body = (await google.json()) as Record<string, unknown>;
    expect(typeof body['client_id']).toBe('string');
    expect(body['token_endpoint_auth_method']).toBe('none');
    expect(body['client_secret']).toBeUndefined();
  });

  it('runs the full PKCE authorization-code flow through the login/consent pages', async () => {
    const connection = await authorizeConnection({ clientName: 'OAuth flow test' });
    expect(connection.tokens.token_type.toLowerCase()).toBe('bearer');
    expect(connection.tokens.scope).toBe('tasks:read tasks:write');
    expect(connection.tokens.expires_in).toBeGreaterThanOrEqual(60);
    expect(connection.tokens.refresh_token.length).toBeGreaterThan(30);

    const tools = await connectSdk(connection.tokens.access_token, 'modern');
    const listed = await tools.client.listTools();
    const names = listed.tools.map((tool) => tool.name);
    expect(names).toContain('search_tasks');
    expect(names).toContain('update_task');
    expect(names).not.toContain('delete_task');
    expect(names).not.toContain('delete_folder');
    expect(names).toContain('schedule_task');
    await tools.client.close();
    expect(connection.tokens.access_token.length).toBeGreaterThan(30);
  });

  it('treats authorization codes as single-use and rejects PKCE/redirect mismatches', async () => {
    const connection = await authorizeConnection({ clientName: 'Code reuse test' });
    // These fields are normal OAuth parameters from the earlier flow; create a
    // fresh flow manually so we can attempt wrong PKCE then code reuse.
    swapRedirectUri = connection.redirectUri;
    expect(swapCode).toBeUndefined();
    // Read the raw code out of the token exchange is impossible after the
    // helper consumed it, so issue a second short-lived authorization code.
    const registration = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        redirect_uris: [swapRedirectUri],
        client_name: 'Reuse test',
        application_type: 'native',
        token_endpoint_auth_method: 'none',
      }),
    });
    const client = (await registration.json()) as { client_id: string };
    const verifier = randomBytes(48).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: swapRedirectUri,
      scope: 'tasks:read',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'state-reuse',
      resource: `${base}/mcp`,
    });
    const cookies = new Map<string, string>();
    let response = await fetch(`${base}/oauth/authorize?${params}`);
    updateCookies(response, cookies);
    let html = await response.text();
    const loginCsrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
    const loginBody = new URLSearchParams({
      csrf: loginCsrf,
      username: 'owner',
      password: '123456',
    });
    for (const [key, value] of params) loginBody.set(key, value);
    response = await fetch(`${base}/oauth/authorize/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: cookieHeader(cookies),
      },
      body: loginBody,
      redirect: 'manual',
    });
    updateCookies(response, cookies);
    response = await fetch(`${base}/oauth/authorize?${params}`, {
      headers: { cookie: cookieHeader(cookies) },
    });
    updateCookies(response, cookies);
    html = await response.text();
    const consentCsrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
    const decisionBody = new URLSearchParams({ csrf: consentCsrf, decision: 'approve' });
    for (const [key, value] of params) decisionBody.set(key, value);
    response = await fetch(`${base}/oauth/authorize/decision`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: cookieHeader(cookies),
      },
      body: decisionBody,
      redirect: 'manual',
    });
    const code = new URL(response.headers.get('location')!).searchParams.get('code')!;
    swapCode = code;
    const tokenForm = (codeVerifier: string) =>
      new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: swapRedirectUri,
        client_id: client.client_id,
        code_verifier: codeVerifier,
        resource: `${base}/mcp`,
      });
    let tokenResponse = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: tokenForm('wrong-verifier-'.padEnd(48, 'x')),
    });
    expect(tokenResponse.status).toBe(400);
    expect(((await tokenResponse.json()) as { error: string }).error).toBe('invalid_grant');
    tokenResponse = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: tokenForm(verifier),
    });
    expect(tokenResponse.status).toBe(200);
    swapTokens = (await tokenResponse.json()) as OAuthTestClient['tokens'];
    tokenResponse = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: tokenForm(verifier),
    });
    expect(tokenResponse.status).toBe(400);
    expect(((await tokenResponse.json()) as { error: string }).error).toBe('invalid_grant');
    // Unregistered redirect URI is refused before redirecting anywhere.
    const badRedirect = await fetch(
      `${base}/oauth/authorize?response_type=code&client_id=${client.client_id}&redirect_uri=http%3A%2F%2Fevil.example%2Fcb&code_challenge=${challenge}&code_challenge_method=S256`,
      { redirect: 'manual' },
    );
    expect(badRedirect.status).toBe(400);
    expect(badRedirect.headers.get('location')).toBeNull();
  });

  it('rotates refresh tokens for public clients and revokes the connection on replay', async () => {
    const connection = await authorizeConnection({ clientName: 'Rotation test' });
    const refresh = async (refreshToken: string) => {
      return fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          client_id: connection.clientId,
          resource: `${base}/mcp`,
        }),
      });
    };
    let response = await refresh(connection.tokens.refresh_token);
    expect(response.status).toBe(200);
    const rotated = (await response.json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect(rotated.refresh_token).not.toBe(connection.tokens.refresh_token);
    const modern = await connectSdk(rotated.access_token, 'modern');
    const list = await modern.client.callTool({ name: 'search_tasks', arguments: {} });
    expect(isErrorResult(list)).toBe(false);
    await modern.client.close();

    response = await refresh(connection.tokens.refresh_token);
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe('invalid_grant');
    const challenge = await modernRpcCall(rotated.access_token, 'tools/list', {});
    expect(challenge.status).toBe(401);
  });

  it('keeps refresh tokens stable for confidential clients (Gemini persistent linking behavior)', async () => {
    const connection = await authorizeConnection({
      clientName: 'Confidential client',
      tokenMethod: 'client_secret_basic',
    });
    expect(connection.clientSecret).toBeTruthy();
    const basic = `Basic ${Buffer.from(
      `${encodeURIComponent(connection.clientId)}:${encodeURIComponent(connection.clientSecret!)}`,
    ).toString('base64')}`;
    const response = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basic,
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: connection.tokens.refresh_token,
        resource: `${base}/mcp`,
      }),
    });
    expect(response.status).toBe(200);
    const refreshed = (await response.json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect(refreshed.refresh_token).toBe(connection.tokens.refresh_token);
    expect(refreshed.access_token).not.toBe(connection.tokens.access_token);
    const sdk = await connectSdk(refreshed.access_token, 'legacy');
    const list = await sdk.client.listTools();
    expect(list.tools.length).toBeGreaterThan(10);
    await sdk.client.close();
  });

  it('enforces least-privilege scopes and answers insufficient_scope with a challenge', async () => {
    const reader = await authorizeConnection({ clientName: 'Read-only', scope: 'tasks:read' });
    const sdk = await connectSdk(reader.tokens.access_token, 'modern');
    const readResult = await sdk.client.callTool({ name: 'search_tasks', arguments: {} });
    expect(isErrorResult(readResult)).toBe(false);

    const denied = await modernRpcCall(
      reader.tokens.access_token,
      'tools/call',
      { name: 'create_task', arguments: { title: 'Should not be created' } },
      'create_task',
    );
    expect(denied.status).toBe(403);
    const challenge = denied.headers.get('www-authenticate') ?? '';
    expect(challenge).toContain('insufficient_scope');
    expect(challenge).toContain('tasks:write');
    expect(challenge).toContain('resource_metadata=');
    const responseText = await denied.text();
    expect(responseText).toContain('insufficient_scope');
    // Ensure the write was not executed.
    const search = toolData(
      await sdk.client.callTool({
        name: 'search_tasks',
        arguments: { query: 'Should not be created' },
      }),
    ) as { total: number };
    expect(search.total).toBe(0);
    await sdk.client.close();
  });

  it('revokes connections from TaskDock UI/API and invalidates access and refresh tokens', async () => {
    const connection = await authorizeConnection({ clientName: 'Revocable client' });
    const before = await ownerApi<{ items: McpConnectionDto[]; endpoint: string }>(
      '/mcp/connections',
    );
    expect(before.endpoint).toBe(`${base}/mcp`);
    const target = before.items.find((item) => item.clientId === connection.clientId);
    expect(target).toBeTruthy();
    expect(target!.revokedAt).toBeNull();
    const revoke = await fetch(`${base}/api/v2/mcp/connections/${target!.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${ownerAccessToken}` },
    });
    expect(revoke.status).toBe(200);
    const after = await ownerApi<{ items: McpConnectionDto[] }>('/mcp/connections');
    expect(after.items.find((item) => item.id === target!.id)?.revokedAt).not.toBeNull();
    const rpc = await modernRpcCall(connection.tokens.access_token, 'tools/list', {});
    expect(rpc.status).toBe(401);
    const refresh = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: connection.tokens.refresh_token,
        client_id: connection.clientId,
        resource: `${base}/mcp`,
      }),
    });
    expect(refresh.status).toBe(400);
    expect(((await refresh.json()) as { error: string }).error).toBe('invalid_grant');
  });

  it('supports RFC 7009 token revocation without requiring client credentials', async () => {
    const connection = await authorizeConnection({ clientName: 'Token revoke client' });
    const response = await fetch(`${base}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: connection.tokens.refresh_token }),
    });
    expect(response.status).toBe(200);
    const rpc = await modernRpcCall(connection.tokens.access_token, 'tools/list', {});
    expect(rpc.status).toBe(401);
    const refresh = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: connection.tokens.refresh_token,
        client_id: connection.clientId,
        resource: `${base}/mcp`,
      }),
    });
    expect(refresh.status).toBe(400);
  });

  it('rejects disallowed Origin headers on /mcp', async () => {
    const connection = await authorizeConnection({ clientName: 'Origin test' });
    const response = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${connection.tokens.access_token}`,
        origin: 'https://evil.example',
      },
      body: '{}',
    });
    expect(response.status).toBe(403);
  });
});

describe('TaskDock MCP tool semantics', () => {
  it('creates, edits, completes, reopens, notes, steps, schedules and moves tasks visible in TaskDock data', async () => {
    const connection = await authorizeConnection({ clientName: 'Tool journey' });
    const { client } = await connectSdk(connection.tokens.access_token, 'modern');
    const folderResult = await client.callTool({
      name: 'create_folder',
      arguments: { title: 'MCP Journey Folder', idempotencyKey: 'journey-folder' },
    });
    expect(isErrorResult(folderResult)).toBe(false);
    const folder = toolData(folderResult) as { id: string; title: string; status?: string };
    expect(folder.title).toBe('MCP Journey Folder');
    expect(folder).not.toHaveProperty('status');

    const rejectedFolderStatus = await client.callTool({
      name: 'create_folder',
      arguments: {
        title: 'Status should be rejected',
        status: 'DONE',
        idempotencyKey: 'journey-folder-status',
      },
    });
    expect(isErrorResult(rejectedFolderStatus)).toBe(true);
    const listedFolders = toolData(
      await client.callTool({ name: 'list_folders', arguments: {} }),
    ) as { items: Array<Record<string, unknown>> };
    const listedFolder = listedFolders.items.find((item) => item['id'] === folder.id);
    expect(listedFolder).toMatchObject({ id: folder.id, title: 'MCP Journey Folder' });
    expect(listedFolder).not.toHaveProperty('status');

    const created = await client.callTool({
      name: 'create_task',
      arguments: {
        title: 'MCP journey task',
        folderId: folder.id,
        localDate: '2026-12-18',
        idempotencyKey: 'journey-task-create',
      },
    });
    expect(isErrorResult(created)).toBe(false);
    const createdData = toolData(created) as {
      task: {
        id: string;
        referenceId: string;
        status: string;
        version: number;
        parentFolderId: string;
      };
      note: { version: number };
      point: { id: string; localDate: string };
      placement: { id: string };
    };
    expect(createdData.task.status).toBe('TODO');
    expect(createdData.task.parentFolderId).toBe(folder.id);
    expect(createdData.point.localDate).toBe('2026-12-18');
    expect(createdData.task.referenceId).toMatch(/^TASK-\d+$/);

    const replay = await client.callTool({
      name: 'create_task',
      arguments: {
        title: 'MCP journey task',
        folderId: folder.id,
        localDate: '2026-12-18',
        idempotencyKey: 'journey-task-create',
      },
    });
    expect(toolData(replay)).toMatchObject({
      task: { id: createdData.task.id, referenceId: createdData.task.referenceId },
    });
    const search = toolData(
      await client.callTool({
        name: 'search_tasks',
        arguments: { query: 'MCP journey task', folderId: folder.id },
      }),
    ) as { items: Array<{ id: string }>; total: number };
    expect(search.total).toBe(1);
    expect(search.items).toHaveLength(1);
    expect(search.items[0]!.id).toBe(createdData.task.id);

    // Unsupported TaskDock v2 fields are rejected by strict schemas.
    const unsupported = await client.callTool({
      name: 'create_task',
      arguments: { title: 'Priority should fail', priority: 'HIGH' },
    });
    expect(isErrorResult(unsupported)).toBe(true);

    // TaskDock UI/REST data layer sees the task and its schedule.
    const restTask = await ownerApi<{
      task: { id: string; title: string; status: string };
      note: { contentMarkdown: string };
    }>(`/tasks/${createdData.task.id}`);
    expect(restTask.task.title).toBe('MCP journey task');
    expect(restTask.task.status).toBe('TODO');
    const restTasks = await ownerApi<{ items: Array<{ id: string }> }>(
      '/tasks?q=MCP%20journey%20task',
    );
    expect(restTasks.items.some((task) => task.id === createdData.task.id)).toBe(true);

    // Update note using note.version from get_task.
    const detailBefore = toolData(
      await client.callTool({ name: 'get_task', arguments: { taskId: createdData.task.id } }),
    ) as {
      task: { version: number };
      note: { version: number };
      placements: Array<{
        id: string;
        version: number;
        timePoint: { id: string; localDate: string };
      }>;
      folderPath: Array<{ title: string }>;
    };
    expect(detailBefore.folderPath.map((item) => item.title)).toEqual(['MCP Journey Folder']);
    expect(detailBefore.placements).toHaveLength(1);
    const updatedNote = await client.callTool({
      name: 'update_task_note',
      arguments: {
        taskId: createdData.task.id,
        contentMarkdown: 'CONFIDENTIAL-NOTE-BODY',
        baseVersion: detailBefore.note.version,
        idempotencyKey: 'journey-note',
      },
    });
    expect(isErrorResult(updatedNote)).toBe(false);
    expect(toolData(updatedNote)).toMatchObject({ contentMarkdown: 'CONFIDENTIAL-NOTE-BODY' });

    const stepAdded = await client.callTool({
      name: 'add_task_step',
      arguments: {
        taskId: createdData.task.id,
        title: 'First step',
        noteMarkdown: 'step note',
        idempotencyKey: 'journey-step',
      },
    });
    expect(isErrorResult(stepAdded)).toBe(false);
    const step = toolData(stepAdded) as { id: string; version: number; status: string };
    const stepUpdated = await client.callTool({
      name: 'update_task_step',
      arguments: { stepId: step.id, baseVersion: step.version, status: 'DONE' },
    });
    expect(toolData(stepUpdated)).toMatchObject({ id: step.id, status: 'DONE' });

    const event = await client.callTool({
      name: 'create_time_point',
      arguments: { title: 'Before launch', idempotencyKey: 'journey-event' },
    });
    const eventPoint = toolData(event) as { id: string; type: string; title: string };
    expect(eventPoint.type).toBe('EVENT');
    const scheduled = await client.callTool({
      name: 'schedule_task',
      arguments: {
        taskId: createdData.task.id,
        timePointId: eventPoint.id,
        idempotencyKey: 'journey-schedule-event',
      },
    });
    const scheduledData = toolData(scheduled) as {
      placement: { id: string; version: number };
      timePoint: { id: string; type: string };
    };
    expect(scheduledData.timePoint.type).toBe('EVENT');
    const afterSchedule = toolData(
      await client.callTool({ name: 'get_task', arguments: { taskId: createdData.task.id } }),
    ) as {
      placements: Array<{ id: string; version: number }>;
      note: { contentMarkdown: string };
      steps: Array<{ status: string }>;
    };
    expect(afterSchedule.placements).toHaveLength(2);
    expect(afterSchedule.note.contentMarkdown).toBe('CONFIDENTIAL-NOTE-BODY');
    expect(afterSchedule.steps[0]!.status).toBe('DONE');

    const unscheduled = await client.callTool({
      name: 'unschedule_task',
      arguments: {
        placementId: scheduledData.placement.id,
        baseVersion: scheduledData.placement.version,
      },
    });
    expect(isErrorResult(unscheduled)).toBe(false);

    const completed = await client.callTool({
      name: 'update_task',
      arguments: {
        taskId: createdData.task.id,
        baseVersion: createdData.task.version,
        status: 'DONE',
      },
    });
    const completedTask = toolData(completed) as {
      status: string;
      version: number;
      completedAt: string | null;
    };
    expect(completedTask.status).toBe('DONE');
    expect(completedTask.completedAt).not.toBeNull();
    const restCompleted = await ownerApi<{ task: { status: string; completedAt: string | null } }>(
      `/tasks/${createdData.task.id}`,
    );
    expect(restCompleted.task.status).toBe('DONE');
    const reopened = await client.callTool({
      name: 'update_task',
      arguments: {
        taskId: createdData.task.id,
        baseVersion: completedTask.version,
        status: 'TODO',
      },
    });
    expect(toolData(reopened)).toMatchObject({ status: 'TODO', completedAt: null });

    const moved = await client.callTool({
      name: 'move_task',
      arguments: {
        taskId: createdData.task.id,
        targetFolderId: null,
        baseVersion: (toolData(reopened) as { version: number }).version,
      },
    });
    expect(isErrorResult(moved)).toBe(false);
    const movedData = toolData(moved) as { task: { parentFolderId: string | null } };
    expect(movedData.task.parentFolderId).toBeNull();

    await client.close();
  });

  it('keeps different accounts isolated across search, read and write tools', async () => {
    const ownerConnection = await authorizeConnection({ clientName: 'Owner isolation' });
    const otherConnection = await authorizeConnection({
      clientName: 'Second isolation',
      username: 'second',
      password: 'secondpass',
    });
    const ownerSdk = await connectSdk(ownerConnection.tokens.access_token, 'modern');
    const otherSdk = await connectSdk(otherConnection.tokens.access_token, 'modern');

    const otherCreated = await otherSdk.client.callTool({
      name: 'create_task',
      arguments: { title: 'Second-only private task', idempotencyKey: 'second-task' },
    });
    expect(isErrorResult(otherCreated)).toBe(false);
    const otherTaskId = (toolData(otherCreated) as { task: { id: string } }).task.id;

    const otherSearch = toolData(
      await otherSdk.client.callTool({
        name: 'search_tasks',
        arguments: { query: 'Second-only private task' },
      }),
    ) as { total: number };
    expect(otherSearch.total).toBe(1);
    const ownerSearch = toolData(
      await ownerSdk.client.callTool({
        name: 'search_tasks',
        arguments: { query: 'Second-only private task' },
      }),
    ) as { total: number; items: unknown[] };
    expect(ownerSearch.total).toBe(0);
    expect(ownerSearch.items).toHaveLength(0);
    const read = await ownerSdk.client.callTool({
      name: 'get_task',
      arguments: { taskId: otherTaskId },
    });
    expect(isErrorResult(read)).toBe(true);
    expect(firstText(read)).toContain('ENTITY_NOT_FOUND');
    const write = await ownerSdk.client.callTool({
      name: 'update_task',
      arguments: { taskId: otherTaskId, baseVersion: 1, status: 'DONE' },
    });
    expect(isErrorResult(write)).toBe(true);
    expect(firstText(write)).toContain('ENTITY_NOT_FOUND');

    const ownerTask = await ownerSdk.client.callTool({
      name: 'create_task',
      arguments: { title: 'Owner-only private task', idempotencyKey: 'owner-task' },
    });
    expect(isErrorResult(ownerTask)).toBe(false);
    const otherOwnerSearch = toolData(
      await otherSdk.client.callTool({
        name: 'search_tasks',
        arguments: { query: 'Owner-only private task' },
      }),
    ) as { total: number };
    expect(otherOwnerSearch.total).toBe(0);
    await ownerSdk.client.close();
    await otherSdk.client.close();
  });

  it('records redacted security audit events without credentials or task content', async () => {
    const connection = await authorizeConnection({ clientName: 'Audit client' });
    const { client } = await connectSdk(connection.tokens.access_token, 'modern');
    const created = await client.callTool({
      name: 'create_task',
      arguments: { title: 'AUDIT-SECRET-TITLE', idempotencyKey: 'audit-task' },
    });
    const taskId = (toolData(created) as { task: { id: string } }).task.id;
    const detail = toolData(await client.callTool({ name: 'get_task', arguments: { taskId } })) as {
      note: { version: number };
    };
    await client.callTool({
      name: 'update_task_note',
      arguments: {
        taskId,
        contentMarkdown: 'AUDIT-SECRET-NOTE',
        baseVersion: detail.note.version,
      },
    });
    await client.close();
    const events = await store.listMcpAuditEvents(ownerId, 500);
    expect(events.length).toBeGreaterThan(0);
    expect(events.some((event) => event.event === 'mcp.tool_call')).toBe(true);
    expect(events.some((event) => event.event === 'oauth.token_issued')).toBe(true);
    const serialized = JSON.stringify(events);
    for (const secret of [
      'AUDIT-SECRET-TITLE',
      'AUDIT-SECRET-NOTE',
      connection.tokens.access_token,
      connection.tokens.refresh_token,
      '123456',
      swapCode,
      swapTokens.access_token,
      swapTokens.refresh_token,
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });
});

describe('MCP production HTTPS requirement', () => {
  it('refuses MCP/OAuth endpoints when a production deployment only has an HTTP origin', async () => {
    const token = 'test-bootstrap-token-that-is-long-enough-https-check';
    const built = await buildServer({
      store: new MemoryStore(),
      config: {
        nodeEnv: 'production',
        webRoot: '/tmp/devtodo-no-web',
        bootstrapToken: token,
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
      method: 'GET',
      url: '/.well-known/oauth-authorization-server',
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ code: 'MCP_REQUIRES_HTTPS' });
    await built.app.close();
  });

  it('publishes HTTPS metadata and canonical MCP resource when configured', async () => {
    const built = await buildServer({
      store: new MemoryStore(),
      config: {
        nodeEnv: 'production',
        webRoot: '/tmp/devtodo-no-web',
        bootstrapToken: 'test-bootstrap-token-that-is-long-enough-https-meta',
        accessTokenSecret: 'test-access-secret-that-is-long-enough-1234567890',
        refreshTokenPepper: 'test-refresh-pepper-that-is-long-enough-1234567890',
        databaseUrl: 'postgres://devtodo:password@localhost:5432/devtodo',
        devMemoryStore: false,
        appOrigin: 'https://tasks.example.com',
        mcpPublicOrigin: 'https://tasks.example.com',
        corsAllowedOrigins: ['https://tasks.example.com'],
        nativeAllowedOrigins: ['capacitor://localhost', 'https://localhost'],
      },
    });
    const metadata = await built.app.inject({
      method: 'GET',
      url: '/.well-known/oauth-authorization-server',
    });
    expect(metadata.statusCode).toBe(200);
    expect(metadata.json()).toMatchObject({
      issuer: 'https://tasks.example.com',
      authorization_endpoint: 'https://tasks.example.com/oauth/authorize',
      token_endpoint: 'https://tasks.example.com/oauth/token',
    });
    const resource = await built.app.inject({
      method: 'GET',
      url: '/.well-known/oauth-protected-resource/mcp',
    });
    expect(resource.json()).toMatchObject({
      resource: 'https://tasks.example.com/mcp',
      authorization_servers: ['https://tasks.example.com'],
    });
    await built.app.close();
  });
});
