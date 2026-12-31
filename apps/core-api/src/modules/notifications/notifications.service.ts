import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { AdminRole, AppId, PartnerRole, Prisma } from '@delivez/db';
import { EventBus, type DomainEvent } from '../../events/event-bus.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ROLES } from '../admin/admin.guard';
import { MessagingService } from '../messaging/messaging.service';
import { sendOffApp, type OffApp } from './off-app';
import { PushSender, type PushMessage } from './push-sender';
import { render } from './templates';

const ORDER_ROLES: PartnerRole[] = ['OWNER', 'MANAGER', 'KITCHEN_LEAD', 'COUNTER_STAFF', 'PHARMACIST'];
const LEADS: PartnerRole[] = ['OWNER', 'MANAGER'];
const LAB_DESK: PartnerRole[] = ['OWNER', 'MANAGER', 'COUNTER_STAFF'];
/** Document uploads during onboarding are reviewed from the application; only re-uploads on running stores ping admins. */
const RUNNING = ['LIVE', 'LIMITED', 'PAUSED', 'SUSPENDED'];
/** An order nobody has accepted after this long gets a second, louder alert to the people in charge. */
export const ORDER_REMINDER_SECONDS = 60;
const ACCEPT_WINDOW_SECONDS = 180;
const REMIND_TO: PartnerRole[] = ['OWNER', 'MANAGER', 'PHARMACIST'];
const SUPPORT_ADMINS: AdminRole[] = ROLES.SUPPORT;

type Recipient = { userId: string; language: string; phone?: string; role?: PartnerRole };
interface Outgoing {
  app: AppId;
  code: string;
  vars: Record<string, string | number | undefined>;
  url: string;
  tag: string;
  urgent?: boolean;
  storeId?: string;
  extra?: Record<string, string>;
  /** Also send by SMS / WhatsApp, with a link into the app (see sendOffApp for who gets it). */
  offApp?: OffApp;
}

const OWNER_SMS: Outgoing['offApp'] = { channels: ['SMS'], roles: ['OWNER'] };
const OWNER_WA: Outgoing['offApp'] = { channels: ['WHATSAPP'], roles: ['OWNER'] };
const OWNER_BOTH: Outgoing['offApp'] = { channels: ['SMS', 'WHATSAPP'], roles: ['OWNER'] };
/** "31 Dec, 6:30 pm" in India time. */
const istWhen = (iso: string) => new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
/** Order events the customer hears about (picked_up, not out_for_delivery: dispatch fires both back to back). */
const CUSTOMER_CODE: Record<string, string> = {
  'order.accepted': 'CUST_ACCEPTED',
  'order.rejected': 'CUST_REJECTED',
  'order.rx_rejected': 'CUST_REJECTED',
  'order.picked_up': 'CUST_ON_WAY',
  'order.arrived': 'CUST_ARRIVED',
  'order.delivered': 'CUST_DELIVERED',
  'order.cancelled': 'CUST_CANCELLED',
  'order.delivery_failed': 'CUST_FAILED',
  'order.delayed': 'CUST_DELAYED',
  'order.item_unavailable': 'CUST_ITEM_OUT',
  'order.rx_approved': 'CUST_RX_OK',
  'order.substitution_proposed': 'CUST_SUB_OFFER',
};
/** Lab bookings made in the customer app (no test names in pushes — health data). */
const CUSTOMER_LAB_CODE: Record<string, string> = {
  'lab.booking_confirmed': 'CUST_LAB_CONFIRMED',
  'lab.booking_rx_approved': 'CUST_LAB_CONFIRMED',
  'lab.booking_rejected': 'CUST_LAB_REJECTED',
  'lab.booking_rx_rejected': 'CUST_LAB_REJECTED',
  'lab.booking_collector_assigned': 'CUST_LAB_COLLECTOR',
  'lab.booking_sample_collected': 'CUST_LAB_SAMPLE',
  'lab.report_released': 'CUST_LAB_REPORT',
  'lab.report_amended': 'CUST_LAB_REPORT',
};
/** The moments worth a text when the customer has no working push: the order is on, on its way, or off (money back). */
const CUSTOMER_SMS = new Set(['CUST_ACCEPTED', 'CUST_ON_WAY', 'CUST_REJECTED', 'CUST_CANCELLED', 'CUST_FAILED', 'CUST_LAB_CONFIRMED', 'CUST_LAB_REJECTED', 'CUST_LAB_SAMPLE']);
const customerSms = (code: string): Outgoing['offApp'] => (process.env.CUSTOMER_SMS_UPDATES !== 'false' && CUSTOMER_SMS.has(code) ? { channels: ['SMS'], whenNoPush: true } : undefined);
const APP_URL = () => process.env.PARTNERS_WEB_URL ?? 'http://localhost:5173';
const LOCAL_URL = () => process.env.LOCAL_WEB_URL ?? 'http://localhost:5175';

