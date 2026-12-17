#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  fromJsonSchema,
  McpServer,
  type CallToolResult,
  type JsonSchemaType,
  type StandardSchemaWithJSON,
  type ToolAnnotations,
} from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

const VERSION = '0.1.0';
const SCOPE = 'tasks:read tasks:write';
const CALLBACK_TIMEOUT_MS = 5 * 60_000;

interface StoredTokens {
  accessToken: string;
  refreshToken: string;
  tokenType: string;
  scope: string;
  expiresAt: string;
}

interface StoredConfig {
  serverUrl: string;
  issuer: string;
  resource: string;
  clientId: string;
  clientSecret?: string;
  tokenEndpointAuthMethod: 'none' | 'client_secret_basic' | 'client_secret_post';
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string;
  revocationEndpoint?: string;
  tokens: StoredTokens;
}

interface ProtectedResourceMetadata {
  resource: string;
  authorization_servers: string[];
}

interface AuthServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string;
  revocation_endpoint?: string;
  response_types_supported?: string[];
  grant_types_supported?: string[];
  code_challenge_methods_supported?: string[];
  authorization_response_iss_parameter_supported?: boolean;
  token_endpoint_auth_methods_supported?: string[];
}

interface RegisteredClient {
  client_id: string;
  client_secret?: string;
  token_endpoint_auth_method?: string;
}

interface TokenEndpointResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  token_type?: unknown;
  expires_in?: unknown;
  scope?: unknown;
  error?: unknown;
  error_description?: unknown;
}

