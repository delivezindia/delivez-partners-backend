import { HttpStatus, Injectable } from '@nestjs/common';
import type { DeliveryTaskStatus, Prisma } from '@delivez/db';
import { ApiError } from '../../common/api-exception.filter';
import { AuditService } from '../../events/audit.service';
import { EventBus } from '../../events/event-bus.service';
import { PrismaService } from '../../prisma/prisma.service';
import type { AdminContext } from '../admin/admin.guard';
import { storeFilter } from '../admin/geo-scope';
import { acceptRate, autoBlocked, autoGaveUp, dispatchConfig, moduleBlocked } from './dispatch-rules';
import { OneJobsService } from './one-jobs.service';
import { actionBlocked, distanceKm, etaMinutes, OPEN_WITH_RIDER, riderBlocked, TAB_STATUSES, type AssignmentTab } from './driver-assignment';
import { maskPhone } from './orders.service';

const TASK_INCLUDE = {
  order: { select: { id: true, orderNumber: true, status: true, vertical: true, paymentMode: true, grandTotal: true, isTestOrder: true, placedAt: true, store: { select: { id: true, name: true, phone: true, city: { select: { id: true, name: true } } } } } },
  rider: { select: { id: true, riderCode: true, vehicleType: true, isOnline: true, lastSeenAt: true, user: { select: { fullName: true, phone: true } } } },
  // Auto-dispatch: the live offer (if any) and the most recent answers.
  offers: { orderBy: { offeredAt: 'desc' }, take: 6, select: { id: true, status: true, round: true, offeredAt: true, expiresAt: true, reason: true, distanceKm: true, etaToPickupMin: true, rider: { select: { id: true, riderCode: true, user: { select: { fullName: true } } } } } },
  _count: { select: { offers: true } },
  // Delivez One jobs (no shop order): the booking.
  oneJob: { select: { service: true, bookingNumber: true, pickupName: true, dropName: true, cancelledAt: true } },
} satisfies Prisma.DeliveryTaskInclude;
/** Waiting deliveries by when they started waiting (a removed driver restarts the wait). */
const LONGEST_WAITING_FIRST: Prisma.DeliveryTaskOrderByWithRelationInput[] = [{ searchStartedAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }];
type TaskRow = Prisma.DeliveryTaskGetPayload<{ include: typeof TASK_INCLUDE }>;

interface Ctx {
  ip?: string;
  correlationId?: string;
}

/**
 * Driver assignment for Delivez Go (Delivez Now store orders): the hub's "Delivez Go Driver Assignment" screen.
 * Ops see the deliveries waiting for a driver, pick an approved driver, and can change or remove the driver until
 * the order is picked up. Every change is written to the task's history and the audit log.
 */