/**
 * Step 12 — turns domain events into notifications: an inbox row per person (IN_APP),
 * a push to each of their devices, and a live `notification.created` ping to their open apps.
 */
@Injectable()
export class NotificationsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NotificationsService.name);
  private unsubscribe?: () => void;
  private timer?: NodeJS.Timeout;
  private reminding = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventBus,
    private readonly push: PushSender,
    private readonly messaging: MessagingService,
  ) {}

  onModuleInit() {
    this.unsubscribe = this.events.subscribe('*', async (e) => void (await this.handle(e)));
    if (process.env.DISABLE_SCHEDULERS !== 'true') this.timer = setInterval(() => void this.remindUnaccepted(), 10_000);
  }

  onModuleDestroy() {
    this.unsubscribe?.();
    clearInterval(this.timer);
  }

  /** Customer orders still waiting after 60 s: one reminder to owners/managers (same tag, so it rings again). */
  async remindUnaccepted(now = new Date()) {
    if (this.reminding) return;
    this.reminding = true;
    try {
      const waiting = await this.prisma.order.findMany({
        where: {
          status: 'PLACED',
          channel: { not: 'PARTNER_MANUAL' },
          placedAt: { lt: new Date(now.getTime() - ORDER_REMINDER_SECONDS * 1000), gt: new Date(now.getTime() - ACCEPT_WINDOW_SECONDS * 1000) },
        },
        select: { id: true, storeId: true, orderNumber: true, placedAt: true },
        take: 100,
      });
      for (const o of waiting) {
        const sent = await this.prisma.notification.findFirst({ where: { templateCode: 'ORDER_REMINDER', data: { path: ['orderId'], equals: o.id } }, select: { id: true } });
        if (sent) continue;
        const left = Math.max(0, Math.round((o.placedAt!.getTime() + ACCEPT_WINDOW_SECONDS * 1000 - now.getTime()) / 1000));
        await this.toStore(null, o.storeId, REMIND_TO, {
          app: 'PARTNERS',
          code: 'ORDER_REMINDER',
          vars: { orderNumber: o.orderNumber, minutes: Math.max(1, Math.round(left / 60)) },
          url: `/stores/${o.storeId}/orders`,
          tag: `order-${o.id}`,
          urgent: true,
          extra: { orderId: o.id },
          offApp: OWNER_SMS,
        });
      }
    } catch (e) {
      this.logger.error(`Order reminders failed: ${(e as Error).message}`);
    } finally {
      this.reminding = false;
    }
  }

  // ------------------------------------------------------------------
  // Event → who + what
  // ------------------------------------------------------------------

  async handle(e: DomainEvent) {
    await Promise.all([this.forTeam(e), this.forCustomer(e)]);
  }

  /** Customer app (LOCAL): order progress the customer did not cause themselves. */
  private async forCustomer(e: DomainEvent) {
    const d = e.data as Record<string, any>;
    const labCode = CUSTOMER_LAB_CODE[e.type];
    if (labCode && d.bookingId && e.actor?.type !== 'CUSTOMER') {
      const b = await this.prisma.labBooking.findUnique({ where: { id: d.bookingId }, select: { channel: true, store: { select: { name: true } }, customer: { select: { user: { select: { id: true, language: true, phone: true } } } } } });
      if (!b || b.channel !== 'LOCAL_WEB') return;
      return this.deliver(e, [{ userId: b.customer.user.id, language: b.customer.user.language, phone: b.customer.user.phone }], { app: 'LOCAL', code: labCode, vars: { bookingNumber: d.bookingNumber, store: b.store.name, reason: d.reason }, url: `/bookings/${d.bookingId}`, tag: `lab-${d.bookingId}`, storeId: d.storeId, offApp: customerSms(labCode) });
    }
    if (e.type === 'review.replied') {
      const o = await this.prisma.order.findUnique({ where: { id: d.orderId }, select: { store: { select: { name: true } }, customer: { select: { user: { select: { id: true, language: true } } } } } });
      if (!o?.customer?.user) return;
      return this.deliver(e, [{ userId: o.customer.user.id, language: o.customer.user.language }], { app: 'LOCAL', code: 'CUST_REVIEW_REPLY', vars: { orderNumber: d.orderNumber, store: o.store.name }, url: `/orders/${d.orderId}`, tag: `review-${d.reviewId}`, storeId: d.storeId });
    }
    const code = CUSTOMER_CODE[e.type];
    if (!code || !d.orderId || e.actor?.type === 'CUSTOMER') return;
    const o = await this.prisma.order.findUnique({ where: { id: d.orderId }, select: { channel: true, store: { select: { name: true } }, customer: { select: { user: { select: { id: true, language: true, phone: true } } } } } });
    if (!o || o.channel === 'PARTNER_MANUAL' || !o.customer?.user) return;
    return this.deliver(e, [{ userId: o.customer.user.id, language: o.customer.user.language, phone: o.customer.user.phone }], {
      app: 'LOCAL',
      code,
      vars: { orderNumber: d.orderNumber, store: o.store.name, minutes: d.prepMinutes ?? d.delayMinutes, refund: d.refund, reason: d.reason },
      url: `/orders/${d.orderId}`,
      tag: `order-${d.orderId}`,
      urgent: code === 'CUST_ARRIVED',
      storeId: d.storeId,
      offApp: customerSms(code),
    });
  }

  private async forTeam(e: DomainEvent) {
    const d = e.data as Record<string, any>;
    const byPartner = e.actor?.type === 'PARTNER';
    const storeId: string | undefined = d.storeId;
    const orders = (no?: string) => `/stores/${storeId}/orders${no ? `/${no}` : ''}`;

    switch (e.type) {
      case 'order.placed':
        if (byPartner) return; // the store typed it in itself
        return this.toStore(e, storeId!, ORDER_ROLES, { app: 'PARTNERS', code: 'ORDER_PLACED', vars: { orderNumber: d.orderNumber, items: d.itemCount, total: d.grandTotal }, url: orders(), tag: `order-${d.orderId}`, urgent: true });
      case 'order.return_created':
        if (d.undelivered) return; // a failed delivery: the order.delivery_failed alert already says the goods are coming back
        return this.toStore(e, storeId!, ORDER_ROLES, { app: 'PARTNERS', code: 'RETURN_COMING', vars: { orderNumber: d.orderNumber, items: (d.items as { qty: number }[] | undefined)?.reduce((n, i) => n + i.qty, 0) ?? 0, amount: d.amount }, url: orders(d.orderNumber), tag: `return-${d.orderId}`, urgent: true });
      case 'order.rx_submitted':
        return this.toStore(e, storeId!, REMIND_TO, { app: 'PARTNERS', code: 'RX_REVIEW', vars: { orderNumber: d.orderNumber, items: d.itemCount, total: d.grandTotal, minutes: d.reviewMinutes }, url: `/stores/${storeId}/prescriptions`, tag: `order-${d.orderId}`, urgent: true });
      case 'order.rx_approved':
        // Approved by the pharmacist: now it is a new order for the counter/kitchen to accept.
        return this.toStore(e, storeId!, ORDER_ROLES, { app: 'PARTNERS', code: 'ORDER_PLACED', vars: { orderNumber: d.orderNumber, items: d.itemCount, total: d.grandTotal }, url: orders(), tag: `order-${d.orderId}`, urgent: true });
      case 'order.rejected':
        if (e.actor?.type !== 'SYSTEM') return; // only timeouts are news to the store
        return this.toStore(e, storeId!, LEADS, { app: 'PARTNERS', code: 'ORDER_MISSED', vars: { orderNumber: d.orderNumber }, url: orders(d.orderNumber), tag: `order-${d.orderId}`, offApp: OWNER_SMS });
      case 'order.cancelled':
        if (byPartner) return;
        return this.toStore(e, storeId!, ORDER_ROLES, { app: 'PARTNERS', code: 'ORDER_CANCELLED', vars: { orderNumber: d.orderNumber, reason: d.reason, comp: d.storeCompensation }, url: orders(d.orderNumber), tag: `order-${d.orderId}`, urgent: true });
      case 'order.substitution_accepted':
      case 'order.substitution_declined':
        if (byPartner) return;
        return this.toStore(e, storeId!, ORDER_ROLES, { app: 'PARTNERS', code: e.type === 'order.substitution_accepted' ? 'SUB_ACCEPTED' : 'SUB_DECLINED', vars: { orderNumber: d.orderNumber, detail: d.reason, expired: d.expired ? 1 : 0 }, url: orders(d.orderNumber), tag: `order-${d.orderId}`, urgent: true });
      case 'order.delivery_failed':
        return this.toStore(e, storeId!, LEADS, { app: 'PARTNERS', code: 'DELIVERY_FAILED', vars: { orderNumber: d.orderNumber, reason: d.reason, comp: d.storeCompensation, back: d.goods === 'RETURN_TO_STORE' ? 1 : 0 }, url: orders(d.orderNumber), tag: `order-${d.orderId}`, urgent: true });
      case 'order.sla_breach': {
        // Running late is the shop's to fix; stuck orders, missing riders and door waits go to city ops.
        if (d.kind === 'PREP_LATE') return this.toStore(e, storeId!, ['OWNER', 'MANAGER', 'KITCHEN_LEAD'], { app: 'PARTNERS', code: 'ORDER_LATE', vars: { orderNumber: d.orderNumber, minutes: d.minutes }, url: orders(d.orderNumber), tag: `late-${d.orderId}`, urgent: true });
        return this.deliver(e, await this.admins(ROLES.OPERATE_STORES, d.cityId ?? null, storeId), { app: 'ADMIN', code: 'ADMIN_SLA', vars: { kind: d.kind, orderNumber: d.orderNumber, minutes: d.minutes, store: await this.storeName(storeId!) }, url: `/orders?q=${d.orderNumber}`, tag: `sla-${d.kind}-${d.orderId}`, storeId });
      }
      case 'delivery.task_updated': {
        // The rider's checks at the counter (rider app): wrong / missing items, packaging, food late.
        if (!d.orderId) return; // Delivez One jobs: no shop to notify
        if (d.action === 'ITEM_ISSUE' || d.action === 'PACKAGING_ISSUE' || d.action === 'PREP_DELAYED') {
          const o = await this.prisma.order.findUnique({ where: { id: d.orderId }, select: { orderNumber: true } });
          if (!o) return;
          const list = (d.issues ?? []) as ({ name: string; status: string } | string)[];
          const detail = list.map((i) => (typeof i === 'string' ? i.toLowerCase() : `${i.name} ${i.status.toLowerCase()}`)).join(', ').slice(0, 140);
          const code = d.action === 'ITEM_ISSUE' ? 'RIDER_ITEM_ISSUE' : d.action === 'PACKAGING_ISSUE' ? 'RIDER_PACKAGING_ISSUE' : 'RIDER_WAITING_LATE';
          return this.toStore(e, storeId!, ORDER_ROLES, { app: 'PARTNERS', code, vars: { orderNumber: o.orderNumber, detail, minutes: d.lateByMin }, url: orders(o.orderNumber), tag: `rider-${d.action}-${d.orderId}`, urgent: true });
        }
        if (d.status !== 'ARRIVED_AT_PICKUP') return;
        const o = await this.prisma.order.findUnique({ where: { id: d.orderId }, select: { orderNumber: true, status: true } });
        if (!o) return;
        return this.toStore(e, storeId!, ORDER_ROLES, { app: 'PARTNERS', code: 'RIDER_ARRIVED', vars: { orderNumber: o.orderNumber, ready: o.status === 'READY' ? 1 : 0 }, url: orders(o.orderNumber), tag: `order-${d.orderId}`, urgent: true });
      }
      case 'inventory.low_stock': {
        // One per product per 12 h — every sale below the threshold re-fires the event.
        const recent = await this.prisma.notification.findFirst({
          where: { templateCode: 'LOW_STOCK', createdAt: { gte: new Date(Date.now() - 12 * 3600_000) }, AND: [{ data: { path: ['productId'], equals: d.productId } }, { data: { path: ['storeId'], equals: storeId } }] },
          select: { id: true },
        });
        if (recent) return;
        return this.toStore(e, storeId!, ['OWNER', 'MANAGER', 'PHARMACIST'], { app: 'PARTNERS', code: 'LOW_STOCK', vars: { name: d.name, available: d.available }, url: `/stores/${storeId}/inventory`, tag: `stock-${d.productId}`, extra: { productId: d.productId } });
      }
      case 'review.created':
        return this.toStore(e, storeId!, LEADS, { app: 'PARTNERS', code: 'NEW_REVIEW', vars: { orderNumber: d.orderNumber, rating: d.rating, comment: d.hasComment ? 1 : 0 }, url: `/stores/${storeId}/reviews`, tag: `review-${d.reviewId}`, urgent: d.rating <= 2 });
      case 'lab.booking_created':
        if (byPartner) return;
        return this.toStore(e, storeId!, LAB_DESK, { app: 'PARTNERS', code: 'LAB_BOOKING', vars: { bookingNumber: d.bookingNumber, type: d.collectionType, rx: d.rxRequired ? 1 : 0, when: slot(d.slotStart) }, url: `/stores/${storeId}/bookings`, tag: `lab-${d.bookingId}`, urgent: true });
      case 'lab.booking_cancelled':
        if (byPartner) return;
        return this.toStore(e, storeId!, LAB_DESK, { app: 'PARTNERS', code: 'LAB_CANCELLED', vars: { bookingNumber: d.bookingNumber }, url: `/stores/${storeId}/bookings`, tag: `lab-${d.bookingId}` });
      case 'lab.booking_rescheduled':
        if (byPartner) return;
        return this.toStore(e, storeId!, LAB_DESK, { app: 'PARTNERS', code: 'LAB_RESCHEDULED', vars: { bookingNumber: d.bookingNumber, when: slot(d.to) }, url: `/stores/${storeId}/bookings`, tag: `lab-${d.bookingId}` });
      case 'document.verified':
      case 'document.rejected': {
        if (!storeId) return;
        const store = await this.storeName(storeId);
        return this.toStore(e, storeId, LEADS, { app: 'PARTNERS', code: e.type === 'document.verified' ? 'DOC_VERIFIED' : 'DOC_REJECTED', vars: { label: d.label, reason: d.reason, store }, url: `/stores/${storeId}/settings?tab=documents`, tag: `doc-${d.documentId}`, offApp: e.type === 'document.rejected' ? OWNER_WA : undefined });
      }
      case 'store.status_changed':
        return this.toStore(e, storeId!, LEADS, { app: 'PARTNERS', code: 'STORE_STATUS', vars: { store: await this.storeName(storeId!), to: d.to, reason: d.reason, action: d.action }, url: `/stores/${storeId}`, tag: `store-${storeId}`, offApp: OWNER_BOTH });
      case 'store.admin_notice':
        return this.toStore(e, storeId!, null, { app: 'PARTNERS', code: 'ADMIN_NOTICE', vars: { store: await this.storeName(storeId!), message: d.message }, url: `/stores/${storeId}`, tag: `notice-${d.noticeId}`, offApp: OWNER_WA });
      case 'staff.invited': {
        const m = await this.prisma.partnerMember.findUnique({ where: { id: d.memberId }, select: { role: true, user: { select: { id: true, language: true, phone: true } } } });
        if (!m) return;
        // They may not have the app yet, so the invite goes by SMS + WhatsApp with the login link.
        return this.deliver(e, [{ userId: m.user.id, language: m.user.language, phone: m.user.phone, role: m.role }], { app: 'PARTNERS', code: 'STAFF_ADDED', vars: { store: await this.storeName(storeId!), role: d.role }, url: '/login?next=/accounts', tag: `invite-${d.memberId}`, storeId, offApp: { channels: ['SMS', 'WHATSAPP'] } });
      }
      case 'bank.change_requested':
        // By SMS and WhatsApp too: if someone else changed it, the owner must hear about it outside the app.
        return this.toStore(e, storeId!, ['OWNER'], { app: 'PARTNERS', code: 'BANK_CHANGE', vars: { store: await this.storeName(storeId!), last4: d.last4, when: istWhen(d.activatesAt) }, url: `/stores/${storeId}/settings?tab=bank`, tag: `bank-change-${storeId}`, offApp: OWNER_BOTH });
      case 'bank.change_cancelled':
        return this.toStore(e, storeId!, ['OWNER'], { app: 'PARTNERS', code: 'BANK_CHANGE_CANCELLED', vars: { store: await this.storeName(storeId!), last4: d.last4 }, url: `/stores/${storeId}/settings?tab=bank`, tag: `bank-change-${storeId}`, offApp: OWNER_BOTH });
      case 'refund.failed':
        return this.deliver(e, await this.admins(ROLES.RETRY_REFUNDS, d.cityId ?? null, storeId), { app: 'ADMIN', code: 'ADMIN_REFUND_FAILED', vars: { orderNumber: d.orderNumber, amount: d.amount, why: d.why }, url: '/refunds', tag: `refund-${d.refundId}`, storeId });
      case 'payout.paid': {
        // The owner hears it outside the app too; accountants see it in the app.
        const date = new Date(`${d.paidOn}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
        return this.toStore(e, storeId!, ['OWNER', 'ACCOUNTANT'], { app: 'PARTNERS', code: 'PAYOUT_PAID', vars: { store: await this.storeName(storeId!), amount: d.amount, last4: d.last4 ?? undefined, date, utr: d.utr }, url: `/stores/${storeId}/settings?tab=bank`, tag: `payout-${d.settlementId}`, offApp: OWNER_BOTH });
      }
      case 'bank.verification_updated':
        if (d.status !== 'VERIFIED' && d.status !== 'FAILED') return;
        return this.toStore(e, storeId!, ['OWNER'], { app: 'PARTNERS', code: 'BANK_STATUS', vars: { ok: d.status === 'VERIFIED' ? 1 : 0, store: await this.storeName(storeId!) }, url: `/stores/${storeId}/settings?tab=bank`, tag: `bank-${storeId}` });

      case 'inventory.expiry_digest':
        return this.toStore(e, storeId!, ['OWNER', 'MANAGER', 'PHARMACIST'], { app: 'PARTNERS', code: 'EXPIRY_ALERT', vars: { expired: d.expired, expiring: d.expiring, days: d.days }, url: `/stores/${storeId}/inventory?filter=EXPIRING`, tag: `expiry-${storeId}`, extra: { date: d.date } });
      case 'store.daily_summary':
        return this.toStore(e, storeId!, ['OWNER'], { app: 'PARTNERS', code: 'DAILY_SUMMARY', vars: { store: await this.storeName(storeId!), orders: d.orders, sales: d.revenue, missed: d.missed }, url: `/stores/${storeId}`, tag: `daily-${storeId}`, extra: { date: d.date } });
      case 'support.admin_replied':
      case 'support.resolved': {
        const u = await this.prisma.user.findUnique({ where: { id: d.raisedByUserId }, select: { id: true, language: true } });
        if (!u) return;
        const resolved = e.type === 'support.resolved' || d.status === 'RESOLVED';
        const t = await this.prisma.supportTicket.findUnique({ where: { id: d.ticketId }, select: { raisedByType: true } });
        if (t?.raisedByType === 'CUSTOMER') {
          return this.deliver(e, [{ userId: u.id, language: u.language }], { app: 'LOCAL', code: resolved ? 'SUPPORT_RESOLVED' : 'SUPPORT_REPLY', vars: { ticket: d.ticketNumber, subject: d.subject }, url: `/help/${d.ticketId}`, tag: `ticket-${d.ticketId}`, storeId });
        }
        return this.deliver(e, [{ userId: u.id, language: u.language }], { app: 'PARTNERS', code: resolved ? 'SUPPORT_RESOLVED' : 'SUPPORT_REPLY', vars: { ticket: d.ticketNumber, subject: d.subject }, url: `/stores/${storeId}/help?ticket=${d.ticketId}`, tag: `ticket-${d.ticketId}`, storeId });
      }

      // ---- Admin console
      case 'support.ticket_created':
        return this.deliver(e, await this.admins(SUPPORT_ADMINS, d.cityId ?? null, storeId), { app: 'ADMIN', code: 'ADMIN_SUPPORT', vars: { store: d.storeName, ticket: d.ticketNumber, subject: d.subject }, url: `/support?ticket=${d.ticketId}`, tag: `ticket-${d.ticketId}`, storeId });
      case 'support.partner_replied': {
        // The admin handling it, or the city's support people when nobody has picked it up.
        const owner = d.assignedAdminId ? await this.prisma.adminUser.findFirst({ where: { id: d.assignedAdminId, isActive: true }, select: { user: { select: { id: true, language: true } } } }) : null;
        const to = owner ? [{ userId: owner.user.id, language: owner.user.language }] : await this.admins(SUPPORT_ADMINS, d.cityId ?? null, storeId);
        return this.deliver(e, to, { app: 'ADMIN', code: 'ADMIN_SUPPORT_REPLY', vars: { store: d.storeName, ticket: d.ticketNumber, subject: d.subject }, url: `/support?ticket=${d.ticketId}`, tag: `ticket-${d.ticketId}`, storeId });
      }
      case 'onboarding.submitted': {
        const s = await this.prisma.store.findUnique({ where: { id: storeId }, select: { name: true, cityId: true, city: { select: { name: true } } } });
        if (!s) return;
        return this.deliver(e, await this.admins(ROLES.APPROVE_STORES, s.cityId, storeId), { app: 'ADMIN', code: 'ADMIN_REVIEW', vars: { store: s.name, score: d.readinessScore, city: s.city?.name }, url: `/stores/${storeId}`, tag: `review-${storeId}`, storeId });
      }
      case 'document.uploaded': {
        if (!storeId || !RUNNING.includes(d.storeStatus)) return;
        const s = await this.prisma.store.findUnique({ where: { id: storeId }, select: { name: true, cityId: true } });
        if (!s) return;
        return this.deliver(e, await this.admins(ROLES.VERIFY_DOCUMENTS, s.cityId, storeId), { app: 'ADMIN', code: 'ADMIN_DOC', vars: { store: s.name, label: String(d.type).replace(/_/g, ' ').toLowerCase() }, url: '/documents', tag: `doc-${d.documentId}`, storeId });
      }
    }
  }

  /** Active members who can see this store; `roles = null` means everyone. */
  private async toStore(e: DomainEvent | null, storeId: string, roles: PartnerRole[] | null, out: Omit<Outgoing, 'storeId'>) {
    const store = await this.prisma.store.findUnique({ where: { id: storeId }, select: { partnerAccountId: true } });
    if (!store) return;
    const members = await this.prisma.partnerMember.findMany({
      where: { partnerAccountId: store.partnerAccountId, isActive: true, ...(roles ? { role: { in: roles } } : {}), OR: [{ storeIds: { isEmpty: true } }, { storeIds: { has: storeId } }] },
      select: { role: true, user: { select: { id: true, language: true, phone: true } } },
    });
    return this.deliver(e, members.map((m) => ({ userId: m.user.id, language: m.user.language, phone: m.user.phone, role: m.role })), { ...out, storeId });
  }

  /** Active admins with one of `roles` whose area of work covers this city (and, for area / PIN-code admins, this store). */
  private async admins(roles: AdminRole[], cityId: string | null, storeId?: string | null) {
    const store = storeId ? await this.prisma.store.findUnique({ where: { id: storeId }, select: { zoneId: true, pincode: true } }) : null;
    const fine: Prisma.AdminUserWhereInput[] = [{ areaIds: { isEmpty: true }, pincodes: { isEmpty: true } }];
    if (store?.zoneId) fine.push({ areaIds: { has: store.zoneId } });
    if (store?.pincode) fine.push({ pincodes: { has: store.pincode } });
    const rows = await this.prisma.adminUser.findMany({
      where: { isActive: true, role: { in: roles }, ...(cityId ? { OR: [{ cityIds: { isEmpty: true } }, { cityIds: { has: cityId } }] } : { cityIds: { isEmpty: true } }), AND: [{ OR: fine }] },
      select: { user: { select: { id: true, language: true } } },
    });
    return rows.map((r) => ({ userId: r.user.id, language: r.user.language }));
  }

  private async storeName(storeId: string) {
    return (await this.prisma.store.findUnique({ where: { id: storeId }, select: { name: true } }))?.name ?? 'your store';
  }

  // ------------------------------------------------------------------
  // Delivery
  // ------------------------------------------------------------------

  /** Inbox row + push + live ping per recipient. Safe to call twice for the same event (outbox is at-least-once). */
  async deliver(e: DomainEvent | null, to: Recipient[], out: Outgoing) {
    const people = [...new Map(to.map((r) => [r.userId, r])).values()];
    if (!people.length) return [];
    if (e) {
      // Per event and template: one event can notify the shop and the customer.
      const seen = await this.prisma.notification.findFirst({ where: { templateCode: out.code, data: { path: ['eventId'], equals: e.id } }, select: { id: true } });
      if (seen) return [];
    }
    return Promise.all(people.map((p) => this.deliverOne(e, p, out)));
  }

  private async deliverOne(e: DomainEvent | null, p: Recipient, out: Outgoing) {
    const { title, body } = render(out.code, p.language, out.vars);
    const data = { eventId: e?.id ?? null, storeId: out.storeId ?? null, url: out.url, tag: out.tag, ...out.extra } as Prisma.InputJsonValue;
    const row = await this.prisma.$transaction(async (tx) => {
      const n = await tx.notification.create({ data: { userId: p.userId, app: out.app, channel: 'IN_APP', templateCode: out.code, title, body, data } });
      await this.events.publish(tx, { type: 'notification.created', data: { userId: p.userId, notificationId: n.id, app: out.app } });
      return n;
    });

    const devices = await this.prisma.deviceToken.findMany({ where: { userId: p.userId, app: out.app, isActive: true } });
    const message: PushMessage = { title, body, url: out.url, tag: out.tag, urgent: out.urgent, data: { notificationId: row.id, code: out.code } };
    const results = await Promise.all(devices.map((dv) => this.push.send(dv.token, dv.platform, message).then((r) => ({ id: dv.id, r }))));
    const dead = results.filter((x) => x.r === 'INVALID_TOKEN').map((x) => x.id);
    if (dead.length) await this.prisma.deviceToken.updateMany({ where: { id: { in: dead } }, data: { isActive: false } });
    const sent = results.filter((x) => x.r === 'SENT' || x.r === 'LOGGED').length;
    if (devices.length) {
      await this.prisma.notification.update({ where: { id: row.id }, data: sent ? { status: 'SENT', sentAt: new Date() } : { status: 'FAILED' } });
    }
    if (out.offApp && p.phone && sendOffApp(out.offApp, p, results.some((x) => x.r === 'SENT'))) {
      const link = `${out.app === 'LOCAL' ? LOCAL_URL() : APP_URL()}${out.url}`;
      const text = `Delivez: ${title}. ${body} ${link}`;
      for (const channel of out.offApp.channels) {
        // Emoji turn an SMS into costlier Unicode and DLT templates reject them; WhatsApp keeps them.
        const msg = channel === 'SMS' ? text.replace(/\p{Extended_Pictographic}️?\s?/gu, '') : text;
        await this.messaging.send({ channel, to: p.phone, userId: p.userId, template: out.code, body: msg, vars: { ...Object.fromEntries(Object.entries(out.vars).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)])), link } }).catch((err) => this.logger.warn(`${channel} to ${p.userId} failed: ${err.message}`));
      }
    }
    return { notificationId: row.id, userId: p.userId, devices: devices.length, sent, removed: dead.length };
  }

  // ------------------------------------------------------------------
  // Inbox + devices (called by the controller)
  // ------------------------------------------------------------------

  async list(userId: string, app: AppId, before?: string, limit = 30) {
    const rows = await this.prisma.notification.findMany({
      where: { userId, app, channel: 'IN_APP', ...(before ? { createdAt: { lt: new Date(before) } } : {}) },
      orderBy: { createdAt: 'desc' },
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    return {
      items: page.map((n) => {
        const d = (n.data ?? {}) as { url?: string; storeId?: string | null };
        return { id: n.id, code: n.templateCode, title: n.title, body: n.body, url: d.url ?? null, storeId: d.storeId ?? null, readAt: n.readAt, createdAt: n.createdAt };
      }),
      unread: await this.unread(userId, app),
      nextBefore: rows.length > limit ? page[page.length - 1].createdAt.toISOString() : null,
    };
  }

  unread(userId: string, app: AppId) {
    return this.prisma.notification.count({ where: { userId, app, channel: 'IN_APP', readAt: null } });
  }

  async markRead(userId: string, app: AppId, id?: string) {
    await this.prisma.notification.updateMany({ where: { userId, app, readAt: null, ...(id ? { id } : {}) }, data: { readAt: new Date(), status: 'READ' } });
    return { unread: await this.unread(userId, app) };
  }

  async registerDevice(userId: string, app: AppId, token: string, platform: 'WEB' | 'ANDROID' | 'IOS') {
    // A token belongs to one browser/phone; if someone else logs in there, it moves to them.
    await this.prisma.deviceToken.upsert({ where: { token }, update: { userId, app, platform, isActive: true }, create: { userId, app, platform, token } });
    return { ok: true, devices: await this.prisma.deviceToken.count({ where: { userId, app, isActive: true } }) };
  }

  async removeDevice(userId: string, token: string) {
    await this.prisma.deviceToken.updateMany({ where: { userId, token }, data: { isActive: false } });
    return { ok: true };
  }

  async test(userId: string, app: AppId) {
    const u = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { language: true } });
    const [r] = await this.deliver(null, [{ userId, language: u.language }], { app, code: 'TEST', vars: {}, url: app === 'ADMIN' ? '/' : '/accounts', tag: 'test' });
    return { ...r, pushEnabled: this.push.enabled };
  }
}

const slot = (iso?: string) =>
  iso ? new Date(iso).toLocaleString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' }) : '';
