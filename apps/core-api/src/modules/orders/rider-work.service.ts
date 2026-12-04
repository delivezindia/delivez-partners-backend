import { HttpStatus, Injectable } from '@nestjs/common';
import type { DeliveryTaskStatus, Prisma } from '@delivez/db';
import { ApiError } from '../../common/api-exception.filter';

import { EventBus } from '../../events/event-bus.service';
import { PrismaService } from '../../prisma/prisma.service';
import { DispatchEngineService } from './dispatch-engine.service';
import { autoBlocked, loadBlocked, type DeclineReason, type RiderStep } from './dispatch-rules';
import { DispatchService } from './dispatch.service';
import { distanceKm, OPEN_WITH_RIDER, TAB_STATUSES } from './driver-assignment';
import { handoverQr, OrdersService, safeEqual } from './orders.service';
import { allowedHandoverModes, payConfig, proofNeeded, riderPayout, type HandoverMode, type ItemCheckStatus } from './rider-pay';
import type { CancelCode } from './sla';
import { StorageService } from '../files/storage.service';
import { OneJobsService, type OneTask } from './one-jobs.service';
import type { OneHandover, OnePickup } from './one-rules';
import { modulesFor } from './dispatch-rules';
import { cashLimitPaise, codBlocker, COD_MODES, CUSTOMER_STATUS_TEXT, isFood, PACKAGING_CHECKS, packagingBlocker, packagingIssues, prepDelayBlocker, prepState, type CodMode, type CustomerStatus, type PackagingCheck } from './food-rules';
import { riderTestMode } from './rider-test-mode';

/** RIDER_FOOD_PACKAGING_REQUIRED=true: food orders can't leave the counter without the packaging check. */
const packagingRequired = () => process.env.RIDER_FOOD_PACKAGING_REQUIRED === 'true';
/** Local Bazaar (LOCAL_STORES): every item is checked before the rider leaves the shop. RIDER_BAZAAR_ITEM_CHECK_REQUIRED=false turns it off. */
const bazaarItemCheckRequired = () => process.env.RIDER_BAZAAR_ITEM_CHECK_REQUIRED !== 'false';
const isBazaar = (vertical?: string | null) => vertical === 'LOCAL_STORES';

/** Rider must be this close (km) to tap "Arrived" at the shop / at the customer — when their GPS is known. */
const GEOFENCE_KM = () => Number(process.env.DISPATCH_GEOFENCE_KM ?? 0.5) || 0.5;

/** What a rider may do next from each task status (drives the rider app's big button). */
const NEXT: Partial<Record<DeliveryTaskStatus, RiderStep[]>> = {
  ASSIGNED: ['EN_ROUTE_TO_PICKUP', 'ARRIVED_AT_PICKUP'],
  EN_ROUTE_TO_PICKUP: ['ARRIVED_AT_PICKUP'],
  ARRIVED_AT_PICKUP: [],
  WAITING_AT_PICKUP: [],
  PICKED_UP: ['EN_ROUTE_TO_DROP', 'FAILED'],
  EN_ROUTE_TO_DROP: ['ARRIVED_AT_DROP', 'DELIVERED', 'FAILED'],
  ARRIVED_AT_DROP: ['DELIVERED', 'FAILED'],
};

const RIDER_CHECK_ACTIONS = ['ITEMS_CHECKED', 'PACKAGING_CHECKED', 'PREP_DELAY_REPORTED', 'ONE_PICKED_UP'] as const;

const TASK_FOR_RIDER = {
  order: {
    select: {
      id: true, orderNumber: true, status: true, paymentMode: true, grandTotal: true, deliveryOtp: true, handoverOtp: true, customerNote: true,
      vertical: true, promisedDeliveryAt: true, currentEtaAt: true, isPriority: true,
      items: { select: { id: true, productId: true, productName: true, variantName: true, qty: true, unitPrice: true, lineTotal: true, isOutOfStock: true }, orderBy: { id: 'asc' } },
      store: { select: { id: true, name: true, vertical: true, phone: true, addressLine1: true, addressLine2: true, landmark: true, pincode: true, lat: true, lng: true } },
      customer: { select: { user: { select: { fullName: true } } } },
    },
  },
  // Delivez One jobs (source ONE): the booking behind the delivery.
  oneJob: true,
  // The rider's checks at the counter: items-check, packaging-check, prep-delay, Delivez One pickup (newest first).
  events: { where: { OR: RIDER_CHECK_ACTIONS.map((a) => ({ meta: { path: ['action'], equals: a } })) }, orderBy: { createdAt: 'desc' }, take: 30, select: { createdAt: true, meta: true } },
} satisfies Prisma.DeliveryTaskInclude;

type TaskForRider = Prisma.DeliveryTaskGetPayload<{ include: typeof TASK_FOR_RIDER }>;
const latest = (t: TaskForRider, action: (typeof RIDER_CHECK_ACTIONS)[number]) => t.events.find((e) => (e.meta as { action?: string } | null)?.action === action);

/** Before the shop hands it over: the rider can still check the items. */
const BEFORE_PICKUP: DeliveryTaskStatus[] = ['ASSIGNED', 'EN_ROUTE_TO_PICKUP', 'ARRIVED_AT_PICKUP', 'WAITING_AT_PICKUP'];
const DONE: DeliveryTaskStatus[] = ['DELIVERED', 'FAILED', 'CANCELLED', 'RETURNED_TO_STORE'];

