import { BadRequestException, Body, Controller, Post, UnauthorizedException } from '@nestjs/common';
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

  @Post('admin-login')
  async adminLogin(@Body() body: { username?: string; password?: string }) {
    const username = (body?.username ?? '').trim();
    const password = body?.password ?? '';
    if (!username || !password) {
      throw new BadRequestException({ code: 'ADMIN_CREDENTIALS_REQUIRED', message: 'Enter username and password.' });
    }
    const result = await this.auth.loginAdmin(username, password);
    if (!result) {
      throw new UnauthorizedException({ code: 'ADMIN_LOGIN_FAILED', message: 'Username or password is incorrect.' });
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
    return { user: result.user, tokens };
  }
}
