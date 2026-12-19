// What Delivez Now and Delivez Go send to Delivez Vault (finance), worked out from core-api's own records.
// All amounts are paise, as in core-api and Vault. Keys are "<source>:<kind>:<row id>": the Vault eventId, so a fact
// is posted once even if it is sent twice.
//
// A Delivez Now shop order in Vault's books (the merchant is the shop; its Vault merchant id is the store id):
//   paid online      payment.captured        Dr 1030 gateway clearing / Cr 2100 merchant payable   (grand total)
//   cash on delivery cod.collected           Dr 1110 COD with crew    / Cr 2100                    (grand total)
//   delivered        merchant_order.settled  Dr 2100 / Cr 4310 commission, 4300 delivery fee, 2200 GST
//   coupon           discount.applied        Dr 4390 promotions / Cr 2100 (Delivez pays for coupons; the shop is paid
//                                            the full item price)
//   refund           refund.confirmed        Dr 2100 / Cr 1030 (the refund comes out of the order's money)
// Delivez Go (the rider fleet): rider.earning  Dr 5433 rider delivery payouts / Cr 2393 rider payouts payable.

export const GST_PCT = 18;

export type VaultSource = 'now' | 'go';

export interface VaultFact {
  key: string;
  source: VaultSource;
  type: string;
  occurredAt: Date;
  /** null: nothing to post (e.g. no commission and no delivery fee) — recorded as SKIPPED, never sent. */
  payload: Record<string, unknown> | null;
}

/** Delivez's GST on its own service, worked backwards from a GST-inclusive price. */
export function gstInside(total: number, pct = GST_PCT) {
  if (total <= 0) return { taxable: 0, gst: 0 };
  const taxable = Math.round((total * 100) / (100 + pct));
  return { taxable, gst: total - taxable };
}

/** Commission on the items' value at the shop's rate, plus 18% GST on it. */
export function commissionOn(itemsSubtotal: number, commissionPct: number) {
  const commission = Math.max(0, Math.round((itemsSubtotal * Math.max(0, commissionPct)) / 100));
  return { commission, commissionGst: Math.round((commission * GST_PCT) / 100) };
}

const METHOD: Record<string, string> = { UPI: 'UPI', UPI_LINK: 'UPI', CARD: 'CARD', NETBANKING: 'NETBANKING', WALLET: 'WALLET' };
const CHANNEL: Record<string, string> = { LOCAL_APP: 'App', LOCAL_WEB: 'Web', WHATSAPP: 'WhatsApp', PARTNER_MANUAL: 'Shop', ADMIN: 'Admin' };

export interface PaymentRow {
  id: string;
  providerPaymentId: string | null;
  amount: number;
  method: string;
  capturedAt: Date;
  orderNumber: string;
  storeId: string;
  grandTotal: number;
  channel: string;
}

export function paymentCaptured(p: PaymentRow): VaultFact {
  return {
    key: `now:pay:${p.id}`,
    source: 'now',
    type: 'payment.captured',
    occurredAt: p.capturedAt,
    payload: {
      business: 'now',
      orderId: p.orderNumber,
      merchantId: p.storeId,
      amount: p.amount,
      orderAmount: p.grandTotal,
      paymentId: p.providerPaymentId ?? p.id,
      gateway: 'RAZORPAY',
      method: METHOD[p.method] ?? 'OTHER',
      channel: CHANNEL[p.channel] ?? 'App',
    },
  };
}

export interface CodRow {
  id: string;
  orderNumber: string;
  storeId: string;
  grandTotal: number;
  at: Date;
  riderCode: string | null;
}

/** A rider collected cash (or the customer's UPI) at the door. The money is the shop's from this moment. */
export function codCollected(o: CodRow, hub: string): VaultFact {
  return {
    key: `now:cod:${o.id}`,
    source: 'now',
    type: 'cod.collected',
    occurredAt: o.at,
    payload: { business: 'now', awb: o.orderNumber, hub, riderId: o.riderCode ?? 'unassigned', merchantId: o.storeId, amount: o.grandTotal },
  };
}

export interface SettleRow {
  id: string;
  orderNumber: string;
  storeId: string;
  at: Date;
  itemsSubtotal: number;
  deliveryFee: number;
  discountAmount: number;
  commissionPct: number;
}

/** A delivered (or collected) order: Delivez's commission and delivery fee come out of the shop's money. */
export function orderSettled(o: SettleRow): VaultFact {
  const { commission, commissionGst } = commissionOn(o.itemsSubtotal, o.commissionPct);
  const fee = gstInside(o.deliveryFee);
  const nothing = commission + fee.taxable === 0;
  return {
    key: `now:settle:${o.id}`,
    source: 'now',
    type: 'merchant_order.settled',
    occurredAt: o.at,
    payload: nothing
      ? null
      : { business: 'now', orderId: o.orderNumber, merchantId: o.storeId, orderValue: o.itemsSubtotal, commission, commissionGst, deliveryFee: fee.taxable, deliveryFeeGst: fee.gst },
  };
}

/** Delivez's coupon on the items: Delivez tops up the shop so it gets the full item price. */
export function discountApplied(o: SettleRow): VaultFact | null {
  if (o.discountAmount <= 0) return null;
  return {
    key: `now:disc:${o.id}`,
    source: 'now',
    type: 'discount.applied',
    occurredAt: o.at,
    payload: { business: 'now', orderId: o.orderNumber, merchantId: o.storeId, amount: o.discountAmount },
  };
}

export interface RefundRow {
  id: string;
  amount: number;
  reason: string;
  processedAt: Date;
  orderNumber: string;
  storeId: string;
}

/** Money back to the customer's card or UPI. It comes out of what was held for the shop on that order. */
export function refundConfirmed(r: RefundRow): VaultFact {
  return {
    key: `now:refund:${r.id}`,
    source: 'now',
    type: 'refund.confirmed',
    occurredAt: r.processedAt,
    payload: { business: 'now', refundId: `${r.orderNumber}-R-${r.id.slice(0, 8)}`, orderId: r.orderNumber, merchantId: r.storeId, amount: r.amount, reason: r.reason.slice(0, 100), borneBy: 'merchant' },
  };
}

export interface RiderTaskRow {
  id: string;
  source: string; // LOCAL (Delivez Now shop order) | ONE (Delivez One job)
  riderCode: string;
  earning: number;
  at: Date;
  orderNumber: string | null;
}

/** Delivez Go: what the rider earned for this delivery, charged to the business whose delivery it was. */
export function riderEarning(t: RiderTaskRow, hub?: string): VaultFact {
  return {
    key: `go:rider:${t.id}`,
    source: 'go',
    type: 'rider.earning',
    occurredAt: t.at,
    payload: {
      business: t.source === 'ONE' ? 'one' : 'now',
      taskId: t.id,
      riderId: t.riderCode,
      amount: t.earning,
      ...(t.orderNumber ? { orderId: t.orderNumber } : {}),
      ...(hub ? { hub } : {}),
    },
  };
}
