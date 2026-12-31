import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError } from '../../common/api-exception.filter';
import { ShopPayoutsService } from './shop-payouts.service';

const ADMIN = { adminId: 'a1', userId: 'u-sup', role: 'SUPPORT', cityIds: [] as string[], areaIds: [], pincodes: [], scopeLevel: 'NATIONAL', scopeIds: [] };
const BALANCE = {
  merchantId: 's1', merchant: 'MER-0042', status: 'ACTIVE', cycleDays: 7, asOf: '2026-12-31',
  payableNow: { orders: 0, gross: 0, fees: 0, refunds: 0, adjustments: 0, reserveHeld: 0, reserveReleased: 0, amount: 0 },
  notYetDue: { prepaid: 0, cod: 0, prepaidFrom: null }, onHold: 0, reserve: { held: 0, nextReleaseOn: null },
  inRun: { number: 'STL-00012', status: 'APPROVED', amount: 105840 }, bankChangePending: false,
};

function world(vault: Record<string, unknown>, store: Record<string, unknown> | null = { id: 's1', cityId: 'blr', zoneId: null, pincode: '560038' }) {
  const prisma = { store: { findUnique: async () => store } };
  const settings = {
    payouts: async () => ({ totalPaid: 5327900, lastPaidAt: new Date('2026-12-30T00:00:00Z'), payouts: [{ id: 'p1', hasStatement: true }] }),
    payoutRef: async () => ({ vaultPayoutId: 41, storeName: 'RK Kirana' }),
  };
  return new ShopPayoutsService(prisma as never, settings as never, vault as never);
}
const isCode = (code: string) => (e: unknown) => e instanceof ApiError && (e as ApiError & { code: string }).code === code;

describe('shop payouts for finance and support', () => {
  it('shows the next payout as the shop sees it, plus where to find it in Vault, and the payout history', async () => {
    const got = await world({ merchantBalance: async () => BALANCE }).get(ADMIN as never, 's1');
    assert.equal(got.next.state, 'PAYING');
    assert.deepEqual(got.vault, { merchant: 'MER-0042', run: 'STL-00012' });
    assert.equal(got.totalPaid, 5327900);
    assert.equal(got.payouts.length, 1);
  });

  it('still shows the history when Vault is off or cannot be reached', async () => {
    const off = await world({ merchantBalance: async () => null }).get(ADMIN as never, 's1');
    assert.deepEqual([off.next.state, off.vault, off.totalPaid], ['OFF', null, 5327900]);
    const down = await world({ merchantBalance: async () => { throw new Error('ECONNREFUSED'); } }).get(ADMIN as never, 's1');
    assert.deepEqual([down.next.state, down.vault], ['UNAVAILABLE', null]);
  });

  it('refuses a shop outside the admin’s area, and an unknown shop', async () => {
    await assert.rejects(world({ merchantBalance: async () => BALANCE }).get({ ...ADMIN, cityIds: ['del'] } as never, 's1'), isCode('CITY_OUT_OF_SCOPE'));
    await assert.rejects(world({ merchantBalance: async () => BALANCE }, null).get(ADMIN as never, 's1'), isCode('STORE_NOT_FOUND'));
  });

  it('gives the same statement the shop downloads, only for this shop’s payout', async () => {
    const lines = { payout: { id: 41, run: 'STL-00012', merchantId: 's1', paidOn: '2026-12-31', utr: 'UTR123', amount: 100 }, lines: [{ date: '2026-12-30', kind: 'PREPAID', ref: 'DEL-1', amount: 100 }], total: 100 };
    const csv = await world({ payoutLines: async () => lines }).statement(ADMIN as never, 's1', 'p1');
    assert.match(csv.body, /Shop,RK Kirana/);
    assert.equal(csv.count, 1);
    await assert.rejects(world({ payoutLines: async () => ({ ...lines, payout: { ...lines.payout, merchantId: 's2' } }) }).statement(ADMIN as never, 's1', 'p1'), isCode('STATEMENT_NOT_AVAILABLE'));
    await assert.rejects(world({ payoutLines: async () => { throw new Error('down'); } }).statement(ADMIN as never, 's1', 'p1'), isCode('STATEMENT_UNAVAILABLE'));
    await assert.rejects(world({ payoutLines: async () => lines }).statement({ ...ADMIN, cityIds: ['del'] } as never, 's1', 'p1'), isCode('CITY_OUT_OF_SCOPE'));
  });
});
