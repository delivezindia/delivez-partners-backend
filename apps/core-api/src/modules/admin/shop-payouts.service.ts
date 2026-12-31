import { HttpStatus, Injectable } from '@nestjs/common';
import { ApiError } from '../../common/api-exception.filter';
import { PrismaService } from '../../prisma/prisma.service';
import { SettingsService } from '../stores/settings.service';
import { nextPayoutFor, payoutStatementFor } from '../stores/payout-statement';
import { VaultSyncService } from '../vault/vault-sync.service';
import type { AdminContext } from './admin.guard';
import { assertCityScope } from './store-lifecycle.service';

/**
 * A shop's money as the shop sees it (next payout, payout history, statements), for finance and support answering
 * "where is my payout?". Read live from Delivez Vault, like the shop's own Payouts card; inside the admin's area only.
 */
@Injectable()
export class ShopPayoutsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly vault: VaultSyncService,
  ) {}

  private async scoped(admin: AdminContext, storeId: string) {
    const store = await this.prisma.store.findUnique({ where: { id: storeId }, select: { id: true, cityId: true, zoneId: true, pincode: true } });
    if (!store) throw new ApiError(HttpStatus.NOT_FOUND, 'STORE_NOT_FOUND', 'Store not found');
    assertCityScope(admin, store);
  }

  async get(admin: AdminContext, storeId: string) {
    await this.scoped(admin, storeId);
    const [next, history] = await Promise.all([nextPayoutFor(this.vault, storeId), this.settings.payouts(storeId)]);
    return {
      next: next.view,
      /** For finding the shop in Vault: its merchant code and the run that is paying it, if any. */
      vault: next.balance ? { merchant: next.balance.merchant, run: next.balance.inRun?.number ?? null } : null,
      ...history,
    };
  }

  async statement(admin: AdminContext, storeId: string, payoutId: string) {
    await this.scoped(admin, storeId);
    return payoutStatementFor(this.vault, storeId, await this.settings.payoutRef(storeId, payoutId));
  }
}