@Injectable()
export class DriverAssignmentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventBus,
    private readonly audit: AuditService,
    private readonly one: OneJobsService,
  ) {}

  /**
   * Scoped admins only see deliveries of stores in these cities, narrowed to their areas / PIN codes (empty = everywhere).
   * Delivez One jobs have no shop or city: only all-of-India admins see them.
   */
  private scope(cityIds: string[], admin: AdminContext): Prisma.DeliveryTaskWhereInput {
    return cityIds.length ? { source: 'LOCAL', order: { store: storeFilter({ cityIds, areaIds: admin.areaIds, pincodes: admin.pincodes }) } } : {};
  }

  /** Riders of these cities (empty = every rider). City-scoped admins don't see riders with no city. */
  private riderCities(cityIds: string[]): Prisma.RiderWhereInput {
    return cityIds.length ? { cityId: { in: cityIds } } : {};
  }

  /**
   * The cities a request covers: the admin's own cities, narrowed to `cityId` when the screen's city filter is used.
   * Asking for a city outside a city-scoped admin's list is refused.
   */
  private citiesFor(admin: AdminContext, cityId?: string): string[] {
    if (!cityId) return admin.cityIds;
    if (admin.cityIds.length && !admin.cityIds.includes(cityId)) throw new ApiError(HttpStatus.FORBIDDEN, 'CITY_NOT_ALLOWED', 'This city is outside your area');
    return [cityId];
  }

  /** The cities this admin can pick in the city filter (active ones; a city-scoped admin gets only theirs). */
  async cities(admin: AdminContext) {
    const rows = await this.prisma.city.findMany({
      where: { isActive: true, ...(admin.cityIds.length ? { id: { in: admin.cityIds } } : {}) },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
    return { allCities: admin.cityIds.length === 0, items: rows };
  }

  private view(t: TaskRow, now = new Date()) {
    const drop = (t.dropAddress ?? {}) as Record<string, unknown>;
    const pickup = (t.pickupAddress ?? {}) as Record<string, unknown>;
    const text = (o: Record<string, unknown>, keys: string[]) => keys.map((k) => o[k]).filter((v) => typeof v === 'string' && v).join(', ') || null;
    const waitingSince = TAB_STATUSES.UNASSIGNED.includes(t.status) ? (t.searchStartedAt ?? t.createdAt) : null;
    const live = t.offers.find((o) => o.status === 'OFFERED' && o.expiresAt > now);
    const answered = t.offers.filter((o) => o.status !== 'OFFERED' && o.reason !== 'REMOVED_BY_OPS');
    return {
      id: t.id,
      status: t.status,
      order: t.order
        ? { id: t.order.id, orderNumber: t.order.orderNumber, status: t.order.status, vertical: t.order.vertical, paymentMode: t.order.paymentMode, grandTotal: t.order.grandTotal, isTestOrder: t.order.isTestOrder, placedAt: t.order.placedAt }
        : null,
      source: t.source,
      /** Delivez One jobs: the booking (Courier · Forget Something · Return Pickup). */
      one: t.oneJob ? { service: t.oneJob.service, bookingNumber: t.oneJob.bookingNumber, pickupName: t.oneJob.pickupName, dropName: t.oneJob.dropName, cancelled: !!t.oneJob.cancelledAt } : null,
      store: t.order ? { id: t.order.store.id, name: t.order.store.name, phone: t.order.store.phone, city: t.order.store.city?.name ?? null } : null,
      pickup: { address: text(pickup, ['line1', 'landmark', 'pincode']), lat: t.pickupLat, lng: t.pickupLng },
      drop: { address: text(drop, ['line1', 'line2', 'landmark', 'pincode']), lat: t.dropLat, lng: t.dropLng, contactPhone: t.dropContactPhone ? maskPhone(t.dropContactPhone) : null },
      distanceKm: t.distanceKm,
      codToCollect: t.codToCollect,
      readyAt: t.readyAtEstimate,
      createdAt: t.createdAt,
      assignedAt: t.assignedAt,
      pickedUpAt: t.pickedUpAt,
      deliveredAt: t.deliveredAt,
      failedReason: t.failedReason,
      /** Minutes this delivery has been waiting for a driver (null once it has one). */
      waitingMinutes: waitingSince ? Math.max(0, Math.round((now.getTime() - waitingSince.getTime()) / 60_000)) : null,
      driver: t.rider
        ? { id: t.rider.id, code: t.rider.riderCode, name: t.rider.user.fullName, phone: t.rider.user.phone, vehicleType: t.rider.vehicleType, isOnline: t.rider.isOnline, lastSeenAt: t.rider.lastSeenAt }
        : null,
      /** Auto-dispatch: who it's offered to right now, how many riders were asked, and the last answers. */
      dispatch: {
        offeredTo: live
          ? { driverId: live.rider.id, name: live.rider.user.fullName, code: live.rider.riderCode, expiresAt: live.expiresAt, secondsLeft: Math.max(0, Math.round((live.expiresAt.getTime() - now.getTime()) / 1000)), round: live.round, distanceKm: live.distanceKm }
          : null,
        /** Searching longer than the auto-dispatch limit: no more automatic offers — assign by hand. */
        needsManual: !!waitingSince && autoGaveUp((now.getTime() - waitingSince.getTime()) / 60_000, dispatchConfig()),
        ridersAsked: Math.max(t._count.offers - t.offers.filter((o) => o.reason === 'REMOVED_BY_OPS').length, 0),
        recent: answered.slice(0, 3).map((o) => ({ name: o.rider.user.fullName, code: o.rider.riderCode, answer: o.status, reason: o.reason, at: o.offeredAt })),
      },
      can: {
        assign: !actionBlocked('ASSIGN', t.status, !!t.riderId),
        reassign: !actionBlocked('REASSIGN', t.status, !!t.riderId),
        unassign: !actionBlocked('UNASSIGN', t.status, !!t.riderId),
      },
    };
  }

  /** Counts for the tiles at the top of the screen. */
  async summary(admin: AdminContext, cityId?: string, source?: 'LOCAL' | 'ONE') {
    const cityIds = this.citiesFor(admin, cityId);
    const scope: Prisma.DeliveryTaskWhereInput = { AND: [this.scope(cityIds, admin), source ? { source } : {}] };
    const today = new Date(Date.now() - ((Date.now() + 5.5 * 3600_000) % 86_400_000)); // midnight IST
    const riderWhere: Prisma.RiderWhereInput = { status: { in: ['ACTIVE', 'OFFLINE'] }, suspendedAt: null, ...this.riderCities(cityIds) };
    const cfg = dispatchConfig();
    const fresh = new Date(Date.now() - cfg.gpsFreshSeconds * 1000);
    const [unassigned, assigned, onTheWay, deliveredToday, failedToday, oldest, drivers, online, busy, gpsLive, offersOut, offersToday] = await Promise.all([
      this.prisma.deliveryTask.count({ where: { ...scope, status: { in: TAB_STATUSES.UNASSIGNED } } }),
      this.prisma.deliveryTask.count({ where: { ...scope, status: { in: TAB_STATUSES.ASSIGNED } } }),
      this.prisma.deliveryTask.count({ where: { ...scope, status: { in: TAB_STATUSES.ON_THE_WAY } } }),
      this.prisma.deliveryTask.count({ where: { ...scope, status: 'DELIVERED', deliveredAt: { gte: today } } }),
      this.prisma.deliveryTask.count({ where: { ...scope, status: { in: ['FAILED', 'RETURNED_TO_STORE'] }, updatedAt: { gte: today } } }),
      this.prisma.deliveryTask.findFirst({ where: { ...scope, status: { in: TAB_STATUSES.UNASSIGNED } }, orderBy: LONGEST_WAITING_FIRST, select: { createdAt: true, searchStartedAt: true } }),
      this.prisma.rider.count({ where: riderWhere }),
      this.prisma.rider.count({ where: { ...riderWhere, isOnline: true, pausedAt: null } }),
      this.prisma.rider.count({ where: { ...riderWhere, tasks: { some: { status: { in: OPEN_WITH_RIDER } } } } }),
      this.prisma.rider.count({ where: { ...riderWhere, status: 'ACTIVE', isOnline: true, pausedAt: null, lastSeenAt: { gte: fresh } } }),
      this.prisma.deliveryOffer.count({ where: { status: 'OFFERED', expiresAt: { gt: new Date() }, task: scope } }),
      this.prisma.deliveryOffer.groupBy({ by: ['status'], where: { offeredAt: { gte: today }, task: scope, OR: [{ reason: null }, { reason: { not: 'REMOVED_BY_OPS' } }] }, _count: { _all: true } }),
    ]);
    const oc = (st: string) => offersToday.find((x) => x.status === st)?._count._all ?? 0;
    const since = oldest ? (oldest.searchStartedAt ?? oldest.createdAt) : null;
    return {
      tasks: { unassigned, assigned, onTheWay, deliveredToday, failedToday, longestWaitMinutes: since ? Math.max(0, Math.round((Date.now() - since.getTime()) / 60_000)) : 0 },
      drivers: { total: drivers, online, busy, free: Math.max(0, online - busy), gpsLive },
      dispatch: {
        auto: cfg.auto,
        offerSeconds: cfg.offerSeconds,
        maxActivePerDriver: cfg.maxActive,
        maxSearchMinutes: cfg.maxSearchMinutes,
        radiusKm: cfg.radiusKm,
        offersOut,
        today: {
          offered: offersToday.reduce((n, x) => n + x._count._all, 0),
          accepted: oc('ACCEPTED'),
          declined: oc('DECLINED'),
          expired: oc('EXPIRED'),
          acceptRate: acceptRate({ accepted: oc('ACCEPTED'), declined: oc('DECLINED'), expired: oc('EXPIRED') }),
        },
      },
    };
  }

  async list(admin: AdminContext, q: { tab: AssignmentTab; search?: string; cityId?: string; source?: 'LOCAL' | 'ONE'; page: number; pageSize: number }) {
    const s = q.search?.trim();
    const where: Prisma.DeliveryTaskWhereInput = {
      AND: [
        this.scope(this.citiesFor(admin, q.cityId), admin),
        q.source ? { source: q.source } : {},
        q.tab === 'ALL' ? {} : { status: { in: TAB_STATUSES[q.tab] } },
        s
          ? {
              OR: [
                { order: { orderNumber: { contains: s.toUpperCase() } } },
                { oneJob: { bookingNumber: { contains: s, mode: 'insensitive' } } },
                { order: { store: { name: { contains: s, mode: 'insensitive' } } } },
                { rider: { riderCode: { contains: s, mode: 'insensitive' } } },
                { rider: { user: { fullName: { contains: s, mode: 'insensitive' } } } },
              ],
            }
          : {},
      ],
    };
    const [total, rows] = await Promise.all([
      this.prisma.deliveryTask.count({ where }),
      this.prisma.deliveryTask.findMany({
        where,
        include: TASK_INCLUDE,
        // Waiting deliveries: the one waiting longest first. Everything else: newest first.
        orderBy: q.tab === 'UNASSIGNED' ? LONGEST_WAITING_FIRST : { updatedAt: 'desc' },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
    ]);
    const now = new Date();
    return { total, page: q.page, pageSize: q.pageSize, items: rows.map((t) => this.view(t, now)) };
  }

  private async load(taskId: string, admin: AdminContext) {
    const t = await this.prisma.deliveryTask.findFirst({ where: { id: taskId, ...this.scope(admin.cityIds, admin) }, include: TASK_INCLUDE });
    // 404 (not 403) for another city's delivery, so its existence isn't revealed.
    if (!t) throw new ApiError(HttpStatus.NOT_FOUND, 'TASK_NOT_FOUND', 'Delivery task not found');
    return t;
  }

  /** One delivery with its full history (who assigned whom, and when). */
  async detail(taskId: string, admin: AdminContext) {
    const t = await this.load(taskId, admin);
    const events = await this.prisma.deliveryTaskEvent.findMany({ where: { taskId }, orderBy: { createdAt: 'asc' } });
    return {
      ...this.view(t),
      history: events.map((e) => {
        const m = (e.meta ?? {}) as { action?: string; driverName?: string; driverCode?: string; previousDriverName?: string; reason?: string; byName?: string; round?: number; distanceKm?: number; etaMin?: number };
        return { at: e.createdAt, from: e.fromState, to: e.toState, by: e.actorType, action: m.action ?? null, driver: m.driverName ? `${m.driverName}${m.driverCode ? ` (${m.driverCode})` : ''}` : null, previousDriver: m.previousDriverName ?? null, reason: m.reason ?? null, byName: m.byName ?? null, round: m.round ?? null, distanceKm: m.distanceKm ?? null, etaMin: m.etaMin ?? null };
      }),
    };
  }

  /**
   * Drivers who can take deliveries, best choice first: online, then nearest to the pickup, then least loaded.
   * With `taskId` each driver also gets the distance and ETA to that delivery's pickup point.
   */
  async drivers(admin: AdminContext, q: { taskId?: string; search?: string; onlineOnly?: boolean; cityId?: string }) {
    const task = q.taskId ? await this.load(q.taskId, admin) : null;
    // For a delivery: only drivers of that delivery's city. Otherwise the filter's city (or the admin's cities).
    const taskCity = task?.order?.store.city?.id ?? null;
    const cityIds = taskCity ? [taskCity] : this.citiesFor(admin, q.cityId);
    const s = q.search?.trim();
    const riders = await this.prisma.rider.findMany({
      where: {
        AND: [
          { status: { in: ['ACTIVE', 'OFFLINE'] }, suspendedAt: null },
          this.riderCities(cityIds),
          q.onlineOnly ? { isOnline: true, pausedAt: null } : {},
          s ? { OR: [{ riderCode: { contains: s, mode: 'insensitive' } }, { user: { fullName: { contains: s, mode: 'insensitive' } } }, { user: { phone: { contains: s.replace(/\D/g, '') || s } } }] } : {},
        ],
      },
      include: {
        user: { select: { fullName: true, phone: true } },
        tasks: { where: { status: { in: OPEN_WITH_RIDER } }, select: { id: true, status: true, order: { select: { orderNumber: true, store: { select: { name: true } } } } } },
      },
      take: 300,
    });
    const cities = await this.prisma.city.findMany({ where: { id: { in: [...new Set(riders.map((r) => r.cityId).filter((c): c is string => !!c))] } }, select: { id: true, name: true } });
    const cityName = new Map(cities.map((c) => [c.id, c.name]));
    const cfg = dispatchConfig();
    const now = new Date();
    const stats = riders.length
      ? await this.prisma.deliveryOffer.groupBy({ by: ['riderId', 'status'], where: { riderId: { in: riders.map((r) => r.id) }, offeredAt: { gte: new Date(now.getTime() - 7 * 86_400_000) } }, _count: { _all: true } })
      : [];
    const cnt = (id: string, st: string) => stats.find((x) => x.riderId === id && x.status === st)?._count._all ?? 0;
    const items = riders.map((r) => {
      const km = task && r.lastLat != null && r.lastLng != null && (task.pickupLat || task.pickupLng) ? distanceKm(r.lastLat, r.lastLng, task.pickupLat, task.pickupLng) : null;
      const full = r.tasks.length >= cfg.maxActive && !(task && task.riderId === r.id) ? `Carrying ${r.tasks.length} — the most allowed is ${cfg.maxActive}` : null;
      // Delivez One jobs only to riders of that module (their app shows only that module's jobs).
      const wrongModule = task?.oneJob ? moduleBlocked(r.assignedModule, { oneService: task.oneJob.service }) : null;
      const blocked = riderBlocked(r) ?? full ?? wrongModule;
      return {
        id: r.id,
        code: r.riderCode,
        name: r.user.fullName,
        phone: r.user.phone,
        vehicleType: r.vehicleType,
        city: r.cityId ? (cityName.get(r.cityId) ?? null) : null,
        isOnline: r.isOnline,
        paused: !!r.pausedAt,
        lastSeenAt: r.lastSeenAt,
        rating: r.avgRating,
        activeTasks: r.tasks.length,
        maxActiveTasks: cfg.maxActive,
        /** GPS fresh enough for auto-dispatch. */
        gpsLive: !!r.lastSeenAt && r.lastLat != null && now.getTime() - r.lastSeenAt.getTime() <= cfg.gpsFreshSeconds * 1000,
        lastSeenMinutes: r.lastSeenAt ? Math.round((now.getTime() - r.lastSeenAt.getTime()) / 60_000) : null,
        /** Why auto-dispatch isn't offering this driver jobs (null = it is). */
        autoDispatchOff: autoBlocked(r, now, cfg) ?? full,
        acceptRate7d: acceptRate({ accepted: cnt(r.id, 'ACCEPTED'), declined: cnt(r.id, 'DECLINED'), expired: cnt(r.id, 'EXPIRED') }),
        tasks: r.tasks.map((t) => ({ id: t.id, status: t.status, orderNumber: t.order?.orderNumber ?? null, store: t.order?.store.name ?? null })),
        distanceToPickupKm: km,
        etaToPickupMin: km == null ? null : etaMinutes(km),
        module: r.assignedModule,
        /** The job is of another module than this driver's (shop orders: a warning only). */
        moduleMismatch: task ? moduleBlocked(r.assignedModule, { vertical: task.order?.vertical ?? null, oneService: task.oneJob?.service ?? null }) : null,
        isCurrent: !!task && task.riderId === r.id,
        canAssign: !blocked && !(task && task.riderId === r.id),
        blockedReason: blocked,
      };
    });
    const rank = (d: (typeof items)[number]) => (d.canAssign ? 0 : 2) + (d.isOnline && !d.paused ? 0 : 1);
    items.sort((a, b) => rank(a) - rank(b) || (a.distanceToPickupKm ?? 9999) - (b.distanceToPickupKm ?? 9999) || a.activeTasks - b.activeTasks || (a.name ?? '').localeCompare(b.name ?? ''));
    return { taskId: task?.id ?? null, total: items.length, items };
  }

  /** Gives a waiting delivery to this driver. */
  assign(taskId: string, riderId: string, note: string | undefined, admin: AdminContext, ctx: Ctx = {}) {
    return this.change('ASSIGN', taskId, riderId, note, admin, ctx);
  }

  /** Moves a delivery to another driver. Allowed until the order is picked up. */
  reassign(taskId: string, riderId: string, reason: string, admin: AdminContext, ctx: Ctx = {}) {
    return this.change('REASSIGN', taskId, riderId, reason, admin, ctx);
  }

  /** Takes the driver off a delivery; it goes back to waiting for a driver. Allowed until the order is picked up. */
  unassign(taskId: string, reason: string, admin: AdminContext, ctx: Ctx = {}) {
    return this.change('UNASSIGN', taskId, null, reason, admin, ctx);
  }

  private async change(action: 'ASSIGN' | 'REASSIGN' | 'UNASSIGN', taskId: string, riderId: string | null, reason: string | undefined, admin: AdminContext, ctx: Ctx) {
    const task = await this.load(taskId, admin);
    const blocked = actionBlocked(action, task.status, !!task.riderId);
    if (blocked) throw new ApiError(HttpStatus.CONFLICT, 'TASK_ASSIGNMENT_NOT_ALLOWED', blocked, { status: task.status });

    const rider = riderId ? await this.prisma.rider.findUnique({ where: { id: riderId }, include: { user: { select: { fullName: true, phone: true } } } }) : null;
    if (riderId) {
      if (!rider) throw new ApiError(HttpStatus.NOT_FOUND, 'DRIVER_NOT_FOUND', 'Driver not found');
      if (admin.cityIds.length && (!rider.cityId || !admin.cityIds.includes(rider.cityId))) throw new ApiError(HttpStatus.NOT_FOUND, 'DRIVER_NOT_FOUND', 'Driver not found');
      const taskCity = task.order?.store.city?.id;
      if (taskCity && rider.cityId && rider.cityId !== taskCity) throw new ApiError(HttpStatus.CONFLICT, 'DRIVER_OTHER_CITY', 'This driver works in another city');
      if (task.oneJob?.cancelledAt) throw new ApiError(HttpStatus.CONFLICT, 'BOOKING_CANCELLED', 'The customer cancelled this Delivez One booking');
      const wrong = task.oneJob ? moduleBlocked(rider.assignedModule, { oneService: task.oneJob.service }) : null;
      if (wrong) throw new ApiError(HttpStatus.CONFLICT, 'DRIVER_WRONG_MODULE', wrong);
      const why = riderBlocked(rider);
      if (why) throw new ApiError(HttpStatus.CONFLICT, 'DRIVER_NOT_AVAILABLE', why);
      if (task.riderId === rider.id) throw new ApiError(HttpStatus.CONFLICT, 'DRIVER_ALREADY_ASSIGNED', 'This driver already has this delivery');
      const load = await this.prisma.deliveryTask.count({ where: { riderId: rider.id, status: { in: OPEN_WITH_RIDER } } });
      const max = dispatchConfig().maxActive;
      if (load >= max) throw new ApiError(HttpStatus.CONFLICT, 'DRIVER_AT_CAPACITY', `This driver is already carrying ${load} — the most allowed is ${max}`);
    }

    const now = new Date();
    const to: DeliveryTaskStatus = action === 'UNASSIGN' ? 'SEARCHING_RIDER' : 'ASSIGNED';
    const km = rider && rider.lastLat != null && rider.lastLng != null && (task.pickupLat || task.pickupLng) ? distanceKm(rider.lastLat, rider.lastLng, task.pickupLat, task.pickupLng) : null;
    const by = await this.prisma.user.findUnique({ where: { id: admin.userId }, select: { fullName: true } });

    await this.prisma.$transaction(async (tx) => {
      // Guard on the state we checked, so two people assigning the same delivery can't both win.
      const done = await tx.deliveryTask.updateMany({
        where: { id: task.id, status: task.status, riderId: task.riderId },
        data:
          action === 'UNASSIGN'
            ? { status: to, riderId: null, assignedAt: null, arrivedPickupAt: null, waitingStartedAt: null, etaToPickupMin: null, searchStartedAt: now }
            : { status: to, riderId: rider!.id, assignedAt: now, arrivedPickupAt: null, waitingStartedAt: null, etaToPickupMin: km == null ? null : etaMinutes(km) },
      });
      if (!done.count) throw new ApiError(HttpStatus.CONFLICT, 'TASK_CHANGED', 'This delivery was just changed by someone else. Refresh and try again.');
      // Ops decided: withdraw the live auto-dispatch offer for this delivery, and any offer the chosen driver is holding.
      await tx.deliveryOffer.updateMany({ where: { status: 'OFFERED', OR: [{ taskId: task.id }, ...(rider ? [{ riderId: rider.id }] : [])] }, data: { status: 'CANCELLED', respondedAt: now, reason: `${action}_BY_OPS` } });
      // The driver taken off isn't offered this delivery again by auto-dispatch for a while.
      if (task.riderId && action !== 'ASSIGN') {
        await tx.deliveryOffer.create({ data: { taskId: task.id, riderId: task.riderId, status: 'CANCELLED', round: 0, offeredAt: now, expiresAt: now, respondedAt: now, reason: 'REMOVED_BY_OPS' } });
      }
      await tx.deliveryTaskEvent.create({
        data: {
          taskId: task.id,
          fromState: task.status,
          toState: to,
          actorType: 'ADMIN',
          meta: {
            action,
            driverId: rider?.id ?? null,
            driverName: rider?.user.fullName ?? null,
            driverCode: rider?.riderCode ?? null,
            previousDriverId: task.riderId,
            previousDriverName: task.rider?.user.fullName ?? null,
            reason: reason || null,
            byUserId: admin.userId,
            byName: by?.fullName ?? null,
          },
        },
      });
      await this.audit.log(
        { actorUserId: admin.userId, actorType: 'ADMIN', entity: 'DeliveryTask', entityId: task.id, action: 'UPDATE', before: { status: task.status, riderId: task.riderId }, after: { status: to, riderId: rider?.id ?? null, action, reason: reason || null }, ip: ctx.ip },
        tx,
      );
      await this.events.publish(tx, {
        type: 'delivery.task_updated',
        data: { storeId: task.order?.store.id, orderId: task.orderId, taskId: task.id, status: to, riderId: rider?.id ?? null, previousRiderId: task.riderId, action },
        actor: { type: 'ADMIN', userId: admin.userId, role: admin.role },
        correlationId: ctx.correlationId,
      });
    });
    if (task.source === 'ONE') await this.one.notify(task.id, action === 'UNASSIGN' ? 'UNASSIGNED' : 'ASSIGNED');
    return this.detail(task.id, admin);
  }
}
