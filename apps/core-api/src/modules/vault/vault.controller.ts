import { Controller, Get, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Apps } from '../identity/auth.decorators';
import { AdminGuard, AdminRoles } from '../admin/admin.guard';
import { VaultSyncService } from './vault-sync.service';

/** Delivez Vault sync: what has been sent to finance, and anything stuck. */
@ApiTags('admin')
@ApiBearerAuth()
@Apps('ADMIN')
@UseGuards(AdminGuard)
@Controller('admin/vault-sync')
export class VaultController {
  constructor(private readonly vault: VaultSyncService) {}

  @Get()
  @AdminRoles('FOUNDER', 'HEAD_OF_OPS', 'FINANCE', 'AUDITOR')
  summary() {
    return this.vault.summary();
  }

  @Post('retry-failed')
  @HttpCode(200)
  @AdminRoles('FOUNDER', 'FINANCE')
  retryFailed() {
    return this.vault.retryFailed();
  }
}
