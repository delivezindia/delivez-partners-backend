// Partner app → Insights (P23): how the shop is doing over the last 7, 30 or 90 days, against the period before.
// Worked out from the orders themselves (India time), with the same rules as the dashboard sales card and the orders CSV:
// an order counts as sold once it is handed over, and its sale is the order total before discounts.
import { CANCELLED, SOLD } from '../orders/order-reports.service';

export const INSIGHT_DAYS = [7, 30, 90] as const;
export type InsightDays = (typeof INSIGHT_DAYS)[number];

const IST_MS = 5.5 * 3600_000;
const DONE = new Set<string>(SOLD);
const ENDED_CANCELLED = new Set<string>(CANCELLED);

const MAX_ACCEPT_SECONDS = 3600;
const MAX_PREP_MINUTES = 360;

export interface InsightOrder {
  status: string;
  placedAt: Date | null;
  acceptedAt: Date | null;
  readyAt: Date | null;
  /** What the order sold for: order total plus any discount (so a promotion doesn't shrink the shop's sales). */
  value: number;
  promisedPrepMinutes: number | null;
  fulfilmentType: string;
  cancelCode: string | null;
  items: { productName: string; qty: number; lineTotal: number }[];
}
export interface InsightReview {
  rating: number;
  createdAt: Date;
}

/** India date "2027-01-02" of a moment. */
export const istDate = (d: Date) => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10);
const istHour = (d: Date) => new Date(d.getTime() + IST_MS).getUTCHours();

/** Start of the period (midnight India time, `days - 1` days before today) and of the period before it. */
export function periodOf(days: InsightDays, now = new Date()) {
  const todayStart = new Date(Date.parse(`${istDate(now)}T00:00:00.000Z`) - IST_MS);
  const from = new Date(todayStart.getTime() - (days - 1) * 86_400_000);
  const prevFrom = new Date(from.getTime() - days * 86_400_000);
  return { from, to: now, prevFrom };
}

function totals(orders: InsightOrder[]) {
  const done = orders.filter((o) => DONE.has(o.status));
  const sales = done.reduce((s, o) => s + o.value, 0);
  return {
    orders: orders.length,
    sold: done.length,
    cancelled: orders.filter((o) => ENDED_CANCELLED.has(o.status) && o.cancelCode !== 'ACCEPT_TIMEOUT').length,
    rejected: orders.filter((o) => o.status === 'REJECTED').length,
    missed: orders.filter((o) => o.cancelCode === 'ACCEPT_TIMEOUT').length,
    sales,
    avgOrderValue: done.length ? Math.round(sales / done.length) : 0,
  };
}

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const round1 = (x: number | null) => (x == null ? null : Math.round(x * 10) / 10);
/** Change against the period before, in whole percent; null when there is nothing to compare with. */
const change = (now: number, before: number) => (before ? Math.round(((now - before) / before) * 100) : null);

export function computeInsights(days: InsightDays, orders: InsightOrder[], previous: InsightOrder[], reviews: InsightReview[], now = new Date()) {
  const { from } = periodOf(days, now);
  const cur = totals(orders);
  const prev = totals(previous);

  // One row per day of the period, with the days that had no orders too (a chart needs the gaps).
  const byDay = new Map<string, { date: string; orders: number; sold: number; sales: number }>();
  for (let t = from.getTime(); t <= now.getTime(); t += 86_400_000) {
    const date = istDate(new Date(t));
    byDay.set(date, { date, orders: 0, sold: 0, sales: 0 });
  }
  const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, orders: 0 }));
  const items = new Map<string, { name: string; qty: number; sales: number }>();
  const prep: number[] = [];
  const accept: number[] = [];
  let onTime = 0;
  let timed = 0;

  for (const o of orders) {
    if (!o.placedAt) continue;
    const day = byDay.get(istDate(o.placedAt));
    if (day) day.orders++;
    hours[istHour(o.placedAt)].orders++;
    // A gap that runs backwards or takes longer than an order can wait is a bad timestamp: leave it out of the averages.
    const secs = o.acceptedAt ? (o.acceptedAt.getTime() - o.placedAt.getTime()) / 1000 : -1;
    if (secs >= 0 && secs <= MAX_ACCEPT_SECONDS) accept.push(secs);
    const mins = o.acceptedAt && o.readyAt ? (o.readyAt.getTime() - o.acceptedAt.getTime()) / 60_000 : -1;
    if (mins >= 0 && mins <= MAX_PREP_MINUTES) {
      prep.push(mins);
      if (o.promisedPrepMinutes) {
        timed++;
        if (mins <= o.promisedPrepMinutes) onTime++;
      }
    }
    if (!DONE.has(o.status)) continue;
    if (day) {
      day.sold++;
      day.sales += o.value;
    }
    for (const it of o.items) {
      const row = items.get(it.productName) ?? { name: it.productName, qty: 0, sales: 0 };
      row.qty += it.qty;
      row.sales += it.lineTotal;
      items.set(it.productName, row);
    }
  }

  const stars = [1, 2, 3, 4, 5].map((s) => ({ stars: s, count: reviews.filter((r) => r.rating === s).length }));
  const decided = cur.sold + cur.cancelled + cur.rejected + cur.missed;

  return {
    days,
    from: from.toISOString(),
    to: now.toISOString(),
    totals: cur,
    previous: prev,
    change: { orders: change(cur.orders, prev.orders), sales: change(cur.sales, prev.sales), avgOrderValue: change(cur.avgOrderValue, prev.avgOrderValue) },
    /** Share of orders that were sold, out of those that are settled (sold, cancelled, declined or missed). */
    completionPct: decided ? Math.round((cur.sold / decided) * 100) : null,
    prep: { avgMinutes: round1(avg(prep)), onTimePct: timed ? Math.round((onTime / timed) * 100) : null, timedOrders: timed },
    acceptSeconds: accept.length ? Math.round(avg(accept)!) : null,
    fulfilment: { delivery: orders.filter((o) => o.fulfilmentType === 'DELIVERY').length, pickup: orders.filter((o) => o.fulfilmentType === 'PICKUP').length },
    daily: [...byDay.values()],
    hours,
    topItems: [...items.values()].sort((a, b) => b.sales - a.sales || b.qty - a.qty).slice(0, 10),
    ratings: { count: reviews.length, avg: round1(avg(reviews.map((r) => r.rating))), stars },
  };
}
export type Insights = ReturnType<typeof computeInsights>;
