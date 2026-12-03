import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { AuthService, DevUser } from '../identity/auth.service';
import { ConfigService } from '@nestjs/config';
import { PersistenceService } from '../persistence/persistence.service';
import { hashPin, verifyPin } from '../common/pin.util';

const DEFAULT_RIDER_PIN = '1234';

export interface RiderAccount {
  id: string;
  userId: string;
  name: string;
  phone: string;
  status: 'active' | 'suspended' | 'closed';
  createdAt: string;
  signupSource: 'self_signup' | 'booking';
  pinHash?: string;
}

/** Rider accounts: self sign-up records shown on the dispatch dashboard. */
@Injectable()
export class AccountsService {
  constructor(
    private readonly auth: AuthService,
    private readonly persistence: PersistenceService,
    private readonly config: ConfigService,
  ) {}

  private normalizePhone(phone: string): string {
    const value = phone.trim().replace(/[\s-]/g, '');
    if (!/^\+[1-9]\d{6,14}$/.test(value)) {
      throw new BadRequestException({
        code: 'PHONE_INVALID',
        message: 'Enter a phone number in international format, e.g. +254712345678',
      });
    }
    return value;
  }

  async signUp(
    name: string,
    phone: string,
    pin?: string,
  ): Promise<{ user: DevUser; account: RiderAccount; tokens: any }> {
    const cleanName = name.trim();
    if (cleanName.length < 2) {
      throw new BadRequestException({ code: 'NAME_REQUIRED', message: 'Enter your name.' });
    }
    if (pin !== undefined && !/^\d{4,6}$/.test(pin.trim())) {
      throw new BadRequestException({ code: 'PIN_INVALID', message: 'PIN must be 4–6 digits.' });
    }
    const normalized = this.normalizePhone(phone);
    const user = await this.auth.ensureRiderLogin(normalized, cleanName);
    const account = await this.upsertAccount(user, 'self_signup');
    if (pin) {
      const updated = { ...account, pinHash: hashPin(pin.trim()) };
      await this.persistence.persist('rider_account', account.id, updated);
      account.pinHash = updated.pinHash;
    }
    const tokens = await this.auth.issueForVerifiedUser(user);
    return { user, account, tokens };
  }

  /** Rider app PIN login. Returns linked user when an active account matches. */
  async verifyRiderPin(phone: string, pin: string): Promise<{ user: DevUser; account: RiderAccount } | null> {
    const normalized = this.normalizePhone(phone);
    const all = await this.persistence.load<RiderAccount>('rider_account');
    const account = Array.from(all.values()).find(
      (a) => a.phone === normalized && a.status === 'active',
    );
    if (account) {
      if (!verifyPin(pin.trim(), account.pinHash)) return null;
      const user = await this.auth.findUserByPhone(normalized);
      return user ? { user, account } : null;
    }
    // Pilot fallback: booked riders and configured test phones can use the default PIN
    // while TEST_OTP mode is active, so testers are never blocked by SMS.
    const testCode = this.config.get<string>('testOtp') ?? '';
    const testPhones = this.config.get<string[]>('testPhones') ?? [];
    if (testCode && pin.trim() === DEFAULT_RIDER_PIN && testPhones.includes(normalized)) {
      const user = await this.auth.findUserByPhone(normalized);
      if (user) {
        const fallback = await this.upsertAccount(user, 'booking');
        return { user, account: fallback };
      }
    }
    return null;
  }

  /** Admin: set or reset a rider PIN. */
  async setPin(accountId: string, pin: string): Promise<RiderAccount> {
    if (!/^\d{4,6}$/.test(pin.trim())) {
      throw new BadRequestException({ code: 'PIN_INVALID', message: 'PIN must be 4–6 digits.' });
    }
    const all = await this.persistence.load<RiderAccount>('rider_account');
    const existing = all.get(accountId);
    if (!existing) throw new NotFoundException({ code: 'ACCOUNT_NOT_FOUND' });
    const updated = { ...existing, pinHash: hashPin(pin.trim()) };
    await this.persistence.persist('rider_account', accountId, updated);
    return updated;
  }

  /** Called when a rider books — records them for dispatch even without self sign-up. */
  async ensureBookingAccount(user: DevUser): Promise<RiderAccount> {
    return this.upsertAccount(user, 'booking');
  }

  private async upsertAccount(user: DevUser, source: 'self_signup' | 'booking'): Promise<RiderAccount> {
    const all = await this.persistence.load<RiderAccount>('rider_account');
    const existing = Array.from(all.values()).find((a) => a.userId === user.id);
    if (existing) {
      if (source === 'self_signup' && existing.signupSource === 'booking') {
        const updated = { ...existing, signupSource: source, name: user.name ?? existing.name };
        await this.persistence.persist('rider_account', existing.id, updated);
        return updated;
      }
      return existing;
    }
    const account: RiderAccount = {
      id: `ra_${randomUUID()}`,
      userId: user.id,
      name: user.name ?? 'Rider',
      phone: user.phone,
      status: 'active',
      createdAt: new Date().toISOString(),
      signupSource: source,
    };
    await this.persistence.persist('rider_account', account.id, account);
    return account;
  }

  async list(): Promise<Array<Omit<RiderAccount, 'pinHash'> & { hasPin: boolean }>> {
    const all = await this.persistence.load<RiderAccount>('rider_account');
    return Array.from(all.values())
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(({ pinHash, ...a }) => ({ ...a, hasPin: !!pinHash }));
  }

  async setStatus(accountId: string, status: 'active' | 'suspended'): Promise<RiderAccount> {
    const all = await this.persistence.load<RiderAccount>('rider_account');
    const existing = all.get(accountId);
    if (!existing) throw new NotFoundException({ code: 'ACCOUNT_NOT_FOUND' });
    const updated = { ...existing, status };
    await this.persistence.persist('rider_account', accountId, updated);
    return updated;
  }
}