function configPath(): string {
  const explicit = process.env['TASKDOCK_MCP_CONFIG'];
  if (explicit) return explicit;
  const base = process.env['XDG_CONFIG_HOME'] || join(homedir(), '.config');
  return join(base, 'taskdock-mcp', 'config.json');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

async function readConfig(): Promise<StoredConfig | undefined> {
  try {
    const raw = await readFile(configPath(), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return undefined;
    const tokens = parsed['tokens'];
    if (
      typeof parsed['serverUrl'] !== 'string' ||
      typeof parsed['issuer'] !== 'string' ||
      typeof parsed['resource'] !== 'string' ||
      typeof parsed['clientId'] !== 'string' ||
      typeof parsed['authorizationEndpoint'] !== 'string' ||
      typeof parsed['tokenEndpoint'] !== 'string' ||
      typeof parsed['registrationEndpoint'] !== 'string' ||
      !isRecord(tokens) ||
      typeof tokens['accessToken'] !== 'string' ||
      typeof tokens['refreshToken'] !== 'string'
    )
      throw new Error(`配置文件格式无效：${configPath()}`);
    return parsed as unknown as StoredConfig;
  } catch (error) {
    if (error instanceof Error && (error as { code?: string }).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function writeConfig(config: StoredConfig): Promise<void> {
  const target = configPath();
  const directory = dirname(target);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, target);
  await chmod(target, 0o600);
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function assertAllowedServerUrl(url: URL): void {
  if (url.protocol === 'https:') return;
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return;
  throw new Error('远程 MCP 服务器必须使用 HTTPS（仅本机回环地址允许 HTTP 测试）');
}

async function fetchJson(url: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(url, {
    ...init,
    headers: {
      accept: 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (!response.ok) {
    const message =
      isRecord(parsed) && typeof parsed['error_description'] === 'string'
        ? parsed['error_description']
        : `HTTP ${response.status}`;
    throw new Error(`请求 ${url} 失败：${message}`);
  }
  return parsed;
}

function normalizeResource(value: string): string {
  return value.replace(/\/+$/, '');
}

async function discover(serverUrl: URL): Promise<{
  resource: string;
  metadata: AuthServerMetadata;
}> {
  assertAllowedServerUrl(serverUrl);
  const origin = serverUrl.origin;
  const pathname = serverUrl.pathname === '/' ? '' : serverUrl.pathname;
  const candidates = [
    `${origin}/.well-known/oauth-protected-resource${pathname}`,
    `${origin}/.well-known/oauth-protected-resource`,
  ];
  let resourceMetadata: ProtectedResourceMetadata | undefined;
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      const parsed = await fetchJson(candidate);
      if (!isRecord(parsed)) continue;
      const resource = stringValue(parsed['resource']);
      const servers = Array.isArray(parsed['authorization_servers'])
        ? parsed['authorization_servers'].filter(
            (value): value is string => typeof value === 'string',
          )
        : [];
      if (!resource || !servers.length) continue;
      resourceMetadata = { resource, authorization_servers: servers };
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!resourceMetadata)
    throw new Error(
      `无法发现 MCP 受保护资源元数据${lastError instanceof Error ? `：${lastError.message}` : ''}`,
    );
  if (normalizeResource(resourceMetadata.resource) !== normalizeResource(serverUrl.href))
    throw new Error('受保护资源元数据中的 resource 与目标 MCP 地址不一致');
  const issuer = resourceMetadata.authorization_servers[0]!;
  assertAllowedServerUrl(new URL(issuer));
  const metadata = await fetchJson(
    `${issuer.replace(/\/+$/, '')}/.well-known/oauth-authorization-server`,
  );
  if (!isRecord(metadata)) throw new Error('授权服务器元数据格式无效');
  if (metadata['issuer'] !== issuer)
    throw new Error('授权服务器元数据 issuer 不匹配（可能的 mix-up 攻击）');
  const authorizationEndpoint = stringValue(metadata['authorization_endpoint']);
  const tokenEndpoint = stringValue(metadata['token_endpoint']);
  const registrationEndpoint = stringValue(metadata['registration_endpoint']);
  if (!authorizationEndpoint || !tokenEndpoint || !registrationEndpoint)
    throw new Error('授权服务器元数据缺少必要端点');
  const responseTypes = metadata['response_types_supported'];
  if (Array.isArray(responseTypes) && !responseTypes.includes('code'))
    throw new Error('授权服务器不支持 authorization code');
  const methods = metadata['code_challenge_methods_supported'];
  if (!Array.isArray(methods) || !methods.includes('S256'))
    throw new Error('授权服务器不支持 PKCE S256，拒绝继续');
  return {
    resource: resourceMetadata.resource,
    metadata: metadata as unknown as AuthServerMetadata,
  };
}

function clientAuthFields(
  config: Pick<StoredConfig, 'clientId' | 'clientSecret' | 'tokenEndpointAuthMethod'>,
  params: URLSearchParams,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (config.clientSecret && config.tokenEndpointAuthMethod === 'client_secret_basic') {
    headers['authorization'] = `Basic ${Buffer.from(
      `${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`,
    ).toString('base64')}`;
    return headers;
  }
  params.set('client_id', config.clientId);
  if (config.clientSecret && config.tokenEndpointAuthMethod === 'client_secret_post')
    params.set('client_secret', config.clientSecret);
  return headers;
}

function tokenRequestFields(
  config: Pick<StoredConfig, 'clientId' | 'clientSecret' | 'tokenEndpointAuthMethod' | 'resource'>,
  form: URLSearchParams,
): {
  body: URLSearchParams;
  headers: Record<string, string>;
} {
  const headers = clientAuthFields(config, form);
  if (config.clientSecret && config.tokenEndpointAuthMethod === 'client_secret_post')
    form.set('client_secret', config.clientSecret);
  const body = new URLSearchParams(form);
  return { body, headers };
}

function parseTokenResponse(
  raw: unknown,
  previousRefreshToken?: string,
): {
  accessToken: string;
  refreshToken: string;
  tokenType: string;
  scope: string;
  expiresIn: number;
} {
  if (!isRecord(raw)) throw new Error('令牌响应格式无效');
  const response = raw as TokenEndpointResponse;
  if (typeof response.error === 'string')
    throw new Error(`授权服务器拒绝：${response.error_description ?? response.error}`);
  const accessToken = stringValue(response.access_token);
  const refreshToken = stringValue(response.refresh_token) ?? previousRefreshToken;
  const expiresIn =
    typeof response.expires_in === 'number' && Number.isFinite(response.expires_in)
      ? response.expires_in
      : 900;
  const tokenType = stringValue(response.token_type) ?? 'Bearer';
  const scope = stringValue(response.scope) ?? SCOPE;
  if (!accessToken || !refreshToken) throw new Error('令牌响应缺少 access_token 或 refresh_token');
  return { accessToken, refreshToken, tokenType, scope, expiresIn };
}

function openBrowser(url: string): void {
  const platform = process.platform;
  const command = platform === 'darwin' ? 'open' : platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    /* The printed URL still lets the user open it manually. */
  }
}

/**
 * Fixed-port callback flow: bind one listener and reuse its port for redirect_uri.
 */
async function performLogin(args: string[]): Promise<void> {
  const existing = await readConfig().catch(() => undefined);
  const urlIndex = args.indexOf('--url');
  const urlValue =
    (urlIndex >= 0 ? args[urlIndex + 1] : undefined) ??
    process.env['TASKDOCK_MCP_URL'] ??
    existing?.serverUrl;
  if (!urlValue) throw new Error('用法：taskdock-mcp login --url <https://your-taskdock>/mcp>');
  const serverUrl = new URL(urlValue);
  assertAllowedServerUrl(serverUrl);
  const noBrowser = args.includes('--no-browser');
  const discovered = await discover(serverUrl);
  const metadata = discovered.metadata;
  let redirectUri = '';
  let callbackServer!: ReturnType<typeof createServer>;
  await new Promise<void>((resolve, reject) => {
    callbackServer = createServer();
    callbackServer.once('error', reject);
    callbackServer.listen(0, '127.0.0.1', () => resolve());
  });
  const address = callbackServer.address();
  if (!address || typeof address === 'string') throw new Error('无法监听本地回调端口');
  redirectUri = `http://127.0.0.1:${address.port}/callback`;
  const registrationPromise = fetchJson(metadata.registration_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'TaskDock MCP CLI',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      application_type: 'native',
    }),
  });
  let resolveCallback!: (value: { code: string }) => void;
  let rejectCallback!: (error: Error) => void;
  const callbackPromise = new Promise<{ code: string }>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });
  const verifier = randomBytes(64).toString('base64url');
  const state = randomBytes(24).toString('base64url');
  callbackServer.on('request', (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', redirectUri);
    if (url.pathname !== '/callback') {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('Not found');
      return;
    }
    const send = (status: number, text: string): void => {
      response.writeHead(status, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      response.end(
        `<!doctype html><meta charset="utf-8"><title>TaskDock MCP</title><p>${text}</p>`,
      );
    };
    const error = url.searchParams.get('error');
    if (error) {
      send(400, '授权被拒绝或失败，可以关闭此窗口。');
      rejectCallback(new Error(`授权失败：${url.searchParams.get('error_description') ?? error}`));
      return;
    }
    if (url.searchParams.get('state') !== state) {
      send(400, 'state 校验失败，可以关闭此窗口。');
      rejectCallback(new Error('授权回调 state 不匹配'));
      return;
    }
    const iss = url.searchParams.get('iss');
    if (
      iss !== null
        ? iss !== metadata.issuer
        : metadata.authorization_response_iss_parameter_supported === true
    ) {
      send(400, 'issuer 校验失败，可以关闭此窗口。');
      rejectCallback(new Error('授权回调 issuer 校验失败'));
      return;
    }
    const code = url.searchParams.get('code');
    if (!code) {
      send(400, '缺少授权码，可以关闭此窗口。');
      rejectCallback(new Error('授权回调缺少 code'));
      return;
    }
    send(200, 'TaskDock MCP 已授权，可以关闭此窗口。');
    resolveCallback({ code });
  });
  const timeout = setTimeout(
    () => rejectCallback(new Error('等待浏览器授权超时')),
    CALLBACK_TIMEOUT_MS,
  );
  try {
    const registration = await registrationPromise;
    const registered = registration as unknown as RegisteredClient;
    if (typeof registered.client_id !== 'string')
      throw new Error('动态客户端注册响应缺少 client_id');
    const tokenEndpointAuthMethod =
      registered.token_endpoint_auth_method === 'client_secret_basic' ||
      registered.token_endpoint_auth_method === 'client_secret_post'
        ? registered.token_endpoint_auth_method
        : registered.client_secret
          ? 'client_secret_basic'
          : 'none';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const authorizeUrl = new URL(metadata.authorization_endpoint);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('client_id', registered.client_id);
    authorizeUrl.searchParams.set('redirect_uri', redirectUri);
    authorizeUrl.searchParams.set('scope', SCOPE);
    authorizeUrl.searchParams.set('code_challenge', challenge);
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
    authorizeUrl.searchParams.set('state', state);
    authorizeUrl.searchParams.set('resource', discovered.resource);
    if (noBrowser) {
      process.stdout.write(`TASKDOCK_MCP_AUTHORIZE_URL=${authorizeUrl.toString()}\n`);
    } else {
      process.stderr.write('请在浏览器中完成 TaskDock MCP 授权：\n');
      process.stderr.write(`${authorizeUrl.toString()}\n`);
      openBrowser(authorizeUrl.toString());
    }
    const { code } = await callbackPromise;
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      resource: discovered.resource,
    });
    const clientConfig = {
      clientId: registered.client_id,
      clientSecret: registered.client_secret,
      tokenEndpointAuthMethod: tokenEndpointAuthMethod as StoredConfig['tokenEndpointAuthMethod'],
      resource: discovered.resource,
    };
    const { body, headers } = tokenRequestFields(clientConfig, form);
    const tokenRaw = await fetchJson(metadata.token_endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        ...headers,
      },
      body,
    });
    const tokens = parseTokenResponse(tokenRaw);
    const config: StoredConfig = {
      serverUrl: normalizeResource(serverUrl.href),
      issuer: metadata.issuer,
      resource: discovered.resource,
      clientId: registered.client_id,
      ...(registered.client_secret ? { clientSecret: registered.client_secret } : {}),
      tokenEndpointAuthMethod: clientConfig.tokenEndpointAuthMethod,
      authorizationEndpoint: metadata.authorization_endpoint,
      tokenEndpoint: metadata.token_endpoint,
      registrationEndpoint: metadata.registration_endpoint,
      ...(metadata.revocation_endpoint ? { revocationEndpoint: metadata.revocation_endpoint } : {}),
      tokens: {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        tokenType: tokens.tokenType,
        scope: tokens.scope,
        expiresAt: new Date(Date.now() + Math.max(30, tokens.expiresIn - 30) * 1000).toISOString(),
      },
    };
    await writeConfig(config);
    process.stdout.write(`已保存 TaskDock MCP 连接配置：${configPath()}\n`);
  } finally {
    clearTimeout(timeout);
    callbackServer.close();
  }
}

