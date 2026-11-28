import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cashLimitPaise, codBlocker, packagingBlocker, packagingIssues, prepDelayBlocker, prepState } from './food-rules';
import { billedWaitMinutes } from './rider-pay';

const now = new Date('2026-11-27T13:00:00+05:30');
const min = (m: number) => new Date(now.getTime() + m * 60_000);
const okPack = { sealIntact: true, hotColdSeparated: true, inThermalBag: true, spillSafe: true, photoKey: 'riders/r/proof/t/a.jpg' };

describe('food delivery rules', () => {
  it('kitchen state: preparing → delayed 5 min after the ready time', () => {
    assert.equal(prepState({ orderStatus: 'PREPARING', readyAt: min(3) }, now).state, 'PREPARING');
    assert.equal(prepState({ orderStatus: 'PREPARING', readyAt: min(-4) }, now).state, 'PREPARING');
    const late = prepState({ orderStatus: 'READY_SOON', readyAt: min(-7) }, now);
    assert.deepEqual([late.state, late.lateByMin], ['DELAYED', 7]);
    assert.equal(prepState({ orderStatus: 'READY', readyAt: min(-20) }, now).state, 'READY');
    assert.equal(prepState({ orderStatus: 'PLACED', readyAt: null }, now).state, 'NOT_STARTED');
    assert.equal(prepState({ orderStatus: 'PICKED_UP', readyAt: min(-20) }, now).state, 'PICKED_UP');
  });

  it('food-late report: only when late, not twice in 5 min', () => {
    assert.match(prepDelayBlocker(prepState({ orderStatus: 'PREPARING', readyAt: min(2) }, now), null, now)!, /report it in 7 min/);
    assert.match(prepDelayBlocker(prepState({ orderStatus: 'READY', readyAt: min(-9) }, now), null, now)!, /marked the food ready/);
    assert.match(prepDelayBlocker(prepState({ orderStatus: 'PREPARING', readyAt: null }, now), null, now)!, /not quoted/);
    const late = prepState({ orderStatus: 'PREPARING', readyAt: min(-6) }, now);
    assert.equal(prepDelayBlocker(late, null, now), null);
    assert.match(prepDelayBlocker(late, min(-2), now)!, /Already reported/);
    assert.equal(prepDelayBlocker(late, min(-6), now), null);
  });

  it('packaging check: photo always; a failed check needs a note', () => {
    assert.equal(packagingBlocker(okPack), null);
    assert.match(packagingBlocker({ ...okPack, photoKey: '' })!, /photo/);
    assert.equal(packagingBlocker({ ...okPack, sealIntact: false }), 'Add a note for the shop: seal or sticker broken');
    assert.equal(packagingBlocker({ ...okPack, sealIntact: false, note: 'Sticker torn' }), null);
    assert.deepEqual(packagingIssues({ ...okPack, sealIntact: false, spillSafe: false }), ['sealIntact', 'spillSafe']);
  });

  it('COD by UPI needs the 12-digit UTR', () => {
    assert.equal(codBlocker('CASH', undefined), null);
    assert.equal(codBlocker('UPI', '412345678901'), null);
    assert.equal(codBlocker('UPI', ' 412345678901 '), null);
    assert.match(codBlocker('UPI', '41234')!, /12-digit/);
    assert.match(codBlocker('UPI', undefined)!, /12-digit/);
  });

  it('cash limit from env, ₹5,000 by default', () => {
    assert.equal(cashLimitPaise({}), 500_000);
    assert.equal(cashLimitPaise({ RIDER_CASH_LIMIT_PAISE: '300000' }), 300_000);
    assert.equal(cashLimitPaise({ RIDER_CASH_LIMIT_PAISE: 'x' }), 500_000);
  });

  it('paid waiting: minutes after the free 10', () => {
    assert.equal(billedWaitMinutes({ waitingStartedAt: null, waitingFreeMinutes: 10 }, now), 0);
    assert.equal(billedWaitMinutes({ waitingStartedAt: min(-8), waitingFreeMinutes: 10 }, now), 0);
    assert.equal(billedWaitMinutes({ waitingStartedAt: min(-14.5), waitingFreeMinutes: 10 }, now), 4);
  });
});
