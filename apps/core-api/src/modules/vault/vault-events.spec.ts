import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { encryptSecret } from '../../common/crypto';
import { accountFingerprint, bounceNote, codCollected, commissionOn, discountApplied, gstInside, merchantProfile, nextPayoutView, orderCancelled, orderSettled, payoutStatementCsv, paymentCaptured, refundConfirmed, riderEarning, riderProfile, settlementFromPayout } from './vault-events';
import type { VaultBalance, VaultPayoutLines } from './vault-events';
import { afterSend, outgoing, RETRY_MINUTES, utcStamp, vaultConfig, VaultSyncService } from './vault-sync.service';

const at = new Date('2026-12-18T10:00:00Z');
const order = { id: 'o-1', orderNumber: 'DEL-10001', storeId: 's-1', at, itemsSubtotal: 50000, deliveryFee: 3000, discountAmount: 0, commissionPct: 10 };

describe('Delivez Now and Go → Vault events', () => {
  it('compares times as UTC wall time, whatever the database time zone', () => {
    assert.equal(utcStamp(new Date('2026-12-30T08:58:03.466Z')), '2026-12-30 08:58:03.466');
    assert.equal(utcStamp(new Date('2026-12-30T14:28:03.466+05:30')), '2026-12-30 08:58:03.466');
  });

  it('works Delivez’s GST out of a GST-inclusive fee, to the paisa', () => {
    assert.deepEqual(gstInside(3000), { taxable: 2542, gst: 458 });
    assert.deepEqual(gstInside(0), { taxable: 0, gst: 0 });
    assert.deepEqual(commissionOn(50000, 10), { commission: 5000, commissionGst: 900 });
    assert.deepEqual(commissionOn(50000, 0), { commission: 0, commissionGst: 0 });
  });

  it('a captured payment is held for the shop', () => {
    const f = paymentCaptured({ id: 'p-1', providerPaymentId: 'pay_X', amount: 53000, method: 'UPI', capturedAt: at, orderNumber: 'DEL-10001', storeId: 's-1', grandTotal: 53000, channel: 'LOCAL_APP' });
    assert.equal(f.key, 'now:pay:p-1');
    assert.equal(f.type, 'payment.captured');
    assert.deepEqual(f.payload, { business: 'now', orderId: 'DEL-10001', merchantId: 's-1', amount: 53000, orderAmount: 53000, paymentId: 'pay_X', gateway: 'RAZORPAY', method: 'UPI', channel: 'App' });
  });

  it('COD names the hub and the rider', () => {
    const f = codCollected({ id: 'o-1', orderNumber: 'DEL-10001', storeId: 's-1', grandTotal: 53000, at, riderCode: 'DZR-00421' }, 'BLR-KRM');
    assert.deepEqual(f.payload, { business: 'now', awb: 'DEL-10001', hub: 'BLR-KRM', riderId: 'DZR-00421', merchantId: 's-1', amount: 53000 });
  });

  it('a delivered order books commission and the delivery fee, each with its GST', () => {
    const f = orderSettled(order);
    assert.deepEqual(f.payload, { business: 'now', orderId: 'DEL-10001', merchantId: 's-1', orderValue: 50000, commission: 5000, commissionGst: 900, deliveryFee: 2542, deliveryFeeGst: 458 });
  });

  it('nothing to post (0% commission, collected at the shop) is skipped, not sent', () => {
    assert.equal(orderSettled({ ...order, commissionPct: 0, deliveryFee: 0 }).payload, null);
    assert.ok(orderSettled({ ...order, commissionPct: 0 }).payload, 'the delivery fee alone is still posted');
  });

  it('a Delivez coupon tops the shop up; no coupon, no event', () => {
    assert.equal(discountApplied(order), null);
    assert.deepEqual(discountApplied({ ...order, discountAmount: 4000 })?.payload, { business: 'now', orderId: 'DEL-10001', merchantId: 's-1', amount: 4000 });
  });

  it('a refund comes out of the order’s money (borne by the merchant side)', () => {
    const f = refundConfirmed({ id: 'abcdef12-3456', amount: 12000, reason: 'Paneer unavailable', processedAt: at, orderNumber: 'DEL-10001', storeId: 's-1' });
    assert.equal(f.key, 'now:refund:abcdef12-3456');
    assert.deepEqual(f.payload, { business: 'now', refundId: 'DEL-10001-R-abcdef12', orderId: 'DEL-10001', merchantId: 's-1', amount: 12000, reason: 'Paneer unavailable', borneBy: 'merchant' });
  });

  it('a cancelled order leaves the shop exactly what it is owed: Delivez pays for cooked food, or keeps the rest of a kept charge', () => {
    const base = { id: 'o1', orderNumber: 'DN-100', storeId: 's1', at: new Date('2026-12-31T10:00:00Z'), code: 'OPS_NO_RIDER' };
    // COD, cooked, not the shop's fault: nothing was collected, Delivez pays ₹400
    const cod = orderCancelled({ ...base, owed: 40000, paid: 0, refunded: 0 });
    assert.equal(cod.key, 'now:cxl:o1');
    assert.equal(cod.type, 'merchant_order.cancelled');
    assert.deepEqual(cod.payload, { business: 'now', orderId: 'DN-100', merchantId: 's1', owed: 40000, held: 0, keptGst: 0, code: 'OPS_NO_RIDER' });
    // prepaid ₹500 kept (the customer cancelled after cooking): the shop keeps ₹400, Delivez ₹100 with 18% GST inside
    const kept = orderCancelled({ ...base, code: 'CUST_CHANGED_MIND', owed: 40000, paid: 50000, refunded: 0 });
    assert.deepEqual([kept.payload?.held, kept.payload?.keptGst], [50000, 1525]);
    // prepaid, refunded in full, nothing owed: nothing to send
    assert.equal(orderCancelled({ ...base, owed: 0, paid: 50000, refunded: 50000 }).payload, null);
    // groceries back to the shop, the delivery fee kept: all of it is Delivez's
    const fee = orderCancelled({ ...base, owed: 0, paid: 50000, refunded: 46000 });
    assert.deepEqual([fee.payload?.owed, fee.payload?.held, fee.payload?.keptGst], [0, 4000, 610]);
  });

  it('a refund finance paid by bank transfer tells Vault the bank it left and its UTR', () => {
    const base = { id: 'abcdef12-0000', amount: 35000, reason: 'Paid by bank transfer', processedAt: new Date('2027-01-02T10:00:00Z'), orderNumber: 'DEL-291634', storeId: 's1' };
    assert.equal(refundConfirmed(base).payload?.paidFrom, undefined, 'through the gateway: no bank');
    const m = refundConfirmed({ ...base, manualBank: 'HDFC-OP', manualRef: 'HDFCN26001234' });
    assert.deepEqual([m.payload?.paidFrom, m.payload?.utr, m.payload?.borneBy], ['HDFC-OP', 'HDFCN26001234', 'merchant']);
  });

  it('a Go rider’s earning is charged to the business whose delivery it was', () => {
    const now = riderEarning({ id: 't-1', source: 'LOCAL', riderCode: 'DZR-1', earning: 4600, at, orderNumber: 'DEL-10001' }, 'BLR-KRM');
    assert.equal(now.source, 'go');
    assert.deepEqual(now.payload, { business: 'now', taskId: 't-1', riderId: 'DZR-1', amount: 4600, orderId: 'DEL-10001', hub: 'BLR-KRM' });
    const one = riderEarning({ id: 't-2', source: 'ONE', riderCode: 'DZR-1', earning: 9000, at, orderNumber: null });
    assert.deepEqual(one.payload, { business: 'one', taskId: 't-2', riderId: 'DZR-1', amount: 9000 });
  });
});

