import {
  bearerAuthChallengeResponse,
  createMcpHandler,
  McpServer,
  verifyBearerToken,
  type AuthInfo,
} from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import {
  MCP_READ_SCOPE,
  MCP_WRITE_SCOPE,
  TASKDOCK_MCP_INSTRUCTIONS,
  registerTaskDockTools,
  type TaskDockMcpRuntime,
} from '@devtodo/mcp';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AuthService } from '../auth.js';
import type { Store } from '../store.js';
import type { V2TreeStore } from '../tree-store.js';
import { TreeMcpBackend } from './backend.js';
import {
  MCP_TOKEN_PREFIX,
  OAuthEndpointError,
  validateRedirectUri,
  type McpOAuthService,
  type ValidatedAuthorizeRequest,
} from './oauth.js';

interface McpServerConfig {
  nodeEnv: string;
  appVersion: string;
  appOrigin: string;
  mcpPublicOrigin: string;
  corsAllowedOrigins: string[];
  mcpAccessTokenTtlSeconds: number;
  mcpRefreshTokenTtlDays: number;
  authLoginRateLimit: number;
  httpRequestTimeoutMs: number;
}

interface RateLimiterLike {
  check(
    request: FastifyRequest,
    scope: string,
    username: string | undefined,
    limit: number,
    windowMs: number,
  ): Promise<void>;
}

const AUTHORIZE_PARAM_NAMES = [
  'response_type',
  'client_id',
  'redirect_uri',
  'scope',
  'code_challenge',
  'code_challenge_method',
  'resource',
  'state',
] as const;

