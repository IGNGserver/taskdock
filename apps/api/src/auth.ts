import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { DeviceDto, UserDto } from '@devtodo/contracts';
import { DomainError } from '@devtodo/domain';
import argon2 from 'argon2';
import { SignJWT, jwtVerify, type JWTPayload } from 'jose';
import type { Store } from './store.js';

export interface AuthConfig {
  bootstrapToken: string;
  accessTokenSecret: string;
  refreshTokenPepper: string;
  accessTokenTtlSeconds: number;
  /**
   * Sliding inactivity window for refresh sessions. Every successful refresh
   * starts a new window. `0` keeps the historical "until revoked" behavior.
   */
  refreshTokenIdleTtlDays: number;
}

const NEVER_EXPIRES_MS = 100 * 365 * 86_400_000;

export interface AuthResult {
  accessToken: string;
  refreshToken: string;
  user: UserDto;
  device: DeviceDto;
}

export class AuthService {
  private readonly secret: Uint8Array;

  constructor(
    private readonly store: Store,
    private readonly config: AuthConfig,
    private readonly now: () => number = Date.now,
  ) {
    if (config.bootstrapToken.length < 32)
      throw new Error('BOOTSTRAP_TOKEN must contain at least 32 characters');
    if (config.accessTokenSecret.length < 32 || config.refreshTokenPepper.length < 32)
      throw new Error('token secrets are too short');
    if (
      !Number.isInteger(config.refreshTokenIdleTtlDays) ||
      config.refreshTokenIdleTtlDays < 0 ||
      config.refreshTokenIdleTtlDays > 3_650
    )
      throw new Error('REFRESH_TOKEN_IDLE_TTL_DAYS must be an integer between 0 and 3650');
    this.secret = new TextEncoder().encode(config.accessTokenSecret);
  }

  async bootstrap(token: string, username: string, password: string): Promise<UserDto> {
    if (!safeEqual(token, this.config.bootstrapToken))
      throw new DomainError('BOOTSTRAP_TOKEN_INVALID', '初始化令牌无效');
    const passwordHash = await argon2.hash(password, {
      type: argon2.argon2id,
      memoryCost: 19_456,
      timeCost: 2,
      parallelism: 1,
    });
    return this.store.withMutation(async () => {
      if (await this.store.hasOwner())
        throw new DomainError('BOOTSTRAP_ALREADY_COMPLETED', 'Owner 已初始化');
      return await this.store.createOwner(username, passwordHash);
    });
  }

  async verifyCredentials(username: string, password: string): Promise<UserDto> {
    const user = await this.store.findUserByUsername(username);
    if (!user || user.disabledAt || !(await argon2.verify(user.passwordHash, password)))
      throw new DomainError('AUTH_INVALID_CREDENTIALS', '用户名或密码错误');
    return { id: user.id, username: user.username, createdAt: user.createdAt };
  }

  async login(input: {
    username: string;
    password: string;
    deviceId?: string;
    deviceName?: string;
    platform?: string;
  }): Promise<AuthResult> {
    const user = await this.verifyCredentials(input.username, input.password);
    const refreshToken = randomBytes(48).toString('base64url');
    const deviceName = input.deviceName ?? '未命名设备';
    const platform = input.platform ?? 'web';
    return this.store.withMutation(async () => {
      const device = await this.store.createDevice(user.id, input.deviceId, deviceName, platform);
      // The refresh session uses a sliding inactivity window. A device that
      // keeps using the app never needs to sign in again; a long-dormant
      // credential expires instead of staying valid forever.
      const expiresAt = this.nextRefreshExpiry();
      await this.store.createSession(
        user.id,
        device.id,
        this.hashRefreshToken(refreshToken),
        expiresAt,
      );
      return {
        accessToken: await this.signAccessToken(user.id, device.id),
        refreshToken,
        user,
        device,
      };
    });
  }

