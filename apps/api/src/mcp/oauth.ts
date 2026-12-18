import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { MCP_READ_SCOPE, MCP_SCOPES, MCP_WRITE_SCOPE, type McpScope } from '@devtodo/mcp';
import { uuidv7, type McpTokenDto } from '@devtodo/contracts';
import { DomainError } from '@devtodo/domain';
import { OAuthError, OAuthErrorCode, type AuthInfo } from '@modelcontextprotocol/server';
import { jwtVerify, SignJWT } from 'jose';
import type {
  McpAccessTokenRecord,
  McpAuditEventRecord,
  McpAuthCodeRecord,
  McpConnectionRecord,
  McpOAuthClientRecord,
  Store,
} from '../store.js';

export const MCP_RESOURCE_PATH = '/mcp';
export const MCP_AUTH_CODE_TTL_MS = 120_000;
export const MCP_OAUTH_SESSION_TTL_MS = 10 * 60_000;
export const MCP_CSRF_COOKIE_TTL_SECONDS = 600;
export const MCP_TOKEN_PREFIX = 'tdm_';
export const MCP_TOKEN_DEFAULT_TTL_DAYS = 90;
export const MCP_TOKEN_MAX_TTL_DAYS = 365;
export const MCP_TOKEN_MAX_NAME_LENGTH = 120;

export interface McpTokenCreateInput {
  name: string;
  scopes?: McpScope[];
  expiresInDays?: number;
}

export interface McpTokenCreateResult {
  token: string;
  item: McpTokenDto;
}

export interface McpOAuthConfig {
  nodeEnv: string;
  appOrigin: string;
  mcpPublicOrigin: string;
  accessTokenSecret: string;
  mcpAccessTokenTtlSeconds: number;
  mcpRefreshTokenTtlDays: number;
}

export interface McpAuditInput {
  ownerId?: string | null;
  clientId?: string | null;
  connectionId?: string | null;
  event: string;
  toolName?: string | null;
  outcome: 'ok' | 'error' | 'denied';
  requestId?: string | null;
}

export class OAuthEndpointError extends DomainError {
  readonly description: string;
  readonly status: number;
  readonly headers: Record<string, string>;
  constructor(
    readonly error: string,
    description: string,
    status = 400,
    headers: Record<string, string> = {},
  ) {
    super('VALIDATION_FAILED', description);
    this.name = 'OAuthEndpointError';
    this.description = description;
    this.status = status;
    this.headers = headers;
  }
}

export interface ValidatedAuthorizeRequest {
  client: McpOAuthClientRecord;
  redirectUri: string;
  scopes: McpScope[];
  scope: string;
  codeChallenge: string;
  resource: string;
  state: string | undefined;
}

export type AuthorizeValidationResult =
  | { ok: true; request: ValidatedAuthorizeRequest }
  | {
      ok: false;
      error: string;
      description: string;
      redirectUri?: string;
      state?: string;
    };

export interface McpClientRegistrationInput {
  clientName: string;
  redirectUris: string[];
  applicationType: 'web' | 'native';
  tokenEndpointAuthMethod: 'none' | 'client_secret_basic' | 'client_secret_post';
}

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

