import type { DeliveryTaskStatus, OrderStatus, RiderStatus } from '@delivez/db';
import { distanceKm } from './driver-assignment';

/**
 * Auto-dispatch rules (pure — no database). The engine offers each waiting delivery to ONE rider at a time, best first;
 * the rider has a short window to accept, otherwise it moves to the next rider. Settings come from the environment so
 * each server can be tuned without a code change.
 */
export type DispatchConfig = {
  /** DISPATCH_AUTO=off stops automatic offers (ops still assigns by hand). */
  auto: boolean;
  /** How long a rider has to accept an offer. */
  offerSeconds: number;
  /** Most deliveries one rider may carry at once (2 = can take a second order from the same shop). */
  maxActive: number;
  /** Search radius around the shop, widening the longer an order waits: [first, after 2 min, after 5 min]. */
  radiusKm: [number, number, number];
  /** Riders whose last GPS ping is older than this aren't offered jobs (their position is unknown). */
  gpsFreshSeconds: number;
  /** Riders silent this long (app closed / no network) are switched offline — unless they're carrying an order. */
  offlineAfterSeconds: number;
  /** Start looking this many minutes before the rider would need to leave to reach the shop as the food is ready. */
  leadMinutes: number;
  /** Second order for a busy rider only from (almost) the same pickup point. */
  batchPickupKm: number;
  /** After this long without a rider, auto-dispatch stops and the delivery waits for ops to assign by hand. */
  maxSearchMinutes: number;
};

const num = (v: string | undefined, d: number, min: number, max: number) => {
  const n = Number(v);
  return Number.isFinite(n) && v !== undefined && v !== '' ? Math.min(max, Math.max(min, n)) : d;
};

export function dispatchConfig(env: Record<string, string | undefined> = process.env): DispatchConfig {
  const r = (env.DISPATCH_RADIUS_KM ?? '').split(',').map(Number).filter((x) => Number.isFinite(x) && x > 0);
  return {
    auto: (env.DISPATCH_AUTO ?? 'on').trim().toLowerCase() !== 'off',
    offerSeconds: num(env.DISPATCH_OFFER_SECONDS, 30, 10, 180),
    maxActive: num(env.DISPATCH_MAX_ACTIVE, 2, 1, 5),
    radiusKm: r.length === 3 ? [r[0], r[1], r[2]] : [3, 5, 8],
    gpsFreshSeconds: num(env.DISPATCH_GPS_FRESH_SECONDS, 180, 30, 1800),
    offlineAfterSeconds: num(env.DISPATCH_OFFLINE_AFTER_SECONDS, 600, 120, 7200),
    leadMinutes: num(env.DISPATCH_LEAD_MINUTES, 3, 0, 30),
    batchPickupKm: num(env.DISPATCH_BATCH_PICKUP_KM, 0.5, 0, 3),
    maxSearchMinutes: num(env.DISPATCH_MAX_SEARCH_MINUTES, 45, 5, 720),
  };
}

/** Auto-dispatch has given up on a delivery that has been searching this long — ops must assign it by hand. */
export const autoGaveUp = (searchingMinutes: number, cfg: DispatchConfig) => searchingMinutes > cfg.maxSearchMinutes;

/** Radius for an order that has been searching this many minutes. */
export function searchRadiusKm(searchingMinutes: number, cfg: DispatchConfig): number {
  if (searchingMinutes >= 5) return cfg.radiusKm[2];
  if (searchingMinutes >= 2) return cfg.radiusKm[1];
  return cfg.radiusKm[0];
}

/** Statuses of the order behind a task in which the food is (nearly) ready — always worth sending a rider. */
const READY_ORDER: OrderStatus[] = ['READY', 'READY_SOON'];

/**
 * Is it time to look for a rider? Not too early (the rider would wait at the shop), not too late:
 * start when "food ready" is within the rider's travel time + lead minutes.
 */
export function timeToOffer(t: { readyAtEstimate: Date | null; orderStatus: OrderStatus | null }, etaToPickupMin: number, now: Date, cfg: DispatchConfig): boolean {
  if (t.orderStatus && READY_ORDER.includes(t.orderStatus)) return true;
  if (!t.readyAtEstimate) return true;
  const minutesToReady = (t.readyAtEstimate.getTime() - now.getTime()) / 60_000;
  return minutesToReady <= etaToPickupMin + cfg.leadMinutes;
}

export type RiderForDispatch = {
  status: RiderStatus;
  isOnline: boolean;
  pausedAt: Date | null;
  suspendedAt: Date | null;
  lastLat: number | null;
  lastLng: number | null;
  lastSeenAt: Date | null;
};

/** Why the engine won't offer this rider anything right now; null when it can. (Ops can still assign by hand.) */
export function autoBlocked(r: RiderForDispatch, now: Date, cfg: DispatchConfig): string | null {
  if (r.status === 'SUSPENDED' || r.suspendedAt) return 'Suspended';
  if (r.status !== 'ACTIVE') return 'Not approved';
  if (r.pausedAt) return 'Paused by ops';
  if (!r.isOnline) return 'Offline';
  if (r.lastLat == null || r.lastLng == null || !r.lastSeenAt) return 'No GPS location yet';
  if (now.getTime() - r.lastSeenAt.getTime() > cfg.gpsFreshSeconds * 1000) return 'GPS not updated recently';
  return null;
}