/** India day (IST) containing `d`, as UTC instants. */
function istDay(d: Date) {
  const IST = 330 * 60_000;
  const start = new Date(Math.floor((d.getTime() + IST) / 86_400_000) * 86_400_000 - IST);
  return { start, end: new Date(start.getTime() + 86_400_000) };
}
const istDate = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);

/**
 * The rider app's work API (Delivez Agent): duty on/off, GPS pings, job offers (accept / decline) and the delivery
 * steps. Login is /v1/auth/* with app RIDER; only approved riders (status ACTIVE) can work.
 */
@Injectable()
export class RiderWorkService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventBus,
    private readonly engine: DispatchEngineService,
    private readonly dispatch: DispatchService,
    private readonly orders: OrdersService,
    private readonly storage: StorageService,
    private readonly one: OneJobsService,
  ) {}

  private async rider(userId: string) {
    const r = await this.prisma.rider.findUnique({ where: { userId }, include: { user: { select: { fullName: true, phone: true } } } });
    if (!r) throw new ApiError(HttpStatus.FORBIDDEN, 'RIDER_NOT_REGISTERED', 'Finish your sign-up first');
    if (r.status === 'SUSPENDED' || r.suspendedAt) throw new ApiError(HttpStatus.FORBIDDEN, 'RIDER_RESTRICTED', r.suspendReason ? `Your account is restricted: ${r.suspendReason}` : 'Your account is restricted. Contact Delivez support.');
    if (r.status === 'ONBOARDING') throw new ApiError(HttpStatus.FORBIDDEN, 'RIDER_NOT_APPROVED', 'Your application is still being reviewed');
    return r;
  }

  // ------------------------------------------------------------------ duty & GPS
  async duty(userId: string) {
    const r = await this.rider(userId);
    const cfg = this.engine.config;
    const [active, offer, cash] = await Promise.all([
      this.prisma.deliveryTask.count({ where: { riderId: r.id, status: { in: OPEN_WITH_RIDER } } }),
      this.currentOffer(userId, r.id),
      this.prisma.deliveryTask.aggregate({ where: { riderId: r.id, codCollected: true, OR: [{ codMode: null }, { codMode: 'CASH' }], deliveredAt: { gte: istDay(new Date()).start } }, _sum: { codToCollect: true } }),
    ]);
    const blocked = autoBlocked(r, new Date(), cfg);
    const cashInHand = cash._sum.codToCollect ?? 0;
    return {
      online: r.isOnline,
      paused: !!r.pausedAt,
      /** The app module ops assigned (ops can switch it; only this module's jobs are offered). */
      module: r.assignedModule,
      /** Why no new jobs are coming right now (null = you're receiving jobs). */
      notReceivingJobsBecause: active >= cfg.maxActive ? `Carrying ${active} — finish one first` : blocked,
      activeDeliveries: active,
      maxActiveDeliveries: cfg.maxActive,
      offerSeconds: cfg.offerSeconds,
      /** The app should send GPS at least this often while online. */
      gpsEverySeconds: Math.max(10, Math.floor(cfg.gpsFreshSeconds / 4)),
      /** Cash (not UPI) collected today, paise — hand it in at the hub. Over the limit → deposit before more COD. */
      cash: { inHandToday: cashInHand, limit: cashLimitPaise(), overLimit: cashInHand >= cashLimitPaise() },
      offer,
    };
  }

  async setDuty(userId: string, online: boolean, loc?: { lat: number; lng: number }) {
    const r = await this.rider(userId);
    if (online && r.pausedAt) throw new ApiError(HttpStatus.CONFLICT, 'RIDER_PAUSED', 'Ops have paused you. Contact the hub to start again.');
    if (online) {
      // Attendance (POST /rider/attendance/*): no jobs during a break; with RIDER_PUNCH_IN_REQUIRED=true, none before punching in.
      const shift = await this.prisma.riderShift.findFirst({ where: { riderId: r.id, punchOutAt: null }, select: { breaks: { where: { endedAt: null }, select: { id: true } } } });
      if (shift?.breaks.length) throw new ApiError(HttpStatus.CONFLICT, 'ON_BREAK', 'End your break to go online');
      if (!shift && process.env.RIDER_PUNCH_IN_REQUIRED === 'true') throw new ApiError(HttpStatus.CONFLICT, 'PUNCH_IN_REQUIRED', 'Punch in to start your shift first');
    }
    if (!online) {
      const active = await this.prisma.deliveryTask.count({ where: { riderId: r.id, status: { in: OPEN_WITH_RIDER } } });
      if (active) throw new ApiError(HttpStatus.CONFLICT, 'DELIVERIES_IN_PROGRESS', 'Finish your deliveries before going offline');
    }
    const now = new Date();
    await this.prisma.rider.update({
      where: { id: r.id },
      data: { isOnline: online, ...(online ? { lastSeenAt: now, status: 'ACTIVE' } : {}), ...(loc ? { lastLat: loc.lat, lastLng: loc.lng, lastSeenAt: now } : {}) },
    });
    if (!online) await this.prisma.deliveryOffer.updateMany({ where: { riderId: r.id, status: 'OFFERED' }, data: { status: 'CANCELLED', respondedAt: now, reason: 'RIDER_WENT_OFFLINE' } });
    return this.duty(userId);
  }

  /** GPS ping (every ~30 s while online). Returns the live offer so the app needn't poll twice. */
  async location(userId: string, loc: { lat: number; lng: number; accuracyM?: number }) {
    const r = await this.rider(userId);
    await this.prisma.rider.update({ where: { id: r.id }, data: { lastLat: loc.lat, lastLng: loc.lng, lastSeenAt: new Date() } });
    return { online: r.isOnline, offer: r.isOnline ? await this.currentOffer(userId, r.id) : null };
  }

  // ------------------------------------------------------------------ offers
  async currentOffer(userId: string, riderId?: string) {
    const id = riderId ?? (await this.rider(userId)).id;
    const o = await this.prisma.deliveryOffer.findFirst({
      where: { riderId: id, status: 'OFFERED', expiresAt: { gt: new Date() } },
      include: { task: { include: TASK_FOR_RIDER } },
    });
    if (!o) return null;
    const t = o.task;
    if (t.oneJob) return this.one.offerView(o, t as OneTask);
    const drop = (t.dropAddress ?? {}) as Record<string, string>;
    return {
      id: o.id,
      expiresAt: o.expiresAt,
      secondsLeft: Math.max(0, Math.round((o.expiresAt.getTime() - Date.now()) / 1000)),
      distanceToPickupKm: o.distanceKm,
      etaToPickupMin: o.etaToPickupMin,
      // Enough to decide; full addresses and phone numbers come after accepting.
      pickup: { name: t.order?.store.name ?? null, area: [t.order?.store.landmark, t.order?.store.pincode].filter(Boolean).join(', ') || null, lat: t.pickupLat, lng: t.pickupLng },
      drop: { area: [drop.landmark, drop.pincode].filter(Boolean).join(', ') || drop.pincode || null },
      tripKm: t.distanceKm,
      cashToCollect: t.codToCollect,
      items: t.order?.items.reduce((n, i) => n + i.qty, 0) ?? 0,
      readyAt: t.readyAtEstimate,
      /** Estimated earning for this delivery (paise). */
      payoutEstimate: riderPayout(t),
      vertical: t.order?.vertical ?? null,
      source: 'LOCAL',
      /** Which app module this job belongs to. */
      module: modulesFor({ vertical: t.order?.vertical })[0],
      orderValue: t.order?.grandTotal ?? null,
      promisedAt: t.order?.promisedDeliveryAt ?? null,
      priority: t.order?.isPriority ?? false,
    };
  }

  async accept(userId: string, offerId: string) {
    const r = await this.rider(userId);
    const now = new Date();
    const o = await this.prisma.deliveryOffer.findFirst({ where: { id: offerId, riderId: r.id }, include: { task: true } });
    if (!o) throw new ApiError(HttpStatus.NOT_FOUND, 'OFFER_NOT_FOUND', 'Offer not found');
    if (o.status !== 'OFFERED') throw new ApiError(HttpStatus.CONFLICT, 'OFFER_GONE', 'This job is no longer available');
    if (o.expiresAt <= now) {
      await this.prisma.deliveryOffer.updateMany({ where: { id: o.id, status: 'OFFERED' }, data: { status: 'EXPIRED', respondedAt: now, reason: 'NO_RESPONSE' } });
      throw new ApiError(HttpStatus.CONFLICT, 'OFFER_EXPIRED', 'Too late — this job went to someone else');
    }
    const active = await this.prisma.deliveryTask.findMany({ where: { riderId: r.id, status: { in: OPEN_WITH_RIDER } }, select: { pickupLat: true, pickupLng: true, status: true } });
    const full = loadBlocked(active, { lat: o.task.pickupLat, lng: o.task.pickupLng }, this.engine.config);
    if (full) throw new ApiError(HttpStatus.CONFLICT, 'RIDER_AT_CAPACITY', full);

    await this.prisma.$transaction(async (tx) => {
      const got = await tx.deliveryOffer.updateMany({ where: { id: o.id, status: 'OFFERED', expiresAt: { gt: now } }, data: { status: 'ACCEPTED', respondedAt: now } });
      if (!got.count) throw new ApiError(HttpStatus.CONFLICT, 'OFFER_GONE', 'This job is no longer available');
      // Guard on "still waiting, no rider" so an ops assignment at the same moment can't be overwritten.
      const done = await tx.deliveryTask.updateMany({
        where: { id: o.taskId, status: { in: TAB_STATUSES.UNASSIGNED }, riderId: null },
        data: { status: 'ASSIGNED', riderId: r.id, assignedAt: now, arrivedPickupAt: null, waitingStartedAt: null, etaToPickupMin: o.etaToPickupMin },
      });
      if (!done.count) throw new ApiError(HttpStatus.CONFLICT, 'OFFER_GONE', 'This job is no longer available');
      await tx.deliveryTaskEvent.create({
        data: { taskId: o.taskId, fromState: o.task.status, toState: 'ASSIGNED', actorType: 'RIDER', lat: r.lastLat, lng: r.lastLng, meta: { action: 'ACCEPTED', driverId: r.id, driverName: r.user.fullName, driverCode: r.riderCode, round: o.round, offerId: o.id } },
      });
      const storeId = o.task.orderId ? (await tx.order.findUnique({ where: { id: o.task.orderId }, select: { storeId: true } }))?.storeId : undefined;
      await this.events.publish(tx, { type: 'delivery.task_updated', data: { storeId, orderId: o.task.orderId, taskId: o.taskId, status: 'ASSIGNED', riderId: r.id, action: 'ACCEPTED' }, actor: { type: 'RIDER', userId } });
    });
    if (o.task.source === 'ONE') await this.one.notify(o.taskId, 'ASSIGNED');
    return this.task(userId, o.taskId);
  }

  async decline(userId: string, offerId: string, reason: DeclineReason) {
    const r = await this.rider(userId);
    const now = new Date();
    const o = await this.prisma.deliveryOffer.findFirst({ where: { id: offerId, riderId: r.id }, include: { task: { select: { id: true, status: true } } } });
    if (!o) throw new ApiError(HttpStatus.NOT_FOUND, 'OFFER_NOT_FOUND', 'Offer not found');
    const done = await this.prisma.$transaction(async (tx) => {
      const d = await tx.deliveryOffer.updateMany({ where: { id: o.id, status: 'OFFERED' }, data: { status: 'DECLINED', respondedAt: now, reason } });
      if (d.count) await this.engine.history(tx, o.task, 'DECLINED', { driverId: r.id, driverName: r.user.fullName, driverCode: r.riderCode, reason, round: o.round }, 'RIDER');
      return d.count;
    });
    if (!done) throw new ApiError(HttpStatus.CONFLICT, 'OFFER_GONE', 'This job is no longer available');
    // Ask the next rider straight away instead of waiting for the next tick.
    void this.engine.offerWaiting(new Date(), this.engine.config, o.taskId).catch(() => undefined);
    return { declined: true };
  }

  // ------------------------------------------------------------------ deliveries
  async tasks(userId: string) {
    const r = await this.rider(userId);
    const rows = await this.prisma.deliveryTask.findMany({ where: { riderId: r.id, status: { in: OPEN_WITH_RIDER } }, include: TASK_FOR_RIDER, orderBy: { assignedAt: 'asc' } });
    return { items: rows.map((t) => this.taskView(t)) };
  }

  async task(userId: string, taskId: string) {
    const r = await this.rider(userId);
    const t = await this.prisma.deliveryTask.findFirst({ where: { id: taskId, riderId: r.id }, include: TASK_FOR_RIDER });
    if (!t) throw new ApiError(HttpStatus.NOT_FOUND, 'TASK_NOT_FOUND', 'Delivery not found');
    return this.taskView(t);
  }

  private taskView(t: TaskForRider) {
    if (t.oneJob) return this.one.taskView(t as OneTask);
    const drop = (t.dropAddress ?? {}) as Record<string, string>;
    const atShop = TAB_STATUSES.ASSIGNED.includes(t.status);
    const o = t.order;
    const s = o?.store;
    const cod = t.codToCollect > 0;
    const check = latest(t, 'ITEMS_CHECKED');
    const checkMeta = (check?.meta ?? {}) as { items?: { lineId: string; status: string; note?: string }[] };
    const pack = latest(t, 'PACKAGING_CHECKED');
    const packMeta = (pack?.meta ?? {}) as Partial<PackagingCheck> & { issues?: string[] };
    const delay = latest(t, 'PREP_DELAY_REPORTED');
    const food = isFood(o?.vertical);
    const prep = prepState({ orderStatus: o?.status ?? null, readyAt: t.readyAtEstimate }, new Date());
    const waitingMin = t.waitingStartedAt && !t.pickedUpAt ? Math.max(0, Math.floor((Date.now() - t.waitingStartedAt.getTime()) / 60_000)) : null;
    return {
      id: t.id,
      status: t.status,
      next: NEXT[t.status] ?? [],
      orderNumber: o?.orderNumber ?? null,
      /** EAT · GROCERY · PHARMACY · LOCAL_STORES · … (which agent-app module fits: GROCERY / PHARMACY → Quick Commerce). */
      vertical: o?.vertical ?? null,
      source: 'LOCAL',
      module: modulesFor({ vertical: o?.vertical })[0],
      priority: o?.isPriority ?? false,
      pickup: { name: s?.name ?? null, address: [s?.addressLine1, s?.landmark, s?.pincode].filter(Boolean).join(', '), phone: t.pickupContactPhone || s?.phone || null, lat: t.pickupLat, lng: t.pickupLng },
      /** The shop, in full (Quick Commerce's QcStore). */
      store: s ? { id: s.id, name: s.name, vertical: s.vertical, line1: s.addressLine1, line2: s.addressLine2, landmark: s.landmark, pincode: s.pincode, phone: t.pickupContactPhone || s.phone || null, lat: s.lat ?? t.pickupLat, lng: s.lng ?? t.pickupLng } : null,
      // The shop types this code (or scans the QR) to hand the order over — that's what marks it picked up.
      handover: atShop && o?.handoverOtp ? { code: o.handoverOtp, qr: handoverQr(o.id, o.handoverOtp) } : null,
      drop: {
        name: drop.contactName ?? o?.customer?.user.fullName ?? null,
        address: [drop.line1, drop.line2, drop.landmark, drop.pincode].filter(Boolean).join(', '),
        line1: drop.line1 ?? null,
        /** Flat / building / floor, when the customer gave it. */
        line2: drop.line2 ?? null,
        landmark: drop.landmark ?? null,
        pincode: drop.pincode ?? null,
        phone: t.dropContactPhone || null,
        lat: t.dropLat,
        lng: t.dropLng,
      },
      /** lineId is what POST items-check takes. Prices in paise. Out-of-stock lines were removed by the shop. */
      items: o?.items.map((i) => ({ lineId: i.id, productId: i.productId, name: i.productName, variant: i.variantName, qty: i.qty, unitPrice: i.unitPrice, lineTotal: i.lineTotal, outOfStock: i.isOutOfStock })) ?? [],
      note: o?.customerNote ?? null,
      orderValue: o?.grandTotal ?? null,
      payment: { mode: o?.paymentMode ?? null, cod },
      cashToCollect: t.codToCollect,
      /** Paise. `final` is set once delivered. */
      payout: { estimate: riderPayout(t), final: t.riderEarning },
      promisedAt: o?.promisedDeliveryAt ?? null,
      etaAt: o?.currentEtaAt ?? null,
      etaToPickupMin: t.etaToPickupMin,
      tripKm: t.distanceKm,
      assignedAt: t.assignedAt,
      readyAt: t.readyAtEstimate,
      /** What DELIVERED needs, per handover mode. */
      proof: {
        handoverModes: allowedHandoverModes({ cod }),
        deliveryCodeRequired: !!o?.deliveryOtp,
        rules: Object.fromEntries(allowedHandoverModes({ cod }).map((m) => [m, proofNeeded(m, !!o?.deliveryOtp)])),
      },
      itemCheck: check ? { at: check.createdAt, items: checkMeta.items ?? [], issues: (checkMeta.items ?? []).filter((i) => i.status !== 'OK').length } : null,
      /** Kitchen / shop readiness. DELAYED = past the quoted ready time + 5 min; POST prep-delay tells the shop and the hub. */
      prep: {
        state: prep.state,
        readyAt: prep.readyAt,
        lateByMin: prep.lateByMin,
        waitingSince: t.pickedUpAt ? null : t.waitingStartedAt,
        waitingMin,
        freeWaitMin: t.waitingFreeMinutes,
        /** Paid waiting minutes, fixed at handover (₹ per minute in payRule.waitPerMin). */
        billedWaitMin: t.waitingBilledMin,
        delayReportedAt: delay?.createdAt ?? null,
      },
      /** Food (EAT) orders: the packaging check at the counter. `required` = needed before EN_ROUTE_TO_DROP. */
      packaging: food
        ? {
            required: packagingRequired(),
            checks: PACKAGING_CHECKS,
            done: pack ? { at: pack.createdAt, sealIntact: packMeta.sealIntact, hotColdSeparated: packMeta.hotColdSeparated, inThermalBag: packMeta.inThermalBag, spillSafe: packMeta.spillSafe, issues: packMeta.issues ?? [], note: packMeta.note ?? null, photoUrl: packMeta.photoKey ? this.storage.signedReadUrl(packMeta.photoKey, 3600) : null } : null,
          }
        : null,
      /** COD: how the customer may pay the rider (UPI needs the 12-digit UTR). */
      codModes: cod ? COD_MODES : [],
    };
  }

  // ------------------------------------------------------------------ pickup item check, delivery photo
  /** The rider checks each item at the shop. Problems are sent to the shop's screen; the shop still hands over with the code. */
  async itemsCheck(userId: string, taskId: string, items: { lineId: string; status: ItemCheckStatus; note?: string }[]) {
    const r = await this.rider(userId);
    const t = await this.prisma.deliveryTask.findFirst({ where: { id: taskId, riderId: r.id }, include: TASK_FOR_RIDER });
    if (!t?.order) throw new ApiError(HttpStatus.NOT_FOUND, 'TASK_NOT_FOUND', 'Delivery not found');
    // At the counter: before the shop hands over, or right after (before riding off).
    if (![...BEFORE_PICKUP, 'PICKED_UP'].includes(t.status)) throw new ApiError(HttpStatus.CONFLICT, 'TASK_INVALID_TRANSITION', 'Items are checked at the shop, before you ride to the customer');
    const lines = t.order.items.filter((i) => !i.isOutOfStock);
    const byId = new Map(items.map((i) => [i.lineId, i]));
    const unknown = items.find((i) => !lines.some((l) => l.id === i.lineId));
    if (unknown) throw new ApiError(HttpStatus.BAD_REQUEST, 'ITEM_NOT_IN_ORDER', 'One of the items is not in this order');
    const missing = lines.find((l) => !byId.has(l.id));
    if (missing) throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'ITEM_CHECK_INCOMPLETE', `Check every item (missing: ${missing.productName})`);
    const issues = items.filter((i) => i.status !== 'OK').map((i) => ({ ...i, name: lines.find((l) => l.id === i.lineId)!.productName }));
    await this.prisma.$transaction(async (tx) => {
      await tx.deliveryTaskEvent.create({ data: { taskId, fromState: t.status, toState: t.status, actorType: 'RIDER', lat: r.lastLat, lng: r.lastLng, meta: { action: 'ITEMS_CHECKED', items, issues: issues.length } } });
      if (issues.length) {
        await this.events.publish(tx, { type: 'delivery.task_updated', data: { storeId: t.order!.store.id, orderId: t.order!.id, taskId, status: t.status, riderId: r.id, action: 'ITEM_ISSUE', issues: issues.map((i) => ({ name: i.name, status: i.status, note: i.note ?? null })) }, actor: { type: 'RIDER', userId } });
      }
    });
    return this.task(userId, taskId);
  }

  /** Food orders: the packaging check at the counter (seal, hot/cold, thermal bag, spills + a photo). Problems go to the shop. */
  async packagingCheck(userId: string, taskId: string, c: PackagingCheck) {
    const r = await this.rider(userId);
    const t = await this.prisma.deliveryTask.findFirst({ where: { id: taskId, riderId: r.id }, include: TASK_FOR_RIDER });
    if (!t?.order) throw new ApiError(HttpStatus.NOT_FOUND, 'TASK_NOT_FOUND', 'Delivery not found');
    if (!isFood(t.order.vertical)) throw new ApiError(HttpStatus.CONFLICT, 'NOT_A_FOOD_ORDER', 'The packaging check is for food orders');
    if (![...BEFORE_PICKUP, 'PICKED_UP'].includes(t.status)) throw new ApiError(HttpStatus.CONFLICT, 'TASK_INVALID_TRANSITION', 'Packaging is checked at the counter, before you ride to the customer');
    const why = packagingBlocker(c);
    if (why) throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, c.photoKey ? 'ISSUE_NOTE_REQUIRED' : 'PACKAGING_PHOTO_REQUIRED', why);
    await this.ownUpload(r.id, taskId, c.photoKey);
    const issues = packagingIssues(c);
    const note = c.note?.trim() || undefined;
    await this.prisma.$transaction(async (tx) => {
      await tx.deliveryTaskEvent.create({ data: { taskId, fromState: t.status, toState: t.status, actorType: 'RIDER', lat: r.lastLat, lng: r.lastLng, meta: { action: 'PACKAGING_CHECKED', sealIntact: c.sealIntact, hotColdSeparated: c.hotColdSeparated, inThermalBag: c.inThermalBag, spillSafe: c.spillSafe, photoKey: c.photoKey, issues, ...(note ? { note } : {}) } } });
      if (issues.length) {
        await this.events.publish(tx, { type: 'delivery.task_updated', data: { storeId: t.order!.store.id, orderId: t.order!.id, taskId, status: t.status, riderId: r.id, action: 'PACKAGING_ISSUE', issues: issues.map((i) => PACKAGING_CHECKS.find((k) => k.id === i)!.problem), note: note ?? null }, actor: { type: 'RIDER', userId } });
      }
    });
    return this.task(userId, taskId);
  }

  /** Food is past its ready time (+5 min): tell the shop and the hub. Waiting beyond the free minutes is paid. */
  async prepDelay(userId: string, taskId: string, note?: string) {
    const r = await this.rider(userId);
    const t = await this.prisma.deliveryTask.findFirst({ where: { id: taskId, riderId: r.id }, include: TASK_FOR_RIDER });
    if (!t?.order) throw new ApiError(HttpStatus.NOT_FOUND, 'TASK_NOT_FOUND', 'Delivery not found');
    if (!['ARRIVED_AT_PICKUP', 'WAITING_AT_PICKUP'].includes(t.status)) throw new ApiError(HttpStatus.CONFLICT, 'NOT_AT_PICKUP', 'Tap “Arrived” at the shop first');
    const now = new Date();
    const prep = prepState({ orderStatus: t.order.status, readyAt: t.readyAtEstimate }, now);
    const why = prepDelayBlocker(prep, latest(t, 'PREP_DELAY_REPORTED')?.createdAt ?? null, now);
    if (why) throw new ApiError(HttpStatus.CONFLICT, 'PREP_NOT_LATE', why);
    const text = note?.trim() || undefined;
    await this.prisma.$transaction(async (tx) => {
      await tx.deliveryTaskEvent.create({ data: { taskId, fromState: t.status, toState: t.status, actorType: 'RIDER', lat: r.lastLat, lng: r.lastLng, meta: { action: 'PREP_DELAY_REPORTED', lateByMin: prep.lateByMin, ...(text ? { note: text } : {}) } } });
      await this.events.publish(tx, { type: 'delivery.task_updated', data: { storeId: t.order!.store.id, orderId: t.order!.id, taskId, status: t.status, riderId: r.id, action: 'PREP_DELAYED', lateByMin: prep.lateByMin, note: text ?? null }, actor: { type: 'RIDER', userId } });
    });
    return this.task(userId, taskId);
  }

  /** A photo key this rider uploaded for this task (proof/presign), and the bytes are there. */
  private async ownUpload(riderId: string, taskId: string, key: string) {
    if (!key.startsWith(`riders/${riderId}/proof/${taskId}/`) || key.includes('..')) throw new ApiError(HttpStatus.BAD_REQUEST, 'FILE_KEY_INVALID', 'This photo was not uploaded for this delivery');
    if (!(await this.storage.hashOf(key))) throw new ApiError(HttpStatus.BAD_REQUEST, 'FILE_NOT_UPLOADED', 'Upload the photo first');
  }

  /** Upload link for the delivery photo (contactless / safe drop) and the food packaging photo. PUT the bytes, then send the key. */
  async presignProof(userId: string, taskId: string, contentType: string, size: number) {
    const r = await this.rider(userId);
    const t = await this.prisma.deliveryTask.findFirst({ where: { id: taskId, riderId: r.id }, select: { status: true } });
    if (!t) throw new ApiError(HttpStatus.NOT_FOUND, 'TASK_NOT_FOUND', 'Delivery not found');
    if (DONE.includes(t.status)) throw new ApiError(HttpStatus.CONFLICT, 'TASK_CLOSED', 'This delivery is already closed');
    return this.storage.presignUpload(`riders/${r.id}/proof/${taskId}`, contentType, size);
  }

  // ------------------------------------------------------------------ history & earnings
  /** Deliveries finished on `date` (IST, default today), newest first. */
  async history(userId: string, date?: string) {
    const r = await this.rider(userId);
    const day = istDay(date ? new Date(`${date}T12:00:00+05:30`) : new Date());
    const rows = await this.prisma.deliveryTask.findMany({
      where: { riderId: r.id, status: { in: DONE }, updatedAt: { gte: day.start, lt: day.end } },
      include: { order: { select: { orderNumber: true, vertical: true, store: { select: { name: true } } } }, oneJob: { select: { service: true, bookingNumber: true, pickupName: true } } },
      orderBy: { updatedAt: 'desc' },
      take: 200,
    });
    return {
      date: istDate(day.start),
      items: rows.map((t) => ({
        id: t.id,
        orderNumber: t.order?.orderNumber ?? t.oneJob?.bookingNumber ?? null,
        status: t.status,
        vertical: t.order?.vertical ?? null,
        /** Delivez One jobs: COURIER · FORGOT_SOMETHING · RETURN_PICKUP. */
        service: t.oneJob?.service ?? null,
        shop: t.order?.store.name ?? t.oneJob?.pickupName ?? null,
        dropArea: [(t.dropAddress as Record<string, string> | null)?.landmark, (t.dropAddress as Record<string, string> | null)?.pincode].filter(Boolean).join(', ') || null,
        tripKm: t.distanceKm,
        deliveredAt: t.deliveredAt,
        failedReason: t.failedReason,
        earned: t.riderEarning ?? 0,
        cashCollected: t.codCollected ? t.codToCollect : 0,
        /** CASH | UPI (null = not a COD order). */
        codMode: t.codCollected ? t.codMode ?? 'CASH' : null,
        proofType: t.proofType,
      })),
    };
  }

  /** Earnings between from and to (default: the last 7 India days including today), per day, plus cash to hand in. */
  async earnings(userId: string, q: { from?: Date; to?: Date }) {
    const r = await this.rider(userId);
    const today = istDay(new Date());
    const from = q.from ?? new Date(today.start.getTime() - 6 * 86_400_000);
    const to = q.to ?? today.end;
    const rows = await this.prisma.deliveryTask.findMany({
      where: { riderId: r.id, status: { in: ['DELIVERED', 'FAILED'] }, updatedAt: { gte: from, lt: to } },
      select: { status: true, riderEarning: true, codCollected: true, codToCollect: true, codMode: true, deliveredAt: true, updatedAt: true },
    });
    const empty = (date: string) => ({ date, deliveries: 0, failed: 0, earned: 0, cashCollected: 0, upiCollected: 0 });
    const days = new Map<string, ReturnType<typeof empty>>();
    for (let d = istDay(from).start.getTime(); d < to.getTime(); d += 86_400_000) days.set(istDate(new Date(d)), empty(istDate(new Date(d))));
    for (const t of rows) {
      const key = istDate(t.deliveredAt ?? t.updatedAt);
      const day = days.get(key) ?? empty(key);
      if (t.status === 'DELIVERED') day.deliveries++;
      else day.failed++;
      day.earned += t.riderEarning ?? 0;
      if (t.codCollected) {
        if (t.codMode === 'UPI') day.upiCollected += t.codToCollect;
        else day.cashCollected += t.codToCollect;
      }
      days.set(key, day);
    }
    const list = [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
    const total = list.reduce((a, d) => ({ deliveries: a.deliveries + d.deliveries, failed: a.failed + d.failed, earned: a.earned + d.earned, cashCollected: a.cashCollected + d.cashCollected, upiCollected: a.upiCollected + d.upiCollected }), { deliveries: 0, failed: 0, earned: 0, cashCollected: 0, upiCollected: 0 });
    return {
      from,
      to,
      /** Paise. Payouts are made by Delivez finance; this is what the deliveries earned. cashCollected = cash to hand in; upiCollected went straight to Delivez. */
      total,
      today: days.get(istDate(today.start)) ?? empty(istDate(today.start)),
      days: list,
      payRule: payConfig(),
    };
  }

  /** A delivery step from the rider app. DELIVERED needs the customer's delivery code (and cash, for COD). */
  /** Delivez One jobs: confirm the pickup with the sender's code, a photo and the checks for the service. */
  async onePickup(userId: string, taskId: string, p: OnePickup) {
    const r = await this.rider(userId);
    const t = await this.prisma.deliveryTask.findFirst({ where: { id: taskId, riderId: r.id }, include: TASK_FOR_RIDER });
    if (!t) throw new ApiError(HttpStatus.NOT_FOUND, 'TASK_NOT_FOUND', 'Delivery not found');
    if (!t.oneJob) throw new ApiError(HttpStatus.CONFLICT, 'NOT_A_DELIVEZ_ONE_JOB', 'Shop orders are picked up with your handover code at the counter');
    return this.one.pickup(r, t as OneTask, p, userId);
  }

  async step(userId: string, taskId: string, b: { status: RiderStep; otp?: string; cashCollected?: boolean; code?: CancelCode; reason?: string; lat?: number; lng?: number; handoverMode?: HandoverMode; proofPhotoKey?: string; safeDropPlace?: string; codMode?: CodMode; codReference?: string; customerStatus?: CustomerStatus; receivedBy?: string; bags?: { tag: string; sealIntact: boolean }[]; sealNumber?: string; idCheck?: { type: string; last4: string } }) {
    const r = await this.rider(userId);
    const t = await this.prisma.deliveryTask.findFirst({ where: { id: taskId, riderId: r.id }, include: TASK_FOR_RIDER });
    if (t?.oneJob) return this.one.step(r, t as OneTask, { ...b, handoverMode: b.handoverMode as OneHandover | undefined }, userId);
    if (!t?.order) throw new ApiError(HttpStatus.NOT_FOUND, 'TASK_NOT_FOUND', 'Delivery not found');
    if (!(NEXT[t.status] ?? []).includes(b.status)) {
      const hint = TAB_STATUSES.ASSIGNED.includes(t.status) && b.status === 'EN_ROUTE_TO_DROP' ? ' — show your handover code to the shop first' : '';
      throw new ApiError(HttpStatus.CONFLICT, 'TASK_INVALID_TRANSITION', `Not possible now (${t.status.toLowerCase().replace(/_/g, ' ')})${hint}`);
    }
    const lat = b.lat ?? r.lastLat, lng = b.lng ?? r.lastLng;
    if (b.lat != null && b.lng != null) await this.prisma.rider.update({ where: { id: r.id }, data: { lastLat: b.lat, lastLng: b.lng, lastSeenAt: new Date() } });
    // Test mode (ops console): the rider doesn't have to be at the pickup / drop point.
    const fence = (await riderTestMode(this.prisma)) ? Number.POSITIVE_INFINITY : GEOFENCE_KM();
    if (lat != null && lng != null) {
      if (b.status === 'ARRIVED_AT_PICKUP' && distanceKm(lat, lng, t.pickupLat, t.pickupLng) > fence) throw new ApiError(HttpStatus.CONFLICT, 'NOT_AT_PICKUP', `You're ${distanceKm(lat, lng, t.pickupLat, t.pickupLng)} km from the shop — get closer first`);
      if ((b.status === 'ARRIVED_AT_DROP' || b.status === 'DELIVERED') && (t.dropLat || t.dropLng) && distanceKm(lat, lng, t.dropLat, t.dropLng) > fence) throw new ApiError(HttpStatus.CONFLICT, 'NOT_AT_DROP', `You're ${distanceKm(lat, lng, t.dropLat, t.dropLng)} km from the customer — get closer first`);
    }
    if (b.status === 'EN_ROUTE_TO_DROP' && isBazaar(t.order.vertical) && bazaarItemCheckRequired() && !latest(t, 'ITEMS_CHECKED')) {
      throw new ApiError(HttpStatus.CONFLICT, 'ITEM_CHECK_REQUIRED', 'Check every item from the shop before you leave (POST items-check)');
    }
    if (b.status === 'EN_ROUTE_TO_DROP' && packagingRequired() && isFood(t.order.vertical) && !latest(t, 'PACKAGING_CHECKED')) {
      throw new ApiError(HttpStatus.CONFLICT, 'PACKAGING_CHECK_REQUIRED', 'Check the packaging and take a photo before you leave the counter');
    }
    const mode: HandoverMode = b.handoverMode ?? 'IN_PERSON';
    const codMode: CodMode = b.codMode ?? 'CASH';
    let proofType: string | null = null;
    if (b.status === 'DELIVERED') {
      const cod = t.codToCollect > 0;
      if (!allowedHandoverModes({ cod }).includes(mode)) throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'HANDOVER_MODE_NOT_ALLOWED', 'Cash orders must be handed to the customer in person');
      const need = proofNeeded(mode, !!t.order.deliveryOtp);
      if (need.place && (b.safeDropPlace?.trim().length ?? 0) < 3) throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'SAFE_DROP_PLACE_REQUIRED', 'Say where you left the order (e.g. "with the security guard")');
      if (need.photo) {
        if (!b.proofPhotoKey) throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'PROOF_PHOTO_REQUIRED', 'Take a photo of the order at the door');
        await this.ownUpload(r.id, taskId, b.proofPhotoKey);
      }
      if (cod) {
        const bad = codBlocker(codMode, b.codReference);
        if (bad) throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'UPI_REFERENCE_INVALID', bad);
      }
      if (need.otp) {
        await this.orders.guardAttempts(t.order.id, 'delivery');
        if (!safeEqual(b.otp ?? '', t.order.deliveryOtp!)) throw await this.orders.wrongCode(t.order.id, 'delivery', 'OTP_INCORRECT', 'Wrong delivery code — ask the customer to check their app');
      }
      if (cod && b.cashCollected !== true) throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'CASH_NOT_CONFIRMED', `Collect ₹${(t.codToCollect / 100).toFixed(0)} ${codMode === 'UPI' ? 'by UPI' : 'cash'} and confirm`);
      proofType = [need.otp ? 'OTP' : null, need.photo ? 'PHOTO' : null].filter(Boolean).join('+') || null;
    }
    if (b.status === 'FAILED' && !b.code) throw new ApiError(HttpStatus.BAD_REQUEST, 'REASON_REQUIRED', 'Choose why the delivery failed');
    const customer = b.status === 'FAILED' && b.customerStatus ? `Customer ${CUSTOMER_STATUS_TEXT[b.customerStatus]}` : null;
    const note = b.status === 'DELIVERED' && mode !== 'IN_PERSON' ? `${mode === 'SAFE_DROP' ? 'Safe drop' : 'Contactless'}${b.safeDropPlace ? `: ${b.safeDropPlace.trim()}` : ''}` : [customer, b.reason?.trim()].filter(Boolean).join(' — ') || undefined;
    await this.dispatch.step(taskId, b.status, note, { kind: 'RIDER', userId }, [], b.code);
    if (b.status === 'DELIVERED') {
      await this.prisma.deliveryTask.update({
        where: { id: taskId },
        data: {
          proofType: proofType ? `${mode}:${proofType}` : mode === 'IN_PERSON' ? null : mode,
          ...(b.proofPhotoKey && mode !== 'IN_PERSON' ? { proofUrl: b.proofPhotoKey } : {}),
          ...(t.codToCollect > 0 ? { codCollected: true, codMode, codReference: codMode === 'UPI' ? b.codReference!.trim() : null } : {}),
          ...(t.riderEarning == null ? { riderEarning: riderPayout(t) } : {}),
        },
      });
    }
    if (b.status === 'DELIVERED' || b.status === 'FAILED') return { id: taskId, status: b.status, done: true };
    return this.task(userId, taskId);
  }
}


