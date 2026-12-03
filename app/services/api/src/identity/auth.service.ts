import { Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import * as jwt from 'jsonwebtoken';
import { DatabaseService } from '../database/database.service';
import { SmsService } from './sms.service';

export interface DevUser {
  id: string;
  phone: string;
  name: string | null;
  createdAt: string;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
}

interface OtpRecord {
  code: string;
  expiresAt: number;
  attempts: number;
}

/**
 * Auth with two stores:
 * - AUTH_STORE=postgres (or DATABASE_URL present): users and refresh tokens in Postgres.
 * - AUTH_STORE=memory: in-memory walking skeleton (tablet bench without a database).
 * OTP delivery remains a dev stub until the SMS provider adapter lands.
 */
@Injectable()
export class AuthService {
  private readonly otps = new Map<string, OtpRecord>();
  private readonly dynamicTestPhones = new Set<string>();
  private readonly memoryUsersByPhone = new Map<string, DevUser>();
  private readonly memoryRefreshTokens = new Map<string, { userId: string; expiresAt: number }>();

  constructor(
    private readonly config: ConfigService,
    private readonly db: DatabaseService,
    private readonly sms: SmsService,
  ) {}

  private get usePostgres(): boolean {
    return this.config.get<string>('authStore') === 'postgres';
  }

  private testCodeFor(phone: string): string | null {
    const code = this.config.get<string>('testOtp') ?? '';
    const phones = this.config.get<string[]>('testPhones') ?? [];
    return code && (phones.includes(phone) || this.dynamicTestPhones.has(phone)) ? code : null;
  }

  /** Rider self sign-up: ensure a login user exists for this phone. */
  async ensureRiderLogin(phone: string, name: string): Promise<DevUser> {
    return this.usePostgres ? this.upsertUser(phone, name) : this.memoryUser(phone, name);
  }

  /**
   * Admin-created drivers: ensure a login user exists for this phone and allow
   * the pilot test OTP so the driver can sign in to the driver app immediately.
   */
  async ensureDriverLogin(phone: string, name: string): Promise<DevUser> {
    const user = this.usePostgres ? await this.upsertUser(phone, name) : this.memoryUser(phone, name);
    if (this.config.get<string>('testOtp')) this.dynamicTestPhones.add(phone);
    return user;
  }

  private testNameFor(phone: string): string | null {
    const names: Record<string, string> = {
      '+254712345678': 'Test Rider',
      '+254700000001': 'Peter M. (Test Driver)',
      '+254700000010': 'Test Dispatcher',
      '+254700000011': 'Test Safety Lead',
      '+254700000012': 'Test Admin',
    };
    return names[phone] ?? null;
  }

  isTestOpsPhone(phone: string): boolean {
    if (!this.config.get<string>('testOtp')) return false;
    const ops = this.config.get<string[]>('testOpsPhones') ?? [];
    return ops.includes(phone);
  }

  async requestOtp(phone: string) {
    const ttl = this.config.get<number>('otp.ttlSeconds') ?? 300;
    const testCode = this.testCodeFor(phone);
    if (testCode) {
      this.otps.set(phone, { code: testCode, expiresAt: Date.now() + ttl * 1000, attempts: 0 });
      return { sent: true, channel: 'test', expiresInSeconds: ttl, dev_code: testCode, test_mode: true };
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    this.otps.set(phone, { code, expiresAt: Date.now() + ttl * 1000, attempts: 0 });
    const delivery = await this.sms.sendOtp(phone, code);
    const expose = this.config.get<boolean>('otp.exposeDevOtp');
    const isDev = (this.config.get<string>('env') ?? 'development') !== 'production';
    return {
      sent: true,
      channel: delivery.channel,
      expiresInSeconds: ttl,
      ...(expose && isDev && delivery.channel === 'dev' ? { dev_code: code } : {}),
    };
  }

  async verifyOtp(phone: string, code: string): Promise<{ user: DevUser; tokens: TokenPair }> {
    const testCode = this.testCodeFor(phone);
    if (testCode) {
      if (code !== testCode) throw new UnauthorizedException({ code: 'OTP_INVALID' });
      this.otps.delete(phone);
    } else {
      this.assertOtp(phone, code);
      this.otps.delete(phone);
    }

    const name = this.testNameFor(phone);
    const user = this.usePostgres ? await this.upsertUser(phone, name) : this.memoryUser(phone, name);
    const tokens = await this.issueTokens(user.id);
    return { user, tokens };
  }

  async refresh(token: string): Promise<TokenPair> {
    const payload = this.verifyJwt(token, 'refresh');
    if (this.usePostgres) {
      const result = await this.db.pool.query(
        `SELECT user_id FROM refresh_tokens
         WHERE token_hash = $1 AND revoked_at IS NULL AND rotated_at IS NULL AND expires_at > now()`,
        [hashToken(token)],
      );
      if (result.rowCount === 0) throw new UnauthorizedException({ code: 'REFRESH_EXPIRED_OR_ROTATED' });
      await this.db.pool.query('UPDATE refresh_tokens SET rotated_at = now() WHERE token_hash = $1', [hashToken(token)]);
      return this.issueTokens(payload.sub);
    }

    const stored = this.memoryRefreshTokens.get(token);
    if (!stored || stored.expiresAt < Date.now()) {
      throw new UnauthorizedException({ code: 'REFRESH_EXPIRED_OR_ROTATED' });
    }
    // Rotate: old refresh token can never be reused.
    this.memoryRefreshTokens.delete(token);
    return this.issueTokens(payload.sub);
  }

  async logout(token: string): Promise<{ loggedOut: boolean; userId: string }> {
    const payload = this.verifyJwt(token, 'refresh');
    if (this.usePostgres) {
      await this.db.pool.query(
        'UPDATE refresh_tokens SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL',
        [hashToken(token)],
      );
    } else {
      this.memoryRefreshTokens.delete(token);
    }
    return { loggedOut: true, userId: payload.sub };
  }

  async verifyAccess(token: string): Promise<DevUser> {
    const payload = this.verifyJwt(token, 'access');
    if (this.usePostgres) {
      const result = await this.db.pool.query(
        'SELECT id, phone, name, created_at FROM users WHERE id = $1 AND status = $2',
        [payload.sub, 'active'],
      );
      if (result.rowCount === 0) throw new UnauthorizedException({ code: 'ACCESS_INVALID' });
      const row = result.rows[0];
      return { id: row.id, phone: row.phone, name: row.name, createdAt: row.created_at.toISOString() };
    }
    const user = [...this.memoryUsersByPhone.values()].find((u) => u.id === payload.sub);
    if (!user) throw new UnauthorizedException({ code: 'ACCESS_INVALID' });
    return user;
  }

  private assertOtp(phone: string, code: string): void {
    const record = this.otps.get(phone);
    if (!record) throw new UnauthorizedException({ code: 'OTP_NOT_REQUESTED' });
    if (Date.now() > record.expiresAt) {
      this.otps.delete(phone);
      throw new UnauthorizedException({ code: 'OTP_EXPIRED' });
    }
    const maxAttempts = this.config.get<number>('otp.maxAttempts') ?? 5;
    if (record.attempts >= maxAttempts) {
      this.otps.delete(phone);
      throw new UnauthorizedException({ code: 'OTP_TOO_MANY_ATTEMPTS' });
    }
    if (record.code !== code) {
      record.attempts += 1;
      throw new UnauthorizedException({ code: 'OTP_INVALID' });
    }
  }

  private memoryUser(phone: string, name: string | null = null): DevUser {
    let user = this.memoryUsersByPhone.get(phone);
    if (!user) {
      user = {
        id: `dev_${randomInt(100000, 999999)}`,
        phone,
        name,
        createdAt: new Date().toISOString(),
      };
      this.memoryUsersByPhone.set(phone, user);
    }
    return user;
  }

  private async upsertUser(phone: string, name: string | null = null): Promise<DevUser> {
    const result = await this.db.pool.query(
      `INSERT INTO users (phone, name) VALUES ($1, $2)
       ON CONFLICT (phone) DO UPDATE SET name = COALESCE(users.name, EXCLUDED.name), updated_at = now()
       RETURNING id, phone, name, created_at`,
      [phone, name],
    );
    const row = result.rows[0];
    return { id: row.id, phone: row.phone, name: row.name, createdAt: row.created_at.toISOString() };
  }

  private verifyJwt(token: string, expectedTyp: 'access' | 'refresh'): { sub: string; typ: string } {
    const secret = this.config.get<string>(
      expectedTyp === 'access' ? 'jwt.accessSecret' : 'jwt.refreshSecret',
    );
    let payload: { sub?: string; typ?: string };
    try {
      payload = jwt.verify(token, secret) as { sub?: string; typ?: string };
    } catch {
      throw new UnauthorizedException({
        code: expectedTyp === 'access' ? 'ACCESS_INVALID' : 'REFRESH_INVALID',
      });
    }
    if (!payload.sub || payload.typ !== expectedTyp) {
      throw new UnauthorizedException({
        code: expectedTyp === 'access' ? 'ACCESS_INVALID' : 'REFRESH_INVALID',
      });
    }
    return { sub: payload.sub, typ: payload.typ };
  }

  /** Issue tokens for a user already verified by another flow (e.g. driver PIN login). */
  async issueForVerifiedUser(user: DevUser): Promise<TokenPair> {
    return this.issueTokens(user.id);
  }

  /** Resolve a user row by phone (postgres store) or memory. */
  async findUserByPhone(phone: string): Promise<DevUser | null> {
    if (!this.usePostgres) return this.memoryUsersByPhone.get(phone) ?? null;
    const result = await this.db.pool.query('SELECT id, phone, name, created_at FROM users WHERE phone = $1', [phone]);
    const row = result.rows[0];
    if (!row) return null;
    return { id: row.id, phone: row.phone, name: row.name, createdAt: row.created_at.toISOString() };
  }

  private async issueTokens(userId: string): Promise<TokenPair> {
    const accessTtl = this.config.get<number>('jwt.accessTtl') ?? 900;
    const refreshTtl = this.config.get<number>('jwt.refreshTtl') ?? 2592000;
    const accessToken = jwt.sign(
      { sub: userId, typ: 'access', jti: randomUUID() },
      this.config.get<string>('jwt.accessSecret'),
      { expiresIn: accessTtl },
    );
    const refreshToken = jwt.sign(
      { sub: userId, typ: 'refresh', jti: randomUUID() },
      this.config.get<string>('jwt.refreshSecret'),
      { expiresIn: refreshTtl },
    );

    if (this.usePostgres) {
      await this.db.pool.query(
        `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
         VALUES ($1, $2, now() + ($3 || ' seconds')::interval)`,
        [userId, hashToken(refreshToken), String(refreshTtl)],
      );
    } else {
      this.memoryRefreshTokens.set(refreshToken, {
        userId,
        expiresAt: Date.now() + refreshTtl * 1000,
      });
    }

    return {
      accessToken,
      refreshToken,
      tokenType: 'Bearer',
      expiresIn: accessTtl,
    };
  }
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
