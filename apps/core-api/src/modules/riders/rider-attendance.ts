/**
 * Rider attendance rules (Delivez Agent app: Punch In → breaks → Punch Out), shared by the rider API, ops and tests.
 * The checklists are the app's own (lib/features/attendance/domain/vehicle_verification.dart), same ids and wording,
 * so the server can insist every line was confirmed.
 */

export const VEHICLE_CATEGORIES = ['BIKE', 'THREE_WHEELER', 'FOUR_WHEELER', 'TRUCK'] as const;
export type VehicleCategory = (typeof VEHICLE_CATEGORIES)[number];

export const ATTENDANCE_POLICY = {
  /** A GPS fix with a larger error radius is refused (the app's AttendancePolicy.maxLocationAccuracyMeters). */
  maxLocationAccuracyM: 100,
  /** Selfies and vehicle photos must be taken within this many minutes of the punch (AttendancePolicy.photoFreshness). */
  photoFreshMinutes: 10,
  /** Shortest damage / issue note at vehicle return (VehicleReturnInput.minIssueNoteLength). */
  minIssueNoteLength: 10,
  /** Photos: images only. */
  photoTypes: ['image/jpeg', 'image/png', 'image/webp'] as const,
};

export type Check = { id: string; label: string };
const c = (id: string, label: string): Check => ({ id, label });
const papers = c('papers', 'RC, insurance, pollution and permit papers are in the vehicle');
const fuel = c('fuel', 'Fuel or charge is sufficient for the shift');
const keys = c('keys', 'The keys are handed back at the hub');
const papersBack = c('papers', 'RC, insurance, pollution and permit papers are back in the vehicle');

export const VEHICLE_CHECKS: Record<VehicleCategory, { title: string; checks: Check[]; returnTitle: string; returnChecks: Check[] }> = {
  BIKE: {
    title: 'Company Bike Verification',
    checks: [
      c('identity', 'This is the bike assigned to me: its number plate matches the registration shown above'),
      c('condition', 'Tyres, brakes, lights, horn and mirrors are in working condition'),
      c('bag', 'Delivery bag and carrier box are fitted, clean and undamaged'),
      c('gear', 'Helmet and reflective jacket are with the bike'),
      c('kit', 'Rain cover and phone mount are in the kit'),
    ],
    returnTitle: 'Company Bike Return',
    returnChecks: [
      c('identity', 'I am returning the same bike I took at punch-in: its number plate matches the registration shown above'),
      c('condition', 'I checked the tyres, brakes, lights, mirrors and body before handing the bike back'),
      keys,
      c('bag', 'Delivery bag and carrier box are returned with the bike'),
      c('gear', 'Helmet, reflective jacket, rain cover and phone mount are returned'),
    ],
  },
  THREE_WHEELER: {
    title: 'Company Three-Wheeler Verification',
    checks: [
      c('identity', 'This is the three-wheeler assigned to me: its number plate matches the registration shown above'),
      c('condition', 'Tyres and spare, brakes, lights, horn and mirrors are in working condition'),
      c('body', 'Cargo body is dry and clean, and its doors or cover lock'),
      papers,
      fuel,
    ],
    returnTitle: 'Company Three-Wheeler Return',
    returnChecks: [
      c('identity', 'I am returning the same three-wheeler I took at punch-in: its number plate matches the registration shown above'),
      c('condition', 'I checked the tyres, brakes, lights, mirrors and cargo body before handing the vehicle back'),
      keys,
      papersBack,
    ],
  },
  FOUR_WHEELER: {
    title: 'Company Four-Wheeler Verification',
    checks: [
      c('identity', 'This is the vehicle assigned to me: its number plate matches the registration shown above'),
      c('condition', 'Tyres and spare, brakes, lights, horn and mirrors are in working condition'),
      c('body', 'Cargo area is dry and clean, and the door locks work'),
      papers,
      fuel,
    ],
    returnTitle: 'Company Four-Wheeler Return',
    returnChecks: [
      c('identity', 'I am returning the same vehicle I took at punch-in: its number plate matches the registration shown above'),
      c('condition', 'I checked the tyres, brakes, lights, mirrors and cargo area before handing the vehicle back'),
      keys,
      papersBack,
    ],
  },
  TRUCK: {
    title: 'Company Truck Verification',
    checks: [
      c('identity', 'This is the truck assigned to me: its number plate matches the registration shown above'),
      c('tyres', 'Tyres and spare are inflated, with no cuts'),
      c('lights', 'Headlights, indicators and reverse horn work'),
      c('body', 'Cargo body is dry and clean, and the door locks work'),
      c('straps', 'Ratchet straps and corner guards are on board'),
      papers,
      fuel,
    ],
    returnTitle: 'Company Truck Return',
    returnChecks: [
      c('identity', 'I am returning the same truck I took at punch-in: its number plate matches the registration shown above'),
      c('condition', 'I checked the tyres, lights, cargo body and door locks before handing the truck back'),
      keys,
      c('straps', 'Ratchet straps and corner guards are returned with the truck'),
      papersBack,
    ],
  },
};

