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

import { createHash } from 'node:crypto';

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
  /** Paid by finance another way: the Delivez bank it left (Vault bank code) and its UTR. */
  manualBank?: string | null;
  manualRef?: string | null;
}

/** Money back to the customer's card or UPI. It comes out of what was held for the shop on that order. */
export function refundConfirmed(r: RefundRow): VaultFact {
  return {
    key: `now:refund:${r.id}`,
    source: 'now',
    type: 'refund.confirmed',
    occurredAt: r.processedAt,
    payload: {
      business: 'now', refundId: `${r.orderNumber}-R-${r.id.slice(0, 8)}`, orderId: r.orderNumber, merchantId: r.storeId, amount: r.amount, reason: r.reason.slice(0, 100), borneBy: 'merchant',
      // paid by bank transfer / UPI after the gateway failed: out of that Delivez bank, not the gateway
      ...(r.manualBank ? { paidFrom: r.manualBank, utr: r.manualRef } : {}),
    },
  };
}

export interface CancelRow {
  id: string;
  orderNumber: string;
  storeId: string;
  at: Date;
  code: string | null;
  /** What Delivez owes the shop for this order (orders.storeCompensation: cooked food when the cancel was not its fault). */
  owed: number;
  /** Payments captured and refunds made on the order that Vault already has. */
  paid: number;
  refunded: number;
}

/**
 * A cancelled order closed for the shop. Vault credited the shop with what the customer paid and took out what was
 * refunded, but a cancelled order is never settled, so that balance is not yet the shop's due. This makes the shop's
 * money on the order exactly what it is owed: Delivez pays the rest (cooked food), or takes back the part of a kept
 * cancellation charge that is Delivez's (the delivery fee and the rest), with 18% GST inside it. Nothing to do: null.
 */
