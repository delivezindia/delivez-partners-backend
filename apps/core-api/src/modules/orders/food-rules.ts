/**
 * Food Delivery rules for the rider app (agent app module `food_delivery`): kitchen readiness, the packaging check at
 * the counter, COD by cash or UPI, and what the rider tells us when a delivery fails. Pure functions, no database.
 */
import type { OrderStatus, Vertical } from '@delivez/db';

export const FOOD_RULES = {
  /** Food is reported late this long after the quoted ready time (the app's prepDelayGrace). */
  prepDelayGraceMinutes: 5,
  /** A rider can report the kitchen late again only after this many minutes. */
  prepDelayRepeatMinutes: 5,
  /** UPI transaction reference (UTR): 12 digits. */
  upiReference: /^\d{12}$/,
  /** Shortest useful note when the seal or packaging has a problem. */
  minIssueNoteLength: 5,
} as const;

/** Cash a rider may hold before ops ask for a deposit (paise). RIDER_CASH_LIMIT_PAISE, default ₹5,000. */
export const cashLimitPaise = (env: NodeJS.ProcessEnv = process.env) => {
  const n = Number(env.RIDER_CASH_LIMIT_PAISE);
  return Number.isFinite(n) && n > 0 ? n : 500_000;
};

export const isFood = (vertical: Vertical | null | undefined) => vertical === 'EAT';

// ------------------------------------------------------------------ kitchen readiness
export type PrepState = 'PREPARING' | 'READY' | 'DELAYED' | 'PICKED_UP' | 'NOT_STARTED';

const NOT_STARTED: OrderStatus[] = ['AWAITING_RX_REVIEW', 'PLACED'];
const PREPARING: OrderStatus[] = ['ACCEPTED', 'PREPARING', 'READY_SOON'];

/** Where the kitchen is with this order, as the rider sees it at the counter. */
export function prepState(o: { orderStatus: OrderStatus | null; readyAt: Date | null }, now: Date): { state: PrepState; readyAt: Date | null; lateByMin: number } {
  const s = o.orderStatus;
  const lateBy = o.readyAt ? Math.floor((now.getTime() - o.readyAt.getTime()) / 60_000) : 0;
  if (s === 'READY') return { state: 'READY', readyAt: o.readyAt, lateByMin: 0 };
  if (s && PREPARING.includes(s)) {
    const late = !!o.readyAt && lateBy >= FOOD_RULES.prepDelayGraceMinutes;
    return { state: late ? 'DELAYED' : 'PREPARING', readyAt: o.readyAt, lateByMin: late ? lateBy : 0 };
  }
  if (s && NOT_STARTED.includes(s)) return { state: 'NOT_STARTED', readyAt: o.readyAt, lateByMin: 0 };
  return { state: 'PICKED_UP', readyAt: o.readyAt, lateByMin: 0 };
}

/** Null when the rider may report the food late now, else why not. */
export function prepDelayBlocker(p: ReturnType<typeof prepState>, lastReportAt: Date | null, now: Date): string | null {
  if (p.state === 'READY') return 'The shop has marked the food ready — ask at the counter';
  if (p.state === 'PICKED_UP') return 'The order has already been handed over';
  if (p.state !== 'DELAYED') {
    if (!p.readyAt) return 'The shop has not quoted a ready time yet';
    const left = Math.max(1, Math.ceil((p.readyAt.getTime() + FOOD_RULES.prepDelayGraceMinutes * 60_000 - now.getTime()) / 60_000));
    return `Not late yet — you can report it in ${left} min`;
  }
  if (lastReportAt && now.getTime() - lastReportAt.getTime() < FOOD_RULES.prepDelayRepeatMinutes * 60_000) return 'Already reported — the shop and the hub have been told';
  return null;
}

// ------------------------------------------------------------------ packaging check at the counter
export interface PackagingCheck {
  sealIntact: boolean;
  /** Hot and cold items in separate pockets (send true when the order has no cold items). */
  hotColdSeparated: boolean;
  inThermalBag: boolean;
  /** Drinks and soups upright, lids closed. */
  spillSafe: boolean;
  photoKey: string;
  note?: string;
}

/** `label` is the checklist line; `problem` is what the shop is told when it is not ticked. */
export const PACKAGING_CHECKS = [
  { id: 'sealIntact', label: 'Seal / sticker on the bag is intact', problem: 'seal or sticker broken' },
  { id: 'hotColdSeparated', label: 'Hot and cold items are in separate pockets', problem: 'hot and cold items packed together' },
  { id: 'inThermalBag', label: 'Order is inside the thermal bag', problem: 'not in the thermal bag' },
  { id: 'spillSafe', label: 'Drinks and soups upright, lids closed', problem: 'lid loose or spill risk' },
] as const;

/** Null when the check can be saved, else what is missing. A broken seal is allowed but needs a note (it is sent to the shop). */
export function packagingBlocker(c: PackagingCheck): string | null {
  if (!c.photoKey) return 'Take a photo of the packed order';
  const problems = PACKAGING_CHECKS.filter((k) => !c[k.id]);
  if (problems.length && (c.note?.trim().length ?? 0) < FOOD_RULES.minIssueNoteLength) return `Add a note for the shop: ${problems[0].problem}`;
  return null;
}

export const packagingIssues = (c: Pick<PackagingCheck, (typeof PACKAGING_CHECKS)[number]['id']>) => PACKAGING_CHECKS.filter((k) => !c[k.id]).map((k) => k.id);

// ------------------------------------------------------------------ cash on delivery
export const COD_MODES = ['CASH', 'UPI'] as const;
export type CodMode = (typeof COD_MODES)[number];

/** Null when the payment details are fine. UPI needs the 12-digit UTR from the customer's payment screen. */
export function codBlocker(mode: CodMode, reference: string | undefined): string | null {
  if (mode === 'UPI' && !FOOD_RULES.upiReference.test((reference ?? '').trim())) return 'Enter the 12-digit UPI reference (UTR) from the customer’s payment screen';
  return null;
}

// ------------------------------------------------------------------ failed delivery
/** What the rider saw of the customer (the app's FoodFailurePolicy.customerStatuses). */
export const CUSTOMER_STATUSES = ['NOT_ANSWERING', 'ASKED_TO_COME_LATER', 'REFUSED', 'ADDRESS_NOT_FOUND', 'REACHABLE_WAITING', 'SECURITY_REFUSED'] as const;
export type CustomerStatus = (typeof CUSTOMER_STATUSES)[number];

export const CUSTOMER_STATUS_TEXT: Record<CustomerStatus, string> = {
  NOT_ANSWERING: 'not answering',
  ASKED_TO_COME_LATER: 'asked to come later',
  REFUSED: 'refused the order',
  ADDRESS_NOT_FOUND: 'address could not be found',
  REACHABLE_WAITING: 'reachable, waiting',
  SECURITY_REFUSED: 'security refused entry',
};
