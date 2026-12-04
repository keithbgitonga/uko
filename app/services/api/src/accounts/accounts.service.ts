import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { AuthService, DevUser } from '../identity/auth.service';
import { ConfigService } from '@nestjs/config';
import { PersistenceService } from '../persistence/persistence.service';
import { hashPin, verifyPin } from '../common/pin.util';

export interface RiderAccount {
  id: string;
  userId: string;
  name: string;
  phone: string;
  status: 'active' | 'suspended' | 'closed';
  createdAt: string;
  signupSource: 'self_signup' | 'booking';
  pinHash?: string;
  /** Set by dispatch to force the rider to choose a new PIN on next sign-in. */
  pinResetRequired?: boolean;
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

  /** Normalise local format (0701120574) or +254… to E.164. */
  normalizePhoneLoose(input: string): string {
    const raw = input.trim().replace(/[\s-]/g, '');
    if (/^07\d{8}$/.test(raw)) return `+254${raw.slice(1)}`;
    if (/^01\d{8}$/.test(raw)) return `+254${raw.slice(1)}`;
    if (/^254\d{9}$/.test(raw)) return `+${raw}`;
    return raw;
  }

  /**
   * Dispatch admin phone+PIN login. The admin is a normal user account whose
   * phone is in DISPATCH_PHONES; the PIN comes from ADMIN_PIN.
   */
  builtInAdminPhone(): string {
    return this.normalizePhoneLoose(this.config.get<string>('admin.phone') ?? '');
  }

  private async readAdminRecord(): Promise<{ phone: string; pinHash?: string; updatedAt?: string } | null> {
    const all = await this.persistence.load<any>('dispatch_admin');
    return Array.from(all.values())[0] ?? null;
  }

  /** True when the entered PIN matches the saved admin PIN (or the env default before any change). */
  private async adminPinMatches(pin: string): Promise<boolean> {
    const record = await this.readAdminRecord();
    if (record?.pinHash) return verifyPin(pin.trim(), record.pinHash);
    const envPin = (this.config.get<string>('admin.pin') ?? '').trim();
    return !!envPin && pin.trim() === envPin;
  }

  async loginAdminPin(phone: string, pin: string): Promise<{ user: DevUser; tokens: any } | null> {
    const adminPhone = this.builtInAdminPhone();
    if (!adminPhone) return null;
    if (this.normalizePhoneLoose(phone) !== adminPhone) return null;
    if (!(await this.adminPinMatches(pin))) return null;
    const user = await this.auth.ensureRiderLogin(adminPhone, 'Dispatch');
    const tokens = await this.auth.issueForVerifiedUser(user);
    return { user, tokens };
  }

  /** Dispatch admin changes their own PIN. Requires the current PIN. */
  async changeAdminPin(currentPin: string, newPin: string): Promise<void> {
    if (!(await this.adminPinMatches(currentPin))) {
      throw new BadRequestException({ code: 'CURRENT_PIN_INVALID', message: 'Your current PIN is incorrect.' });
    }
    const clean = newPin.trim();
    if (!/^\d{4,6}$/.test(clean)) {
      throw new BadRequestException({ code: 'PIN_INVALID', message: 'The new PIN must be 4–6 digits.' });
    }
    if (clean === currentPin.trim()) {
      throw new BadRequestException({ code: 'PIN_UNCHANGED', message: 'Choose a PIN different from the current one.' });
    }
    const adminPhone = this.builtInAdminPhone();
    await this.persistence.persist('dispatch_admin', adminPhone, {
      phone: adminPhone,
      pinHash: hashPin(clean),
      updatedAt: new Date().toISOString(),
    });
  }

  async adminHasCustomPin(): Promise<boolean> {
    const record = await this.readAdminRecord();
    return !!record?.pinHash;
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
    return null;
  }

  /** Dispatch: set a new PIN for a rider directly. */
  /** Dispatch: permanently remove a rider account. Trip/ride history is kept;
   *  the rider can no longer sign in (login marked deleted, PIN record removed). */
  async deleteAccount(accountId: string): Promise<{ success: boolean }> {
    const all = await this.persistence.load<RiderAccount>('rider_account');
    const existing = all.get(accountId);
    if (!existing) throw new NotFoundException({ code: 'ACCOUNT_NOT_FOUND' });
    await this.persistence.delete('rider_account', accountId);
    await this.auth.markUserDeletedByPhone(existing.phone);
    return { success: true };
  }

  async setPin(accountId: string, pin: string): Promise<RiderAccount> {
    if (!/^\d{4,6}$/.test(pin.trim())) {
      throw new BadRequestException({ code: 'PIN_INVALID', message: 'PIN must be 4–6 digits.' });
    }
    const all = await this.persistence.load<RiderAccount>('rider_account');
    const existing = all.get(accountId);
    if (!existing) throw new NotFoundException({ code: 'ACCOUNT_NOT_FOUND' });
    const updated = { ...existing, pinHash: hashPin(pin.trim()), pinResetRequired: false };
    await this.persistence.persist('rider_account', accountId, updated);
    return updated;
  }

  /**
   * Dispatch: ask the rider to choose a new PIN themselves on next sign-in.
   * The current PIN keeps working until they set a new one, so they are never locked out.
   */
  async requestPinReset(accountId: string, required: boolean): Promise<RiderAccount> {
    const all = await this.persistence.load<RiderAccount>('rider_account');
    const existing = all.get(accountId);
    if (!existing) throw new NotFoundException({ code: 'ACCOUNT_NOT_FOUND' });
    const updated = { ...existing, pinResetRequired: required };
    await this.persistence.persist('rider_account', accountId, updated);
    return updated;
  }

  /** Rider app: change own PIN (used by the forced prompt). */
  async changeOwnPin(userId: string, currentPin: string, newPin: string): Promise<void> {
    if (!/^\d{4,6}$/.test(newPin.trim())) {
      throw new BadRequestException({ code: 'PIN_INVALID', message: 'The new PIN must be 4–6 digits.' });
    }
    const all = await this.persistence.load<RiderAccount>('rider_account');
    const account = Array.from(all.values()).find((a) => a.userId === userId);
    if (!account) throw new NotFoundException({ code: 'ACCOUNT_NOT_FOUND' });
    if (account.pinHash && !verifyPin(currentPin.trim(), account.pinHash)) {
      throw new BadRequestException({ code: 'CURRENT_PIN_INVALID', message: 'Your current PIN is incorrect.' });
    }
    const updated = {
      ...account,
      pinHash: hashPin(newPin.trim()),
      pinResetRequired: false,
    };
    await this.persistence.persist('rider_account', account.id, updated);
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
    const accounts = Array.from(all.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    // Show the name the rider actually entered: prefer the login user's current name
    // over the account snapshot (which may predate the rider adding their name).
    const users = await this.auth.findUsersByPhones(accounts.map((a) => a.phone));
    const out: Array<Omit<RiderAccount, 'pinHash'> & { hasPin: boolean }> = [];
    for (const account of accounts) {
      const user = users.get(account.phone);
      const realName = user?.name?.trim();
      const entry: Omit<RiderAccount, 'pinHash'> & { hasPin: boolean } = {
        ...account,
        name: realName && realName !== account.name ? realName : account.name,
        hasPin: !!account.pinHash,
      };
      // Keep the stored snapshot in sync so the name survives restarts.
      if (realName && realName !== account.name) {
        const updated = { ...account, name: realName };
        await this.persistence.persist('rider_account', account.id, updated);
      }
      out.push(entry);
    }
    return out;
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