let refreshFlight: Promise<void> | null = null;

async function refreshTokens(config: StoredConfig): Promise<void> {
  if (refreshFlight) return refreshFlight;
  refreshFlight = (async () => {
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: config.tokens.refreshToken,
      resource: config.resource,
    });
    const { body, headers } = tokenRequestFields(config, form);
    const raw = await fetchJson(config.tokenEndpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        ...headers,
      },
      body,
    });
    const tokens = parseTokenResponse(raw, config.tokens.refreshToken);
    config.tokens = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      tokenType: tokens.tokenType,
      scope: tokens.scope,
      expiresAt: new Date(Date.now() + Math.max(30, tokens.expiresIn - 30) * 1000).toISOString(),
    };
    await writeConfig(config);
  })().finally(() => {
    refreshFlight = null;
  });
  return refreshFlight;
}

async function ensureAccessToken(config: StoredConfig, forceRefresh = false): Promise<string> {
  const expiresAt = Date.parse(config.tokens.expiresAt);
  if (!forceRefresh && Number.isFinite(expiresAt) && expiresAt > Date.now() + 5_000)
    return config.tokens.accessToken;
  await refreshTokens(config);
  return config.tokens.accessToken;
}

function registerRemoteTool(
  server: McpServer,
  remoteClient: Client,
  tool: {
    name: string;
    title?: string;
    description?: string;
    inputSchema: unknown;
    annotations?: ToolAnnotations;
  },
): void {
  const schema = fromJsonSchema(tool.inputSchema as JsonSchemaType) as StandardSchemaWithJSON;
  type Register = (
    name: string,
    config: {
      title?: string;
      description?: string;
      inputSchema: StandardSchemaWithJSON;
      annotations?: ToolAnnotations;
    },
    cb: (args: unknown) => Promise<CallToolResult>,
  ) => unknown;
  (server.registerTool.bind(server) as unknown as Register)(
    tool.name,
    {
      ...(tool.title ? { title: tool.title } : {}),
      ...(tool.description ? { description: tool.description } : {}),
      inputSchema: schema,
      ...(tool.annotations ? { annotations: tool.annotations } : {}),
    },
    async (args) => {
      try {
        const result = await remoteClient.callTool({
          name: tool.name,
          arguments: isRecord(args) ? args : {},
        });
        return {
          ...(result.content ? { content: result.content } : {}),
          ...(result.isError !== undefined ? { isError: result.isError } : {}),
          ...(result.structuredContent !== undefined
            ? { structuredContent: result.structuredContent }
            : {}),
        } as CallToolResult;
      } catch {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'TaskDock MCP request failed. Check the connection or run `taskdock-mcp login` again.',
            },
          ],
        };
      }
    },
  );
}

