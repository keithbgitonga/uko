import { Module } from '@nestjs/common';
import { AuthModule } from '../identity/auth.module';
import { PersistenceModule } from '../persistence/persistence.module';
import { AccountsController } from './accounts.controller';
import { AccountsService } from './accounts.service';

@Module({
  imports: [AuthModule, PersistenceModule],
  controllers: [AccountsController],
  providers: [AccountsService],
  exports: [AccountsService],
})
export class AccountsModule {}
