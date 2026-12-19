import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { codCollected, commissionOn, discountApplied, gstInside, orderSettled, paymentCaptured, refundConfirmed, riderEarning } from './vault-events';
import { afterSend, RETRY_MINUTES, vaultConfig } from './vault-sync.service';

const at = new Date('2026-12-18T10:00:00Z');
const order = { id: 'o-1', orderNumber: 'DEL-10001', storeId: 's-1', at, itemsSubtotal: 50000, deliveryFee: 3000, discountAmount: 0, commissionPct: 10 };

describe('Delivez Now and Go → Vault events', () => {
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
});
