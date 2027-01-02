import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError } from '../../common/api-exception.filter';
import { REFUND_STUCK_MS, RefundsService } from './refunds.service';

const FIN = { adminId: 'a1', userId: 'u-fin', role: 'FINANCE', cityIds: [] as string[], areaIds: [], pincodes: [], scopeLevel: 'NATIONAL', scopeIds: [] };
const PUNE = { ...FIN, cityIds: ['pune'], scopeLevel: 'CITY', scopeIds: ['pune'] };
const isCode = (code: string) => (e: unknown) => e instanceof ApiError && (e as ApiError & { code: string }).code === code;

type Row = { id: string; status: string; amount: number; reason: string; retriedAs: string | null; failReason: string | null; paymentId: string | null; orderId: string; createdAt: Date; processedAt: Date | null; providerRefundId: string | null };

/** A tiny in-memory refunds table, enough for the service. */
function world(rows: Row[], payment: { id: string; provider: string; providerPaymentId: string | null; amount: number; method: string } | null = { id: 'p1', provider: 'RAZORPAY', providerPaymentId: 'pay_1', amount: 50000, method: 'UPI' }) {
  const order = { orderNumber: 'DEL-100', status: 'REJECTED', isTestOrder: false, store: { id: 's1', name: 'Meghana Foods', cityId: 'blr', zoneId: null, pincode: '560038' }, customer: { user: { fullName: 'Asha', phone: '+919800001234' } } };
  const audits: unknown[] = [];
  const orders: unknown[] = [];
  const refund = {
    findMany: async ({ where }: { where: { OR: { status: string; retriedAs?: null; createdAt?: { lt: Date } }[] } }) =>
      rows.filter((r) => where.OR.some((w) => w.status === r.status && (w.retriedAs !== null || r.retriedAs === null) && (!w.createdAt || r.createdAt < w.createdAt.lt))).map((r) => ({ ...r, payment, order })),
    findUnique: async ({ where }: { where: { id: string } }) => { const r = rows.find((x) => x.id === where.id); return r ? { ...r, payment, order } : null; },
    aggregate: async () => ({ _sum: { amount: rows.filter((r) => ['PROCESSED', 'INITIATED'].includes(r.status)).reduce((n, r) => n + r.amount, 0) } }),
    create: async ({ data }: { data: Partial<Row> }) => { const r = { id: `r${rows.length + 1}`, status: 'INITIATED', retriedAs: null, failReason: null, createdAt: new Date(), processedAt: null, providerRefundId: null, ...data } as Row; rows.push(r); return r; },
    count: async () => rows.filter((r) => r.status === 'INITIATED').length,
    updateMany: async ({ where, data }: { where: { id: string; status: string; retriedAs: null }; data: Partial<Row> }) => {
      const r = rows.find((x) => x.id === where.id && x.status === where.status && x.retriedAs === null);
      if (r) Object.assign(r, data);
      return { count: r ? 1 : 0 };
    },
  };
  const prisma = { refund, order: { updateMany: async (a: unknown) => { orders.push(a); return { count: 1 }; } }, $transaction: async (fn: (tx: unknown) => unknown) => fn(prisma) };
  const audit = { log: async (e: unknown) => { audits.push(e); } };
  return { svc: new RefundsService(prisma as never, audit as never), rows, audits };
}
const NOW = new Date('2026-12-31T12:00:00Z');
const failed = (over: Partial<Row> = {}): Row => ({ id: 'r1', status: 'FAILED', amount: 35000, reason: 'Not accepted within 3 minutes', retriedAs: null, failReason: 'Razorpay refused it: payment already refunded', paymentId: 'p1', orderId: 'o1', createdAt: new Date('2026-12-09T13:12:00Z'), processedAt: new Date('2026-12-09T13:13:00Z'), providerRefundId: null, ...over });

