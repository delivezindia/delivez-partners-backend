import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { customerEta, LATE_LEFT_MINUTES, travelMinutes } from './order-state.service';

const now = new Date('2027-01-02T07:30:00Z');
const min = (m: number) => new Date(now.getTime() + m * 60_000);
const order = (over: Partial<Parameters<typeof customerEta>[0]> = {}) => ({ status: 'READY', fulfilmentType: 'DELIVERY', currentEtaAt: min(10), promisedDeliveryAt: min(20), deliveryDistanceKm: 2, pickedUpAt: null, ...over });

describe('the arrival time the customer sees', () => {
  it('is the planned time while that is still ahead', () => {
    assert.deepEqual(customerEta(order(), now), min(10));
    assert.deepEqual(customerEta(order({ currentEtaAt: null }), now), min(20), 'the promised time before the shop accepts');
  });

  it('waiting for a rider after the planned time: now plus the ride', () => {
    assert.deepEqual(customerEta(order({ currentEtaAt: min(-15) }), now), min(travelMinutes(2)));
  });

  it('with the rider after the planned time: a few minutes', () => {
    for (const status of ['PICKED_UP', 'OUT_FOR_DELIVERY', 'ARRIVED']) assert.deepEqual(customerEta(order({ status, currentEtaAt: min(-3), pickedUpAt: min(-12) }), now), min(LATE_LEFT_MINUTES), status);
  });

  it('a pickup order past its time: now', () => {
    assert.deepEqual(customerEta(order({ fulfilmentType: 'PICKUP', currentEtaAt: min(-5) }), now), now);
  });

  it('a finished or cancelled order keeps its time; an unpaid draft has none', () => {
    for (const status of ['DELIVERED', 'COMPLETED', 'CANCELLED', 'REJECTED']) assert.deepEqual(customerEta(order({ status, currentEtaAt: min(-30) }), now), min(-30), status);
    assert.equal(customerEta(order({ status: 'DRAFT' }), now), null);
  });
});
