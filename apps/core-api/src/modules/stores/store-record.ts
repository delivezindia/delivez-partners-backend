// Partner app → Insights → Order record (P21 SLA health): the shop's own view of what Delivez's
// account managers and the admin "Store health" report see, with the same rules, so a shop is never
// surprised by a call. No money is involved — the penalty amounts are still to be decided.
import { slaMet } from '../account-managers/am-health';
import { HEALTH } from '../admin-reports/admin-reports.service';
import { SLA } from '../orders/sla';

export interface RecordOrder {
  orderNumber: string;
  status: string;
  placedAt: Date | null;
  acceptedAt: Date | null;
  readyAt: Date | null;
  promisedPrepMinutes: number | null;
  cancelCode: string | null;
  cancelFault: string | null;
}

/** Why an order counted against the shop, most serious first. */
export type RecordReason = 'MISSED' | 'DECLINED' | 'STORE_CANCELLED' | 'ACCEPT_LATE' | 'READY_LATE';
export type RecordFlag = 'MISSED' | 'REJECTS' | 'SLOW';

/** How many of the orders that counted against the shop are listed (newest first). */
export const RECORD_LIST = 20;

const mins = (a: Date, b: Date) => (a.getTime() - b.getTime()) / 60_000;
const rate = (n: number, of: number) => (of ? Math.round((n / of) * 1000) / 10 : 0);

export function reasonOf(o: RecordOrder): { reason: RecordReason; minutes?: number } | null {
  if (o.cancelCode === 'ACCEPT_TIMEOUT' || o.cancelCode === 'RX_TIMEOUT') return { reason: 'MISSED' };
  if (o.status === 'REJECTED' && (o.cancelFault === 'STORE' || o.cancelFault == null)) return { reason: 'DECLINED' };
  if (o.cancelFault === 'STORE') return { reason: 'STORE_CANCELLED' };
  if (!o.placedAt || !o.acceptedAt) return null;
  const accept = mins(o.acceptedAt, o.placedAt);
  if (accept > SLA.ACCEPT_SECONDS / 60) return { reason: 'ACCEPT_LATE', minutes: Math.round(accept) };
  if (o.readyAt && o.promisedPrepMinutes != null) {
    const late = mins(o.readyAt, o.acceptedAt) - o.promisedPrepMinutes;
    if (late > SLA.PREP_LATE_MINUTES) return { reason: 'READY_LATE', minutes: Math.round(late) };
  }
  return null;
}

function slaPct(orders: RecordOrder[]) {
  const judged = orders
    .filter((o) => o.placedAt)
    .map((o) => slaMet({ placedAt: o.placedAt!, acceptedAt: o.acceptedAt, readyAt: o.readyAt, promisedPrepMinutes: o.promisedPrepMinutes, cancelFault: o.cancelFault, riderArrivedAt: null }))
    .filter((x): x is boolean => x !== null);
  return { pct: judged.length ? Math.round((judged.filter(Boolean).length / judged.length) * 100) : null, judged: judged.length };
}

export function storeRecord(orders: RecordOrder[], previous: RecordOrder[]) {
  const sla = slaPct(orders);
  const missed = orders.filter((o) => reasonOf(o)?.reason === 'MISSED').length;
  const declined = orders.filter((o) => reasonOf(o)?.reason === 'DECLINED').length;
  // "Ready late" here is the admin report's measure (ready after the promised time at all), so the flag matches theirs.
  const ready = orders.filter((o) => o.acceptedAt && o.readyAt && o.readyAt >= o.acceptedAt && o.promisedPrepMinutes);
  const late = ready.filter((o) => mins(o.readyAt!, o.acceptedAt!) > o.promisedPrepMinutes!).length;
  const flags: RecordFlag[] = [];
  if (orders.length >= HEALTH.minOrders && rate(missed, orders.length) >= HEALTH.missedRate) flags.push('MISSED');
  if (orders.length >= HEALTH.minOrders && rate(declined, orders.length) >= HEALTH.rejectRate) flags.push('REJECTS');
  if (ready.length >= HEALTH.minOrders && rate(late, ready.length) >= HEALTH.lateRate) flags.push('SLOW');
  const against = orders
    .map((o) => ({ o, r: reasonOf(o) }))
    .filter((x) => x.r && x.o.placedAt)
    .sort((a, b) => b.o.placedAt!.getTime() - a.o.placedAt!.getTime());
  return {
    slaPct: sla.pct,
    previousSlaPct: slaPct(previous).pct,
    judged: sla.judged,
    missed: { count: missed, pct: rate(missed, orders.length) },
    declined: { count: declined, pct: rate(declined, orders.length) },
    readyLate: { count: late, of: ready.length, pct: rate(late, ready.length) },
    flags,
    thresholds: { minOrders: HEALTH.minOrders, missedPct: HEALTH.missedRate, declinedPct: HEALTH.rejectRate, readyLatePct: HEALTH.lateRate, acceptMinutes: SLA.ACCEPT_SECONDS / 60, prepGraceMinutes: SLA.PREP_LATE_MINUTES },
    againstCount: against.length,
    against: against.slice(0, RECORD_LIST).map(({ o, r }) => ({ orderNumber: o.orderNumber, placedAt: o.placedAt!.toISOString(), reason: r!.reason, minutes: r!.minutes ?? null })),
  };
}
