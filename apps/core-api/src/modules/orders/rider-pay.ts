/**
 * What a rider earns for one delivery (paise). Shown as an estimate on the offer and the task, fixed on DELIVERED.
 * Defaults: ₹25 per delivery + ₹7 per km (shop → customer) + ₹1 per billed waiting minute at the shop, rounded to the rupee.
 * Change with RIDER_PAY_BASE_PAISE, RIDER_PAY_PER_KM_PAISE, RIDER_PAY_WAIT_PER_MIN_PAISE.
 */
export function payConfig(env: NodeJS.ProcessEnv = process.env) {
  const n = (v: string | undefined, d: number) => (v != null && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);
  return { base: n(env.RIDER_PAY_BASE_PAISE, 2500), perKm: n(env.RIDER_PAY_PER_KM_PAISE, 700), waitPerMin: n(env.RIDER_PAY_WAIT_PER_MIN_PAISE, 100) };
}

export function riderPayout(t: { distanceKm: number | null; waitingBilledMin?: number | null }, cfg = payConfig()): number {
  const km = Math.max(0, t.distanceKm ?? 0);
  const raw = cfg.base + cfg.perKm * km + cfg.waitPerMin * Math.max(0, t.waitingBilledMin ?? 0);
  return Math.round(raw / 100) * 100;
}

/**
 * Paid waiting at the shop: minutes from when the rider started waiting (arrived before the order was ready) to the
 * handover, minus the free minutes (default 10). Whole minutes, never negative.
 */
export function billedWaitMinutes(t: { waitingStartedAt: Date | null; waitingFreeMinutes: number }, handedOverAt: Date): number {
  if (!t.waitingStartedAt) return 0;
  const waited = Math.floor((handedOverAt.getTime() - t.waitingStartedAt.getTime()) / 60_000);
  return Math.max(0, waited - Math.max(0, t.waitingFreeMinutes));
}

/** How the parcel reached the customer (the agent app's handover modes). */
export const HANDOVER_MODES = ['IN_PERSON', 'CONTACTLESS', 'SAFE_DROP'] as const;
export type HandoverMode = (typeof HANDOVER_MODES)[number];

/** Handover modes allowed for this order. Cash needs the customer in person. */
export function allowedHandoverModes(o: { cod: boolean }): HandoverMode[] {
  return o.cod ? ['IN_PERSON'] : [...HANDOVER_MODES];
}

/** What proof each mode needs. The delivery code is asked whenever the customer is there to read it out. */
export function proofNeeded(mode: HandoverMode, hasDeliveryCode: boolean) {
  return {
    otp: hasDeliveryCode && mode !== 'SAFE_DROP',
    photo: mode !== 'IN_PERSON',
    place: mode === 'SAFE_DROP',
  };
}

export const ITEM_CHECK_STATUSES = ['OK', 'MISSING', 'WRONG', 'DAMAGED'] as const;
export type ItemCheckStatus = (typeof ITEM_CHECK_STATUSES)[number];