const registrationSchema = z.object({
  redirect_uris: z.array(z.string().min(1).max(2000)).min(1).max(10),
  client_name: z.string().trim().min(1).max(200).optional(),
  application_type: z.enum(['web', 'native']).optional(),
  token_endpoint_auth_method: z
    .enum(['none', 'client_secret_basic', 'client_secret_post'])
    .optional(),
  grant_types: z.array(z.string().max(64)).max(8).optional(),
  response_types: z.array(z.string().max(64)).max(8).optional(),
  scope: z.string().max(1000).optional(),
});

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background: #f6f7f9; color: #1f2429; }
  main { max-width: 520px; margin: 8vh auto; padding: 28px; background: #fff; border: 1px solid #dfe3e8; border-radius: 16px; box-shadow: 0 8px 30px rgba(20,30,40,.06); }
  h1 { font-size: 1.35rem; margin: 0 0 12px; }
  h2 { font-size: 1rem; margin: 20px 0 8px; }
  p, li { line-height: 1.55; font-size: .95rem; }
  code { background: #eef1f4; padding: 2px 5px; border-radius: 5px; word-break: break-all; }
  label { display: block; font-size: .9rem; margin: 12px 0 6px; font-weight: 600; }
  input[type=text], input[type=password] { width: 100%; box-sizing: border-box; padding: 10px 12px; border: 1px solid #c8cfd6; border-radius: 10px; font: inherit; }
  button { padding: 10px 16px; border-radius: 10px; border: 1px solid #c8cfd6; background: #fff; font: inherit; cursor: pointer; }
  button.primary { background: #14532d; border-color: #14532d; color: #fff; }
  .actions { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 22px; }
  .notice { padding: 10px 12px; border-radius: 10px; background: #fdecec; color: #8a1c1c; margin: 12px 0; }
  .muted { color: #5c6670; font-size: .85rem; }
  ul { padding-left: 20px; }
</style>
</head>
<body><main>${body}</main></body>
</html>`;
}

function htmlReply(reply: FastifyReply, status: number, title: string, body: string): FastifyReply {
  return reply
    .code(status)
    .header('Content-Type', 'text/html; charset=utf-8')
    .header('Cache-Control', 'no-store')
    .header('Referrer-Policy', 'no-referrer')
    .send(page(title, body));
}

function errorPage(reply: FastifyReply, status: number, message: string): FastifyReply {
  return htmlReply(
    reply,
    status,
    'TaskDock MCP 授权',
    `<h1>无法完成授权</h1><p class="notice">${escapeHtml(message)}</p><p class="muted">请关闭此页面后重新发起连接。</p>`,
  );
}

function formValue(params: URLSearchParams, key: string): string | undefined {
  const value = params.get(key);
  return value === null ? undefined : value;
}

function asFormParams(body: unknown): URLSearchParams {
  if (body instanceof URLSearchParams) return body;
  const params = new URLSearchParams();
  if (body && typeof body === 'object') {
    for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
      if (typeof value === 'string') params.set(key, value);
    }
    return params;
  }
  return params;
}

function authorizeQuery(params: Record<string, string | undefined>): string {
  const query = new URLSearchParams();
  for (const name of AUTHORIZE_PARAM_NAMES) {
    const value = params[name];
    if (value !== undefined) query.set(name, value);
  }
  return query.toString();
}

function appendQuery(uri: string, values: Record<string, string | undefined>): string {
  const url = new URL(uri);
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return url.toString();
}

function hiddenAuthorizeInputs(params: Record<string, string | undefined>): string {
  return AUTHORIZE_PARAM_NAMES.map((name) => {
    const value = params[name];
    return value === undefined
      ? ''
      : `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
  }).join('\n');
}

function secureCookie(service: McpOAuthService): boolean {
  return new URL(service.publicOrigin).protocol === 'https:';
}

function setOAuthCookie(
  reply: FastifyReply,
  service: McpOAuthService,
  name: string,
  value: string,
  maxAge: number,
): void {
  reply.setCookie(name, value, {
    httpOnly: true,
    secure: secureCookie(service),
    sameSite: 'lax',
    path: '/oauth',
    maxAge,
  });
}

function redirectAuthorizeError(
  reply: FastifyReply,
  service: McpOAuthService,
  validation: Extract<
    Awaited<ReturnType<McpOAuthService['validateAuthorizationRequest']>>,
    { ok: false }
  >,
): FastifyReply {
  if (!validation.redirectUri) return errorPage(reply, 400, validation.description);
  return reply.redirect(
    appendQuery(validation.redirectUri, {
      error: validation.error,
      error_description: validation.description,
      state: validation.state,
      iss: service.publicOrigin,
    }),
    302,
  );
}

function renderLoginPage(
  service: McpOAuthService,
  params: Record<string, string | undefined>,
  csrfNonce: string,
  clientName: string,
  message?: string,
): string {
  const csrf = service.csrfTokenFor(csrfNonce);
  return `<h1>登录 TaskDock</h1>
<p><strong>${escapeHtml(clientName)}</strong> 请求以你的 TaskDock 账户连接任务管理 MCP。</p>
${message ? `<p class="notice">${escapeHtml(message)}</p>` : ''}
<form method="post" action="/oauth/authorize/login" autocomplete="on">
${hiddenAuthorizeInputs(params)}
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<label for="username">TaskDock 用户名</label>
<input id="username" name="username" type="text" required maxlength="64" autocomplete="username">
<label for="password">密码</label>
<input id="password" name="password" type="password" required minlength="6" autocomplete="current-password">
<div class="actions"><button class="primary" type="submit">登录并继续</button></div>
</form>
<p class="muted">只会在 TaskDock 本站验证密码；授权不会把密码交给 MCP 客户端。</p>`;
}

function renderConsentPage(
  service: McpOAuthService,
  validation: ValidatedAuthorizeRequest,
  params: Record<string, string | undefined>,
  csrfNonce: string,
  ownerLabel: string,
): string {
  const csrf = service.csrfTokenFor(csrfNonce);
  const scopes = validation.scopes
    .map((scope) => {
      if (scope === MCP_READ_SCOPE)
        return `<li><code>${scope}</code>：查看文件夹、任务、笔记、步骤、时间点和安排</li>`;
      if (scope === MCP_WRITE_SCOPE)
        return `<li><code>${scope}</code>：创建和修改任务、备注、步骤、文件夹和安排（MCP 不提供永久删除）</li>`;
      return `<li><code>${escapeHtml(scope)}</code></li>`;
    })
    .join('\n');
  return `<h1>授权 TaskDock MCP 连接</h1>
<p>已登录为 <strong>${escapeHtml(ownerLabel)}</strong>。客户端 <strong>${escapeHtml(validation.client.clientName)}</strong> 请求访问你的 TaskDock 数据。</p>
<h2>请求的权限</h2>
<ul>${scopes}</ul>
<h2>回调地址</h2>
<p><code>${escapeHtml(validation.redirectUri)}</code></p>
<p class="muted">连接创建后可在 TaskDock 网页端“设置 → 账户与安全 → MCP 连接”中随时撤销。撤销后访问令牌与刷新令牌立即失效。</p>
<form method="post" action="/oauth/authorize/decision">
${hiddenAuthorizeInputs(params)}
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<div class="actions">
<button class="primary" type="submit" name="decision" value="approve">允许访问</button>
<button type="submit" name="decision" value="deny">拒绝</button>
</div>
</form>`;
}

function applyWebResponse(reply: FastifyReply, response: Response): Promise<FastifyReply> {
  return response.text().then((body) => {
    reply.code(response.status);
    response.headers.forEach((value, key) => {
      if (key.toLowerCase() === 'content-length') return;
      reply.header(key, value);
    });
    return reply.send(body);
  });
}

function queryString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

function parseTokenBody(request: FastifyRequest): {
  grantType: string;
  code?: string;
  redirectUri?: string;
  codeVerifier?: string;
  refreshToken?: string;
  resource?: string;
  clientId?: string;
  clientSecret?: string;
  authorizationHeader?: string;
} {
  const params = asFormParams(request.body);
  return {
    grantType: formValue(params, 'grant_type') ?? '',
    code: formValue(params, 'code'),
    redirectUri: formValue(params, 'redirect_uri'),
    codeVerifier: formValue(params, 'code_verifier'),
    refreshToken: formValue(params, 'refresh_token'),
    resource: formValue(params, 'resource'),
    clientId: formValue(params, 'client_id'),
    clientSecret: formValue(params, 'client_secret'),
    authorizationHeader:
      typeof request.headers.authorization === 'string' ? request.headers.authorization : undefined,
  };
}

function parseRevocationBody(request: FastifyRequest): {
  token?: string;
  clientId?: string;
  clientSecret?: string;
  authorizationHeader?: string;
} {
  const params = asFormParams(request.body);
  return {
    token: formValue(params, 'token'),
    clientId: formValue(params, 'client_id'),
    clientSecret: formValue(params, 'client_secret'),
    authorizationHeader:
      typeof request.headers.authorization === 'string' ? request.headers.authorization : undefined,
  };
}

function sendOAuthError(reply: FastifyReply, error: OAuthEndpointError): FastifyReply {
  reply.code(error.status).header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
  for (const [name, value] of Object.entries(error.headers)) reply.header(name, value);
  return reply.send({ error: error.error, error_description: error.description });
}

export interface RegisterMcpRoutesOptions {
  config: McpServerConfig;
  auth: AuthService;
  store: Store;
  tree: V2TreeStore;
  mcpOAuth: McpOAuthService;
  rateLimiter: RateLimiterLike;
  log: (entry: Record<string, unknown>) => void;
}

export function registerMcpRoutes(app: FastifyInstance, options: RegisterMcpRoutesOptions): void {
  const { config, mcpOAuth } = options;
  const backend = new TreeMcpBackend(options.tree);
  const mcpHandler = createMcpHandler(
    (ctx) => {
      const authInfo = ctx.authInfo;
      const ownerId = authInfo?.extra?.['ownerId'];
      const connectionId = authInfo?.extra?.['connectionId'];
      if (typeof ownerId !== 'string' || typeof connectionId !== 'string')
        throw new Error('MCP authentication context is missing');
      const requestId = ctx.requestInfo?.headers.get('x-request-id') ?? null;
      const runtime: TaskDockMcpRuntime = {
        ownerId,
        connectionId,
        scopes: authInfo?.scopes ?? [],
        backend,
        audit: async (event) => {
          await mcpOAuth.audit({
            ownerId,
            clientId: authInfo?.clientId ?? null,
            connectionId,
            event: 'mcp.tool_call',
            toolName: event.tool,
            outcome: event.outcome,
            requestId,
          });
        },
      };
      const server = new McpServer(
        { name: 'taskdock', version: config.appVersion },
        {
          instructions: TASKDOCK_MCP_INSTRUCTIONS,
          maxToolInputElements: 10_000,
        },
      );
      registerTaskDockTools(server, runtime);
      return server;
    },
    {
      legacy: 'stateless',
      onerror: (error) => options.log({ event: 'mcp.handler_error', message: error.message }),
      logger: {
        debug: () => undefined,
        warn: (...args: unknown[]) =>
          options.log({ event: 'mcp.sdk_warn', message: args.map(String).join(' ') }),
      },
    },
  );
  const nodeHandler = toNodeHandler(mcpHandler);
  const allowedOrigins = new Set(
    [config.appOrigin, config.mcpPublicOrigin, ...config.corsAllowedOrigins].flatMap((origin) => {
      try {
        return [new URL(origin).origin];
      } catch {
        return [];
      }
    }),
  );
  const resourceMetadataUrl = mcpOAuth.protectedResourceMetadataUrl;
  const canonicalResource = new URL(mcpOAuth.canonicalResource);
  const verifier = {
    verifyAccessToken: (token: string) =>
      token.startsWith(MCP_TOKEN_PREFIX)
        ? mcpOAuth.verifyMcpToken(token)
        : mcpOAuth.verifyAccessToken(token),
  };

  app.register(async (mcp) => {
    mcp.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: 16_384 },
      (_request, body, done) => {
        try {
          done(null, new URLSearchParams(String(body)));
        } catch (error) {
          done(error instanceof Error ? error : new Error('invalid form body'), undefined);
        }
      },
    );

    mcp.addHook('onRequest', async (request, reply) => {
      if (!mcpOAuth.requiresHttps()) return;
      return reply.code(503).send({
        code: 'MCP_REQUIRES_HTTPS',
        message: 'MCP 授权与 Streamable HTTP 端点在生产环境要求 HTTPS APP_ORIGIN/MCP_PUBLIC_ORIGIN',
      });
    });

    mcp.addHook('onClose', async () => {
      await mcpHandler.close();
    });

    mcp.get('/.well-known/oauth-protected-resource', async (_request, reply) => {
      reply.header('Access-Control-Allow-Origin', '*');
      reply.header('Cache-Control', 'public, max-age=300');
      return mcpOAuth.protectedResourceMetadata();
    });
    mcp.get('/.well-known/oauth-protected-resource/mcp', async (_request, reply) => {
      reply.header('Access-Control-Allow-Origin', '*');
      reply.header('Cache-Control', 'public, max-age=300');
      return mcpOAuth.protectedResourceMetadata();
    });
    mcp.get('/.well-known/oauth-authorization-server', async (_request, reply) => {
      reply.header('Access-Control-Allow-Origin', '*');
      reply.header('Cache-Control', 'public, max-age=300');
      return mcpOAuth.authorizationServerMetadata();
    });

    mcp.post('/oauth/register', async (request, reply) => {
      try {
        await options.rateLimiter.check(request, 'mcp_register', undefined, 30, 15 * 60_000);
        const parsed = registrationSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({
            error: 'invalid_client_metadata',
            error_description: '动态客户端注册参数无效',
          });
        }
        const input = parsed.data;
        if (
          input.application_type === 'native' &&
          input.redirect_uris.some((uri) => !validateRedirectUri(uri))
        ) {
          return reply.code(400).send({
            error: 'invalid_redirect_uri',
            error_description: '原生客户端只允许 HTTPS 或 localhost 回环回调地址',
          });
        }
        if (input.redirect_uris.some((uri) => !validateRedirectUri(uri))) {
          return reply.code(400).send({
            error: 'invalid_redirect_uri',
            error_description: '回调地址必须使用 HTTPS，或 HTTP localhost/127.0.0.1/[::1]',
          });
        }
        if (
          input.grant_types &&
          (input.grant_types.length === 0 ||
            input.grant_types.some(
              (grant) => grant !== 'authorization_code' && grant !== 'refresh_token',
            ) ||
            !input.grant_types.includes('authorization_code'))
        ) {
          return reply.code(400).send({
            error: 'invalid_client_metadata',
            error_description: '仅支持 authorization_code 与 refresh_token',
          });
        }
        if (
          input.response_types &&
          (input.response_types.length !== 1 || input.response_types[0] !== 'code')
        ) {
          return reply.code(400).send({
            error: 'invalid_client_metadata',
            error_description: '仅支持 response_types=code',
          });
        }
        const applicationType =
          input.application_type ??
          (input.redirect_uris.every((uri) => {
            const url = new URL(uri);
            return url.protocol === 'http:';
          })
            ? 'native'
            : 'web');
        const registered = await mcpOAuth.registerClient({
          clientName: input.client_name ?? 'MCP 客户端',
          redirectUris: input.redirect_uris,
          applicationType,
          tokenEndpointAuthMethod: input.token_endpoint_auth_method ?? 'client_secret_basic',
        });
        reply.header('Cache-Control', 'no-store');
        return reply.code(201).send(registered);
      } catch (error) {
        if (error instanceof OAuthEndpointError) return sendOAuthError(reply, error);
        if (error instanceof Error && (error as { code?: string }).code === 'RATE_LIMITED')
          return reply
            .code(429)
            .send({ error: 'invalid_request', error_description: '请求过于频繁' });
        throw error;
      }
    });

    mcp.get('/oauth/authorize', async (request, reply) => {
      const raw = request.query as Record<string, unknown>;
      const params: Record<string, string | undefined> = {};
      for (const name of AUTHORIZE_PARAM_NAMES) params[name] = queryString(raw[name]);
      const validation = await mcpOAuth.validateAuthorizationRequest(params);
      if (!validation.ok) return redirectAuthorizeError(reply, mcpOAuth, validation);
      const ownerId = await mcpOAuth.verifySessionCookie(request.cookies['devtodo_mcp_session']);
      const csrfNonce = mcpOAuth.newCsrfNonce();
      setOAuthCookie(reply, mcpOAuth, 'devtodo_mcp_csrf', csrfNonce, 600);
      if (!ownerId) {
        return htmlReply(
          reply,
          200,
          '登录 TaskDock 以授权 MCP',
          renderLoginPage(mcpOAuth, params, csrfNonce, validation.request.client.clientName),
        );
      }
      let ownerLabel = ownerId;
      try {
        ownerLabel = (await options.store.getUser(ownerId)).username;
      } catch {
        return errorPage(reply, 401, '登录已过期，请重新授权');
      }
      return htmlReply(
        reply,
        200,
        '授权 TaskDock MCP 连接',
        renderConsentPage(mcpOAuth, validation.request, params, csrfNonce, ownerLabel),
      );
    });

    mcp.post('/oauth/authorize/login', async (request, reply) => {
      const form = asFormParams(request.body);
      const nonce = request.cookies['devtodo_mcp_csrf'];
      const csrf = formValue(form, 'csrf');
      if (!mcpOAuth.verifyCsrf(nonce, csrf))
        return errorPage(reply, 400, '表单已过期，请返回重新发起授权');
      const params: Record<string, string | undefined> = {};
      for (const name of AUTHORIZE_PARAM_NAMES) params[name] = formValue(form, name);
      const validation = await mcpOAuth.validateAuthorizationRequest(params);
      if (!validation.ok) return redirectAuthorizeError(reply, mcpOAuth, validation);
      const username = (formValue(form, 'username') ?? '').trim().slice(0, 64);
      const password = formValue(form, 'password') ?? '';
      if (!username || password.length < 6)
        return htmlReply(
          reply,
          400,
          '登录 TaskDock 以授权 MCP',
          renderLoginPage(
            mcpOAuth,
            params,
            nonce!,
            validation.request.client.clientName,
            '请输入用户名和密码',
          ),
        );
      try {
        await options.rateLimiter.check(
          request,
          'mcp_login',
          username,
          config.authLoginRateLimit,
          15 * 60_000,
        );
      } catch (error) {
        if (error instanceof Error && (error as { code?: string }).code === 'RATE_LIMITED')
          return htmlReply(
            reply,
            429,
            '登录 TaskDock 以授权 MCP',
            renderLoginPage(
              mcpOAuth,
              params,
              nonce!,
              validation.request.client.clientName,
              '尝试次数过多，请稍后再试',
            ),
          );
        throw error;
      }
      try {
        const verified = await options.auth.verifyCredentials(username, password);
        await mcpOAuth.audit({
          ownerId: verified.id,
          clientId: validation.request.client.clientId,
          event: 'oauth.login_succeeded',
          outcome: 'ok',
          requestId: request.id,
        });
        const sessionCookie = await mcpOAuth.createSessionCookie(verified.id);
        setOAuthCookie(reply, mcpOAuth, 'devtodo_mcp_session', sessionCookie, 600);
        return reply.redirect(`/oauth/authorize?${authorizeQuery(params)}`, 303);
      } catch (error) {
        const invalid =
          error instanceof Error &&
          (error as { code?: string }).code === 'AUTH_INVALID_CREDENTIALS';
        if (invalid) {
          await mcpOAuth.audit({
            ownerId: null,
            clientId: validation.request.client.clientId,
            event: 'oauth.login_failed',
            outcome: 'error',
            requestId: request.id,
          });
          return htmlReply(
            reply,
            401,
            '登录 TaskDock 以授权 MCP',
            renderLoginPage(
              mcpOAuth,
              params,
              nonce!,
              validation.request.client.clientName,
              '用户名或密码错误',
            ),
          );
        }
        throw error;
      }
    });

    mcp.post('/oauth/authorize/decision', async (request, reply) => {
      const form = asFormParams(request.body);
      const params: Record<string, string | undefined> = {};
      for (const name of AUTHORIZE_PARAM_NAMES) params[name] = formValue(form, name);
      const ownerId = await mcpOAuth.verifySessionCookie(request.cookies['devtodo_mcp_session']);
      if (!ownerId) return reply.redirect(`/oauth/authorize?${authorizeQuery(params)}`, 303);
      if (!mcpOAuth.verifyCsrf(request.cookies['devtodo_mcp_csrf'], formValue(form, 'csrf')))
        return errorPage(reply, 400, '表单已过期，请返回重新发起授权');
      const validation = await mcpOAuth.validateAuthorizationRequest(params);
      if (!validation.ok) return redirectAuthorizeError(reply, mcpOAuth, validation);
      const decision = formValue(form, 'decision');
      if (decision !== 'approve' && decision !== 'deny')
        return errorPage(reply, 400, '授权决定无效');
      if (decision === 'deny') {
        await mcpOAuth.auditAuthorizationDenied(
          { ok: true, request: validation.request },
          ownerId,
          request.id,
        );
        return reply.redirect(
          appendQuery(validation.request.redirectUri, {
            error: 'access_denied',
            error_description: '用户拒绝了授权',
            state: validation.request.state,
            iss: mcpOAuth.publicOrigin,
          }),
          302,
        );
      }
      const code = await mcpOAuth.createAuthorizationCode(validation.request, ownerId);
      return reply.redirect(
        appendQuery(validation.request.redirectUri, {
          code,
          state: validation.request.state,
          iss: mcpOAuth.publicOrigin,
        }),
        302,
      );
    });

    mcp.post('/oauth/token', async (request, reply) => {
      try {
        const result = await mcpOAuth.handleTokenRequest(parseTokenBody(request));
        reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
        return result;
      } catch (error) {
        if (error instanceof OAuthEndpointError) return sendOAuthError(reply, error);
        throw error;
      }
    });

    mcp.post('/oauth/revoke', async (request, reply) => {
      try {
        await mcpOAuth.handleRevocationRequest(parseRevocationBody(request));
        reply.header('Cache-Control', 'no-store');
        return {};
      } catch (error) {
        if (error instanceof OAuthEndpointError) return sendOAuthError(reply, error);
        throw error;
      }
    });

    mcp.all('/mcp', async (request, reply) => {
      const originHeader = request.headers.origin;
      if (typeof originHeader === 'string' && !allowedOrigins.has(originHeader)) {
        await mcpOAuth.audit({
          event: 'mcp.origin_rejected',
          outcome: 'denied',
          requestId: request.id,
        });
        return reply
          .code(403)
          .header('Content-Type', 'application/json')
          .send({
            jsonrpc: '2.0',
            error: { code: -32600, message: 'Invalid Origin header' },
            id: null,
          });
      }
      let authInfo: AuthInfo;
      try {
        authInfo = await verifyBearerToken(request.headers.authorization, {
          verifier,
          resourceMetadataUrl,
          expectedResource: canonicalResource,
        });
      } catch (error) {
        const response = bearerAuthChallengeResponse(error, { resourceMetadataUrl });
        await mcpOAuth.audit({
          event: 'mcp.auth_failed',
          outcome: 'denied',
          requestId: request.id,
        });
        return applyWebResponse(reply, response);
      }
      return nodeHandler(Object.assign(request.raw, { auth: authInfo }), reply.raw, request.body);
    });
  });
}
