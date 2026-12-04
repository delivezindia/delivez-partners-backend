import { HttpStatus, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { DeliveryTask, DeliveryTaskStatus, OneJob, Prisma, Rider } from '@delivez/db';
import { ApiError } from '../../common/api-exception.filter';
import { EventBus } from '../../events/event-bus.service';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../files/storage.service';
import { DispatchEngineService } from './dispatch-engine.service';
import { ONE_SERVICE_MODULE, type OneService } from './dispatch-rules';
import { distanceKm } from './driver-assignment';
import { codBlocker, COD_MODES, CUSTOMER_STATUS_TEXT, type CodMode, type CustomerStatus } from './food-rules';
import { safeEqual } from './orders.service';
import {
  bridgeSignature,
  CALLBACK_MAX_ATTEMPTS,
  callbackDelayMs,
  dropProof,
  fourDigits,
  MAX_CODE_ATTEMPTS,
  ONE_NEXT,
  oneBookingStatus,
  oneHandoverModes,
  pickupBlocker,
  dropBlocker,
  type OneDrop,
  type PickedRecord,
  TASK_EVENT,
  type OneDetails,
  type OneHandover,
  type OnePickup,
} from './one-rules';
import { riderPayout } from './rider-pay';
import { CANCEL_TEXT, type CancelCode } from './sla';
import { riderTestMode } from './rider-test-mode';

type Tx = Prisma.TransactionClient;
type Place = { name: string; phone: string; address: { line1: string; line2?: string; landmark?: string; city?: string; pincode?: string }; lat: number; lng: number; instructions?: string };
export type OneIntake = {
  service: OneService;
  bookingId: string;
  bookingNumber: string;
  customerName?: string;
  pickup: Place;
  drop: Place;
  pickupCode?: string;
  deliveryCode?: string;
  codAmount?: number;
  distanceKm?: number;
  pickupAt?: Date;
  details?: OneDetails;
};
export type OneTask = DeliveryTask & { oneJob: OneJob | null; events?: { createdAt: Date; meta: Prisma.JsonValue }[] };
type RiderRow = Rider & { user: { fullName: string | null; phone: string } };

const GEOFENCE_KM = () => Number(process.env.DISPATCH_GEOFENCE_KM ?? 0.5) || 0.5;
const BEFORE_PICKUP: DeliveryTaskStatus[] = ['CREATED', 'SEARCHING_RIDER', 'ASSIGNED', 'EN_ROUTE_TO_PICKUP', 'ARRIVED_AT_PICKUP', 'WAITING_AT_PICKUP'];
const SEND_EVERY_MS = 5_000;
const LINK_TTL = 7 * 86_400;

/**
 * Delivez One jobs in the rider fleet: intake from the Delivez One backend (signed server-to-server calls), the rider's
 * pickup and delivery steps for Courier / Forget Something / Return Pickup, and every status change sent back to
 * Delivez One (ONE_BRIDGE_URL), retried until it answers.
 */
@Injectable()
export class OneJobsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('DelivezOne');
  private timer?: NodeJS.Timeout;
  private sending = false;
  private warnedNoUrl = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventBus,
    private readonly engine: DispatchEngineService,
    private readonly storage: StorageService,
  ) {}

  onModuleInit() {
    if (process.env.DISABLE_SCHEDULERS === 'true') return;
    // A failed pass (e.g. the database restarting) must never take the API down: log it and try again next time.
    this.timer = setInterval(() => void this.sendDue().catch((e: Error) => this.logger.error(`Delivez One status updates not sent: ${e.message}`)), SEND_EVERY_MS);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  // ------------------------------------------------------------------ intake (from Delivez One)
  /** A paid booking → a delivery searching for a rider. Sending the same booking again returns the same job. */
  async intake(b: OneIntake) {
    const existing = await this.prisma.oneJob.findUnique({ where: { service_bookingId: { service: b.service, bookingId: b.bookingId } }, include: { task: true } });
    if (existing) return { ...this.intakeReply(existing, existing.task), created: false };
    const pickupCode = b.pickupCode || fourDigits();
    let deliveryCode = b.deliveryCode || fourDigits();
    if (deliveryCode === pickupCode) deliveryCode = String((Number(deliveryCode) + 1) % 10_000).padStart(4, '0');
    const km = b.distanceKm ?? Math.round(distanceKm(b.pickup.lat, b.pickup.lng, b.drop.lat, b.drop.lng) * 10) / 10;
    const addr = (p: Place) => ({ ...p.address, contactName: p.name, ...(p.instructions ? { instructions: p.instructions } : {}) }) as Prisma.InputJsonValue;
    const now = new Date();
    const { job, task } = await this.prisma.$transaction(async (tx) => {
      const task = await tx.deliveryTask.create({
        data: {
          source: 'ONE',
          externalRef: b.bookingId,
          status: 'SEARCHING_RIDER',
          pickupLat: b.pickup.lat,
          pickupLng: b.pickup.lng,
          pickupAddress: addr(b.pickup),
          pickupContactPhone: b.pickup.phone,
          dropLat: b.drop.lat,
          dropLng: b.drop.lng,
          dropAddress: addr(b.drop),
          dropContactPhone: b.drop.phone,
          distanceKm: km,
          // Scheduled pickups: dispatch starts looking shortly before (same rule as "food ready at").
          readyAtEstimate: b.pickupAt && b.pickupAt > now ? b.pickupAt : null,
          searchStartedAt: b.pickupAt && b.pickupAt > now ? null : now,
          codToCollect: Math.max(0, Math.round(b.codAmount ?? 0)),
        },
      });
      const job = await tx.oneJob.create({
        data: {
          service: b.service,
          bookingId: b.bookingId,
          bookingNumber: b.bookingNumber,
          taskId: task.id,
          customerName: b.customerName ?? null,
          pickupName: b.pickup.name,
          pickupPhone: b.pickup.phone,
          dropName: b.drop.name,
          dropPhone: b.drop.phone,
          pickupCode,
          deliveryCode,
          details: (b.details ?? {}) as Prisma.InputJsonValue,
          instructions: [b.pickup.instructions, b.drop.instructions].filter(Boolean).join(' · ') || null,
        },
      });
      await tx.deliveryTaskEvent.create({ data: { taskId: task.id, toState: 'SEARCHING_RIDER', actorType: 'SYSTEM', meta: { action: 'ONE_BOOKING_RECEIVED', service: b.service, bookingNumber: b.bookingNumber } } });
      return { job, task };
    });
    // Look for a rider straight away instead of waiting for the next tick.
    if (task.searchStartedAt) void this.engine.offerWaiting(new Date(), this.engine.config, task.id).catch(() => undefined);
    return { ...this.intakeReply(job, task), created: true };
  }

  private intakeReply(job: OneJob, task: DeliveryTask) {
    return { taskId: task.id, status: task.status, pickupCode: job.pickupCode, deliveryCode: job.deliveryCode, module: ONE_SERVICE_MODULE[job.service] };
  }

  /** The customer cancelled in Delivez One. Possible until the rider has the parcel. */
  async cancel(service: OneService, bookingId: string, reason?: string) {
    const job = await this.prisma.oneJob.findUnique({ where: { service_bookingId: { service, bookingId } }, include: { task: true } });
    if (!job) throw new ApiError(HttpStatus.NOT_FOUND, 'JOB_NOT_FOUND', 'No rider job for this booking');
    if (job.task.status === 'CANCELLED') return { taskId: job.taskId, status: 'CANCELLED' };
    if (!BEFORE_PICKUP.includes(job.task.status)) throw new ApiError(HttpStatus.CONFLICT, 'ALREADY_PICKED_UP', 'The rider already has the parcel — ops must handle this cancellation');
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.oneJob.update({ where: { id: job.id }, data: { cancelledAt: now } });
      await tx.deliveryOffer.updateMany({ where: { taskId: job.taskId, status: 'OFFERED' }, data: { status: 'CANCELLED', respondedAt: now, reason: 'BOOKING_CANCELLED' } });
      await this.setStatus(tx, { ...job.task, oneJob: job }, 'CANCELLED', { failedReason: reason ? `Cancelled in Delivez One — ${reason}` : 'Cancelled in Delivez One' }, 'SYSTEM', { action: 'ONE_BOOKING_CANCELLED' }, false);
    });
    return { taskId: job.taskId, status: 'CANCELLED' };
  }

  /** Where a booking's delivery stands (for Delivez One to reconcile). */
  async status(service: OneService, bookingId: string) {
    const job = await this.prisma.oneJob.findUnique({ where: { service_bookingId: { service, bookingId } }, include: { task: { include: { rider: { include: { user: { select: { fullName: true, phone: true } } } } } } } });
    if (!job) throw new ApiError(HttpStatus.NOT_FOUND, 'JOB_NOT_FOUND', 'No rider job for this booking');
    const t = job.task;
    return { taskId: t.id, status: t.status, bookingStatus: oneBookingStatus(service, TASK_EVENT[t.status] ?? '') , rider: t.rider ? this.riderInfo(t.rider) : null, pickedUpAt: t.pickedUpAt, deliveredAt: t.deliveredAt, failedReason: t.failedReason };
  }

  // ------------------------------------------------------------------ rider app views
  /** The job offer card (enough to decide; names and phone numbers come after accepting). */
  offerView(o: { id: string; expiresAt: Date; distanceKm: number | null; etaToPickupMin: number | null }, t: OneTask) {
    const j = t.oneJob!;
    const d = j.details as OneDetails;
    const area = (a: Prisma.JsonValue) => { const x = (a ?? {}) as Record<string, string>; return [x.landmark, x.city, x.pincode].filter(Boolean).join(', ') || null; };
    return {
      id: o.id,
      expiresAt: o.expiresAt,
      secondsLeft: Math.max(0, Math.round((o.expiresAt.getTime() - Date.now()) / 1000)),
      distanceToPickupKm: o.distanceKm,
      etaToPickupMin: o.etaToPickupMin,
      source: 'ONE',
      service: j.service,
      module: ONE_SERVICE_MODULE[j.service],
      bookingNumber: j.bookingNumber,
      pickup: { name: null, area: area(t.pickupAddress), lat: t.pickupLat, lng: t.pickupLng },
      drop: { area: area(t.dropAddress) },
      tripKm: t.distanceKm,
      cashToCollect: t.codToCollect,
      items: this.count(j.service, d),
      fragile: !!d.parcels?.some((p) => p.fragile) || !!d.bags?.some((b) => b.fragile),
      gift: !!d.gift,
      /** Airport Luggage: the flight, so the rider can see the deadline. */
      flight: d.flight ?? null,
      bags: d.bags?.length ?? null,
      pickupAt: t.readyAtEstimate,
      payoutEstimate: riderPayout(t),
      vertical: null,
      orderValue: null,
      promisedAt: null,
      priority: false,
    };
  }

  private count(service: OneService, d: OneDetails) {
    if (service === 'COURIER') return Math.max(1, d.parcels?.length ?? 1);
    if (service === 'AIRPORT_LUGGAGE') return Math.max(1, d.bags?.length ?? 1);
    if (service === 'CONFIDENTIAL') return 1;
    return Math.max(1, (d.items ?? []).reduce((n, i) => n + (i.qty || 1), 0));
  }

  /** The full job for the rider (no pickup / delivery codes: the people hand them over). */
  taskView(t: OneTask) {
    const j = t.oneJob!;
    const d = j.details as OneDetails;
    const cod = t.codToCollect > 0;
    const place = (a: Prisma.JsonValue, name: string, phone: string, lat: number, lng: number) => {
      const x = (a ?? {}) as Record<string, string>;
      return { name, phone, address: [x.line1, x.line2, x.landmark, x.city, x.pincode].filter(Boolean).join(', '), line1: x.line1 ?? null, line2: x.line2 ?? null, landmark: x.landmark ?? null, pincode: x.pincode ?? null, instructions: x.instructions ?? null, lat, lng };
    };
    const pick = t.events?.find((e) => (e.meta as { action?: string } | null)?.action === 'ONE_PICKED_UP');
    const pickMeta = (pick?.meta ?? {}) as Record<string, unknown>;
    const modes = oneHandoverModes(j.service, d, cod);
    return {
      id: t.id,
      source: 'ONE',
      service: j.service,
      module: ONE_SERVICE_MODULE[j.service],
      bookingNumber: j.bookingNumber,
      orderNumber: j.bookingNumber,
      status: t.status,
      next: (ONE_NEXT[t.status] ?? []).filter((s) => s !== 'PICKED_UP'),
      /** POST one-pickup is the next step (at the pickup point, with the sender's code). */
      pickupDue: t.status === 'ARRIVED_AT_PICKUP',
      customerName: j.customerName,
      pickup: place(t.pickupAddress, j.pickupName, j.pickupPhone, t.pickupLat, t.pickupLng),
      drop: place(t.dropAddress, j.dropName, j.dropPhone, t.dropLat, t.dropLng),
      instructions: j.instructions,
      parcels: (d.parcels ?? []).map((p, index) => ({ index, ...p })),
      items: (d.items ?? []).map((i, index) => ({ index, ...i })),
      gift: d.gift ?? null,
      authorizedContact: d.authorizedContact ?? null,
      returnRef: d.returnRef ?? null,
      returnType: d.returnType ?? null,
      destinationType: d.destinationType ?? null,
      /** Airport Luggage: every bag (tag + seal at pickup) and the flight. */
      bags: (d.bags ?? []).map((b, index) => ({ index, ...b })),
      flight: d.flight ?? null,
      luggageService: d.luggageService ?? null,
      /** Confidential: the envelope and who may receive it. */
      envelope: d.envelope ?? null,
      recipient: d.recipient ?? null,
      pickupAt: t.readyAtEstimate,
      tripKm: t.distanceKm,
      assignedAt: t.assignedAt,
      cashToCollect: t.codToCollect,
      codModes: cod ? COD_MODES : [],
      payout: { estimate: riderPayout(t), final: t.riderEarning },
      /** What the pickup and the drop need. */
      proof: {
        pickup: { codeRequired: true, photoRequired: true, parcelCheck: j.service === 'COURIER', itemCheck: ['FORGOT_SOMETHING', 'RETURN_PICKUP'].includes(j.service), bagCheck: j.service === 'AIRPORT_LUGGAGE', envelopeCheck: j.service === 'CONFIDENTIAL', handedOverByRequired: ['FORGOT_SOMETHING', 'AIRPORT_LUGGAGE', 'CONFIDENTIAL'].includes(j.service), returnRefRequired: j.service === 'RETURN_PICKUP' && !!d.returnRef },
        /** At the drop: luggage — scan every bag tag (seal intact); confidential — same seal number, recipient ID type + last 4. */
        drop: { bagScan: j.service === 'AIRPORT_LUGGAGE', sealCheck: j.service === 'CONFIDENTIAL', idCheck: j.service === 'CONFIDENTIAL' && d.recipient?.idRequired !== false },
        handoverModes: modes,
        rules: Object.fromEntries(modes.map((m) => [m, dropProof(j.service, d, m)])),
      },
      pickupCheck: pick ? { at: pick.createdAt, parcels: pickMeta.parcels ?? [], items: pickMeta.items ?? [], bags: pickMeta.bags ?? [], envelope: pickMeta.envelope ?? null, handedOverBy: pickMeta.handedOverBy ?? null, photoUrl: typeof pickMeta.photoKey === 'string' ? this.storage.signedReadUrl(pickMeta.photoKey, 3600) : null } : null,
    };
  }

  // ------------------------------------------------------------------ rider steps
  /** At the pickup point: the sender's code, a photo and the checks for this service → picked up. */
  async pickup(r: RiderRow, t: OneTask, p: OnePickup, userId: string) {
    const j = t.oneJob!;
    if (j.cancelledAt || t.status === 'CANCELLED') throw new ApiError(HttpStatus.CONFLICT, 'BOOKING_CANCELLED', 'The customer cancelled this booking');
    if (t.status !== 'ARRIVED_AT_PICKUP') throw new ApiError(HttpStatus.CONFLICT, 'NOT_AT_PICKUP', 'Tap “Arrived” at the pickup point first');
    const why = pickupBlocker(j.service, j.details as OneDetails, p);
    if (why) throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'PICKUP_CHECK_INCOMPLETE', why);
    await this.ownUpload(r.id, t.id, p.photoKey);
    await this.checkCode(t, 'pickup', p.code, j.pickupCode);
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.oneJob.update({ where: { id: j.id }, data: { pickedUpAt: now } });
      await this.setStatus(tx, t, 'PICKED_UP', { pickedUpAt: now, handoverVerifiedBy: 'OTP' }, 'RIDER', {
        action: 'ONE_PICKED_UP',
        photoKey: p.photoKey,
        handedOverBy: p.handedOverBy?.trim() || null,
        parcels: p.parcels ?? [],
        items: p.items ?? [],
        returnRef: p.returnRef ?? null,
        bags: (p.bags ?? []).map((b) => ({ ...b, tag: b.tag.trim().toUpperCase(), sealNumber: b.sealNumber.trim().toUpperCase(), note: b.note?.trim() || undefined })),
        envelope: p.envelope ? { sealNumber: p.envelope.sealNumber.trim().toUpperCase(), condition: p.envelope.condition } : null,
        note: p.note?.trim() || null,
      }, true, r, userId);
    });
    return this.reload(t.id);
  }

  /** The rider app's status steps on a Delivez One job. */
  async step(
    r: RiderRow,
    t: OneTask,
    b: { status: string; otp?: string; cashCollected?: boolean; code?: CancelCode; reason?: string; lat?: number; lng?: number; handoverMode?: OneHandover; proofPhotoKey?: string; safeDropPlace?: string; codMode?: CodMode; codReference?: string; customerStatus?: CustomerStatus; receivedBy?: string } & OneDrop,
    userId: string,
  ) {
    const j = t.oneJob!;
    const d = j.details as OneDetails;
    const allowed = (ONE_NEXT[t.status] ?? []).filter((s) => s !== 'PICKED_UP');
    if (!allowed.includes(b.status)) {
      const hint = t.status === 'ARRIVED_AT_PICKUP' && b.status === 'EN_ROUTE_TO_DROP' ? ' — confirm the pickup first (POST one-pickup)' : '';
      throw new ApiError(HttpStatus.CONFLICT, 'TASK_INVALID_TRANSITION', `Not possible now (${t.status.toLowerCase().replace(/_/g, ' ')})${hint}`);
    }
    const lat = b.lat ?? r.lastLat, lng = b.lng ?? r.lastLng;
    if (b.lat != null && b.lng != null) await this.prisma.rider.update({ where: { id: r.id }, data: { lastLat: b.lat, lastLng: b.lng, lastSeenAt: new Date() } });
    // Test mode (ops console): the rider doesn't have to be at the pickup / drop point.
    const fence = (await riderTestMode(this.prisma)) ? Number.POSITIVE_INFINITY : GEOFENCE_KM();
    if (lat != null && lng != null) {
      if (b.status === 'ARRIVED_AT_PICKUP' && distanceKm(lat, lng, t.pickupLat, t.pickupLng) > fence) throw new ApiError(HttpStatus.CONFLICT, 'NOT_AT_PICKUP', `You're ${distanceKm(lat, lng, t.pickupLat, t.pickupLng)} km from the pickup point — get closer first`);
      if ((b.status === 'ARRIVED_AT_DROP' || b.status === 'DELIVERED') && distanceKm(lat, lng, t.dropLat, t.dropLng) > fence) throw new ApiError(HttpStatus.CONFLICT, 'NOT_AT_DROP', `You're ${distanceKm(lat, lng, t.dropLat, t.dropLng)} km from the drop — get closer first`);
    }
    const now = new Date();
    if (b.status === 'DELIVERED') {
      const cod = t.codToCollect > 0;
      const mode: OneHandover = b.handoverMode ?? 'IN_PERSON';
      if (!oneHandoverModes(j.service, d, cod).includes(mode)) throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'HANDOVER_MODE_NOT_ALLOWED', cod ? 'Cash jobs must be handed over in person' : 'This job must be handed to the receiver in person');
      const need = dropProof(j.service, d, mode);
      if (need.place && (b.safeDropPlace?.trim().length ?? 0) < 3) throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'SAFE_DROP_PLACE_REQUIRED', 'Say where you left it (e.g. "with the security guard")');
      if (need.receivedBy && (b.receivedBy?.trim().length ?? 0) < 2) throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'RECEIVER_NAME_REQUIRED', j.service === 'COURIER' ? 'Enter the name of the person who received the gift' : 'Enter the name of the person receiving it');
      if (j.service === 'AIRPORT_LUGGAGE' || j.service === 'CONFIDENTIAL') {
        const pickedEvent = await this.prisma.deliveryTaskEvent.findFirst({ where: { taskId: t.id, meta: { path: ['action'], equals: 'ONE_PICKED_UP' } }, orderBy: { createdAt: 'desc' }, select: { meta: true } });
        const why = dropBlocker(j.service, d, (pickedEvent?.meta ?? {}) as PickedRecord, b);
        if (why) throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'DROP_CHECK_FAILED', why);
      }
      if (need.photo) {
        if (!b.proofPhotoKey) throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'PROOF_PHOTO_REQUIRED', 'Take a photo at the drop');
        await this.ownUpload(r.id, t.id, b.proofPhotoKey);
      }
      const codMode: CodMode = b.codMode ?? 'CASH';
      if (cod) {
        const bad = codBlocker(codMode, b.codReference);
        if (bad) throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'UPI_REFERENCE_INVALID', bad);
        if (b.cashCollected !== true) throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'CASH_NOT_CONFIRMED', `Collect ₹${(t.codToCollect / 100).toFixed(0)} ${codMode === 'UPI' ? 'by UPI' : 'cash'} and confirm`);
      }
      if (need.code) await this.checkCode(t, 'delivery', b.otp ?? '', j.deliveryCode);
      const proofType = [need.code ? 'OTP' : null, need.photo ? 'PHOTO' : null, need.receivedBy ? 'NAME' : null].filter(Boolean).join('+');
      await this.prisma.$transaction((tx) =>
        this.setStatus(tx, t, 'DELIVERED', {
          deliveredAt: now,
          proofType: `${mode}:${proofType}`,
          ...(b.proofPhotoKey && need.photo ? { proofUrl: b.proofPhotoKey } : {}),
          ...(cod ? { codCollected: true, codMode, codReference: codMode === 'UPI' ? b.codReference!.trim() : null } : {}),
          riderEarning: t.riderEarning ?? riderPayout(t),
        }, 'RIDER', { action: 'ONE_DELIVERED', mode, receivedBy: b.receivedBy?.trim() || null, place: b.safeDropPlace?.trim() || null, ...(b.bags ? { bags: b.bags.map((x) => ({ tag: x.tag.trim().toUpperCase(), sealIntact: x.sealIntact })) } : {}), ...(b.sealNumber ? { sealNumber: b.sealNumber.trim().toUpperCase() } : {}), ...(b.idCheck ? { idCheck: { type: b.idCheck.type, last4: b.idCheck.last4.toUpperCase() } } : {}) }, true, r, userId),
      );
      return { id: t.id, status: 'DELIVERED', done: true };
    }
    if (b.status === 'FAILED') {
      if (!b.code && !b.reason?.trim()) throw new ApiError(HttpStatus.BAD_REQUEST, 'REASON_REQUIRED', 'Choose why it failed');
      const customer = b.customerStatus ? `Customer ${CUSTOMER_STATUS_TEXT[b.customerStatus]}` : null;
      const text = [b.code ? CANCEL_TEXT[b.code] : null, customer, b.reason?.trim()].filter(Boolean).join(' — ');
      const stage = BEFORE_PICKUP.includes(t.status) ? 'PICKUP' : 'DELIVERY';
      await this.prisma.$transaction((tx) => this.setStatus(tx, t, 'FAILED', { failedReason: `${stage === 'PICKUP' ? 'Pickup' : 'Delivery'} failed: ${text}`, ...(stage === 'DELIVERY' ? { riderEarning: t.riderEarning ?? riderPayout(t) } : {}) }, 'RIDER', { action: 'ONE_FAILED', stage, code: b.code ?? null, reason: text }, true, r, userId));
      return { id: t.id, status: 'FAILED', done: true };
    }
    const data: Prisma.DeliveryTaskUpdateInput = b.status === 'ARRIVED_AT_PICKUP' ? { arrivedPickupAt: now } : b.status === 'ARRIVED_AT_DROP' ? { arrivedDropAt: now } : {};
    await this.prisma.$transaction((tx) => this.setStatus(tx, t, b.status as DeliveryTaskStatus, data, 'RIDER', { action: b.status }, true, r, userId));
    return this.reload(t.id);
  }

  /** The rider accepted / ops assigned or removed a rider: tell Delivez One. */
  async notify(taskId: string, event: 'ASSIGNED' | 'UNASSIGNED') {
    const t = await this.prisma.deliveryTask.findUnique({ where: { id: taskId }, include: { oneJob: true, rider: { include: { user: { select: { fullName: true, phone: true } } } } } });
    if (!t?.oneJob) return;
    await this.prisma.$transaction((tx) => this.enqueue(tx, t, t.oneJob!, event, t.rider ?? null));
  }

  // ------------------------------------------------------------------ helpers
  private async reload(taskId: string) {
    const t = await this.prisma.deliveryTask.findUnique({ where: { id: taskId }, include: { oneJob: true, events: { where: { meta: { path: ['action'], equals: 'ONE_PICKED_UP' } }, orderBy: { createdAt: 'desc' }, take: 1, select: { createdAt: true, meta: true } } } });
    return this.taskView(t as OneTask);
  }

  /** Pickup / delivery code with an attempt limit (wrong tries are logged on the task). */
  private async checkCode(t: OneTask, kind: 'pickup' | 'delivery', given: string, want: string) {
    const wrong = await this.prisma.deliveryTaskEvent.count({ where: { taskId: t.id, meta: { path: ['action'], equals: `ONE_${kind.toUpperCase()}_CODE_WRONG` } } });
    if (wrong >= MAX_CODE_ATTEMPTS) throw new ApiError(HttpStatus.TOO_MANY_REQUESTS, 'OTP_TOO_MANY_ATTEMPTS', 'Too many wrong codes — call Delivez support');
    if (safeEqual(given.trim(), want)) return;
    await this.prisma.deliveryTaskEvent.create({ data: { taskId: t.id, fromState: t.status, toState: t.status, actorType: 'RIDER', meta: { action: `ONE_${kind.toUpperCase()}_CODE_WRONG` } } });
    throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'OTP_INCORRECT', kind === 'pickup' ? 'Wrong pickup code — ask the sender to check their Delivez One app' : 'Wrong delivery code — ask the receiver to check the code they got', { attemptsLeft: MAX_CODE_ATTEMPTS - wrong - 1 });
  }

  private async ownUpload(riderId: string, taskId: string, key: string) {
    if (!key.startsWith(`riders/${riderId}/proof/${taskId}/`) || key.includes('..')) throw new ApiError(HttpStatus.BAD_REQUEST, 'FILE_KEY_INVALID', 'This photo was not uploaded for this job');
    if (!(await this.storage.hashOf(key))) throw new ApiError(HttpStatus.BAD_REQUEST, 'FILE_NOT_UPLOADED', 'Upload the photo first');
  }

  /** Moves the task, writes its history, tells the ops screens and queues the update for Delivez One. */
  private async setStatus(tx: Tx, t: DeliveryTask & { oneJob: OneJob | null }, to: DeliveryTaskStatus, data: Prisma.DeliveryTaskUpdateInput, actorType: string, meta: Record<string, unknown>, guard: boolean, r?: RiderRow, userId?: string) {
    const done = await tx.deliveryTask.updateMany({ where: { id: t.id, status: t.status, ...(guard && r ? { riderId: r.id } : {}) }, data: { ...(data as Prisma.DeliveryTaskUncheckedUpdateManyInput), status: to } });
    if (!done.count) throw new ApiError(HttpStatus.CONFLICT, 'TASK_CHANGED', 'This job changed a moment ago — refresh');
    await tx.deliveryTaskEvent.create({ data: { taskId: t.id, fromState: t.status, toState: to, actorType, lat: r?.lastLat ?? null, lng: r?.lastLng ?? null, meta: meta as Prisma.InputJsonValue } });
    await this.events.publish(tx, { type: 'delivery.task_updated', data: { taskId: t.id, source: 'ONE', bookingNumber: t.oneJob?.bookingNumber, status: to, riderId: r?.id ?? t.riderId, action: meta.action }, actor: { type: actorType, ...(userId ? { userId } : {}) } });
    const event = TASK_EVENT[to];
    if (event && t.oneJob) {
      const rider = r ?? (t.riderId ? await tx.rider.findUnique({ where: { id: t.riderId }, include: { user: { select: { fullName: true, phone: true } } } }) : null);
      const after = await tx.deliveryTask.findUnique({ where: { id: t.id } });
      await this.enqueue(tx, after!, t.oneJob, event, rider, meta);
    }
  }

  private riderInfo(r: RiderRow) {
    return { id: r.id, code: r.riderCode, name: r.user.fullName, phone: r.user.phone, vehicle: r.vehicleType ?? null, lat: r.lastLat, lng: r.lastLng };
  }

  /** Queues one status update for Delivez One (sent by sendDue, retried until it is accepted). */
  private async enqueue(tx: Tx, t: DeliveryTask, j: OneJob, event: string, rider: RiderRow | null, meta: Record<string, unknown> = {}) {
    const pod = event === 'DELIVERED'
      ? { mode: meta.mode ?? 'IN_PERSON', proofType: t.proofType, receivedBy: meta.receivedBy ?? null, place: meta.place ?? null, photoUrl: t.proofUrl ? this.storage.signedReadUrl(t.proofUrl, LINK_TTL) : null, codeVerified: (t.proofType ?? '').includes('OTP'), cashCollected: t.codCollected ? t.codToCollect : 0, codMode: t.codMode, at: t.deliveredAt, bags: meta.bags ?? null, sealNumber: meta.sealNumber ?? null, idCheck: meta.idCheck ?? null }
      : null;
    const pickup = event === 'PICKED_UP' ? { at: t.pickedUpAt, codeVerified: true, handedOverBy: meta.handedOverBy ?? null, photoUrl: typeof meta.photoKey === 'string' ? this.storage.signedReadUrl(meta.photoKey, LINK_TTL) : null, bags: meta.bags ?? null, envelope: meta.envelope ?? null } : null;
    const payload = {
      event,
      service: j.service,
      bookingId: j.bookingId,
      bookingNumber: j.bookingNumber,
      taskId: t.id,
      taskStatus: t.status,
      bookingStatus: oneBookingStatus(j.service, event),
      at: new Date().toISOString(),
      rider: rider && event !== 'UNASSIGNED' ? this.riderInfo(rider) : null,
      pickup,
      pod,
      failure: event === 'FAILED' ? { stage: meta.stage ?? null, reason: t.failedReason } : null,
    };
    await tx.oneCallback.create({ data: { jobId: j.id, event, payload: payload as Prisma.InputJsonValue } });
  }

  /** Sends queued status updates to Delivez One (POST ONE_BRIDGE_URL, signed). Called every few seconds. */
  async sendDue(now = new Date()) {
    if (this.sending) return { skipped: true };
    const url = process.env.ONE_BRIDGE_URL;
    const secret = process.env.ONE_BRIDGE_SECRET;
    if (!url || !secret) {
      if (!this.warnedNoUrl) this.logger.warn('ONE_BRIDGE_URL / ONE_BRIDGE_SECRET not set: Delivez One status updates are queued, not sent');
      this.warnedNoUrl = true;
      return { sent: 0 };
    }
    this.sending = true;
    let sent = 0;
    try {
      const due = await this.prisma.oneCallback.findMany({ where: { status: 'PENDING', nextAt: { lte: now } }, orderBy: { createdAt: 'asc' }, take: 50 });
      // Oldest first per booking, so Delivez One sees the steps in order; one failure holds that booking's later updates.
      const blocked = new Set<string>();
      for (const c of due) {
        if (blocked.has(c.jobId)) continue;
        const body = JSON.stringify(c.payload);
        const ts = String(Math.floor(Date.now() / 1000));
        let error: string | null = null;
        try {
          const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-delivez-timestamp': ts, 'x-delivez-signature': bridgeSignature(secret, ts, body), 'x-delivez-event-id': c.id }, body, signal: AbortSignal.timeout(10_000) });
          if (!res.ok) error = `${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`;
        } catch (e) {
          error = (e as Error).message.slice(0, 200);
        }
        const attempts = c.attempts + 1;
        if (!error) {
          await this.prisma.oneCallback.update({ where: { id: c.id }, data: { status: 'SENT', sentAt: new Date(), attempts, lastError: null } });
          sent++;
        } else {
          blocked.add(c.jobId);
          await this.prisma.oneCallback.update({ where: { id: c.id }, data: { attempts, lastError: error, ...(attempts >= CALLBACK_MAX_ATTEMPTS ? { status: 'GAVE_UP' } : { nextAt: new Date(Date.now() + callbackDelayMs(attempts)) }) } });
          if (attempts === 1 || attempts >= CALLBACK_MAX_ATTEMPTS) this.logger.warn(`Delivez One update ${c.event} not accepted (try ${attempts}): ${error}`);
        }
      }
    } finally {
      this.sending = false;
    }
    return { sent };
  }

}
