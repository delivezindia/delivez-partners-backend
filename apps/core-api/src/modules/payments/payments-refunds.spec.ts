import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resetRefundStop } from '../vault/vault-stop';
import { PaymentsService } from './payments.service';
import { RazorpayError } from './razorpay.client';

type R = { id: string; status: string; amount: number; orderId: string; providerRefundId: string | null; failReason?: string | null; reason: string; payment: { providerPaymentId: string } };

function world(rows: R[], rzp: Record<string, unknown>) {
  const published: { type: string; data: Record<string, unknown> }[] = [];
  const refund = {
    findMany: async () => rows.filter((r) => r.status === 'INITIATED'),
    findFirst: async ({ where }: { where: { providerRefundId: string } }) => rows.find((r) => r.providerRefundId === where.providerRefundId) ?? null,
    findUniqueOrThrow: async ({ where }: { where: { id: string } }) => ({ ...rows.find((r) => r.id === where.id)!, order: { orderNumber: 'DEL-100', storeId: 's1', store: { cityId: 'blr' } } }),
    update: async ({ where, data }: { where: { id: string }; data: Partial<R> }) => Object.assign(rows.find((r) => r.id === where.id)!, data),
    updateMany: async ({ where, data }: { where: { id: string; status: string }; data: Partial<R> }) => {
      const r = rows.find((x) => x.id === where.id && x.status === where.status);
      if (r) Object.assign(r, data);
      return { count: r ? 1 : 0 };
    },
    count: async () => 0,
  };
  const prisma = { refund, order: { updateMany: async () => ({ count: 1 }) }, $transaction: async (fn: (tx: unknown) => unknown) => fn(prisma) };
  const events = { publish: async (_tx: unknown, e: { type: string; data: Record<string, unknown> }) => { published.push(e); return e; } };
  const svc = new PaymentsService(prisma as never, {} as never, rzp as never, events as never);
  return { svc, rows, published };
}

describe('refunds that fail', () => {
  it('a refund Razorpay refuses is kept with why, and ops are told', async () => {
    delete process.env.VAULT_URL; // no Vault: nothing holds refunds
    resetRefundStop();
    const { svc, rows, published } = world(
      [{ id: 'r1', status: 'INITIATED', amount: 35000, orderId: 'o1', providerRefundId: null, reason: 'Rejected', payment: { providerPaymentId: 'pay_1' } }],
      { refund: async () => { throw new RazorpayError('The payment has been fully refunded already', 400, 'BAD_REQUEST_ERROR'); } },
    );
    await svc.processRefunds();
    assert.equal(rows[0].status, 'FAILED');
    assert.equal(rows[0].failReason, 'Razorpay refused it: The payment has been fully refunded already');
    assert.deepEqual(published.map((e) => [e.type, e.data.orderNumber, e.data.amount, e.data.cityId]), [['refund.failed', 'DEL-100', 35000, 'blr']]);
  });

  it('a refund the bank sends back (polled) fails the same way; once only', async () => {
    const { svc, rows, published } = world(
      [{ id: 'r1', status: 'INITIATED', amount: 12000, orderId: 'o1', providerRefundId: 'rfnd_1', reason: 'Item unavailable', payment: { providerPaymentId: 'pay_1' } }],
      { getRefund: async () => ({ id: 'rfnd_1', status: 'failed' }) },
    );
    await svc.processRefunds();
    await svc.processRefunds();
    assert.equal(rows[0].status, 'FAILED');
    assert.match(rows[0].failReason ?? '', /could not complete it/);
    assert.equal(published.length, 1);
  });

  it('a network error is tried again next time, not failed', async () => {
    resetRefundStop();
    const { svc, rows, published } = world(
      [{ id: 'r1', status: 'INITIATED', amount: 5000, orderId: 'o1', providerRefundId: null, reason: 'Rejected', payment: { providerPaymentId: 'pay_1' } }],
      { refund: async () => { throw new RazorpayError('Bad gateway', 502); } },
    );
    await svc.processRefunds();
    assert.deepEqual([rows[0].status, published.length], ['INITIATED', 0]);
  });
});
