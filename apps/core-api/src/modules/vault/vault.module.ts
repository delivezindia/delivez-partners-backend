import { Module } from '@nestjs/common';
import { AdminGuard } from '../admin/admin.guard';
import { VaultController } from './vault.controller';
import { VaultSyncService } from './vault-sync.service';

/** Sends Delivez Now and Delivez Go money events to Delivez Vault (finance). See vault-events.ts. */
@Module({
  controllers: [VaultController],
  providers: [VaultSyncService, AdminGuard],
  exports: [VaultSyncService],
})
export class VaultModule {}
