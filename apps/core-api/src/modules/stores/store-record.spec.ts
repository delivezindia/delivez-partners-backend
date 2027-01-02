import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { reasonOf, storeRecord, type RecordOrder } from './store-record';

const T0 = new Date('2027-01-02T06:00:00.000Z');
const plus = (m: number) => new Date(T0.getTime() + m * 60_000);
let n = 0;
function order(over: Partial<RecordOrder> = {}): RecordOrder {
  return { orderNumber: `DEL-${++n}`, status: 'DELIVERED', placedAt: T0, acceptedAt: plus(1), readyAt: plus(16), promisedPrepMinutes: 15, cancelCode: null, cancelFault: null, ...over };
}

describe('store order record', () => {
  it('says why an order counted against the shop', () => {
    assert.equal(reasonOf(order({ status: 'REJECTED', cancelCode: 'ACCEPT_TIMEOUT', cancelFault: 'STORE', acceptedAt: null, readyAt: null }))?.reason, 'MISSED');
    assert.equal(reasonOf(order({ status: 'CANCELLED', cancelCode: 'RX_TIMEOUT', cancelFault: 'STORE', acceptedAt: null, readyAt: null }))?.reason, 'MISSED');
    assert.equal(reasonOf(order({ status: 'REJECTED', cancelCode: 'STORE_TOO_BUSY', cancelFault: 'STORE', acceptedAt: null, readyAt: null }))?.reason, 'DECLINED');
    assert.equal(reasonOf(order({ status: 'REJECTED', acceptedAt: null, readyAt: null }))?.reason, 'DECLINED'); // older rejects have no fault recorded
    assert.equal(reasonOf(order({ status: 'CANCELLED', cancelCode: 'OPS_STORE_CANNOT_FULFIL', cancelFault: 'STORE' }))?.reason, 'STORE_CANCELLED');
    assert.deepEqual(reasonOf(order({ acceptedAt: plus(5), readyAt: plus(20) })), { reason: 'ACCEPT_LATE', minutes: 5 });
    assert.deepEqual(reasonOf(order({ readyAt: plus(1 + 15 + 12) })), { reason: 'READY_LATE', minutes: 12 });
  });

  it('does not hold other people’s cancels or small delays against the shop', () => {
    assert.equal(reasonOf(order()), null);
    assert.equal(reasonOf(order({ readyAt: plus(1 + 15 + 9) })), null); // within the 10-minute grace
    assert.equal(reasonOf(order({ status: 'CANCELLED', cancelCode: 'OPS_NO_RIDER', cancelFault: 'PLATFORM' })), null);
    assert.equal(reasonOf(order({ status: 'CANCELLED', cancelCode: 'CUSTOMER_CANCELLED', cancelFault: 'CUSTOMER', acceptedAt: null, readyAt: null })), null);
  });

  it('works out the SLA share and raises the same flags as the admin report', () => {
    const orders = [
      ...Array.from({ length: 6 }, () => order()),
      order({ status: 'REJECTED', cancelCode: 'ACCEPT_TIMEOUT', cancelFault: 'STORE', acceptedAt: null, readyAt: null, placedAt: plus(60) }),
      order({ status: 'REJECTED', cancelCode: 'ACCEPT_TIMEOUT', cancelFault: 'STORE', acceptedAt: null, readyAt: null, placedAt: plus(30) }),
      order({ status: 'CANCELLED', cancelCode: 'CUSTOMER_CANCELLED', cancelFault: 'CUSTOMER', acceptedAt: null, readyAt: null }),
    ];
    const r = storeRecord(orders, [order(), order()]);
    assert.equal(r.judged, 8); // the customer's own cancel before accepting doesn't count either way
    assert.equal(r.slaPct, 75);
    assert.equal(r.previousSlaPct, 100);
    assert.deepEqual(r.missed, { count: 2, pct: 22.2 });
    assert.deepEqual(r.flags, ['MISSED']);
    assert.equal(r.againstCount, 2);
    assert.deepEqual(r.against.map((a) => a.reason), ['MISSED', 'MISSED']);
    assert.ok(r.against[0].placedAt > r.against[1].placedAt, 'newest first');
  });

  it('needs enough orders before it flags anything', () => {
    const r = storeRecord([order({ status: 'REJECTED', cancelCode: 'ACCEPT_TIMEOUT', cancelFault: 'STORE', acceptedAt: null, readyAt: null })], []);
    assert.deepEqual(r.flags, []);
    assert.equal(r.previousSlaPct, null);
  });

  it('flags slow prep when a quarter of orders are ready after the promise', () => {
    const r = storeRecord([order(), order(), order(), order({ readyAt: plus(20) }), order({ readyAt: plus(20) })], []);
    assert.deepEqual(r.readyLate, { count: 2, of: 5, pct: 40 });
    assert.deepEqual(r.flags, ['SLOW']);
    assert.equal(r.slaPct, 100); // a few minutes late is inside the SLA grace, but still shows as "ready late"
  });
});