describe('Vault sync rules', () => {
  it('is off unless a URL and at least one key are set', () => {
    assert.equal(vaultConfig({}), null);
    assert.equal(vaultConfig({ VAULT_URL: 'https://vault.example/v1' }), null);
    const c = vaultConfig({ VAULT_URL: 'https://vault.example/v1/', VAULT_KEY_NOW: 'k', VAULT_SYNC_FROM: '2026-12-01' });
    assert.equal(c?.url, 'https://vault.example/v1');
    assert.equal(c?.hub, 'BLR-KRM');
    assert.equal(c?.from?.toISOString(), '2026-12-01T00:00:00.000Z');
  });

  it('Vault answered with the event: sent, whatever Vault did with it', () => {
    for (const [code, st] of [[201, 'POSTED'], [200, 'POSTED'], [202, 'RETRY'], [422, 'FAILED']] as const) {
      const r = afterSend(1, { status: code, body: { event: { status: st, lastError: st === 'FAILED' ? 'UNKNOWN_HUB: x' : null } } }, at);
      assert.equal(r.status, 'SENT');
      assert.equal(r.vaultStatus, st);
    }
  });

  it('a refusal (wrong key, not allowed) fails at once; Vault down is retried, then given up', () => {
    assert.equal(afterSend(1, { status: 401, body: { error: { code: 'API_KEY_INVALID', message: 'Unknown' } } }, at).status, 'FAILED');
    const r = afterSend(1, { error: 'Vault not reachable: ECONNREFUSED' }, at);
    assert.equal(r.status, 'RETRY');
    assert.equal(r.nextAt.getTime() - at.getTime(), 60_000);
    assert.equal(afterSend(2, { status: 503, body: null }, at).status, 'RETRY');
    assert.equal(afterSend(RETRY_MINUTES.length + 1, { status: 503, body: null }, at).status, 'FAILED');
  });

  it('a shop is sent as a merchant profile, with the bank number encrypted until it leaves', () => {
    const shop = { id: 's-1', name: 'Fresh Mart', email: null, phone: '9876543210', settlementCycle: 'WEEKLY', legalName: 'Fresh Mart LLP', gstin: '29abcde1234f1z5', pan: null, contactEmail: 'acc@fresh.in', accountNumberEnc: encryptSecret('001234567890'), ifsc: 'hdfc0001234' };
    const f = merchantProfile(shop, at);
    assert.equal(f.type, 'merchant.profile');
    assert.match(f.key, /^now:merchant:s-1:[0-9a-f]{12}$/);
    assert.equal(JSON.stringify(f.payload).includes('001234567890'), false);
    assert.deepEqual(outgoing(f.payload!), { business: 'now', merchantId: 's-1', name: 'Fresh Mart', legalName: 'Fresh Mart LLP', gstin: '29ABCDE1234F1Z5', email: 'acc@fresh.in', phone: '9876543210', cycleDays: 7, ifsc: 'HDFC0001234', bankAccountNo: '001234567890' });
    // Same details, same key (sent once); changed details, new key (sent again).
    assert.equal(merchantProfile(shop, new Date()).key, f.key);
    assert.notEqual(merchantProfile({ ...shop, settlementCycle: 'DAILY' }, at).key, f.key);
    // No verified bank: no bank details at all.
    const nb = merchantProfile({ ...shop, accountNumberEnc: null }, at);
    assert.equal('ifsc' in nb.payload!, false);
    // A number that cannot be decrypted is left out together with its IFSC.
    assert.deepEqual(Object.keys(outgoing({ merchantId: 's-1', bankAccountNoEnc: 'v1.broken', ifsc: 'X' })), ['merchantId']);
  });

  it('a payout from Vault becomes a paid settlement for the shop, the reserve counted in adjustments', () => {
    const p = { id: 41, run: 'STL-00012', merchantId: 's-1', paidOn: '2026-12-29', utr: 'UTR123', periodFrom: '2026-12-22', periodTo: '2026-12-28', orders: 3, gross: 500000, fees: 35400, refunds: 10000, adjustments: 0, reserveHeld: 22730, reserveReleased: 0, amount: 431870 };
    const r = settlementFromPayout(p);
    assert.equal(r.vaultPayoutId, 41);
    assert.equal(r.storeId, 's-1');
    assert.equal(r.status, 'PAID');
    assert.equal(r.utr, 'UTR123');
    assert.equal(r.periodStart.toISOString().slice(0, 10), '2026-12-22');
    assert.equal(r.paidAt.toISOString().slice(0, 10), '2026-12-29');
    assert.equal(r.adjustments, -22730);
    assert.equal(r.grossSales - r.commission - r.refunds + r.adjustments, r.netPayable);
  });

  it('reads payouts page by page after the newest one stored, keeps only its own stores, and tells the shop of recent ones', async () => {
    const stored: { vaultPayoutId: number }[] = [];
    const published: { type: string; data: Record<string, unknown> }[] = [];
    const settlement = {
      aggregate: async () => ({ _max: { vaultPayoutId: 7 } }),
      // payout 10 is already here (an earlier pull stored it): not stored or announced again
      findUnique: async ({ where }: { where: { vaultPayoutId: number } }) => (where.vaultPayoutId === 10 ? { id: 'old' } : null),
      create: async ({ data }: { data: { vaultPayoutId: number } }) => { stored.push(data); return { id: `set-${data.vaultPayoutId}` }; },
    };
    const prisma = {
      settlement,
      $transaction: async (fn: (tx: unknown) => unknown) => fn({ settlement }),
      store: { findMany: async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.filter((x) => x.startsWith('s-')).map((id) => ({ id })) },
    };
    const events = { publish: async (_tx: unknown, e: { type: string; data: Record<string, unknown> }) => published.push(e) };
    const pay = (id: number, merchantId: string, paidOn = '2026-12-29') => ({ id, run: 'STL-1', merchantId, paidOn, utr: 'U' + id, periodFrom: '2026-12-22', periodTo: '2026-12-28', orders: 1, gross: 1000, fees: 100, refunds: 0, adjustments: 0, reserveHeld: 0, reserveReleased: 0, amount: 900, bankLast4: '1122' });
    const asked: string[] = [];
    const pages: Record<string, unknown> = { '7': { payouts: [pay(8, 's-1'), pay(9, 'other'), pay(11, 's-3', '2026-11-01')], next: 11, more: true }, '11': { payouts: [pay(10, 's-2'), pay(12, 's-2')], next: 12, more: false } };
    const fetcher = (async (url: string, init: { headers: Record<string, string> }) => {
      asked.push(url);
      assert.equal(init.headers['x-api-key'], 'k-now');
      const after = new URL(url).searchParams.get('after')!;
      return { ok: true, status: 200, json: async () => pages[after] };
    }) as unknown as typeof fetch;
    const svc = new VaultSyncService(prisma as never, events as never);
    (svc as unknown as { config: unknown }).config = { url: 'https://vault.test/v1', keys: { now: 'k-now' }, hub: 'BLR-KRM', from: null };
    const got = await svc.pullPayouts(fetcher, new Date('2026-12-31T10:00:00Z'));
    assert.deepEqual(got, { read: 5, stored: 3 });
    assert.deepEqual(asked.map((u) => new URL(u).searchParams.get('after')), ['7', '11']);
    assert.deepEqual(stored.map((r) => r.vaultPayoutId), [8, 11, 12]);
    // an old payout (paid 1 Nov) is stored quietly; the recent ones tell the shop
    assert.deepEqual(published.map((e) => [e.type, e.data.storeId, e.data.settlementId, e.data.amount, e.data.utr, e.data.last4]), [['payout.paid', 's-1', 'set-8', 900, 'U8', '1122'], ['payout.paid', 's-2', 'set-12', 900, 'U12', '1122']]);
  });

  it('a verified rider account is sent as rider.profile, the number encrypted until it leaves', () => {
    const row = { riderCode: 'DZR-00421', accountHolderName: 'Ravi Kumar', accountNumberEnc: encryptSecret('123456789012'), ifsc: 'sbin0001234' };
    const f = riderProfile(row, at);
    assert.equal(f.source, 'go');
    assert.equal(f.type, 'rider.profile');
    assert.match(f.key, /^go:rider-bank:DZR-00421:[0-9a-f]{12}$/);
    assert.equal(JSON.stringify(f.payload).includes('123456789012'), false);
    assert.deepEqual(outgoing(f.payload!), { riderId: 'DZR-00421', name: 'Ravi Kumar', ifsc: 'SBIN0001234', bankAccountNo: '123456789012' });
    assert.equal(riderProfile(row, new Date()).key, f.key, 'unchanged: sent once');
    assert.notEqual(riderProfile({ ...row, ifsc: 'HDFC0001234' }, at).key, f.key, 'changed: sent again');
  });

  it('a payout the bank sent back marks that verified account not accepted, with the reason; a changed account is left alone', async () => {
    const ret = (riderId: string, acc: string, ifsc: string) => ({ riderId, account: accountFingerprint(acc, ifsc), last4: acc.slice(-4), ifsc, reason: 'Account closed', batch: 'RPO-00180', amount: 100000, date: '2026-12-30', newAccountWaiting: false });
    assert.equal(bounceNote(ret('DZR-1', '1234', 'SBIN0001234')), 'Your bank sent back your payout of ₹1,000.00 on 30 Dec 2026 (Account closed). Enter a different bank account to be paid');
    assert.equal(bounceNote({ ...ret('DZR-1', '1234', 'SBIN0001234'), amount: null, date: null, reason: null }), 'Your bank sent back your payout. Enter a different bank account to be paid');
    const acct = (id: string, number: string, ifsc: string, status = 'VERIFIED') => ({ id, accountNumberEnc: encryptSecret(number), ifsc, status });
    const updates: { where: { id: string }; data: { status: string; reviewNote: string } }[] = [];
    const audits: unknown[] = [];
    const prisma = {
      rider: { findMany: async () => [
        { riderCode: 'DZR-A', bankAccount: acct('b-a', '300040005000', 'SBIN0007777') },
        { riderCode: 'DZR-B', bankAccount: acct('b-b', '999900001111', 'ICIC0000999') }, // already changed to another account
        { riderCode: 'DZR-C', bankAccount: acct('b-c', '600070008000', 'HDFC0001111', 'PENDING') }, // a new one being checked
      ] },
      riderBankAccount: { update: (q: (typeof updates)[number]) => { updates.push(q); return q; } },
      auditLog: { create: (q: unknown) => { audits.push(q); return q; } },
      $transaction: async (ops: unknown[]) => ops,
    };
    const body = { returned: [ret('DZR-A', '300040005000', 'SBIN0007777'), ret('DZR-B', '123412341234', 'SBIN0001234'), ret('DZR-C', '600070008000', 'HDFC0001111'), ret('DZR-Z', '1', 'SBIN0001234')] };
    const fetcher = (async (url: string, init: { headers: Record<string, string> }) => {
      assert.equal(new URL(url).pathname, '/v1/integrations/rider-returns');
      assert.equal(init.headers['x-api-key'], 'k-go');
      return { ok: true, status: 200, json: async () => body };
    }) as unknown as typeof fetch;
    const svc = new VaultSyncService(prisma as never, {} as never);
    (svc as unknown as { config: unknown }).config = { url: 'https://vault.test/v1', keys: { go: 'k-go' }, hub: 'BLR-KRM', from: null };
    assert.deepEqual(await svc.pullRiderReturns(fetcher, at), { read: 4, flagged: 1 });
    assert.deepEqual(updates.map((u) => [u.where.id, u.data.status]), [['b-a', 'REJECTED']]);
    assert.match(updates[0].data.reviewNote, /sent back your payout of ₹1,000\.00/);
    assert.equal(audits.length, 1);
  });

  it('tells the shop what it is owed next: being paid, due, waiting, nothing, or why not', () => {
    const b = (x: Partial<VaultBalance> = {}): VaultBalance => ({
      merchantId: 's-1', merchant: 'MER-0001', status: 'ACTIVE', cycleDays: 7, asOf: '2026-12-31',
      payableNow: { orders: 0, gross: 0, fees: 0, refunds: 0, adjustments: 0, reserveHeld: 0, reserveReleased: 0, amount: 0 },
      notYetDue: { prepaid: 0, cod: 0, prepaidFrom: null }, onHold: 0, reserve: { held: 0, nextReleaseOn: null }, inRun: null, bankChangePending: false, ...x,
    });
    const due = { orders: 4, gross: 500000, fees: 35400, refunds: 10000, adjustments: 0, reserveHeld: 0, reserveReleased: 0, amount: 454600 };
    assert.deepEqual(nextPayoutView(null), { state: 'OFF' });
    assert.deepEqual(nextPayoutView('NOT_SET_UP'), { state: 'SETTING_UP' });
    assert.equal(nextPayoutView(b({ status: 'PENDING_APPROVAL' })).state, 'SETTING_UP');
    assert.equal(nextPayoutView(b()).state, 'NONE');
    assert.equal(nextPayoutView(b({ notYetDue: { prepaid: 300000, cod: 0, prepaidFrom: '2027-01-07' } })).state, 'WAITING');
    const v = nextPayoutView(b({ payableNow: due }));
    assert.equal(v.state, 'DUE');
    assert.ok(v.state === 'DUE' && v.due.amount === 454600 && v.due.sales === 500000 && v.due.fees === 35400);
    assert.equal(nextPayoutView(b({ payableNow: due, bankChangePending: true })).state, 'BANK_CHANGE');
    const nb = nextPayoutView(b({ payableNow: due, bank: { paysToLast4: '9012', appAccountLast4: '1122' } }));
    assert.ok(nb.state === 'BANK_CHANGE' && nb.bank.paidTo === '9012' && nb.bank.newAccount === '1122', 'the app sent an account Vault does not pay yet');
    const same = nextPayoutView(b({ payableNow: due, bank: { paysToLast4: '9012', appAccountLast4: null } }));
    assert.ok(same.state === 'DUE' && same.bank.paidTo === '9012' && same.bank.newAccount === null);
    assert.ok(v.state === 'DUE' && v.bank.paidTo === null, 'an older Vault without bank details');
    const p = nextPayoutView(b({ inRun: { number: 'STL-00012', status: 'APPROVED', amount: 454600 } }));
    assert.ok(p.state === 'PAYING' && p.paying?.amount === 454600 && p.paying.approved);
    assert.equal(JSON.stringify(p).includes('STL-'), false, 'no internal run number for the shop');
  });

  it('reads the balance with the Now key; an unknown shop is not set up; Vault off is null', async () => {
    const svc = new VaultSyncService({} as never, {} as never);
    (svc as unknown as { config: unknown }).config = null;
    assert.equal(await svc.merchantBalance('s-1'), null);
    (svc as unknown as { config: unknown }).config = { url: 'https://vault.test/v1', keys: { now: 'k-now' }, hub: 'BLR-KRM', from: null };
    const asked: string[] = [];
    const reply = (status: number, body: unknown) => (async (url: string, init: { headers: Record<string, string> }) => {
      asked.push(url);
      assert.equal(init.headers['x-api-key'], 'k-now');
      return { ok: status < 300, status, json: async () => body };
    }) as unknown as typeof fetch;
    assert.equal(await svc.merchantBalance('s 1', reply(404, { error: { code: 'MERCHANT_NOT_FOUND' } })), 'NOT_SET_UP');
    assert.equal(asked[0], 'https://vault.test/v1/integrations/merchant-balance/s%201');
    assert.deepEqual(await svc.merchantBalance('s-1', reply(200, { merchantId: 's-1' })), { merchantId: 's-1' });
    await assert.rejects(svc.merchantBalance('s-1', reply(500, {})), /HTTP 500/);
    (svc as unknown as { config: unknown }).config = { url: 'https://vault.test/v1', keys: { go: 'k-go' }, hub: 'BLR-KRM', from: null };
    assert.equal(await svc.merchantBalance('s-1'), null);
  });

  it('writes a payout statement that adds up: amounts as numbers, refunds name their order, text is defused', () => {
    const st: VaultPayoutLines = {
      payout: { id: 41, run: 'STL-00012', merchantId: 's-1', paidOn: '2026-12-31', utr: 'HDFC/UTR 0042', amount: 438600 },
      lines: [
        { date: '2026-12-20', kind: 'PREPAID', ref: 'DEL-10001', amount: 300000 },
        { date: '2026-12-20', kind: 'FEES', ref: 'DEL-10001', amount: -35400 },
        { date: '2026-12-21', kind: 'COD', ref: 'DEL-10002', amount: 200000 },
        { date: '2026-12-22', kind: 'REFUND', ref: 'DEL-10002-R-ab12cd34', amount: -26000 },
        { date: '2026-12-31', kind: 'RESERVE_HOLD', ref: 'reserve held', amount: 0 },
      ],
      total: 438600,
    };
    const c = payoutStatementCsv('=Fresh, Mart', st);
    const rows = c.body.replace(/^\uFEFF/, '').trimEnd().split('\r\n');
    assert.ok(c.body.startsWith('\uFEFF'));
    assert.equal(c.filename, 'delivez-payout-2026-12-31-CUTR0042.csv');
    assert.equal(c.count, 5);
    assert.equal(rows[1], 'Shop,"\'=Fresh, Mart"');
    assert.equal(rows[4], 'Amount paid (₹),4386.00');
    assert.deepEqual(rows.slice(6), [
      'Date,Type,Order,Amount (₹)',
      '2026-12-20,Online payment,DEL-10001,3000.00',
      '2026-12-20,Commission and fees,DEL-10001,-354.00',
      '2026-12-21,Cash on delivery,DEL-10002,2000.00',
      '2026-12-22,Refund,DEL-10002,-260.00',
      '2026-12-31,Held back for refunds,,0.00',
      ',Total,,4386.00',
    ]);
    // a cancelled order's closing line names the order
    const cx = payoutStatementCsv('Shop', { ...st, lines: [{ date: '2026-12-23', kind: 'ADJUST', ref: 'CXL-DEL-10003', amount: 40000 }, { date: '2026-12-23', kind: 'ADJUST', ref: 'SADJ-0004', amount: -500 }], total: 39500 });
    assert.deepEqual(cx.body.trimEnd().split('\r\n').slice(7, 9), ['2026-12-23,Cancelled order,DEL-10003,400.00', '2026-12-23,Adjustment,SADJ-0004,-5.00']);
  });

  it('reads one payout statement from Vault by its payout id; none is null', async () => {
    const svc = new VaultSyncService({} as never, {} as never);
    (svc as unknown as { config: unknown }).config = { url: 'https://vault.test/v1', keys: { now: 'k-now' }, hub: 'BLR-KRM', from: null };
    const asked: string[] = [];
    const reply = (status: number, body: unknown) => (async (url: string) => (asked.push(url), { ok: status < 300, status, json: async () => body })) as unknown as typeof fetch;
    assert.deepEqual(await svc.payoutLines(41, reply(200, { total: 1 })), { total: 1 });
    assert.equal(asked[0], 'https://vault.test/v1/integrations/merchant-payouts/41/lines');
    assert.equal(await svc.payoutLines(41, reply(404, {})), null);
    await assert.rejects(svc.payoutLines(41, reply(502, {})), /HTTP 502/);
  });
});
