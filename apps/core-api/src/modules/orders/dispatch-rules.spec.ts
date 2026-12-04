import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { acceptRate, autoBlocked, autoGaveUp, dispatchConfig, loadBlocked, moduleBlocked, modulesFor, riderScore, searchRadiusKm, timeToOffer, type RiderForDispatch } from './dispatch-rules';

const cfg = dispatchConfig({});
const now = new Date('2026-11-19T12:00:00Z');
const ago = (s: number) => new Date(now.getTime() - s * 1000);
const rider = (o: Partial<RiderForDispatch> = {}): RiderForDispatch => ({ status: 'ACTIVE', isOnline: true, pausedAt: null, suspendedAt: null, lastLat: 12.97, lastLng: 77.64, lastSeenAt: ago(20), ...o });

describe('dispatch rules', () => {
  it('defaults, and settings from the environment (clamped)', () => {
    assert.deepEqual([cfg.auto, cfg.offerSeconds, cfg.maxActive, cfg.radiusKm, cfg.gpsFreshSeconds], [true, 30, 2, [3, 5, 8], 180]);
    const c = dispatchConfig({ DISPATCH_AUTO: 'off', DISPATCH_OFFER_SECONDS: '5', DISPATCH_MAX_ACTIVE: '1', DISPATCH_RADIUS_KM: '2,4,6' });
    assert.deepEqual([c.auto, c.offerSeconds, c.maxActive, c.radiusKm], [false, 10, 1, [2, 4, 6]]);
    assert.deepEqual(dispatchConfig({ DISPATCH_RADIUS_KM: 'junk' }).radiusKm, [3, 5, 8]);
  });

  it('search radius widens the longer an order waits', () => {
    assert.equal(searchRadiusKm(0, cfg), 3);
    assert.equal(searchRadiusKm(2.5, cfg), 5);
    assert.equal(searchRadiusKm(9, cfg), 8);
  });

  it('auto-dispatch gives up after the search limit (ops assign by hand)', () => {
    assert.equal(autoGaveUp(44, cfg), false);
    assert.equal(autoGaveUp(46, cfg), true);
    assert.equal(autoGaveUp(46, dispatchConfig({ DISPATCH_MAX_SEARCH_MINUTES: '120' })), false);
  });

  it('only online, approved riders with fresh GPS get offers', () => {
    assert.equal(autoBlocked(rider(), now, cfg), null);
    assert.equal(autoBlocked(rider({ isOnline: false }), now, cfg), 'Offline');
    assert.equal(autoBlocked(rider({ pausedAt: now }), now, cfg), 'Paused by ops');
    assert.equal(autoBlocked(rider({ status: 'SUSPENDED' }), now, cfg), 'Suspended');
    assert.equal(autoBlocked(rider({ status: 'ONBOARDING' }), now, cfg), 'Not approved');
    assert.equal(autoBlocked(rider({ lastLat: null }), now, cfg), 'No GPS location yet');
    assert.equal(autoBlocked(rider({ lastSeenAt: ago(181) }), now, cfg), 'GPS not updated recently');
  });

  it('load: free riders yes; a second order only from the same shop, before pickup; never above the limit', () => {
    const shop = { lat: 12.9784, lng: 77.6408 };
    assert.equal(loadBlocked([], shop, cfg), null);
    assert.equal(loadBlocked([{ pickupLat: 12.9785, pickupLng: 77.6409, status: 'EN_ROUTE_TO_PICKUP' }], shop, cfg), null);
    assert.match(loadBlocked([{ pickupLat: 12.9785, pickupLng: 77.6409, status: 'PICKED_UP' }], shop, cfg)!, /Busy/);
    assert.match(loadBlocked([{ pickupLat: 13.05, pickupLng: 77.7, status: 'ASSIGNED' }], shop, cfg)!, /Busy/);
    const two = [{ pickupLat: 12.9785, pickupLng: 77.6409, status: 'ASSIGNED' as const }, { pickupLat: 12.9785, pickupLng: 77.6409, status: 'ASSIGNED' as const }];
    assert.match(loadBlocked(two, shop, cfg)!, /most allowed/);
  });

  it('timing: offer when food is ready within travel time + lead, not earlier', () => {
    const in20 = new Date(now.getTime() + 20 * 60_000), in7 = new Date(now.getTime() + 7 * 60_000);
    assert.equal(timeToOffer({ readyAtEstimate: in20, orderStatus: 'PREPARING' }, 5, now, cfg), false);
    assert.equal(timeToOffer({ readyAtEstimate: in7, orderStatus: 'PREPARING' }, 5, now, cfg), true);
    assert.equal(timeToOffer({ readyAtEstimate: in20, orderStatus: 'READY' }, 5, now, cfg), true);
    assert.equal(timeToOffer({ readyAtEstimate: null, orderStatus: 'ACCEPTED' }, 5, now, cfg), true);
  });

  it('score: nearer is better; busy, unreliable riders rank lower; long-idle riders get a nudge', () => {
    const base = { etaToPickupMin: 6, load: 0, idleMinutes: 0, acceptRate: 1 };
    assert.ok(riderScore({ ...base, etaToPickupMin: 3 }) < riderScore(base));
    assert.ok(riderScore({ ...base, load: 1 }) > riderScore(base));
    assert.ok(riderScore({ ...base, acceptRate: 0.2 }) > riderScore(base));
    assert.ok(riderScore({ ...base, idleMinutes: 25 }) < riderScore(base));
    assert.equal(acceptRate({ accepted: 0, declined: 0, expired: 0 }), null);
    assert.equal(acceptRate({ accepted: 3, declined: 1, expired: 0 }), 0.75);
  });
  it('module matching: each job goes to riders of its module', () => {
    assert.deepEqual(modulesFor({ vertical: 'EAT' }), ['food']);
    assert.deepEqual(modulesFor({ vertical: 'PHARMACY' }), ['quickCommerce', 'medical']);
    assert.equal(moduleBlocked('medical', { vertical: 'PHARMACY' }, {}), null);
    assert.ok(moduleBlocked('medical', { vertical: 'EAT' }, {}));
    assert.deepEqual(modulesFor({ vertical: 'LOCAL_STORES' }), ['localBazaar', 'quickCommerce']);
    assert.deepEqual(modulesFor({ oneService: 'COURIER' }), ['personalCourier']);
    assert.equal(moduleBlocked('food', { vertical: 'EAT' }), null);
    assert.match(moduleBlocked('quickCommerce', { vertical: 'EAT' })!, /needs food/);
    assert.equal(moduleBlocked('quickCommerce', { vertical: 'LOCAL_STORES' }), null);
    assert.equal(moduleBlocked('localBazaar', { vertical: 'LOCAL_STORES' }), null);
    assert.match(moduleBlocked('food', { vertical: 'GROCERY' })!, /quickCommerce/);
    // Delivez One jobs only to riders approved for that module
    assert.equal(moduleBlocked('forgetSomething', { oneService: 'FORGOT_SOMETHING' }), null);
    assert.ok(moduleBlocked('personalCourier', { oneService: 'RETURN_PICKUP' }));
    assert.ok(moduleBlocked('food', { oneService: 'COURIER' }));
    // riders with no module (approved before modules): Delivez Now yes, Delivez One no
    assert.equal(moduleBlocked(null, { vertical: 'EAT' }), null);
    assert.ok(moduleBlocked(null, { oneService: 'COURIER' }));
    // switched off: anyone
    assert.equal(moduleBlocked('food', { vertical: 'GROCERY' }, { DISPATCH_MODULE_MATCH: 'off' }), null);
  });
});
