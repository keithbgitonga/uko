import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { AuthService, DevUser } from '../identity/auth.service';
import { PersistenceService } from '../persistence/persistence.service';

export interface RiderAccount {
  id: string;
  userId: string;
  name: string;
  phone: string;
  status: 'active' | 'suspended' | 'closed';
  createdAt: string;
  signupSource: 'self_signup' | 'booking';
}

/** Rider accounts: self sign-up records shown on the dispatch dashboard. */
@Injectable()
export class AccountsService {
  constructor(
    private readonly auth: AuthService,
    private readonly persistence: PersistenceService,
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

  async signUp(name: string, phone: string): Promise<{ user: DevUser; account: RiderAccount; tokens: any }> {
    const cleanName = name.trim();
    if (cleanName.length < 2) {
      throw new BadRequestException({ code: 'NAME_REQUIRED', message: 'Enter your name.' });
    }
    const normalized = this.normalizePhone(phone);
    const user = await this.auth.ensureRiderLogin(normalized, cleanName);
    const account = await this.upsertAccount(user, 'self_signup');
    const tokens = await this.auth.issueForVerifiedUser(user);
    return { user, account, tokens };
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

  async list(): Promise<RiderAccount[]> {
    const all = await this.persistence.load<RiderAccount>('rider_account');
    return Array.from(all.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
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
