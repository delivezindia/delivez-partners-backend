import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeInsights, istDate, periodOf, type InsightOrder } from './insights';

// 2 Jan 2027, 3:30 pm in India.
const NOW = new Date('2027-01-02T10:00:00.000Z');
const at = (ist: string) => new Date(new Date(`${ist}:00.000Z`).getTime() - 5.5 * 3600_000); // "2027-01-02T09:15" India → UTC

function order(over: Partial<InsightOrder> = {}): InsightOrder {
  return {
    status: 'DELIVERED', placedAt: at('2027-01-02T09:15'), acceptedAt: null, readyAt: null, value: 30000,
    promisedPrepMinutes: null, fulfilmentType: 'DELIVERY', cancelCode: null, items: [], ...over,
  };
}

describe('partner insights', () => {
  it('counts days in India time, today included', () => {
    const { from, prevFrom } = periodOf(7, NOW);
    assert.equal(istDate(from), '2026-12-27');
    assert.equal(from.toISOString(), '2026-12-26T18:30:00.000Z'); // midnight India
    assert.equal(istDate(prevFrom), '2026-12-20');
    const r = computeInsights(7, [], [], [], NOW);
    assert.deepEqual(r.daily.map((d) => d.date), ['2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']);
  });

  it('puts a late-night order on the right India day and hour', () => {
    const r = computeInsights(7, [order({ placedAt: at('2027-01-01T23:50') })], [], [], NOW); // 18:20 UTC on 1 Jan
    assert.equal(r.daily.find((d) => d.date === '2027-01-01')!.orders, 1);
    assert.equal(r.hours[23].orders, 1);
  });

  it('counts sales only from orders handed over, and tells missed from cancelled', () => {
    const r = computeInsights(7, [
      order({ value: 20000 }),
      order({ status: 'COMPLETED', value: 40000, fulfilmentType: 'PICKUP' }),
      order({ status: 'CANCELLED', value: 99900 }),
      order({ status: 'CANCELLED', cancelCode: 'ACCEPT_TIMEOUT' }),
      order({ status: 'REJECTED' }),
      order({ status: 'PREPARING' }),
    ], [], [], NOW);
    assert.deepEqual(r.totals, { orders: 6, sold: 2, cancelled: 1, rejected: 1, missed: 1, sales: 60000, avgOrderValue: 30000 });
    assert.equal(r.completionPct, 40); // 2 sold of 5 that ended; the one still cooking doesn't count yet
    assert.deepEqual(r.fulfilment, { delivery: 5, pickup: 1 });
  });

  it('counts an order as sold once the rider has it, like the sales card', () => {
    const r = computeInsights(7, [order({ status: 'PICKED_UP' }), order({ status: 'OUT_FOR_DELIVERY' }), order({ status: 'READY' }), order({ status: 'DELIVERY_FAILED' })], [], [], NOW);
    assert.equal(r.totals.sold, 2);
    assert.equal(r.totals.cancelled, 1);
    assert.equal(r.totals.sales, 60000);
  });

  it('compares with the period before', () => {
    const r = computeInsights(7, [order({ value: 30000 }), order({ value: 30000 })], [order({ value: 40000 })], [], NOW);
    assert.deepEqual(r.change, { orders: 100, sales: 50, avgOrderValue: -25 });
    assert.equal(computeInsights(7, [order()], [], [], NOW).change.sales, null);
  });

  it('measures prep time against what the shop promised', () => {
    const accepted = at('2027-01-02T09:16');
    const r = computeInsights(7, [
      order({ acceptedAt: accepted, readyAt: new Date(accepted.getTime() + 15 * 60_000), promisedPrepMinutes: 20 }),
      order({ acceptedAt: accepted, readyAt: new Date(accepted.getTime() + 25 * 60_000), promisedPrepMinutes: 20 }),
    ], [], [], NOW);
    assert.deepEqual(r.prep, { avgMinutes: 20, onTimePct: 50, timedOrders: 2 });
    assert.equal(r.acceptSeconds, 60);
  });

  it('leaves impossible times out of the averages', () => {
    const placed = at('2027-01-02T09:15');
    const r = computeInsights(7, [
      order({ placedAt: placed, acceptedAt: new Date(placed.getTime() - 30 * 60_000), readyAt: new Date(placed.getTime() - 40 * 60_000) }),
      order({ placedAt: placed, acceptedAt: new Date(placed.getTime() + 30_000), readyAt: new Date(placed.getTime() + 30_000 + 12 * 3600_000) }),
      order({ placedAt: placed, acceptedAt: new Date(placed.getTime() + 30_000), readyAt: new Date(placed.getTime() + 30_000 + 10 * 60_000) }),
    ], [], [], NOW);
    assert.equal(r.acceptSeconds, 30);
    assert.equal(r.prep.avgMinutes, 10);
  });

  it('ranks top items by sales from orders handed over', () => {
    const r = computeInsights(7, [
      order({ items: [{ productName: 'Chicken Biryani', qty: 1, lineTotal: 32000 }, { productName: 'Coke', qty: 2, lineTotal: 12000 }] }),
      order({ items: [{ productName: 'Coke', qty: 1, lineTotal: 6000 }] }),
      order({ status: 'CANCELLED', items: [{ productName: 'Paneer Biryani', qty: 5, lineTotal: 140000 }] }),
    ], [], [], NOW);
    assert.deepEqual(r.topItems, [{ name: 'Chicken Biryani', qty: 1, sales: 32000 }, { name: 'Coke', qty: 3, sales: 18000 }]);
  });

  it('averages ratings in the period', () => {
    const r = computeInsights(7, [], [], [{ rating: 5, createdAt: NOW }, { rating: 4, createdAt: NOW }, { rating: 4, createdAt: NOW }], NOW);
    assert.equal(r.ratings.avg, 4.3);
    assert.equal(r.ratings.stars.find((s) => s.stars === 4)!.count, 2);
  });
});