async function listAllRemoteTools(remoteClient: Client) {
  const tools = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const result = await remoteClient.listTools(cursor ? { cursor } : undefined);
    tools.push(...result.tools);
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  return tools;
}

async function stdioCommand(args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    process.stderr.write(
      '用法：taskdock-mcp [stdio]（先运行 taskdock-mcp login --url <MCP URL>）\n',
    );
    return;
  }
  const config = await readConfig();
  if (!config) {
    throw new Error(
      `未找到 TaskDock MCP 配置（${configPath()}）。请先运行 taskdock-mcp login --url <https://your-taskdock>/mcp`,
    );
  }
  const remoteClient = new Client(
    { name: 'taskdock-mcp-stdio', version: VERSION },
    { versionNegotiation: { mode: 'auto' } },
  );
  const transport = new StreamableHTTPClientTransport(new URL(config.serverUrl), {
    authProvider: {
      token: () => ensureAccessToken(config),
      onUnauthorized: async () => {
        await ensureAccessToken(config, true);
      },
    },
  });
  await remoteClient.connect(transport);
  const remoteTools = await listAllRemoteTools(remoteClient);
  const instructions = remoteClient.getInstructions();
  const handle = serveStdio(
    () => {
      const server = new McpServer(
        { name: 'taskdock-mcp-stdio', version: VERSION },
        {
          ...(instructions ? { instructions } : {}),
          maxToolInputElements: 10_000,
        },
      );
      for (const tool of remoteTools) registerRemoteTool(server, remoteClient, tool);
      return server;
    },
    {
      legacy: 'serve',
    },
  );
  const shutdown = (): void => {
    void handle.close().finally(() => remoteClient.close().catch(() => undefined));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  await new Promise<void>((resolve) => {
    process.stdin.once('end', () => resolve());
    process.stdin.once('close', () => resolve());
  });
  await handle.close().catch(() => undefined);
  await remoteClient.close().catch(() => undefined);
}

