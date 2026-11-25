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
import type { CancelCode } from './sla';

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

const TASK_FOR_RIDER = {
  order: {
    select: {
      id: true, orderNumber: true, status: true, paymentMode: true, grandTotal: true, deliveryOtp: true, handoverOtp: true, customerNote: true,
      items: { select: { productName: true, qty: true } },
      store: { select: { name: true, phone: true, addressLine1: true, landmark: true, pincode: true } },
      customer: { select: { user: { select: { fullName: true } } } },
    },
  },
} satisfies Prisma.DeliveryTaskInclude;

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
    const [active, offer] = await Promise.all([
      this.prisma.deliveryTask.count({ where: { riderId: r.id, status: { in: OPEN_WITH_RIDER } } }),
      this.currentOffer(userId, r.id),
    ]);
    const blocked = autoBlocked(r, new Date(), cfg);
    return {
      online: r.isOnline,
      paused: !!r.pausedAt,
      /** Why no new jobs are coming right now (null = you're receiving jobs). */
      notReceivingJobsBecause: active >= cfg.maxActive ? `Carrying ${active} — finish one first` : blocked,
      activeDeliveries: active,
      maxActiveDeliveries: cfg.maxActive,
      offerSeconds: cfg.offerSeconds,
      /** The app should send GPS at least this often while online. */
      gpsEverySeconds: Math.max(10, Math.floor(cfg.gpsFreshSeconds / 4)),
      offer,
    };
  }

  async setDuty(userId: string, online: boolean, loc?: { lat: number; lng: number }) {
    const r = await this.rider(userId);
    if (online && r.pausedAt) throw new ApiError(HttpStatus.CONFLICT, 'RIDER_PAUSED', 'Ops have paused you. Contact the hub to start again.');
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

  private taskView(t: Prisma.DeliveryTaskGetPayload<{ include: typeof TASK_FOR_RIDER }>) {
    const drop = (t.dropAddress ?? {}) as Record<string, string>;
    const atShop = TAB_STATUSES.ASSIGNED.includes(t.status);
    return {
      id: t.id,
      status: t.status,
      next: NEXT[t.status] ?? [],
      orderNumber: t.order?.orderNumber ?? null,
      pickup: { name: t.order?.store.name ?? null, address: [t.order?.store.addressLine1, t.order?.store.landmark, t.order?.store.pincode].filter(Boolean).join(', '), phone: t.pickupContactPhone || t.order?.store.phone || null, lat: t.pickupLat, lng: t.pickupLng },
      // The shop types this code (or scans the QR) to hand the order over — that's what marks it picked up.
      handover: atShop && t.order?.handoverOtp ? { code: t.order.handoverOtp, qr: handoverQr(t.order.id, t.order.handoverOtp) } : null,
      drop: { name: drop.contactName ?? t.order?.customer?.user.fullName ?? null, address: [drop.line1, drop.line2, drop.landmark, drop.pincode].filter(Boolean).join(', '), phone: t.dropContactPhone || null, lat: t.dropLat, lng: t.dropLng },
      items: t.order?.items.map((i) => ({ name: i.productName, qty: i.qty })) ?? [],
      note: t.order?.customerNote ?? null,
      cashToCollect: t.codToCollect,
      etaToPickupMin: t.etaToPickupMin,
      tripKm: t.distanceKm,
      assignedAt: t.assignedAt,
      readyAt: t.readyAtEstimate,
    };
  }

  /** A delivery step from the rider app. DELIVERED needs the customer's delivery code (and cash, for COD). */
  async step(userId: string, taskId: string, b: { status: RiderStep; otp?: string; cashCollected?: boolean; code?: CancelCode; reason?: string; lat?: number; lng?: number }) {
    const r = await this.rider(userId);
    const t = await this.prisma.deliveryTask.findFirst({ where: { id: taskId, riderId: r.id }, include: TASK_FOR_RIDER });
    if (!t?.order) throw new ApiError(HttpStatus.NOT_FOUND, 'TASK_NOT_FOUND', 'Delivery not found');
    if (!(NEXT[t.status] ?? []).includes(b.status)) {
      const hint = TAB_STATUSES.ASSIGNED.includes(t.status) && b.status === 'EN_ROUTE_TO_DROP' ? ' — show your handover code to the shop first' : '';
      throw new ApiError(HttpStatus.CONFLICT, 'TASK_INVALID_TRANSITION', `Not possible now (${t.status.toLowerCase().replace(/_/g, ' ')})${hint}`);
    }
    const lat = b.lat ?? r.lastLat, lng = b.lng ?? r.lastLng;
    if (b.lat != null && b.lng != null) await this.prisma.rider.update({ where: { id: r.id }, data: { lastLat: b.lat, lastLng: b.lng, lastSeenAt: new Date() } });
    const fence = GEOFENCE_KM();
    if (lat != null && lng != null) {
      if (b.status === 'ARRIVED_AT_PICKUP' && distanceKm(lat, lng, t.pickupLat, t.pickupLng) > fence) throw new ApiError(HttpStatus.CONFLICT, 'NOT_AT_PICKUP', `You're ${distanceKm(lat, lng, t.pickupLat, t.pickupLng)} km from the shop — get closer first`);
      if ((b.status === 'ARRIVED_AT_DROP' || b.status === 'DELIVERED') && (t.dropLat || t.dropLng) && distanceKm(lat, lng, t.dropLat, t.dropLng) > fence) throw new ApiError(HttpStatus.CONFLICT, 'NOT_AT_DROP', `You're ${distanceKm(lat, lng, t.dropLat, t.dropLng)} km from the customer — get closer first`);
    }
    if (b.status === 'DELIVERED') {
      if (t.order.deliveryOtp) {
        await this.orders.guardAttempts(t.order.id, 'delivery');
        if (!safeEqual(b.otp ?? '', t.order.deliveryOtp)) throw await this.orders.wrongCode(t.order.id, 'delivery', 'OTP_INCORRECT', 'Wrong delivery code — ask the customer to check their app');
      }
      if (t.codToCollect > 0 && b.cashCollected !== true) throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'CASH_NOT_CONFIRMED', `Collect ₹${(t.codToCollect / 100).toFixed(0)} cash and confirm`);
    }
    if (b.status === 'FAILED' && !b.code) throw new ApiError(HttpStatus.BAD_REQUEST, 'REASON_REQUIRED', 'Choose why the delivery failed');
    await this.dispatch.step(taskId, b.status, b.reason, { kind: 'RIDER', userId }, [], b.code);
    if (b.status === 'DELIVERED') await this.prisma.deliveryTask.update({ where: { id: taskId }, data: { proofType: t.order.deliveryOtp ? 'OTP' : null, ...(t.codToCollect > 0 ? { codCollected: true } : {}) } });
    if (b.status === 'DELIVERED' || b.status === 'FAILED') return { id: taskId, status: b.status, done: true };
    return this.task(userId, taskId);
  }
}


