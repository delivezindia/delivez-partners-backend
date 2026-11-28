import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { allowedHandoverModes, payConfig, proofNeeded, riderPayout } from './rider-pay';

describe('rider payout & delivery proof', () => {
  it('₹25 + ₹7/km + ₹1/billed waiting minute, rounded to the rupee', () => {
    assert.equal(riderPayout({ distanceKm: 0 }), 2500);
    assert.equal(riderPayout({ distanceKm: 3.2 }), 4700); // 2500 + 2240 = 4740 → 4700
    assert.equal(riderPayout({ distanceKm: 2, waitingBilledMin: 5 }), 4400);
    assert.equal(riderPayout({ distanceKm: null }), 2500);
    assert.equal(riderPayout({ distanceKm: -1 }), 2500);
  });

  it('pay rule from env, bad values fall back', () => {
    const cfg = payConfig({ RIDER_PAY_BASE_PAISE: '3000', RIDER_PAY_PER_KM_PAISE: 'abc', RIDER_PAY_WAIT_PER_MIN_PAISE: '-5' });
    assert.deepEqual(cfg, { base: 3000, perKm: 700, waitPerMin: 100 });
    assert.equal(riderPayout({ distanceKm: 1 }, cfg), 3700);
  });

  it('cash orders: in person only', () => {
    assert.deepEqual(allowedHandoverModes({ cod: true }), ['IN_PERSON']);
    assert.deepEqual(allowedHandoverModes({ cod: false }), ['IN_PERSON', 'CONTACTLESS', 'SAFE_DROP']);
  });

  it('proof per mode', () => {
    assert.deepEqual(proofNeeded('IN_PERSON', true), { otp: true, photo: false, place: false });
    assert.deepEqual(proofNeeded('CONTACTLESS', true), { otp: true, photo: true, place: false });
    assert.deepEqual(proofNeeded('SAFE_DROP', true), { otp: false, photo: true, place: true });
    assert.deepEqual(proofNeeded('IN_PERSON', false), { otp: false, photo: false, place: false });
  });
});