export interface McpConnectionDto {
  id: string;
  clientId: string;
  clientName: string;
  name: string;
  scopes: string[];
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

interface ParsedClientAuth {
  client: McpOAuthClientRecord;
  method: 'none' | 'client_secret_basic' | 'client_secret_post';
}

interface TokenRequestBody {
  grantType: string;
  code?: string;
  redirectUri?: string;
  codeVerifier?: string;
  refreshToken?: string;
  resource?: string;
  clientId?: string;
  clientSecret?: string;
  authorizationHeader?: string;
}

interface AccessTokenClaims {
  ownerId: string;
  clientId: string;
  connectionId: string;
  scopes: McpScope[];
  exp: number;
}

function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

function hashToken(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

export function validateRedirectUri(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2000) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return isLoopbackHostname(url.hostname);
  return false;
}

function parseScopes(value: string | undefined): McpScope[] | null {
  const requested = (value ?? '').split(/\s+/).filter(Boolean);
  if (!requested.length) return [MCP_READ_SCOPE];
  const scopes: McpScope[] = [];
  for (const scope of requested) {
    if (!MCP_SCOPES.includes(scope as McpScope)) return null;
    if (!scopes.includes(scope as McpScope)) scopes.push(scope as McpScope);
  }
  return scopes;
}

function normalizeMcpTokenScopes(value: readonly string[] | undefined): McpScope[] {
  const requested = value?.length ? [...new Set(value)] : [MCP_READ_SCOPE];
  if (requested.some((scope) => !MCP_SCOPES.includes(scope as McpScope)))
    throw new DomainError('VALIDATION_FAILED', 'MCP 令牌权限无效');
  if (requested.includes(MCP_WRITE_SCOPE) && !requested.includes(MCP_READ_SCOPE))
    throw new DomainError('VALIDATION_FAILED', '写入权限必须同时包含 tasks:read');
  return requested.includes(MCP_WRITE_SCOPE) ? [MCP_READ_SCOPE, MCP_WRITE_SCOPE] : [MCP_READ_SCOPE];
}

function validStoredMcpTokenScopes(value: readonly string[]): McpScope[] | null {
  const scopes = [...new Set(value)];
  if (!scopes.length || scopes.some((scope) => !MCP_SCOPES.includes(scope as McpScope)))
    return null;
  if (!scopes.includes(MCP_READ_SCOPE)) return null;
  return scopes.includes(MCP_WRITE_SCOPE) ? [MCP_READ_SCOPE, MCP_WRITE_SCOPE] : [MCP_READ_SCOPE];
}

function mcpTokenDto(record: McpAccessTokenRecord): McpTokenDto {
  return {
    id: record.id,
    name: record.name,
    scopes: [...record.scopes],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    expiresAt: record.expiresAt,
    lastUsedAt: record.lastUsedAt,
    revokedAt: record.revokedAt,
  };
}

export class McpOAuthService {
  private readonly issuer: string;
  private readonly resourceUrl: string;
  private readonly secret: Uint8Array;
  private readonly csrfSecret: string;
  private readonly lastUsedWrites = new Map<string, number>();

  constructor(
    private readonly store: Store,
    private readonly config: McpOAuthConfig,
    private readonly options: {
      now?: () => number;
      log?: (event: Record<string, unknown>) => void;
    } = {},
  ) {
    let origin: URL;
    try {
      origin = new URL(config.mcpPublicOrigin);
    } catch {
      throw new Error('MCP_PUBLIC_ORIGIN must be an absolute HTTP or HTTPS origin');
    }
    this.issuer = origin.origin;
    this.resourceUrl = `${this.issuer}${MCP_RESOURCE_PATH}`;
    this.secret = new TextEncoder().encode(config.accessTokenSecret);
    this.csrfSecret = config.accessTokenSecret;
  }

  get publicOrigin(): string {
    return this.issuer;
  }

  get canonicalResource(): string {
    return this.resourceUrl;
  }

  get protectedResourceMetadataUrl(): string {
    return `${this.issuer}/.well-known/oauth-protected-resource${MCP_RESOURCE_PATH}`;
  }

  get authCodeTtlMs(): number {
    return MCP_AUTH_CODE_TTL_MS;
  }

  requiresHttps(): boolean {
    return this.config.nodeEnv === 'production' && new URL(this.issuer).protocol !== 'https:';
  }

  protectedResourceMetadata(): Record<string, unknown> {
    return {
      resource: this.resourceUrl,
      authorization_servers: [this.issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: [...MCP_SCOPES],
      resource_name: 'TaskDock',
    };
  }

  authorizationServerMetadata(): Record<string, unknown> {
    return {
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}/oauth/authorize`,
      token_endpoint: `${this.issuer}/oauth/token`,
      registration_endpoint: `${this.issuer}/oauth/register`,
      revocation_endpoint: `${this.issuer}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
      revocation_endpoint_auth_methods_supported: [
        'none',
        'client_secret_basic',
        'client_secret_post',
      ],
      scopes_supported: [...MCP_SCOPES],
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: false,
    };
  }