describe('customer refunds that need a person', () => {
  it('lists failed refunds and ones stuck for a day, not fresh or retried ones', async () => {
    const { svc } = world([
      failed(),
      failed({ id: 'r2', retriedAs: 'r9' }),
      { ...failed({ id: 'r3', status: 'INITIATED', failReason: null }), createdAt: new Date(NOW.getTime() - REFUND_STUCK_MS - 60_000), providerRefundId: 'rfnd_1' },
      { ...failed({ id: 'r4', status: 'INITIATED', failReason: null }), createdAt: new Date(NOW.getTime() - 60_000) },
    ]);
    const got = await svc.attention(FIN as never, NOW);
    assert.deepEqual(got.refunds.map((r) => [r.id, r.state, r.atGateway, r.canRetry]), [['r1', 'FAILED', false, true], ['r3', 'STUCK', true, false]]);
    assert.deepEqual([got.failed, got.stuck, got.owed], [1, 1, 70000]);
    assert.deepEqual(got.refunds[0].customer, { name: 'Asha', phoneLast4: '1234' }, 'only the last 4 digits of the phone');
    assert.equal(got.refunds[0].failReason, 'Razorpay refused it: payment already refunded');
  });

  it('sends a failed refund again to the same payment, marks the old one retried, and audits it', async () => {
    const { svc, rows, audits } = world([failed()]);
    const out = await svc.retry(FIN as never, 'r1', 'Customer called', { ip: '1.2.3.4' });
    assert.equal(out.amount, 35000);
    assert.match(out.message, /₹350\.00 for DEL-100 is being sent to the customer again/);
    const fresh = rows.find((r) => r.id === out.id)!;
    assert.deepEqual([fresh.status, fresh.paymentId, fresh.amount, fresh.reason], ['INITIATED', 'p1', 35000, 'Sent again: Not accepted within 3 minutes']);
    assert.equal(rows[0].retriedAs, out.id);
    assert.equal(audits.length, 1);
    // a second try of the same failed refund is refused
    await assert.rejects(svc.retry(FIN as never, 'r1', undefined, {}), isCode('REFUND_NOT_FAILED'));
  });

  it('records a failed refund finance paid by bank transfer: done, from the named bank, the failed one settled, audited', async () => {
    const { svc, rows, audits } = world([failed()]);
    const out = await svc.paidManually(FIN as never, 'r1', { method: 'BANK_TRANSFER', reference: 'HDFCN26001234', note: 'Customer sent their account' }, { ip: '1.2.3.4' });
    assert.match(out.message, /₹350\.00 for DEL-100 paid to the customer by bank transfer \(HDFCN26001234\) from HDFC-OP/);
    const done = rows.find((r) => r.id === out.id)! as Row & { manualMethod?: string; manualRef?: string; manualBank?: string };
    assert.deepEqual([done.status, done.paymentId, done.amount, done.manualMethod, done.manualRef, done.manualBank], ['PROCESSED', 'p1', 35000, 'BANK_TRANSFER', 'HDFCN26001234', 'HDFC-OP']);
    assert.equal(rows[0].retriedAs, out.id);
    assert.equal(audits.length, 1);
    await assert.rejects(svc.paidManually(FIN as never, 'r1', { method: 'UPI', reference: 'UPI123456' }, {}), isCode('REFUND_NOT_FAILED'));
    // another bank can be named; it is not more than is left of the payment
    const other = world([failed()]);
    const o2 = await other.svc.paidManually(FIN as never, 'r1', { method: 'UPI', reference: 'UPI998877', bank: 'icici-col' }, {});
    assert.match(o2.message, /by UPI \(UPI998877\) from ICICI-COL/);
    const over = world([failed({ amount: 35000 }), failed({ id: 'r2', status: 'PROCESSED', amount: 20000 })]);
    await assert.rejects(over.svc.paidManually(FIN as never, 'r1', { method: 'UPI', reference: 'UPI123456' }, {}), isCode('OVER_REFUND'));
  });

  it('never refunds more than is left of the payment, needs an online payment, and stays inside the admin’s area', async () => {
    const over = world([failed({ amount: 35000 }), failed({ id: 'r2', status: 'PROCESSED', amount: 20000 })]);
    await assert.rejects(over.svc.retry(FIN as never, 'r1', undefined, {}), isCode('OVER_REFUND'));
    const cod = world([failed({ paymentId: null })], null);
    await assert.rejects(cod.svc.retry(FIN as never, 'r1', undefined, {}), isCode('NOT_ONLINE'));
    await assert.rejects(world([failed()]).svc.retry(PUNE as never, 'r1', undefined, {}), isCode('CITY_OUT_OF_SCOPE'));
    await assert.rejects(world([]).svc.retry(FIN as never, 'nope', undefined, {}), isCode('REFUND_NOT_FOUND'));
    await assert.rejects(world([failed({ status: 'PROCESSED' })]).svc.retry(FIN as never, 'r1', undefined, {}), isCode('REFUND_NOT_FAILED'));
  });
});
