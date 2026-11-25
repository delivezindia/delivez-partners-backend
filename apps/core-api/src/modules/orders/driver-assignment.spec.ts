import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { actionBlocked, distanceKm, etaMinutes, OPEN_WITH_RIDER, riderBlocked, TAB_STATUSES } from './driver-assignment';

describe('driver assignment rules', () => {
  it('every delivery status is in exactly one tab', () => {
    const all = Object.values(TAB_STATUSES).flat();
    assert.equal(all.length, 13);
    assert.equal(new Set(all).size, 13);
    assert.deepEqual(OPEN_WITH_RIDER, [...TAB_STATUSES.ASSIGNED, ...TAB_STATUSES.ON_THE_WAY]);
  });

  it('assign: only a waiting delivery without a driver', () => {
    assert.equal(actionBlocked('ASSIGN', 'SEARCHING_RIDER', false), null);
    assert.equal(actionBlocked('ASSIGN', 'CREATED', false), null);
    assert.match(actionBlocked('ASSIGN', 'ASSIGNED', true)!, /already has a driver/);
    assert.match(actionBlocked('ASSIGN', 'DELIVERED', true)!, /delivered/);
    assert.match(actionBlocked('ASSIGN', 'CANCELLED', false)!, /cancelled/);
  });

  it('change / remove the driver: until the pickup, not after', () => {
    for (const s of TAB_STATUSES.ASSIGNED) {
      assert.equal(actionBlocked('REASSIGN', s, true), null, s);
      assert.equal(actionBlocked('UNASSIGN', s, true), null, s);
    }
    for (const s of TAB_STATUSES.ON_THE_WAY) {
      assert.match(actionBlocked('REASSIGN', s, true)!, /already picked up/, s);
      assert.match(actionBlocked('UNASSIGN', s, true)!, /already picked up/, s);
    }
    assert.match(actionBlocked('REASSIGN', 'SEARCHING_RIDER', false)!, /no driver yet/);
    assert.match(actionBlocked('UNASSIGN', 'FAILED', true)!, /failed/);
    assert.match(actionBlocked('UNASSIGN', 'RETURNED_TO_STORE', true)!, /returned to store/);
  });

  it('drivers: approved ones can take deliveries, even offline; suspended, paused and unapproved cannot', () => {
    const base = { pausedAt: null, suspendedAt: null };
    assert.equal(riderBlocked({ ...base, status: 'ACTIVE' }), null);
    assert.equal(riderBlocked({ ...base, status: 'OFFLINE' }), null);
    assert.match(riderBlocked({ ...base, status: 'ONBOARDING' })!, /not approved/);
    assert.match(riderBlocked({ ...base, status: 'SUSPENDED' })!, /suspended/);
    assert.match(riderBlocked({ ...base, status: 'ACTIVE', suspendedAt: new Date() })!, /suspended/);
    assert.match(riderBlocked({ ...base, status: 'ACTIVE', pausedAt: new Date() })!, /paused/);
  });

  it('distance and ETA', () => {
    assert.equal(distanceKm(26.85, 81.0, 26.85, 81.0), 0);
    // Hazratganj → Gomti Nagar, Lucknow: about 6 km in a straight line.
    const km = distanceKm(26.8467, 80.9462, 26.8496, 81.0072);
    assert.ok(km > 5.5 && km < 6.5, String(km));
    assert.equal(etaMinutes(0), 3);
    assert.equal(etaMinutes(5), 15);
  });
});
