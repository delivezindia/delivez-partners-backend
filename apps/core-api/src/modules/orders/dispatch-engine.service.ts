import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Prisma, type DeliveryTaskStatus } from '@delivez/db';
import { EventBus } from '../../events/event-bus.service';
import { PrismaService } from '../../prisma/prisma.service';
import { autoBlocked, autoGaveUp, acceptRate, dispatchConfig, loadBlocked, moduleBlocked, riderScore, searchRadiusKm, timeToOffer, type DispatchConfig } from './dispatch-rules';
import { distanceKm, etaMinutes, OPEN_WITH_RIDER, TAB_STATUSES } from './driver-assignment';
import { riderTestMode } from './rider-test-mode';

const TICK_MS = 5_000;
/** A rider who declined / let an offer lapse isn't asked again for the same delivery for this long. */
const SKIP_AFTER_NO_MINUTES = 10;
/** Order statuses in which a delivery still needs a rider (cancelled/rejected orders don't). */
const ORDER_NEEDS_RIDER = ['ACCEPTED', 'PREPARING', 'READY_SOON', 'READY'] as const;
/** A booking with a pickup slot later on (Luggage Go, scheduled courier): the rider search opens this long before the slot. */
const SCHEDULED_SEARCH_LEAD_MINUTES = 30;

type Tx = Prisma.TransactionClient;

/**
 * Auto-dispatch engine. Every few seconds:
 *  1. offers that ran out of time → EXPIRED (the next rider is asked),
 *  2. offers whose delivery or rider changed → CANCELLED,
 *  3. riders whose app went silent (no GPS for a while, nothing on board) → offline,
 *  4. each delivery still waiting (longest first) → offered to the best rider nearby, if it's time to send one.
 * Safe with several servers: partial unique indexes allow one live offer per delivery and per rider.
 */