  async registerClient(input: McpClientRegistrationInput): Promise<Record<string, unknown>> {
    const now = new Date(this.now()).toISOString();
    const clientId = `tdc_${randomToken(18)}`;
    const authMethod = input.tokenEndpointAuthMethod;
    const rawSecret = authMethod === 'none' ? null : `tds_${randomToken(32)}`;
    const record: McpOAuthClientRecord = {
      clientId,
      clientName: input.clientName,
      redirectUris: [...new Set(input.redirectUris)],
      applicationType: input.applicationType,
      tokenEndpointAuthMethod: authMethod,
      clientSecretHash: rawSecret ? hashToken(rawSecret) : null,
      createdAt: now,
      updatedAt: now,
    };
    await this.store.withMutation(async () => this.store.createMcpOAuthClient(record));
    await this.audit({
      clientId,
      event: 'oauth.client_registered',
      outcome: 'ok',
    });
    return {
      client_id: clientId,
      ...(rawSecret ? { client_secret: rawSecret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: Math.floor(this.now() / 1000),
      client_name: record.clientName,
      redirect_uris: record.redirectUris,
      application_type: record.applicationType,
      token_endpoint_auth_method: record.tokenEndpointAuthMethod,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    };
  }

  async validateAuthorizationRequest(
    raw: Record<string, string | undefined>,
  ): Promise<AuthorizeValidationResult> {
    const clientId = raw.client_id;
    const redirectUri = raw.redirect_uri;
    const state = raw.state;
    if (!clientId || !redirectUri)
      return { ok: false, error: 'invalid_request', description: '缺少 client_id 或 redirect_uri' };
    const client = await this.store.findMcpOAuthClient(clientId);
    if (!client) return { ok: false, error: 'invalid_client', description: 'OAuth 客户端不存在' };
    if (!client.redirectUris.includes(redirectUri))
      return { ok: false, error: 'invalid_request', description: 'redirect_uri 未注册' };
    if (raw.response_type !== 'code')
      return {
        ok: false,
        error: 'unsupported_response_type',
        description: '仅支持 response_type=code',
        redirectUri,
        state,
      };
    const codeChallenge = raw.code_challenge;
    const method = raw.code_challenge_method;
    if (!codeChallenge || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge) || method !== 'S256')
      return {
        ok: false,
        error: 'invalid_request',
        description: '必须使用 PKCE S256 code_challenge',
        redirectUri,
        state,
      };
    const scopes = parseScopes(raw.scope);
    if (!scopes)
      return {
        ok: false,
        error: 'invalid_scope',
        description: `仅支持 ${MCP_SCOPES.join(' ')}`,
        redirectUri,
        state,
      };
    const resource = raw.resource ?? this.resourceUrl;
    if (resource !== this.resourceUrl)
      return {
        ok: false,
        error: 'invalid_target',
        description: 'resource 不是本 MCP 服务',
        redirectUri,
        state,
      };
    return {
      ok: true,
      request: {
        client,
        redirectUri,
        scopes,
        scope: scopes.join(' '),
        codeChallenge,
        resource,
        state,
      },
    };
  }

  async createSessionCookie(ownerId: string): Promise<string> {
    const nowSeconds = Math.floor(this.now() / 1000);
    return new SignJWT({ tokenType: 'mcp_oauth_session' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(ownerId)
      .setIssuedAt(nowSeconds)
      .setExpirationTime(nowSeconds + MCP_OAUTH_SESSION_TTL_MS / 1000)
      .sign(this.secret);
  }

  async verifySessionCookie(token: string | undefined): Promise<string | undefined> {
    if (!token) return undefined;
    try {
      const { payload } = await jwtVerify(token, this.secret, { algorithms: ['HS256'] });
      if (payload.tokenType !== 'mcp_oauth_session' || typeof payload.sub !== 'string')
        return undefined;
      await this.store.getUserRecord(payload.sub);
      return payload.sub;
    } catch {
      return undefined;
    }
  }

  csrfTokenFor(nonce: string): string {
    return createHmac('sha256', this.csrfSecret)
      .update(`taskdock-mcp-csrf:${nonce}`)
      .digest('base64url');
  }

  verifyCsrf(nonce: string | undefined, token: string | undefined): boolean {
    if (!nonce || !token) return false;
    return safeEqual(this.csrfTokenFor(nonce), token);
  }

  newCsrfNonce(): string {
    return randomToken(24);
  }

  async createAuthorizationCode(
    validation: ValidatedAuthorizeRequest,
    ownerId: string,
  ): Promise<string> {
    const rawCode = randomToken(32);
    const now = this.now();
    const code: McpAuthCodeRecord = {
      id: uuidv7(),
      codeHash: hashToken(rawCode),
      clientId: validation.client.clientId,
      ownerId,
      redirectUri: validation.redirectUri,
      scopes: [...validation.scopes],
      codeChallenge: validation.codeChallenge,
      resource: validation.resource,
      connectionName: validation.client.clientName,
      expiresAt: new Date(now + MCP_AUTH_CODE_TTL_MS).toISOString(),
      usedAt: null,
      createdAt: new Date(now).toISOString(),
    };
    await this.store.withMutation(async () => this.store.createMcpAuthCode(code));
    await this.audit({
      ownerId,
      clientId: validation.client.clientId,
      event: 'oauth.authorization_approved',
      outcome: 'ok',
    });
    return rawCode;
  }

  async auditAuthorizationDenied(
    validation: AuthorizeValidationResult,
    ownerId: string | undefined,
    requestId?: string | null,
  ): Promise<void> {
    await this.audit({
      ownerId: ownerId ?? null,
      clientId: validation.ok ? validation.request.client.clientId : null,
      event: 'oauth.authorization_denied',
      outcome: 'denied',
      requestId,
    });
  }

  private async authenticateClient(input: {
    authorizationHeader?: string;
    clientId?: string;
    clientSecret?: string;
  }): Promise<ParsedClientAuth> {
    let clientId = input.clientId?.trim();
    let clientSecret = input.clientSecret;
    let methodUsed: 'none' | 'client_secret_basic' | 'client_secret_post' = 'none';
    const header = input.authorizationHeader?.trim();
    if (header) {
      const match = /^Basic\s+(.+)$/i.exec(header);
      if (!match) {
        throw new OAuthEndpointError('invalid_client', '客户端认证方式无效', 401, {
          'WWW-Authenticate': 'Basic realm="TaskDock MCP"',
        });
      }
      let decoded: string;
      try {
        decoded = Buffer.from(match[1] ?? '', 'base64').toString('utf8');
      } catch {
        throw new OAuthEndpointError('invalid_client', 'Basic 认证头无效', 401, {
          'WWW-Authenticate': 'Basic realm="TaskDock MCP"',
        });
      }
      const separator = decoded.indexOf(':');
      if (separator < 0) {
        throw new OAuthEndpointError('invalid_client', 'Basic 认证头无效', 401, {
          'WWW-Authenticate': 'Basic realm="TaskDock MCP"',
        });
      }
      try {
        clientId = decodeURIComponent(decoded.slice(0, separator));
        clientSecret = decodeURIComponent(decoded.slice(separator + 1));
      } catch {
        clientId = decoded.slice(0, separator);
        clientSecret = decoded.slice(separator + 1);
      }
      methodUsed = 'client_secret_basic';
    } else if (clientSecret !== undefined) {
      methodUsed = 'client_secret_post';
    }
    if (!clientId)
      throw new OAuthEndpointError('invalid_client', '缺少 client_id', 401, {
        'WWW-Authenticate': 'Basic realm="TaskDock MCP"',
      });
    const client = await this.store.findMcpOAuthClient(clientId);
    if (!client)
      throw new OAuthEndpointError('invalid_client', '客户端认证失败', 401, {
        'WWW-Authenticate': 'Basic realm="TaskDock MCP"',
      });
    if (client.tokenEndpointAuthMethod === 'none') {
      if (methodUsed !== 'none')
        throw new OAuthEndpointError('invalid_client', '公共客户端不能发送客户端密钥', 401);
      return { client, method: 'none' };
    }
    if (methodUsed !== client.tokenEndpointAuthMethod || !clientSecret || !client.clientSecretHash)
      throw new OAuthEndpointError('invalid_client', '客户端认证失败', 401, {
        'WWW-Authenticate': 'Basic realm="TaskDock MCP"',
      });
    if (!safeEqual(hashToken(clientSecret), client.clientSecretHash))
      throw new OAuthEndpointError('invalid_client', '客户端认证失败', 401, {
        'WWW-Authenticate': 'Basic realm="TaskDock MCP"',
      });
    return { client, method: methodUsed };
  }

  async handleTokenRequest(body: TokenRequestBody): Promise<TokenResponse> {
    if (body.grantType === 'authorization_code') {
      const client = await this.authenticateClient({
        authorizationHeader: body.authorizationHeader,
        clientId: body.clientId,
        clientSecret: body.clientSecret,
      });
      return this.exchangeAuthorizationCode(client.client, body);
    }
    if (body.grantType === 'refresh_token') {
      const client = await this.authenticateClient({
        authorizationHeader: body.authorizationHeader,
        clientId: body.clientId,
        clientSecret: body.clientSecret,
      });
      return this.refresh(client.client, body);
    }
    if (body.grantType === 'client_credentials')
      throw new OAuthEndpointError('unauthorized_client', 'TaskDock MCP 只支持授权码和刷新令牌');
    throw new OAuthEndpointError('unsupported_grant_type', '不支持的 grant_type');
  }

  private requireResource(resource: string | undefined): void {
    if (resource !== undefined && resource !== this.resourceUrl)
      throw new OAuthEndpointError('invalid_target', 'resource 不是本 MCP 服务');
  }

  private async exchangeAuthorizationCode(
    client: McpOAuthClientRecord,
    body: TokenRequestBody,
  ): Promise<TokenResponse> {
    const code = body.code;
    const redirectUri = body.redirectUri;
    const verifier = body.codeVerifier;
    if (!code || !redirectUri || !verifier)
      throw new OAuthEndpointError('invalid_request', '缺少 code、redirect_uri 或 code_verifier');
    if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier))
      throw new OAuthEndpointError('invalid_grant', 'code_verifier 格式无效');
    this.requireResource(body.resource);
    const now = this.now();
    const nowIso = new Date(now).toISOString();
    const outcome = await this.store.withMutation(async () => {
      const record = await this.store.findMcpAuthCodeByHash(hashToken(code));
      if (!record || record.clientId !== client.clientId)
        throw new OAuthEndpointError('invalid_grant', '授权码无效');
      if (record.usedAt)
        return {
          type: 'reuse' as const,
          ownerId: record.ownerId,
          clientId: record.clientId,
        };
      if (new Date(record.expiresAt).getTime() <= now)
        throw new OAuthEndpointError('invalid_grant', '授权码已过期');
      if (record.redirectUri !== redirectUri)
        throw new OAuthEndpointError('invalid_grant', 'redirect_uri 不匹配');
      if (body.resource !== undefined && record.resource !== body.resource)
        throw new OAuthEndpointError('invalid_target', 'resource 不匹配');
      if (!safeEqual(pkceChallenge(verifier), record.codeChallenge))
        throw new OAuthEndpointError('invalid_grant', 'PKCE 校验失败');
      try {
        await this.store.getUserRecord(record.ownerId);
      } catch {
        throw new OAuthEndpointError('invalid_grant', '账户不可用');
      }
      await this.store.markMcpAuthCodeUsed(record.id, nowIso);
      const connection: McpConnectionRecord = {
        id: uuidv7(),
        ownerId: record.ownerId,
        clientId: record.clientId,
        name: record.connectionName,
        scopes: [...record.scopes],
        createdAt: nowIso,
        updatedAt: nowIso,
        lastUsedAt: nowIso,
        revokedAt: null,
      };
      await this.store.createMcpConnection(connection);
      const rawRefresh = randomToken(48);
      await this.store.createMcpRefreshToken({
        id: uuidv7(),
        connectionId: connection.id,
        ownerId: connection.ownerId,
        clientId: connection.clientId,
        tokenHash: hashToken(rawRefresh),
        expiresAt: this.refreshExpiry(now),
        usedAt: null,
        replacedById: null,
        revokedAt: null,
        createdAt: nowIso,
      });
      const access = await this.signAccessToken(connection, now);
      await this.audit({
        ownerId: connection.ownerId,
        clientId: connection.clientId,
        connectionId: connection.id,
        event: 'oauth.token_issued',
        outcome: 'ok',
      });
      const tokens: TokenResponse = {
        access_token: access.token,
        token_type: 'Bearer',
        expires_in: this.config.mcpAccessTokenTtlSeconds,
        refresh_token: rawRefresh,
        scope: connection.scopes.join(' '),
      };
      return { type: 'ok' as const, tokens };
    });
    if (outcome.type === 'reuse') {
      await this.audit({
        ownerId: outcome.ownerId,
        clientId: outcome.clientId,
        event: 'oauth.auth_code_reuse_detected',
        outcome: 'denied',
      });
      throw new OAuthEndpointError('invalid_grant', '授权码已使用');
    }
    return outcome.tokens;
  }

  private async refresh(
    client: McpOAuthClientRecord,
    body: TokenRequestBody,
  ): Promise<TokenResponse> {
    const rawRefresh = body.refreshToken;
    if (!rawRefresh) throw new OAuthEndpointError('invalid_request', '缺少 refresh_token');
    this.requireResource(body.resource);
    const now = this.now();
    const nowIso = new Date(now).toISOString();
    const outcome = await this.store.withMutation(async () => {
      const token = await this.store.findMcpRefreshTokenByHash(hashToken(rawRefresh));
      if (!token || token.clientId !== client.clientId)
        throw new OAuthEndpointError('invalid_grant', '刷新令牌无效');
      const connection = await this.store.getMcpConnection(token.connectionId);
      if (!connection || connection.ownerId !== token.ownerId)
        throw new OAuthEndpointError('invalid_grant', '刷新令牌无效');
      if (token.revokedAt || connection.revokedAt)
        throw new OAuthEndpointError('invalid_grant', '连接已撤销');
      if (token.usedAt) {
        await this.store.revokeMcpConnectionById(connection.id, nowIso);
        return {
          type: 'reuse' as const,
          ownerId: connection.ownerId,
          clientId: connection.clientId,
          connectionId: connection.id,
        };
      }
      if (new Date(token.expiresAt).getTime() <= now)
        throw new OAuthEndpointError('invalid_grant', '刷新令牌已过期');
      try {
        await this.store.getUserRecord(connection.ownerId);
      } catch {
        throw new OAuthEndpointError('invalid_grant', '账户不可用');
      }
      let refreshToken = rawRefresh;
      if (client.tokenEndpointAuthMethod === 'none') {
        const nextRaw = randomToken(48);
        const nextId = uuidv7();
        await this.store.createMcpRefreshToken({
          id: nextId,
          connectionId: connection.id,
          ownerId: connection.ownerId,
          clientId: connection.clientId,
          tokenHash: hashToken(nextRaw),
          expiresAt: this.refreshExpiry(now),
          usedAt: null,
          replacedById: null,
          revokedAt: null,
          createdAt: nowIso,
        });
        await this.store.markMcpRefreshTokenUsed(token.id, nowIso, nextId);
        refreshToken = nextRaw;
      } else {
        await this.store.updateMcpRefreshTokenExpiry(token.id, this.refreshExpiry(now));
      }
      await this.store.updateMcpConnectionLastUsed(connection.id, nowIso);
      const access = await this.signAccessToken(connection, now);
      await this.audit({
        ownerId: connection.ownerId,
        clientId: connection.clientId,
        connectionId: connection.id,
        event: 'oauth.token_refreshed',
        outcome: 'ok',
      });
      const tokens: TokenResponse = {
        access_token: access.token,
        token_type: 'Bearer',
        expires_in: this.config.mcpAccessTokenTtlSeconds,
        refresh_token: refreshToken,
        scope: connection.scopes.join(' '),
      };
      return { type: 'ok' as const, tokens };
    });
    if (outcome.type === 'reuse') {
      await this.audit({
        ownerId: outcome.ownerId,
        clientId: outcome.clientId,
        connectionId: outcome.connectionId,
        event: 'oauth.refresh_token_reuse_detected',
        outcome: 'denied',
      });
      throw new OAuthEndpointError('invalid_grant', '刷新令牌已使用，连接已撤销');
    }
    return outcome.tokens;
  }

  async handleRevocationRequest(body: {
    token?: string;
    clientId?: string;
    clientSecret?: string;
    authorizationHeader?: string;
  }): Promise<void> {
    // RFC 7009 lets public clients revoke with just the token; when client
    // credentials are supplied, enforce that the token belongs to that client.
    const hasClientCredentials = Boolean(
      body.authorizationHeader || body.clientId || body.clientSecret,
    );
    const authenticatedClient = hasClientCredentials
      ? (
          await this.authenticateClient({
            authorizationHeader: body.authorizationHeader,
            clientId: body.clientId,
            clientSecret: body.clientSecret,
          })
        ).client
      : undefined;
    if (!body.token) throw new OAuthEndpointError('invalid_request', '缺少 token');
    const nowIso = new Date(this.now()).toISOString();
    const tokenRecord = await this.store.findMcpRefreshTokenByHash(hashToken(body.token));
    if (tokenRecord) {
      if (authenticatedClient && tokenRecord.clientId !== authenticatedClient.clientId)
        throw new OAuthEndpointError('invalid_client', '令牌不属于该客户端', 401);
      await this.store.withMutation(() =>
        this.store.revokeMcpConnectionById(tokenRecord.connectionId, nowIso),
      );
      await this.audit({
        ownerId: tokenRecord.ownerId,
        clientId: tokenRecord.clientId,
        connectionId: tokenRecord.connectionId,
        event: 'oauth.token_revoked',
        outcome: 'ok',
      });
      return;
    }
    try {
      const claims = await this.readAccessTokenClaims(body.token);
      if (authenticatedClient && claims.clientId !== authenticatedClient.clientId)
        throw new OAuthEndpointError('invalid_client', '令牌不属于该客户端', 401);
      await this.store.withMutation(() =>
        this.store.revokeMcpConnectionById(claims.connectionId, nowIso),
      );
      await this.audit({
        ownerId: claims.ownerId,
        clientId: claims.clientId,
        connectionId: claims.connectionId,
        event: 'oauth.token_revoked',
        outcome: 'ok',
      });
    } catch (error) {
      if (error instanceof OAuthEndpointError) throw error;
      // RFC 7009: unknown/invalid tokens still answer 200 without oracle.
    }
  }

  private refreshExpiry(nowMs: number): string {
    return new Date(nowMs + this.config.mcpRefreshTokenTtlDays * 86_400_000).toISOString();
  }

  private async signAccessToken(
    connection: McpConnectionRecord,
    nowMs: number,
  ): Promise<{ token: string }> {
    const nowSeconds = Math.floor(nowMs / 1000);
    const token = await new SignJWT({
      tokenType: 'mcp_access',
      client_id: connection.clientId,
      connection_id: connection.id,
      scope: connection.scopes.join(' '),
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(this.issuer)
      .setAudience(this.resourceUrl)
      .setSubject(connection.ownerId)
      .setJti(uuidv7())
      .setIssuedAt(nowSeconds)
      .setExpirationTime(nowSeconds + this.config.mcpAccessTokenTtlSeconds)
      .sign(this.secret);
    return { token };
  }

  private async readAccessTokenClaims(token: string): Promise<AccessTokenClaims> {
    let payload: Record<string, unknown>;
    try {
      const verified = await jwtVerify(token, this.secret, {
        algorithms: ['HS256'],
        issuer: this.issuer,
        audience: this.resourceUrl,
      });
      payload = verified.payload;
    } catch {
      throw new OAuthError(OAuthErrorCode.InvalidToken, '访问令牌无效或已过期');
    }
    if (
      payload.tokenType !== 'mcp_access' ||
      typeof payload.sub !== 'string' ||
      typeof payload.client_id !== 'string' ||
      typeof payload.connection_id !== 'string' ||
      typeof payload.scope !== 'string' ||
      typeof payload.exp !== 'number'
    )
      throw new OAuthError(OAuthErrorCode.InvalidToken, '访问令牌无效');
    const scopes = payload.scope.split(/\s+/).filter(Boolean) as McpScope[];
    if (scopes.some((scope) => !MCP_SCOPES.includes(scope)))
      throw new OAuthError(OAuthErrorCode.InvalidToken, '访问令牌权限无效');
    return {
      ownerId: payload.sub,
      clientId: payload.client_id,
      connectionId: payload.connection_id,
      scopes,
      exp: payload.exp,
    };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const claims = await this.readAccessTokenClaims(token);
    const connection = await this.store.getMcpConnection(claims.connectionId);
    if (
      !connection ||
      connection.revokedAt ||
      connection.ownerId !== claims.ownerId ||
      connection.clientId !== claims.clientId
    )
      throw new OAuthError(OAuthErrorCode.InvalidToken, 'MCP 连接不存在或已撤销');
    try {
      await this.store.getUserRecord(claims.ownerId);
    } catch {
      throw new OAuthError(OAuthErrorCode.InvalidToken, '账户不可用');
    }
    const now = this.now();
    const previous = this.lastUsedWrites.get(connection.id) ?? 0;
    if (now - previous > 60_000) {
      this.lastUsedWrites.set(connection.id, now);
      try {
        await this.store.updateMcpConnectionLastUsed(connection.id, new Date(now).toISOString());
      } catch {
        /* last-used tracking is best effort and never blocks a validated token */
      }
    }
    return {
      token,
      clientId: connection.clientId,
      scopes: claims.scopes,
      expiresAt: claims.exp,
      resource: new URL(this.resourceUrl),
      extra: {
        ownerId: claims.ownerId,
        connectionId: connection.id,
        clientName: connection.name,
      },
    };
  }

  async listConnections(ownerId: string): Promise<McpConnectionDto[]> {
    const records = await this.store.listMcpConnections(ownerId);
    const clients = new Map<string, string>();
    for (const record of records)
      if (!clients.has(record.clientId)) {
        const client = await this.store.findMcpOAuthClient(record.clientId);
        clients.set(record.clientId, client?.clientName ?? record.name);
      }
    return records.map((record) => ({
      id: record.id,
      clientId: record.clientId,
      clientName: clients.get(record.clientId) ?? record.name,
      name: record.name,
      scopes: [...record.scopes],
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      lastUsedAt: record.lastUsedAt,
      revokedAt: record.revokedAt,
    }));
  }

  async revokeConnection(
    ownerId: string,
    id: string,
    requestId?: string | null,
  ): Promise<McpConnectionDto> {
    const nowIso = new Date(this.now()).toISOString();
    const connection = await this.store.withMutation(() =>
      this.store.revokeMcpConnection(ownerId, id, nowIso),
    );
    await this.audit({
      ownerId,
      clientId: connection.clientId,
      connectionId: connection.id,
      event: 'oauth.connection_revoked',
      outcome: 'ok',
      requestId,
    });
    const client = await this.store.findMcpOAuthClient(connection.clientId);
    return {
      id: connection.id,
      clientId: connection.clientId,
      clientName: client?.clientName ?? connection.name,
      name: connection.name,
      scopes: [...connection.scopes],
      createdAt: connection.createdAt,
      updatedAt: connection.updatedAt,
      lastUsedAt: connection.lastUsedAt,
      revokedAt: connection.revokedAt,
    };
  }

  async createMcpToken(
    ownerId: string,
    input: McpTokenCreateInput,
    requestId?: string | null,
  ): Promise<McpTokenCreateResult> {
    const name = input.name.trim();
    if (!name || name.length > MCP_TOKEN_MAX_NAME_LENGTH)
      throw new DomainError('VALIDATION_FAILED', 'MCP 令牌名称无效');
    const scopes = normalizeMcpTokenScopes(input.scopes);
    const expiresInDays = input.expiresInDays ?? MCP_TOKEN_DEFAULT_TTL_DAYS;
    if (
      !Number.isInteger(expiresInDays) ||
      expiresInDays < 1 ||
      expiresInDays > MCP_TOKEN_MAX_TTL_DAYS
    )
      throw new DomainError('VALIDATION_FAILED', 'MCP 令牌有效期必须在 1 到 365 天之间');
    const now = this.now();
    const nowIso = new Date(now).toISOString();
    const rawToken = `${MCP_TOKEN_PREFIX}${randomToken(32)}`;
    const record: McpAccessTokenRecord = {
      id: uuidv7(),
      ownerId,
      name,
      scopes,
      tokenHash: hashToken(rawToken),
      expiresAt: new Date(now + expiresInDays * 86_400_000).toISOString(),
      lastUsedAt: null,
      revokedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await this.store.withMutation(async () => this.store.createMcpAccessToken(record));
    await this.audit({
      ownerId,
      clientId: record.id,
      connectionId: record.id,
      event: 'mcp.token_created',
      outcome: 'ok',
      requestId,
    });
    return { token: rawToken, item: mcpTokenDto(record) };
  }

  async listMcpTokens(ownerId: string): Promise<McpTokenDto[]> {
    const records = await this.store.listMcpAccessTokens(ownerId);
    return records.map(mcpTokenDto);
  }

  async revokeMcpToken(
    ownerId: string,
    id: string,
    requestId?: string | null,
  ): Promise<McpTokenDto> {
    const nowIso = new Date(this.now()).toISOString();
    const record = await this.store.withMutation(() =>
      this.store.revokeMcpAccessToken(ownerId, id, nowIso),
    );
    await this.audit({
      ownerId,
      clientId: record.id,
      connectionId: record.id,
      event: 'mcp.token_revoked',
      outcome: 'ok',
      requestId,
    });
    return mcpTokenDto(record);
  }

  async verifyMcpToken(token: string): Promise<AuthInfo> {
    if (!token.startsWith(MCP_TOKEN_PREFIX))
      throw new OAuthError(OAuthErrorCode.InvalidToken, 'MCP 令牌无效');
    const record = await this.store.findMcpAccessTokenByHash(hashToken(token));
    if (!record) throw new OAuthError(OAuthErrorCode.InvalidToken, 'MCP 令牌无效');
    const now = this.now();
    const expiresAtMs = new Date(record.expiresAt).getTime();
    if (record.revokedAt || !Number.isFinite(expiresAtMs) || expiresAtMs <= now)
      throw new OAuthError(OAuthErrorCode.InvalidToken, 'MCP 令牌已过期或已撤销');
    const scopes = validStoredMcpTokenScopes(record.scopes);
    if (!scopes) throw new OAuthError(OAuthErrorCode.InvalidToken, 'MCP 令牌权限无效');
    try {
      await this.store.getUserRecord(record.ownerId);
    } catch {
      throw new OAuthError(OAuthErrorCode.InvalidToken, '账户不可用');
    }
    const previous = this.lastUsedWrites.get(record.id) ?? 0;
    if (now - previous > 60_000) {
      this.lastUsedWrites.set(record.id, now);
      try {
        await this.store.updateMcpAccessTokenLastUsed(record.id, new Date(now).toISOString());
      } catch {
        /* last-used tracking is best effort and never blocks a validated token */
      }
    }
    return {
      token,
      clientId: record.id,
      scopes,
      expiresAt: Math.floor(expiresAtMs / 1000),
      resource: new URL(this.resourceUrl),
      extra: {
        ownerId: record.ownerId,
        connectionId: record.id,
        clientName: record.name,
      },
    };
  }

  async audit(input: McpAuditInput): Promise<void> {
    const record: McpAuditEventRecord = {
      id: uuidv7(),
      ownerId: input.ownerId ?? null,
      clientId: input.clientId ?? null,
      connectionId: input.connectionId ?? null,
      event: input.event,
      toolName: input.toolName ?? null,
      outcome: input.outcome,
      requestId: input.requestId ?? null,
      createdAt: new Date(this.now()).toISOString(),
    };
    try {
      await this.store.appendMcpAuditEvent(record);
    } catch {
      /* Audit persistence failure must not leak data or break the caller; log a redacted marker. */
    }
    try {
      this.options.log?.({
        event: 'mcp.audit',
        auditEvent: record.event,
        outcome: record.outcome,
        clientId: record.clientId,
        connectionId: record.connectionId,
        toolName: record.toolName,
        requestId: record.requestId,
      });
    } catch {
      /* Logging failures are isolated. */
    }
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}