export const isVehicleCategory = (v: unknown): v is VehicleCategory => (VEHICLE_CATEGORIES as readonly unknown[]).includes(v);

/** The first checklist line not confirmed, or null when all were. */
export function missingCheck(list: Check[], confirmed: string[]): Check | null {
  const got = new Set(confirmed);
  return list.find((x) => !got.has(x.id)) ?? null;
}

/** Why this GPS fix can't be used, or null. */
export function locationBlocker(accuracyM: number | null | undefined): string | null {
  const max = ATTENDANCE_POLICY.maxLocationAccuracyM;
  if (accuracyM != null && accuracyM > max) return `The GPS fix is only accurate to ±${Math.round(accuracyM)} m; ±${max} m or better is required. Move to open sky and try again.`;
  return null;
}

/** A photo taken at `capturedAt` is fresh at `now` (either direction, to allow small clock skew). */
export function isFresh(capturedAt: Date, now: Date): boolean {
  return Math.abs(now.getTime() - capturedAt.getTime()) <= ATTENDANCE_POLICY.photoFreshMinutes * 60_000;
}

export type AttendanceStatus = 'NOT_PUNCHED_IN' | 'SHIFT_ACTIVE' | 'ON_BREAK' | 'SHIFT_COMPLETED';

type ShiftLike = { punchInAt: Date; punchOutAt: Date | null; breaks: { startedAt: Date; endedAt: Date | null }[] };

/** The app's AttendanceStatus, from the latest shift (null = never punched in). */
export function attendanceStatus(latest: ShiftLike | null): AttendanceStatus {
  if (!latest) return 'NOT_PUNCHED_IN';
  if (latest.punchOutAt) return 'SHIFT_COMPLETED';
  return latest.breaks.some((b) => !b.endedAt) ? 'ON_BREAK' : 'SHIFT_ACTIVE';
}

/** Shift, break and working minutes at `now` (or at punch-out). Never negative. */
export function shiftMinutes(s: ShiftLike, now: Date) {
  const end = s.punchOutAt ?? now;
  const span = (a: Date, b: Date) => Math.max(0, (b.getTime() - a.getTime()) / 60_000);
  const total = span(s.punchInAt, end);
  const breaks = s.breaks.reduce((n, b) => n + span(b.startedAt, b.endedAt ?? end), 0);
  return { totalMinutes: Math.round(total), breakMinutes: Math.round(breaks), workedMinutes: Math.round(Math.max(0, total - breaks)) };
}

/** Riders whose application chose a company vehicle must verify it at punch-in. */
export function needsCompanyVehicle(legalVehicle: unknown): boolean {
  return (legalVehicle as { vehicleProvider?: string } | null)?.vehicleProvider === 'COMPANY_PROVIDED';
}