@Injectable()
export class DispatchEngineService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Dispatch');
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventBus,
  ) {}

  get config(): DispatchConfig {
    return dispatchConfig();
  }

  onModuleInit() {
    if (process.env.DISABLE_SCHEDULERS === 'true') return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(now = new Date()) {
    if (this.running) return { skipped: true };
    this.running = true;
    try {
      const cfg = this.config;
      const expired = await this.expireOffers(now);
      const cancelled = await this.cancelStaleOffers();
      const wentOffline = await this.offlineSilentRiders(now, cfg);
      const offered = cfg.auto ? await this.offerWaiting(now, cfg) : 0;
      return { expired, cancelled, wentOffline, offered, auto: cfg.auto };
    } catch (e) {
      this.logger.error(`Dispatch tick failed: ${(e as Error).message}`);
      return { error: (e as Error).message };
    } finally {
      this.running = false;
    }
  }

  // ------------------------------------------------------------------ 1. expiry
  private async expireOffers(now: Date) {
    const due = await this.prisma.deliveryOffer.findMany({
      where: { status: 'OFFERED', expiresAt: { lt: now } },
      include: { task: { select: { id: true, status: true, orderId: true } }, rider: { select: { riderCode: true, user: { select: { fullName: true } } } } },
      take: 200,
    });
    let n = 0;
    for (const o of due) {
      await this.prisma.$transaction(async (tx) => {
        const done = await tx.deliveryOffer.updateMany({ where: { id: o.id, status: 'OFFERED' }, data: { status: 'EXPIRED', respondedAt: now, reason: 'NO_RESPONSE' } });
        if (!done.count) return;
        n++;
        await this.history(tx, o.task, 'OFFER_EXPIRED', { driverId: o.riderId, driverName: o.rider.user.fullName, driverCode: o.rider.riderCode, reason: 'No answer in time', round: o.round });
      });
    }
    return n;
  }

  // ------------------------------------------------------------------ 2. stale offers
  private async cancelStaleOffers() {
    const r = await this.prisma.deliveryOffer.updateMany({
      where: {
        status: 'OFFERED',
        OR: [
          { task: { OR: [{ status: { notIn: TAB_STATUSES.UNASSIGNED } }, { riderId: { not: null } }] } },
          { rider: { OR: [{ isOnline: false }, { pausedAt: { not: null } }, { suspendedAt: { not: null } }, { status: { not: 'ACTIVE' } }] } },
        ],
      },
      data: { status: 'CANCELLED', respondedAt: new Date(), reason: 'NO_LONGER_VALID' },
    });
    return r.count;
  }

  // ------------------------------------------------------------------ 3. silent riders
  private async offlineSilentRiders(now: Date, cfg: DispatchConfig) {
    const cutoff = new Date(now.getTime() - cfg.offlineAfterSeconds * 1000);
    const r = await this.prisma.rider.updateMany({
      where: { isOnline: true, OR: [{ lastSeenAt: null }, { lastSeenAt: { lt: cutoff } }], tasks: { none: { status: { in: OPEN_WITH_RIDER } } } },
      data: { isOnline: false },
    });
    if (r.count) this.logger.log(`${r.count} rider(s) switched offline (no GPS for ${cfg.offlineAfterSeconds}s)`);
    return r.count;
  }

  // ------------------------------------------------------------------ 4. offers
  /** Offers waiting deliveries to riders. With `onlyTaskId`, just that one (used right after a decline). */
  async offerWaiting(now: Date, cfg: DispatchConfig, onlyTaskId?: string) {
    // Past the search limit = ops' job; filter in the query so a backlog of old ones can't crowd out fresh orders.
    const searchCutoff = new Date(now.getTime() - cfg.maxSearchMinutes * 60_000);
    const tasks = await this.prisma.deliveryTask.findMany({
      where: {
        ...(onlyTaskId ? { id: onlyTaskId } : {}),
        // Still worth a search: accepted / booked recently, or not ready yet (a long preparation or a pickup slot
        // later on must not drop the delivery before the search for a rider has even begun).
        OR: [{ searchStartedAt: { gte: searchCutoff } }, { searchStartedAt: null, createdAt: { gte: searchCutoff } }, { readyAtEstimate: { gte: searchCutoff } }],
        status: { in: TAB_STATUSES.UNASSIGNED },
        riderId: null,
        offers: { none: { status: 'OFFERED' } },
        // Store orders once the shop has accepted; Delivez One bookings as soon as they arrive (not cancelled).
        AND: [{ OR: [{ source: 'LOCAL', order: { status: { in: [...ORDER_NEEDS_RIDER] }, fulfilmentType: 'DELIVERY' } }, { source: 'ONE', oneJob: { cancelledAt: null } }] }],
      },
      include: {
        order: { select: { id: true, status: true, orderNumber: true, storeId: true, vertical: true, store: { select: { name: true, cityId: true } } } },
        oneJob: { select: { service: true, bookingNumber: true, pickupName: true } },
        offers: { where: { respondedAt: { gte: new Date(now.getTime() - SKIP_AFTER_NO_MINUTES * 60_000) } }, select: { riderId: true, status: true, reason: true } },
        _count: { select: { offers: true } },
      },
      orderBy: [{ searchStartedAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }],
      take: 50,
    });
    if (!tasks.length) return 0;

    const fresh = new Date(now.getTime() - cfg.gpsFreshSeconds * 1000);
    const riders = await this.prisma.rider.findMany({
      where: { status: 'ACTIVE', isOnline: true, pausedAt: null, suspendedAt: null, lastSeenAt: { gte: fresh }, lastLat: { not: null }, lastLng: { not: null }, offers: { none: { status: 'OFFERED' } } },
      include: { user: { select: { id: true, fullName: true } }, tasks: { where: { status: { in: OPEN_WITH_RIDER } }, select: { pickupLat: true, pickupLng: true, status: true } } },
      take: 500,
    });
    if (!riders.length) return 0;

    const ids = riders.map((r) => r.id);
    const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
    const [stats, lastJobs] = await Promise.all([
      this.prisma.deliveryOffer.groupBy({ by: ['riderId', 'status'], where: { riderId: { in: ids }, offeredAt: { gte: weekAgo } }, _count: { _all: true } }),
      this.prisma.deliveryTask.groupBy({ by: ['riderId'], where: { riderId: { in: ids } }, _max: { assignedAt: true } }),
    ]);
    const rate = new Map<string, number | null>();
    for (const id of ids) {
      const c = (s: string) => stats.find((x) => x.riderId === id && x.status === s)?._count._all ?? 0;
      rate.set(id, acceptRate({ accepted: c('ACCEPTED'), declined: c('DECLINED'), expired: c('EXPIRED') }));
    }
    const lastJob = new Map(lastJobs.map((x) => [x.riderId!, x._max.assignedAt]));

    const taken = new Set<string>(); // riders offered something in this pass
    // Test mode (ops console): scheduled pickups are offered now, so a booking for tomorrow can be tested today.
    const testMode = await riderTestMode(this.prisma);
    let n = 0;
    for (const t of tasks) {
      if (!t.order && !t.oneJob) continue;
      // A scheduled pickup: open the search (start its clock) shortly before the slot — not earlier, not never.
      if (!t.searchStartedAt && t.readyAtEstimate) {
        const minutesToSlot = (t.readyAtEstimate.getTime() - now.getTime()) / 60_000;
        if (!testMode && minutesToSlot > SCHEDULED_SEARCH_LEAD_MINUTES) continue;
        await this.prisma.deliveryTask.updateMany({ where: { id: t.id, searchStartedAt: null }, data: { searchStartedAt: now } });
        t.searchStartedAt = now;
      }
      const job = { vertical: t.order?.vertical ?? null, oneService: t.oneJob?.service ?? null };
      const skip = new Set(t.offers.filter((o) => o.status === 'DECLINED' || o.status === 'EXPIRED' || (o.status === 'CANCELLED' && o.reason === 'REMOVED_BY_OPS')).map((o) => o.riderId));
      // The search clock (radius steps, giving up after maxSearchMinutes) runs from when offers can start: for a shop
      // order that is still being prepared, that is shortly before it is ready — not from when the shop accepted.
      const accepted = (t.searchStartedAt ?? t.createdAt).getTime();
      const offersOpen = t.order && t.readyAtEstimate ? t.readyAtEstimate.getTime() - (etaMinutes(cfg.radiusKm[2]) + cfg.leadMinutes) * 60_000 : accepted;
      const searching = Math.max(0, (now.getTime() - Math.max(accepted, Math.min(offersOpen, now.getTime()))) / 60_000);
      if (autoGaveUp(searching, cfg)) continue; // ops handle it (NO_RIDER alert); riders stay free for fresh orders
      const radius = searchRadiusKm(searching, cfg);
      let best: { rider: (typeof riders)[number]; km: number; eta: number; score: number } | null = null;
      for (const r of riders) {
        if (taken.has(r.id) || skip.has(r.id)) continue;
        // No city rule here: the rider must be within the search radius of the shop, which is what matters. (A rider
        // approved under one city but working next to a shop of another was silently never offered its orders.)
        if (moduleBlocked(r.assignedModule, job)) continue;
        if (autoBlocked(r, now, cfg)) continue;
        const km = distanceKm(r.lastLat!, r.lastLng!, t.pickupLat, t.pickupLng);
        if (km > radius) continue;
        if (loadBlocked(r.tasks, { lat: t.pickupLat, lng: t.pickupLng }, cfg)) continue;
        const eta = etaMinutes(km);
        const since = lastJob.get(r.id) ?? r.lastSeenAt ?? now;
        // Rank on exact travel minutes (3 min/km at 20 km/h): the rounded ETA ties riders 0.3 km and 0.8 km away.
        const score = riderScore({ etaToPickupMin: km * 3, load: r.tasks.length, idleMinutes: (now.getTime() - since.getTime()) / 60_000, acceptRate: rate.get(r.id) ?? null });
        if (!best || score < best.score) best = { rider: r, km, eta, score };
      }
      if (!best) continue;
      // Test mode: offer at once (don't wait for the food to be nearly ready or for the pickup slot).
      if (!testMode && !timeToOffer({ readyAtEstimate: t.readyAtEstimate, orderStatus: t.order?.status ?? null }, best.eta, now, cfg)) continue;
      const ok = await this.createOffer(t, best, t._count.offers + 1, now, cfg);
      if (ok) {
        taken.add(best.rider.id);
        n++;
      }
    }
    return n;
  }

  private async createOffer(
    t: { id: string; status: DeliveryTaskStatus; orderId: string | null; order: { id: string; orderNumber: string; storeId: string; store: { name: string } } | null; oneJob?: { bookingNumber: string; pickupName: string } | null },
    best: { rider: { id: string; riderCode: string; user: { id: string; fullName: string | null } }; km: number; eta: number; score: number },
    round: number,
    now: Date,
    cfg: DispatchConfig,
  ) {
    try {
      await this.prisma.$transaction(async (tx) => {
        const offer = await tx.deliveryOffer.create({
          data: { taskId: t.id, riderId: best.rider.id, round, distanceKm: best.km, etaToPickupMin: best.eta, score: best.score, offeredAt: now, expiresAt: new Date(now.getTime() + cfg.offerSeconds * 1000) },
        });
        await this.history(tx, t, 'OFFERED', { driverId: best.rider.id, driverName: best.rider.user.fullName, driverCode: best.rider.riderCode, round, distanceKm: best.km, etaMin: best.eta, offerId: offer.id });
        // Straight to the rider's phone (realtime room user:<id>); the app also polls GET /rider/offers/current.
        await this.events.publish(tx, {
          type: 'rider.offer',
          data: { userId: best.rider.user.id, riderId: best.rider.id, offerId: offer.id, taskId: t.id, orderNumber: t.order?.orderNumber ?? t.oneJob?.bookingNumber, store: t.order?.store.name ?? t.oneJob?.pickupName, expiresAt: offer.expiresAt.toISOString(), distanceKm: best.km },
          actor: { type: 'SYSTEM' },
        });
      });
      return true;
    } catch (e) {
      // Another server offered this delivery / this rider a moment ago — fine, skip.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return false;
      throw e;
    }
  }

  /** A history line on the delivery (shown in the hub's timeline). Status doesn't change. */
  async history(tx: Tx, task: { id: string; status: DeliveryTaskStatus }, action: string, meta: Record<string, unknown>, actorType = 'SYSTEM') {
    await tx.deliveryTaskEvent.create({ data: { taskId: task.id, fromState: task.status, toState: task.status, actorType, meta: { action, ...meta } as Prisma.InputJsonValue } });
  }
}
