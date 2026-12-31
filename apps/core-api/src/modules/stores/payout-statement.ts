import { HttpStatus } from '@nestjs/common';
import { ApiError } from '../../common/api-exception.filter';
import { nextPayoutView, payoutStatementCsv } from '../vault/vault-events';
import type { VaultSyncService } from '../vault/vault-sync.service';

/** A shop's next payout, read live from Delivez Vault; UNAVAILABLE when Vault cannot be reached. */
export async function nextPayoutFor(vault: VaultSyncService, storeId: string) {
  try {
    const b = await vault.merchantBalance(storeId);
    return { view: nextPayoutView(b), balance: b && b !== 'NOT_SET_UP' ? b : null };
  } catch {
    return { view: { state: 'UNAVAILABLE' as const }, balance: null };
  }
}

/** One payout's statement CSV (shop and admin downloads). The Vault payout must be this store's. */
export async function payoutStatementFor(vault: VaultSyncService, storeId: string, ref: { vaultPayoutId: number; storeName: string }) {
  let lines;
  try {
    lines = await vault.payoutLines(ref.vaultPayoutId);
  } catch {
    throw new ApiError(HttpStatus.SERVICE_UNAVAILABLE, 'STATEMENT_UNAVAILABLE', 'The statement could not be loaded just now. Please try again in a few minutes.');
  }
  if (!lines || lines.payout.merchantId !== storeId) throw new ApiError(HttpStatus.NOT_FOUND, 'STATEMENT_NOT_AVAILABLE', 'There is no statement for this payout. Ask partner support for its details.');
  return payoutStatementCsv(ref.storeName, lines);
}