  /**
   * Rotates a refresh session.
   *
   * When the client supplies its own replacement secret, a rotation whose
   * response was lost is recoverable: the client proves it by presenting that
   * secret again, so a cold start after a dropped reply resumes instead of
   * replaying a spent token and burning the whole chain. Any other replay still
   * revokes the chain, because a thief cannot name the successor secret.
   */
  async refresh(refreshToken: string, nextRefreshToken?: string): Promise<AuthResult> {
    const presentedHash = this.hashRefreshToken(refreshToken);
    const nextToken = nextRefreshToken ?? randomBytes(48).toString('base64url');
    const nextHash = this.hashRefreshToken(nextToken);
    const outcome = await this.store.withMutation(async () => {
      const session = await this.store.findSessionByHash(presentedHash);
      if (!session || session.revokedAt)
        throw new DomainError('AUTH_SESSION_REVOKED', '会话不存在或已撤销');
      if (this.isExpired(session.expiresAt)) {
        await this.store.revokeSessionChain(session);
        return { status: 'expired' as const };
      }
      if (session.usedAt || session.replacedById) {
        const successor = nextRefreshToken
          ? await this.store.findSessionByHash(nextHash)
          : undefined;
        if (
          !successor ||
          successor.revokedAt ||
          this.isExpired(successor.expiresAt) ||
          successor.ownerId !== session.ownerId ||
          successor.deviceId !== session.deviceId
        ) {
          await this.store.revokeSessionChain(session);
          return { status: 'replay' as const };
        }
        const resumedDevice = await this.store.getDevice(successor.ownerId, successor.deviceId);
        if (resumedDevice.revokedAt)
          throw new DomainError('AUTH_SESSION_REVOKED', '设备会话已撤销');
        const resumedUser = await this.store.getUserRecord(successor.ownerId);
        return {
          status: 'ok' as const,
          result: await this.buildAuthResult(resumedUser, resumedDevice, nextToken),
        };
      }
      const device = await this.store.getDevice(session.ownerId, session.deviceId);
      if (device.revokedAt) throw new DomainError('AUTH_SESSION_REVOKED', '设备会话已撤销');
      const user = await this.store.getUserRecord(session.ownerId);
      await this.store.rotateSession(session.id, nextHash, this.nextRefreshExpiry());
      return {
        status: 'ok' as const,
        result: await this.buildAuthResult(user, device, nextToken),
      };
    });
    if (outcome.status === 'replay')
      throw new DomainError('AUTH_SESSION_REVOKED', '检测到 refresh token 重放，会话链已撤销');
    if (outcome.status === 'expired')
      throw new DomainError('AUTH_SESSION_REVOKED', '会话已过期，请重新登录');
    return outcome.result;
  }

  private async buildAuthResult(
    user: { id: string; username: string; createdAt: string },
    device: DeviceDto,
    refreshToken: string,
  ): Promise<AuthResult> {
    const seen = (await this.store.listDevices(user.id)).find(
      (candidate: DeviceDto) => candidate.id === device.id,
    );
    return {
      accessToken: await this.signAccessToken(user.id, device.id),
      refreshToken,
      user: { id: user.id, username: user.username, createdAt: user.createdAt },
      device: seen ?? device,
    };
  }

  async logout(refreshToken: string | undefined): Promise<void> {
    if (!refreshToken) return;
    await this.store.withMutation(async () => {
      const session = await this.store.findSessionByHash(this.hashRefreshToken(refreshToken));
      if (session) await this.store.revokeSessionChain(session);
    });
  }

  async signAccessToken(ownerId: string, deviceId: string): Promise<string> {
    return new SignJWT({ deviceId, tokenType: 'access' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(ownerId)
      .setIssuedAt()
      .setExpirationTime(`${this.config.accessTokenTtlSeconds}s`)
      .sign(this.secret);
  }

  async verifyAccessToken(token: string): Promise<{ ownerId: string; deviceId: string }> {
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, this.secret, { algorithms: ['HS256'] }));
    } catch {
      throw new DomainError('AUTH_REQUIRED', '需要登录');
    }
    if (
      payload.tokenType !== 'access' ||
      typeof payload.sub !== 'string' ||
      typeof payload.deviceId !== 'string'
    )
      throw new DomainError('AUTH_REQUIRED', '需要登录');

    // Keep database failures out of the JWT error boundary. A database outage
    // is an infrastructure failure (500), not an invalid/expired token (401).
    const device = await this.store.getDevice(payload.sub, payload.deviceId);
    if (device.revokedAt) throw new DomainError('AUTH_SESSION_REVOKED', '设备会话已撤销');
    await this.store.getUserRecord(payload.sub);
    return { ownerId: payload.sub, deviceId: payload.deviceId };
  }

  private nextRefreshExpiry(): string {
    const windowMs =
      this.config.refreshTokenIdleTtlDays > 0
        ? this.config.refreshTokenIdleTtlDays * 86_400_000
        : NEVER_EXPIRES_MS;
    return new Date(this.now() + windowMs).toISOString();
  }

  private isExpired(expiresAt: string): boolean {
    const deadline = Date.parse(expiresAt);
    return !Number.isFinite(deadline) || deadline <= this.now();
  }

  private hashRefreshToken(value: string): string {
    return createHash('sha256').update(`${this.config.refreshTokenPepper}:${value}`).digest('hex');
  }
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
