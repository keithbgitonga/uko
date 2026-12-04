import { BadRequestException, Body, Controller, Get, Headers, Param, Post, UnauthorizedException } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AccountsService } from './accounts.service';
import { AuthService } from '../identity/auth.service';

@ApiTags('accounts')
@Controller('auth')
export class AccountsController {
  constructor(private readonly accounts: AccountsService, private readonly auth: AuthService) {}

  @Post('rider-signup')
  async signUp(@Body() body: { name?: string; phone?: string; pin?: string }) {
    const result = await this.accounts.signUp(body?.name ?? '', body?.phone ?? '', body?.pin);
    const { pinHash, ...account } = result.account;
    return { user: result.user, account, tokens: result.tokens };
  }

  @Get('admin/pin-status')
  async adminPinStatus(@Headers('authorization') authHeader?: string) {
    await this.requireAdmin(authHeader);
    return { custom: await this.accounts.adminHasCustomPin() };
  }

  @Post('admin/change-pin')
  async changeAdminPin(
    @Headers('authorization') authHeader: string | undefined,
    @Body() body: { currentPin?: string; newPin?: string },
  ) {
    await this.requireAdmin(authHeader);
    const currentPin = (body?.currentPin ?? '').trim();
    const newPin = (body?.newPin ?? '').trim();
    if (!currentPin || !newPin) {
      throw new BadRequestException({ code: 'PINS_REQUIRED', message: 'Enter your current and new PIN.' });
    }
    await this.accounts.changeAdminPin(currentPin, newPin);
    return { success: true };
  }

  private async requireAdmin(authHeader?: string) {
    if (!authHeader?.startsWith('Bearer ')) throw new UnauthorizedException({ code: 'ACCESS_MISSING' });
    const user = await this.auth.verifyAccess(authHeader.slice('Bearer '.length));
    const adminPhone = this.accounts.builtInAdminPhone();
    if (adminPhone && user.phone === adminPhone) return user;
    throw new UnauthorizedException({ code: 'ADMIN_ONLY', message: 'Only the dispatch admin can do this.' });
  }

  /** Rider app: change own PIN. */
  @Post('rider/change-pin')
  async riderChangePin(
    @Headers('authorization') authHeader: string | undefined,
    @Body() body: { currentPin?: string; newPin?: string },
  ) {
    if (!authHeader?.startsWith('Bearer ')) throw new UnauthorizedException({ code: 'ACCESS_MISSING' });
    const user = await this.auth.verifyAccess(authHeader.slice('Bearer '.length));
    await this.accounts.changeOwnPin(user.id, body?.currentPin ?? '', body?.newPin ?? '');
    return { success: true };
  }

  @Post('admin-pin')
  async adminPinLogin(@Body() body: { phone?: string; pin?: string }) {
    const phone = (body?.phone ?? '').trim();
    const pin = (body?.pin ?? '').trim();
    if (!phone || !pin) {
      throw new BadRequestException({ code: 'PHONE_PIN_REQUIRED', message: 'Enter the admin phone number and PIN.' });
    }
    const result = await this.accounts.loginAdminPin(phone, pin);
    if (!result) {
      throw new UnauthorizedException({ code: 'ADMIN_LOGIN_FAILED', message: 'Phone number or PIN is incorrect.' });
    }
    return result;
  }


  @Post('rider-login')
  async login(@Body() body: { phone?: string; pin?: string }) {
    const phone = (body?.phone ?? '').trim();
    const pin = (body?.pin ?? '').trim();
    if (!phone || !pin) {
      throw new BadRequestException({ code: 'PHONE_PIN_REQUIRED', message: 'Enter your phone number and PIN.' });
    }
    const result = await this.accounts.verifyRiderPin(phone, pin);
    if (!result) {
      throw new UnauthorizedException({ code: 'INVALID_PIN', message: 'Phone number or PIN is incorrect.' });
    }
    const tokens = await this.auth.issueForVerifiedUser(result.user);
    return { user: result.user, tokens, pinResetRequired: result.account.pinResetRequired === true };
  }
}