export function orderCancelled(o: CancelRow): VaultFact {
  const held = Math.max(0, o.paid - o.refunded);
  const diff = o.owed - held;
  return {
    key: `now:cxl:${o.id}`,
    source: 'now',
    type: 'merchant_order.cancelled',
    occurredAt: o.at,
    payload: diff === 0 ? null : { business: 'now', orderId: o.orderNumber, merchantId: o.storeId, owed: o.owed, held, keptGst: diff < 0 ? gstInside(-diff).gst : 0, code: o.code ?? undefined },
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

export interface StoreProfileRow {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  settlementCycle: string;
  legalName: string;
  gstin: string | null;
  pan: string | null;
  contactEmail: string | null;
  /** Primary, VERIFIED bank account only; still encrypted (decrypted just before it is sent). */
  accountNumberEnc: string | null;
  ifsc: string | null;
}

const CYCLE_DAYS: Record<string, number> = { DAILY: 1, T_PLUS_1: 1, WEEKLY: 7 };

/**
 * Delivez Now: who the shop is, so Vault can set it up as a merchant (or check its merchant still matches).
 * The key carries a short hash of the details, so a changed shop is sent again and an unchanged one never is.
 * The bank account number stays encrypted in vault_sync (bankAccountNoEnc); send() decrypts it on the way out.
 */
export function merchantProfile(s: StoreProfileRow, now = new Date()): VaultFact {
  const bank = s.accountNumberEnc && s.ifsc ? { bankAccountNoEnc: s.accountNumberEnc, ifsc: s.ifsc.toUpperCase() } : {};
  const payload: Record<string, unknown> = {
    business: 'now',
    merchantId: s.id,
    name: s.name.slice(0, 120),
    legalName: s.legalName.slice(0, 160),
    ...(s.gstin ? { gstin: s.gstin.toUpperCase() } : {}),
    ...(s.pan ? { pan: s.pan.toUpperCase() } : {}),
    ...(s.email || s.contactEmail ? { email: s.email || s.contactEmail } : {}),
    ...(s.phone ? { phone: s.phone } : {}),
    cycleDays: CYCLE_DAYS[s.settlementCycle] ?? 7,
    ...bank,
  };
  const fp = createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 12);
  return { key: `now:merchant:${s.id}:${fp}`, source: 'now', type: 'merchant.profile', occurredAt: now, payload };
}

/** What a shop is owed but not yet paid, as Delivez Vault works it out (GET /integrations/merchant-balance/:id). Paise. */
export interface VaultBalance {
  merchantId: string;
  /** Vault's merchant code (MER-0001). */
  merchant: string;
  status: string;
  cycleDays: number;
  asOf: string;
  payableNow: { orders: number; gross: number; fees: number; refunds: number; adjustments: number; reserveHeld: number; reserveReleased: number; amount: number };
  notYetDue: { prepaid: number; cod: number; prepaidFrom: string | null };
  onHold: number;
  reserve: { held: number; nextReleaseOn: string | null };
  inRun: { number: string; status: string; amount: number } | null;
  bankChangePending: boolean;
  /** Last 4 digits of the account Vault pays, and of the one this app sent when different (older Vaults leave it out). */
  bank?: { paysToLast4: string | null; appAccountLast4: string | null };
}

/**
 * The shop's next payout in its own words (Settings → Payouts). `state` says what happens next:
 * PAYING (finance has it in a payment being approved or sent) · DUE (money is ready for the next payment) ·
 * WAITING (nothing ready yet, money still inside the payout cycle) · NONE (nothing owed) · SETTING_UP (finance has
 * not yet approved the shop as a merchant) · BANK_CHANGE (paused until finance approves the new account, whether it
 * was requested in Vault or is the account this app sent that Vault does not pay yet).
 */
export function nextPayoutView(b: VaultBalance | 'NOT_SET_UP' | null) {
  if (b === null) return { state: 'OFF' as const };
  if (b === 'NOT_SET_UP') return { state: 'SETTING_UP' as const };
  const p = b.payableNow;
  const state =
    b.status !== 'ACTIVE' ? 'SETTING_UP'
    : b.inRun ? 'PAYING'
    : (b.bankChangePending || b.bank?.appAccountLast4) && p.amount > 0 ? 'BANK_CHANGE'
    : p.amount > 0 ? 'DUE'
    : b.notYetDue.prepaid + b.notYetDue.cod > 0 ? 'WAITING'
    : 'NONE';
  return {
    state: state as 'SETTING_UP' | 'PAYING' | 'BANK_CHANGE' | 'DUE' | 'WAITING' | 'NONE',
    asOf: b.asOf,
    cycleDays: b.cycleDays,
    /** In a payment finance has started (approved or awaiting approval); paid in the next few working days. */
    paying: b.inRun ? { amount: b.inRun.amount, approved: b.inRun.status === 'APPROVED' } : null,
    /** Ready to be paid in the next payment: sales minus commission and fees, refunds, adjustments and reserve. */
    due: { amount: p.amount, orders: p.orders, sales: p.gross, fees: p.fees, refunds: p.refunds, adjustments: p.adjustments, reserveHeld: p.reserveHeld, reserveReleased: p.reserveReleased },
    /** Online payments still inside the payout cycle (ready from `from`) and cash a rider collected, not yet banked. */
    notYetDue: { online: b.notYetDue.prepaid, from: b.notYetDue.prepaidFrom, cash: b.notYetDue.cod },
    /** Held while a customer dispute or chargeback about those orders is open. */
    onHold: b.onHold,
    reserve: b.reserve,
    /** Where payouts go now, and the new account finance is still checking (last 4 digits). */
    bank: { paidTo: b.bank?.paysToLast4 ?? null, newAccount: b.bank?.appAccountLast4 ?? null },
  };
}

/** One payout's statement from Delivez Vault (GET /integrations/merchant-payouts/:id/lines). Amounts are paise. */
export interface VaultPayoutLines {
  payout: { id: number; run: string; merchantId: string; paidOn: string; utr: string; amount: number };
  lines: { date: string; kind: string; ref: string; amount: number }[];
  total: number;
}

const LINE_LABEL: Record<string, string> = {
  PREPAID: 'Online payment',
  COD: 'Cash on delivery',
  FEES: 'Commission and fees',
  REFUND: 'Refund',
  ADJUST: 'Adjustment',
  CANCELLED: 'Cancelled order',
  RESERVE_HOLD: 'Held back for refunds',
  RESERVE_RELEASE: 'Released from an earlier hold',
};

/** A text cell: quoted when needed, spreadsheet formulas defused. Amounts are written as plain numbers instead. */
const textCell = (v: string) => (/[",\n\r]/.test(v) || /^[=+\-@]/.test(v) ? `"${v.replace(/"/g, '""').replace(/^([=+\-@])/, "'$1")}"` : v);
const rs = (paise: number) => (paise / 100).toFixed(2);

/**
 * The payout statement a shop downloads (Settings → Payouts): one line per payment, COD, fee, refund, adjustment and
 * reserve movement Vault put into that payout, in rupees, adding up to the amount paid. Refund lines name their order.
 */
export function payoutStatementCsv(shop: string, s: VaultPayoutLines) {
  const rows: string[][] = [
    ['Delivez payout statement'],
    ['Shop', textCell(shop)],
    ['Paid on', s.payout.paidOn],
    ['Bank reference (UTR)', textCell(s.payout.utr)],
    ['Amount paid (₹)', rs(s.payout.amount)],
    [],
    ['Date', 'Type', 'Order', 'Amount (₹)'],
    ...s.lines.map((l) => {
      const cxl = l.kind === 'ADJUST' && l.ref.startsWith('CXL-');
      return [l.date, LINE_LABEL[cxl ? 'CANCELLED' : l.kind] ?? textCell(l.kind), textCell(l.kind === 'REFUND' ? l.ref.split('-R-')[0] : cxl ? l.ref.slice(4) : l.kind.startsWith('RESERVE') ? '' : l.ref), rs(l.amount)];
    }),
    ['', 'Total', '', rs(s.total)],
  ];
  return { filename: `delivez-payout-${s.payout.paidOn}-${s.payout.utr.replace(/[^A-Za-z0-9]/g, '').slice(-8)}.csv`, body: '\uFEFF' + rows.map((r) => r.join(',')).join('\r\n') + '\r\n', count: s.lines.length };
}

/** One shop payout as Delivez Vault lists it (GET /integrations/merchant-payouts). Amounts are paise. */
export interface VaultPayout {
  id: number;
  run: string | null;
  merchantId: string;
  paidOn: string;
  utr: string;
  periodFrom: string;
  periodTo: string;
  orders: number;
  gross: number | null;
  fees: number | null;
  refunds: number | null;
  adjustments: number | null;
  reserveHeld: number | null;
  reserveReleased: number | null;
  amount: number;
  /** Last 4 digits of the account Vault paid into. */
  bankLast4?: string | null;
}

/** Only payouts paid in the last week tell the shop: a first sync of old history must not message every owner. */
export const PAYOUT_NOTICE_DAYS = 7;
export const payoutIsFresh = (paidOn: string, now = new Date()) => now.getTime() - Date.parse(`${paidOn}T00:00:00Z`) <= PAYOUT_NOTICE_DAYS * 86_400_000;

/**
 * The settlement row Delivez Now keeps for a payout Vault made to a shop (merchantId is the store id). The reserve
 * Vault held back or released is counted in adjustments, so gross − commission − refunds + adjustments = net payable.
 */
export function settlementFromPayout(p: VaultPayout) {
  const gross = p.gross ?? p.amount;
  const commission = p.fees ?? 0;
  const refunds = p.refunds ?? 0;
  const adjustments = p.amount - gross + commission + refunds; // = adjustments − reserve held + reserve released
  return {
    vaultPayoutId: p.id,
    storeId: p.merchantId,
    periodStart: new Date(`${p.periodFrom}T00:00:00Z`),
    periodEnd: new Date(`${p.periodTo}T00:00:00Z`),
    grossSales: gross,
    commission,
    penalties: 0,
    refunds,
    adjustments,
    codCollected: 0,
    netPayable: p.amount,
    status: 'PAID' as const,
    utr: p.utr.slice(0, 60),
    paidAt: new Date(`${p.paidOn}T00:00:00Z`),
  };
}

export interface RiderBankRow {
  riderCode: string;
  accountHolderName: string;
  /** Still encrypted; send() decrypts it on the way out. */
  accountNumberEnc: string;
  ifsc: string;
}

/**
 * Delivez Go: a rider's payout account, once ops have verified it, so Vault can pay the rider's payouts into it.
 * The key carries a short hash of the details: a changed account is sent again, an unchanged one never is.
 */
export function riderProfile(r: RiderBankRow, now = new Date()): VaultFact {
  const payload = { riderId: r.riderCode, name: r.accountHolderName.slice(0, 120), bankAccountNoEnc: r.accountNumberEnc, ifsc: r.ifsc.toUpperCase() };
  const fp = createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 12);
  return { key: `go:rider-bank:${r.riderCode}:${fp}`, source: 'go', type: 'rider.profile', occurredAt: now, payload };
}

/** A rider whose payout the bank sent back, from Vault's GET /integrations/rider-returns. */
export interface VaultRiderReturn {
  riderId: string;
  /** sha256 of "accountNumber|IFSC" (hex): Vault never sends the number back. */
  account: string;
  last4: string;
  ifsc: string;
  reason: string | null;
  batch: string | null;
  /** paise */
  amount: number | null;
  date: string | null;
  newAccountWaiting: boolean;
}

/** How Vault names a bank account without the number. */
export function accountFingerprint(accountNumber: string, ifsc: string) {
  return createHash('sha256').update(`${accountNumber}|${ifsc.toUpperCase()}`).digest('hex');
}

/** What the rider (and ops) read on the account the bank sent a payout back from. */
export function bounceNote(r: VaultRiderReturn) {
  const amount = r.amount != null ? ` of ₹${(r.amount / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '';
  const on = r.date ? ` on ${new Date(r.date + 'T00:00:00Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })}` : '';
  return `Your bank sent back your payout${amount}${on}${r.reason ? ` (${r.reason})` : ''}. Enter a different bank account to be paid`.slice(0, 500);
}
