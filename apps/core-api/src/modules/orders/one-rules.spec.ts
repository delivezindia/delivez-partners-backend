import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bridgeBlocker, bridgeSignature, callbackDelayMs, dropProof, fourDigits, oneBookingStatus, oneHandoverModes, pickupBlocker, weightOk } from './one-rules';

describe('Delivez One rules', () => {
  it('courier pickup: photo, every parcel checked, damaged or overweight parcels refused', () => {
    const d = { parcels: [{ weightKg: 2 }, { fragile: true }] };
    assert.match(pickupBlocker('COURIER', d, { code: '1234', photoKey: '' })!, /photo/);
    assert.match(pickupBlocker('COURIER', d, { code: '1234', photoKey: 'k', parcels: [{ index: 0, condition: 'OK', weightKg: 2 }] })!, /parcel 2 of 2/);
    assert.match(pickupBlocker('COURIER', d, { code: '1234', photoKey: 'k', parcels: [{ index: 0, condition: 'DAMAGED' }, { index: 1, condition: 'OK' }] })!, /damaged/);
    assert.match(pickupBlocker('COURIER', d, { code: '1234', photoKey: 'k', parcels: [{ index: 0, condition: 'OK', weightKg: 4 }, { index: 1, condition: 'OK' }] })!, /weighs 4 kg/);
    assert.equal(pickupBlocker('COURIER', d, { code: '1234', photoKey: 'k', parcels: [{ index: 0, condition: 'OK', weightKg: 2.6 }, { index: 1, condition: 'OK' }] }), null);
    assert.equal(weightOk(2, 2.9), true);
    assert.equal(weightOk(2, 3.0), false);
  });

  it('forget something: who handed over, every item, serial numbers when asked', () => {
    const d = { items: [{ name: 'Laptop', qty: 1, serialRequired: true }, { name: 'Charger', qty: 1 }] };
    assert.match(pickupBlocker('FORGOT_SOMETHING', d, { code: '1', photoKey: 'k' })!, /name of the person/);
    assert.match(pickupBlocker('FORGOT_SOMETHING', d, { code: '1', photoKey: 'k', handedOverBy: 'Reception', items: [{ index: 0, status: 'OK' }] })!, /serial number of Laptop/);
    assert.match(pickupBlocker('FORGOT_SOMETHING', d, { code: '1', photoKey: 'k', handedOverBy: 'Reception', items: [{ index: 0, status: 'OK', serial: 'SN1' }, { index: 1, status: 'MISSING' }] })!, /Charger is missing/);
    assert.equal(pickupBlocker('FORGOT_SOMETHING', d, { code: '1', photoKey: 'k', handedOverBy: 'Reception', items: [{ index: 0, status: 'OK', serial: 'SN1' }, { index: 1, status: 'OK' }] }), null);
  });

  it('return pickup: the reference on the parcel must match the booking', () => {
    const d = { returnRef: 'RET-12345', items: [{ name: 'Shoes', qty: 1 }] };
    assert.match(pickupBlocker('RETURN_PICKUP', d, { code: '1', photoKey: 'k' })!, /Return ID/);
    assert.match(pickupBlocker('RETURN_PICKUP', d, { code: '1', photoKey: 'k', returnRef: 'RET-99999' })!, /does not match/);
    assert.equal(pickupBlocker('RETURN_PICKUP', d, { code: '1', photoKey: 'k', returnRef: 'ret 12345', items: [{ index: 0, status: 'DAMAGED' }] }), null);
  });

  it('handover at the drop: cash, returns and fragile parcels in person; surprise gifts by photo + name', () => {
    assert.deepEqual(oneHandoverModes('COURIER', {}, true), ['IN_PERSON']);
    assert.deepEqual(oneHandoverModes('RETURN_PICKUP', { safeDropAllowed: true }, false), ['IN_PERSON']);
    assert.deepEqual(oneHandoverModes('COURIER', { safeDropAllowed: true }, false), ['IN_PERSON', 'CONTACTLESS', 'SAFE_DROP']);
    assert.deepEqual(oneHandoverModes('COURIER', { safeDropAllowed: true, parcels: [{ fragile: true }] }, false), ['IN_PERSON', 'CONTACTLESS']);
    assert.deepEqual(dropProof('COURIER', {}, 'IN_PERSON'), { code: true, photo: false, receivedBy: false, place: false });
    assert.deepEqual(dropProof('COURIER', { gift: { surprise: true } }, 'IN_PERSON'), { code: false, photo: true, receivedBy: true, place: false });
    assert.deepEqual(dropProof('FORGOT_SOMETHING', {}, 'SAFE_DROP'), { code: false, photo: true, receivedBy: false, place: true });
  });

  it('status names per Delivez One service', () => {
    assert.equal(oneBookingStatus('COURIER', 'ASSIGNED'), 'PICKUP_ASSIGNED');
    assert.equal(oneBookingStatus('FORGOT_SOMETHING', 'ASSIGNED'), 'PARTNER_ASSIGNED');
    assert.equal(oneBookingStatus('RETURN_PICKUP', 'ARRIVED_AT_DROP'), 'AT_DESTINATION');
    assert.equal(oneBookingStatus('COURIER', 'EN_ROUTE_TO_PICKUP'), null);
  });

  it('server-to-server signature: genuine and fresh only', () => {
    const body = Buffer.from('{"a":1}');
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = bridgeSignature('s3cret', ts, body);
    assert.equal(bridgeBlocker('s3cret', ts, sig, body), null);
    assert.match(bridgeBlocker('other', ts, sig, body)!, /Bad/);
    assert.match(bridgeBlocker('s3cret', ts, sig, Buffer.from('{"a":2}'))!, /Bad/);
    assert.match(bridgeBlocker('s3cret', String(Number(ts) - 600), sig, body)!, /expired/);
    assert.match(bridgeBlocker(undefined, ts, sig, body)!, /not set/);
  });

  it('retries back off up to 30 minutes; codes are 4 digits', () => {
    assert.equal(callbackDelayMs(1), 15_000);
    assert.equal(callbackDelayMs(3), 60_000);
    assert.equal(callbackDelayMs(30), 30 * 60_000);
    assert.equal(fourDigits(() => 0.0042), '0042');
  });
});