export type ActiveLoad = { pickupLat: number; pickupLng: number; status: DeliveryTaskStatus }[];

const NOT_PICKED_UP: DeliveryTaskStatus[] = ['ASSIGNED', 'EN_ROUTE_TO_PICKUP', 'ARRIVED_AT_PICKUP', 'WAITING_AT_PICKUP'];

/**
 * Can this rider carry one more delivery from this pickup point? Free riders: yes. Busy riders: only up to maxActive,
 * and only a second order from the same shop they're still heading to (a batch) — never a detour mid-delivery.
 */
export function loadBlocked(active: ActiveLoad, pickup: { lat: number; lng: number }, cfg: DispatchConfig): string | null {
  if (active.length === 0) return null;
  if (active.length >= cfg.maxActive) return `Carrying ${active.length} — the most allowed`;
  const sameShop = active.some((t) => NOT_PICKED_UP.includes(t.status) && distanceKm(t.pickupLat, t.pickupLng, pickup.lat, pickup.lng) <= cfg.batchPickupKm);
  return sameShop ? null : 'Busy with another delivery';
}

/**
 * Lower is better. Mostly "minutes to reach the shop"; a rider already carrying an order costs more; riders idle for a
 * long time get a small nudge (fair share of work); riders who often let offers lapse rank a little lower.
 */
export function riderScore(x: { etaToPickupMin: number; load: number; idleMinutes: number; acceptRate: number | null }): number {
  const fairness = Math.min(30, Math.max(0, x.idleMinutes)) * 0.2;
  const reliability = x.acceptRate == null ? 0 : (1 - Math.min(1, Math.max(0, x.acceptRate))) * 5;
  return Math.round((x.etaToPickupMin + x.load * 6 - fairness + reliability) * 100) / 100;
}

/** Offers a rider let lapse or declined count against acceptance; offers cancelled by the system don't. */
export function acceptRate(counts: { accepted: number; declined: number; expired: number }): number | null {
  const n = counts.accepted + counts.declined + counts.expired;
  return n === 0 ? null : Math.round((counts.accepted / n) * 100) / 100;
}

/**
 * Which rider-app modules may take a delivery. A rider approved for one module (ops set `assignedModule` on approval)
 * only gets offers from that kind of job. Local shops also go to Quick Commerce riders until enough Local Bazaar
 * riders have signed up. DISPATCH_MODULE_MATCH=off turns matching off (any approved rider, as before).
 */
export const ONE_SERVICES = ['COURIER', 'FORGOT_SOMETHING', 'RETURN_PICKUP', 'AIRPORT_LUGGAGE', 'CONFIDENTIAL'] as const;
export type OneService = (typeof ONE_SERVICES)[number];
export const ONE_SERVICE_MODULE: Record<OneService, string> = { COURIER: 'personalCourier', FORGOT_SOMETHING: 'forgetSomething', RETURN_PICKUP: 'returnPickup', AIRPORT_LUGGAGE: 'airportLuggage', CONFIDENTIAL: 'confidential' };
// Medicines: riders approved for Medical & Pharmaceutical and Quick Commerce riders (the Delivez Now "Pharmacy" service). The first
// module is the one the rider app files the job under, so a medicine order shows under Medical.
const VERTICAL_MODULES: Record<string, string[]> = { EAT: ['food'], GROCERY: ['quickCommerce'], PHARMACY: ['medical', 'quickCommerce'], LOCAL_STORES: ['localBazaar', 'quickCommerce'], RUSH: ['quickCommerce'] };
/** The Delivez Now modules — riders approved before modules existed (no module) keep getting these jobs. */
const NOW_MODULES = ['food', 'quickCommerce', 'localBazaar'];

export function modulesFor(job: { vertical?: string | null; oneService?: OneService | null }): string[] {
  if (job.oneService) return [ONE_SERVICE_MODULE[job.oneService]];
  return VERTICAL_MODULES[job.vertical ?? ''] ?? NOW_MODULES;
}

/** Null when this rider's module may take the job; otherwise why not (shown to ops). */
export function moduleBlocked(riderModule: string | null | undefined, job: { vertical?: string | null; oneService?: OneService | null }, env: Record<string, string | undefined> = process.env): string | null {
  if ((env.DISPATCH_MODULE_MATCH ?? 'on').trim().toLowerCase() === 'off') return null;
  const allowed = modulesFor(job);
  if (!riderModule) return job.oneService ? 'Not approved for Delivez One jobs' : null;
  return allowed.includes(riderModule) ? null : `Works in ${riderModule}, this job needs ${allowed.join(' or ')}`;
}

/** Rider-app steps a rider can report themselves. PICKED_UP is confirmed by the shop (rider's handover code / QR). */
export const RIDER_STEPS = ['EN_ROUTE_TO_PICKUP', 'ARRIVED_AT_PICKUP', 'EN_ROUTE_TO_DROP', 'ARRIVED_AT_DROP', 'DELIVERED', 'FAILED'] as const;
export type RiderStep = (typeof RIDER_STEPS)[number];

/** Reasons a rider can give when declining (shown as buttons in the rider app). */
export const DECLINE_REASONS = ['TOO_FAR', 'VEHICLE_ISSUE', 'ON_BREAK', 'LOW_BATTERY', 'UNSAFE_AREA', 'OTHER'] as const;
export type DeclineReason = (typeof DECLINE_REASONS)[number];