async function statusCommand(): Promise<void> {
  const config = await readConfig();
  if (!config) {
    process.stdout.write('未登录（未找到 TaskDock MCP 配置）\n');
    return;
  }
  process.stdout.write(
    [
      `服务器：${config.serverUrl}`,
      `客户端：${config.clientId}`,
      `授权范围：${config.tokens.scope}`,
      `访问令牌到期：${config.tokens.expiresAt}`,
      `刷新令牌：已保存（不显示）`,
      `配置文件：${configPath()}`,
    ].join('\n') + '\n',
  );
}

async function logoutCommand(): Promise<void> {
  const config = await readConfig();
  if (!config) {
    process.stdout.write('未登录\n');
    return;
  }
  if (config.revocationEndpoint) {
    try {
      const form = new URLSearchParams({
        token: config.tokens.refreshToken,
        token_type_hint: 'refresh_token',
      });
      const { body, headers } = tokenRequestFields(config, form);
      await fetchJson(config.revocationEndpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          ...headers,
        },
        body,
      });
    } catch (error) {
      process.stderr.write(
        `远端撤销失败：${error instanceof Error ? error.message : '未知错误'}\n`,
      );
    }
  }
  try {
    await unlink(configPath());
  } catch {
    /* already gone */
  }
  process.stdout.write('已撤销并删除本地 TaskDock MCP 配置\n');
}

function usage(): void {
  process.stdout.write(
    [
      'TaskDock MCP CLI',
      '',
      '用法：',
      '  taskdock-mcp login --url <MCP URL> [--no-browser]  通过浏览器 OAuth 2.1 PKCE 登录',
      '  taskdock-mcp [stdio]                              作为本地 stdio MCP 桥接到 TaskDock',
      '  taskdock-mcp status                               查看连接状态（不显示令牌）',
      '  taskdock-mcp logout                               撤销连接并删除本地配置',
      '',
      '环境变量：',
      '  TASKDOCK_MCP_URL     默认 MCP 地址（例如 https://taskdock.example.com/mcp）',
      '  TASKDOCK_MCP_CONFIG  自定义配置文件路径',
      '',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === 'stdio') {
    await stdioCommand(rest);
    return;
  }
  if (command === 'login') {
    await performLogin(rest);
    return;
  }
  if (command === 'status') {
    await statusCommand();
    return;
  }
  if (command === 'logout') {
    await logoutCommand();
    return;
  }
  if (command === '--help' || command === '-h' || command === 'help') {
    usage();
    return;
  }
  usage();
  process.exitCode = 2;
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
