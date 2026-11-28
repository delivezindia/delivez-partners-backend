import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { attendanceStatus, isFresh, locationBlocker, missingCheck, needsCompanyVehicle, shiftMinutes, VEHICLE_CATEGORIES, VEHICLE_CHECKS } from './rider-attendance';
import { istDay } from './rider-attendance.service';

const t = (iso: string) => new Date(iso);

describe('rider attendance rules', () => {
  it('status follows the latest shift', () => {
    assert.equal(attendanceStatus(null), 'NOT_PUNCHED_IN');
    const open = { punchInAt: t('2026-11-26T03:30:00Z'), punchOutAt: null, breaks: [] };
    assert.equal(attendanceStatus(open), 'SHIFT_ACTIVE');
    assert.equal(attendanceStatus({ ...open, breaks: [{ startedAt: t('2026-11-26T05:00:00Z'), endedAt: null }] }), 'ON_BREAK');
    assert.equal(attendanceStatus({ ...open, breaks: [{ startedAt: t('2026-11-26T05:00:00Z'), endedAt: t('2026-11-26T05:15:00Z') }] }), 'SHIFT_ACTIVE');
    assert.equal(attendanceStatus({ ...open, punchOutAt: t('2026-11-26T12:00:00Z') }), 'SHIFT_COMPLETED');
  });

  it('minutes: worked = shift − breaks, running break counts to now', () => {
    const s = { punchInAt: t('2026-11-26T03:30:00Z'), punchOutAt: null, breaks: [{ startedAt: t('2026-11-26T05:00:00Z'), endedAt: t('2026-11-26T05:20:00Z') }, { startedAt: t('2026-11-26T07:00:00Z'), endedAt: null }] };
    assert.deepEqual(shiftMinutes(s, t('2026-11-26T07:10:00Z')), { totalMinutes: 220, breakMinutes: 30, workedMinutes: 190 });
    // Clock moved backwards: never negative.
    assert.deepEqual(shiftMinutes({ ...s, breaks: [] }, t('2026-11-26T03:00:00Z')), { totalMinutes: 0, breakMinutes: 0, workedMinutes: 0 });
  });

  it('GPS fix must be ±100 m or better; unknown accuracy is accepted', () => {
    assert.equal(locationBlocker(undefined), null);
    assert.equal(locationBlocker(100), null);
    assert.match(locationBlocker(140)!, /±140 m/);
  });

  it('photos must be within 10 minutes (either way)', () => {
    const now = t('2026-11-26T10:00:00Z');
    assert.ok(isFresh(t('2026-11-26T09:51:00Z'), now));
    assert.ok(isFresh(t('2026-11-26T10:02:00Z'), now));
    assert.ok(!isFresh(t('2026-11-26T09:49:00Z'), now));
  });

  it('every checklist line must be confirmed; lists match the app', () => {
    for (const cat of VEHICLE_CATEGORIES) {
      const { checks, returnChecks } = VEHICLE_CHECKS[cat];
      assert.ok(checks[0].id === 'identity' && returnChecks[0].id === 'identity');
      assert.equal(missingCheck(checks, checks.map((c) => c.id)), null);
      assert.equal(new Set(checks.map((c) => c.id)).size, checks.length);
    }
    assert.equal(missingCheck(VEHICLE_CHECKS.BIKE.checks, ['identity', 'condition', 'bag', 'gear'])?.id, 'kit');
    assert.equal(VEHICLE_CHECKS.TRUCK.checks.length, 7);
    assert.ok(VEHICLE_CHECKS.BIKE.returnChecks.some((c) => c.id === 'keys'));
  });

  it('company vehicle only for COMPANY_PROVIDED applications', () => {
    assert.ok(needsCompanyVehicle({ vehicleProvider: 'COMPANY_PROVIDED' }));
    assert.ok(!needsCompanyVehicle({ vehicleProvider: 'OWN_VEHICLE' }));
    assert.ok(!needsCompanyVehicle(null));
  });

  it('India day boundaries', () => {
    const d = istDay(t('2026-11-26T20:00:00Z')); // 01:30 IST on the 27th
    assert.equal(d.start.toISOString(), '2026-11-26T18:30:00.000Z');
    assert.equal(d.end.toISOString(), '2026-11-27T18:30:00.000Z');
  });
});
