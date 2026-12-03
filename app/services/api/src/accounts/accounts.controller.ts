import { Body, Controller, Get, Headers, Param, Post, UnauthorizedException } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AccountsService } from './accounts.service';

@ApiTags('accounts')
@Controller('auth')
export class AccountsController {
  constructor(private readonly accounts: AccountsService) {}

  @Post('rider-signup')
  async signUp(@Body() body: { name?: string; phone?: string }) {
    const result = await this.accounts.signUp(body?.name ?? '', body?.phone ?? '');
    return { user: result.user, account: result.account, tokens: result.tokens };
  }
}
