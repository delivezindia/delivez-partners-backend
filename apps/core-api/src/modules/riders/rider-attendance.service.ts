import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@delivez/db';
import { ApiError } from '../../common/api-exception.filter';
import { AuditService } from '../../events/audit.service';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../files/storage.service';
import { OPEN_WITH_RIDER } from '../orders/driver-assignment';
import {
  ATTENDANCE_POLICY,
  attendanceStatus,
  isFresh,
  isVehicleCategory,
  locationBlocker,
  missingCheck,
  needsCompanyVehicle,
  shiftMinutes,
  VEHICLE_CHECKS,
  type Check,
} from './rider-attendance';

export type PhotoIn = { fileKey: string; capturedAt: Date };
export type LocationIn = { lat: number; lng: number; accuracyM?: number; address?: string };
export type PunchInBody = {
  clientRef?: string;
  selfie: PhotoIn;
  location: LocationIn;
  vehicle?: { vehicleId: string; confirmedCheckIds: string[]; photo: PhotoIn };
  goOnline: boolean;
};
export type PunchOutBody = {
  selfie: PhotoIn;
  location: LocationIn;
  vehicleReturn?: { vehicleId: string; confirmedCheckIds: string[]; photo: PhotoIn; newDamage: boolean; issueNote?: string; closingOdometerKm?: number };
};

export const SHIFT_INCLUDE = { breaks: { orderBy: { startedAt: 'asc' } }, vehicle: { select: { id: true, registration: true, category: true, description: true } } } satisfies Prisma.RiderShiftInclude;
export type ShiftFull = Prisma.RiderShiftGetPayload<{ include: typeof SHIFT_INCLUDE }>;

/** India day (00:00–24:00 IST) containing `d`, as UTC instants. */
export function istDay(d: Date) {
  const IST = 330 * 60_000;
  const start = new Date(Math.floor((d.getTime() + IST) / 86_400_000) * 86_400_000 - IST);
  return { start, end: new Date(start.getTime() + 86_400_000) };
}

/** A shift as the app (and ops) see it. Photo URLs are short-lived signed links. */
export function shiftView(s: ShiftFull, storage: StorageService, now = new Date()) {
  const url = (k: string | null | undefined) => (k ? storage.signedReadUrl(k, 10 * 60) : null);
  const vc = s.vehicleCheck as { photoKey?: string } | null;
  const vr = s.vehicleReturn as { photoKey?: string } | null;
  return {
    id: s.id,
    clientRef: s.clientRef,
    status: attendanceStatus(s),
    punchInAt: s.punchInAt,
    punchOutAt: s.punchOutAt,
    selfie: { url: url(s.punchInSelfieKey), capturedAt: s.punchInSelfieAt },
    location: { lat: s.punchInLat, lng: s.punchInLng, accuracyM: s.punchInAccuracyM, address: s.punchInAddress },
    punchOutSelfie: s.punchOutSelfieKey ? { url: url(s.punchOutSelfieKey), capturedAt: s.punchOutSelfieAt } : null,
    punchOutLocation: s.punchOutLat != null ? { lat: s.punchOutLat, lng: s.punchOutLng, accuracyM: s.punchOutAccuracyM, address: s.punchOutAddress } : null,
    breaks: s.breaks.map((b) => ({ id: b.id, startedAt: b.startedAt, endedAt: b.endedAt })),
    activeBreak: s.breaks.find((b) => !b.endedAt) ?? null,
    ...shiftMinutes(s, now),
    vehicle: s.vehicle,
    vehicleVerification: vc ? { ...vc, photoUrl: url(vc.photoKey) } : null,
    vehicleReturn: vr ? { ...vr, photoUrl: url(vr.photoKey) } : null,
    endedBy: s.endedBy,
    endNote: s.endNote,
  };
}

/**
 * Delivez Agent app attendance: Punch In (selfie + GPS, and the company vehicle check), breaks, Punch Out (selfie + GPS,
 * and the vehicle return). Punch-in puts the rider online (same as PUT /rider/duty online=true); a break and punch-out
 * take them offline. Only approved riders.
 */
@Injectable()
export class RiderAttendanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
  ) {}

  private async rider(userId: string) {
    const r = await this.prisma.rider.findUnique({
      where: { userId },
      include: { application: { select: { legalVehicle: true } }, fleetVehicle: true },
    });
    if (!r) throw new ApiError(HttpStatus.FORBIDDEN, 'RIDER_NOT_REGISTERED', 'Finish your sign-up first');
    if (r.status === 'SUSPENDED' || r.suspendedAt) throw new ApiError(HttpStatus.FORBIDDEN, 'RIDER_RESTRICTED', r.suspendReason ? `Your account is restricted: ${r.suspendReason}` : 'Your account is restricted. Contact Delivez support.');
    if (r.status === 'ONBOARDING') throw new ApiError(HttpStatus.FORBIDDEN, 'RIDER_NOT_APPROVED', 'Your application is still being reviewed');
    return r;
  }
  private openShift(riderId: string) {
    return this.prisma.riderShift.findFirst({ where: { riderId, punchOutAt: null }, include: SHIFT_INCLUDE });
  }
  private activeDeliveries(riderId: string) {
    return this.prisma.deliveryTask.count({ where: { riderId, status: { in: OPEN_WITH_RIDER } } });
  }
  /** Offline: no new jobs, and the live offer (if any) goes to the next rider. */
  private async goOffline(tx: Prisma.TransactionClient, riderId: string, why: string) {
    await tx.rider.update({ where: { id: riderId }, data: { isOnline: false } });
    await tx.deliveryOffer.updateMany({ where: { riderId, status: 'OFFERED' }, data: { status: 'CANCELLED', respondedAt: new Date(), reason: why } });
  }

  // ------------------------------------------------------------------ reads
  private vehicleView(v: { id: string; registration: string; category: string; description: string; assignedAt: Date | null; hubName: string | null; status: string; assignedRiderId: string | null } | null) {
    if (!v) return null;
    const cat = isVehicleCategory(v.category) ? VEHICLE_CHECKS[v.category] : null;
    return {
      vehicleId: v.id,
      registration: v.registration,
      category: v.category,
      description: v.description,
      hub: v.hubName,
      status: v.status,
      assignedAt: v.assignedAt,
      assignedAgentId: v.assignedRiderId,
      checklist: cat ? { title: cat.title, checks: cat.checks } : null,
      returnChecklist: cat ? { title: cat.returnTitle, checks: cat.returnChecks } : null,
    };
  }

  /** Everything the attendance screens need: status, the open (or last) shift, today's totals, the company vehicle. */
  async status(userId: string) {
    const r = await this.rider(userId);
    const now = new Date();
    const day = istDay(now);
    const [latest, today] = await Promise.all([
      this.prisma.riderShift.findFirst({ where: { riderId: r.id }, include: SHIFT_INCLUDE, orderBy: { punchInAt: 'desc' } }),
      this.prisma.riderShift.findMany({ where: { riderId: r.id, punchInAt: { gte: day.start, lt: day.end } }, include: SHIFT_INCLUDE }),
    ]);
    const sum = today.reduce((a, s) => { const m = shiftMinutes(s, now); return { worked: a.worked + m.workedMinutes, breaks: a.breaks + m.breakMinutes }; }, { worked: 0, breaks: 0 });
    return {
      status: attendanceStatus(latest),
      online: r.isOnline,
      shift: latest ? shiftView(latest, this.storage, now) : null,
      today: { shifts: today.length, workedMinutes: sum.worked, breakMinutes: sum.breaks },
      companyVehicleRequired: needsCompanyVehicle(r.application?.legalVehicle),
      vehicle: this.vehicleView(r.fleetVehicle),
      punchInRequiredToGoOnline: process.env.RIDER_PUNCH_IN_REQUIRED === 'true',
      policy: ATTENDANCE_POLICY,
    };
  }

  /** The company vehicle ops assigned (the app's CompanyVehicleRepository.fetchAssignment). `vehicle` is null when none is. */
  async vehicle(userId: string) {
    const r = await this.rider(userId);
    return { required: needsCompanyVehicle(r.application?.legalVehicle), vehicle: this.vehicleView(r.fleetVehicle) };
  }

  async history(userId: string, q: { from?: Date; to?: Date; limit: number }) {
    const r = await this.rider(userId);
    const rows = await this.prisma.riderShift.findMany({
      where: { riderId: r.id, punchInAt: { ...(q.from ? { gte: q.from } : {}), ...(q.to ? { lt: q.to } : {}) } },
      include: SHIFT_INCLUDE,
      orderBy: { punchInAt: 'desc' },
      take: q.limit,
    });
    return { items: rows.map((s) => shiftView(s, this.storage)) };
  }

  // ------------------------------------------------------------------ photos
  async presignPhoto(userId: string, contentType: string, size: number) {
    const r = await this.rider(userId);
    return this.storage.presignUpload(`riders/${r.id}/attendance`, contentType, size);
  }

  /** The uploaded photo exists, belongs to this rider and was taken just now. */
  private async photo(riderId: string, p: PhotoIn, what: string, now: Date) {
    if (!p.fileKey.startsWith(`riders/${riderId}/attendance/`) || p.fileKey.includes('..')) throw new ApiError(HttpStatus.BAD_REQUEST, 'FILE_KEY_INVALID', `The ${what} was not uploaded from your account`);
    if (!(await this.storage.hashOf(p.fileKey))) throw new ApiError(HttpStatus.BAD_REQUEST, 'FILE_NOT_UPLOADED', `Upload the ${what} first`);
    if (!isFresh(p.capturedAt, now)) throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'PHOTO_NOT_FRESH', `Take a new ${what}: it must be taken within ${ATTENDANCE_POLICY.photoFreshMinutes} minutes`);
  }
  private location(l: LocationIn) {
    const bad = locationBlocker(l.accuracyM);
    if (bad) throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'LOCATION_NOT_ACCURATE', bad);
  }
  private checks(list: Check[], confirmed: string[], when: 'punch-in' | 'punch-out') {
    const miss = missingCheck(list, confirmed);
    if (miss) throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'VEHICLE_CHECK_INCOMPLETE', `Confirm every vehicle check before ${when === 'punch-in' ? 'punching in' : 'punching out'} (missing: ${miss.label})`);
  }

  // ------------------------------------------------------------------ punch in / breaks / punch out
  async punchIn(userId: string, b: PunchInBody) {
    const r = await this.rider(userId);
    const now = new Date();
    if (b.clientRef) {
      const same = await this.prisma.riderShift.findUnique({ where: { riderId_clientRef: { riderId: r.id, clientRef: b.clientRef } }, include: SHIFT_INCLUDE });
      if (same) return { shift: shiftView(same, this.storage, now), online: r.isOnline, repeated: true };
    }
    if (await this.openShift(r.id)) throw new ApiError(HttpStatus.CONFLICT, 'SHIFT_ALREADY_OPEN', 'You are already punched in. Punch out first.');
    this.location(b.location);
    await this.photo(r.id, b.selfie, 'selfie', now);

    let vehicleCheck: Prisma.InputJsonValue | undefined;
    let vehicleId: string | undefined;
    if (needsCompanyVehicle(r.application?.legalVehicle)) {
      const v = r.fleetVehicle;
      if (!v) throw new ApiError(HttpStatus.CONFLICT, 'NO_VEHICLE_ASSIGNED', 'No company vehicle is assigned to you yet. Contact your hub.');
      if (v.status !== 'ACTIVE') throw new ApiError(HttpStatus.CONFLICT, 'VEHICLE_NOT_AVAILABLE', `${v.registration} is ${v.status === 'IN_REPAIR' ? 'in repair' : 'retired'}. Contact your hub.`);
      if (!b.vehicle) throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'VEHICLE_CHECK_REQUIRED', `Check ${v.registration} before punching in`);
      if (b.vehicle.vehicleId !== v.id) throw new ApiError(HttpStatus.CONFLICT, 'VEHICLE_NOT_ASSIGNED_TO_YOU', 'This is not the vehicle assigned to you. Contact your hub.');
      if (!isVehicleCategory(v.category)) throw new ApiError(HttpStatus.CONFLICT, 'VEHICLE_RECORD_INCOMPLETE', 'The vehicle record is incomplete. Contact your hub.');
      const list = VEHICLE_CHECKS[v.category].checks;
      this.checks(list, b.vehicle.confirmedCheckIds, 'punch-in');
      await this.photo(r.id, b.vehicle.photo, 'vehicle photo', now);
      const busy = await this.prisma.riderShift.findFirst({ where: { vehicleId: v.id, punchOutAt: null, riderId: { not: r.id } }, select: { id: true } });
      if (busy) throw new ApiError(HttpStatus.CONFLICT, 'VEHICLE_IN_USE', `${v.registration} is still on another rider's open shift. Contact your hub.`);
      vehicleId = v.id;
      vehicleCheck = { registration: v.registration, category: v.category, description: v.description, checks: list, photoKey: b.vehicle.photo.fileKey, photoCapturedAt: b.vehicle.photo.capturedAt.toISOString(), verifiedAt: now.toISOString() };
    }

    const online = b.goOnline && !r.pausedAt;
    let shift: ShiftFull;
    try {
      shift = await this.prisma.$transaction(async (tx) => {
        const s = await tx.riderShift.create({
          data: {
            riderId: r.id,
            clientRef: b.clientRef ?? null,
            punchInAt: now,
            punchInSelfieKey: b.selfie.fileKey,
            punchInSelfieAt: b.selfie.capturedAt,
            punchInLat: b.location.lat,
            punchInLng: b.location.lng,
            punchInAccuracyM: b.location.accuracyM ?? null,
            punchInAddress: b.location.address ?? null,
            vehicleId: vehicleId ?? null,
            ...(vehicleCheck ? { vehicleCheck } : {}),
          },
          include: SHIFT_INCLUDE,
        });
        await tx.rider.update({ where: { id: r.id }, data: { lastLat: b.location.lat, lastLng: b.location.lng, lastSeenAt: now, ...(online ? { isOnline: true } : {}) } });
        return s;
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw new ApiError(HttpStatus.CONFLICT, 'SHIFT_ALREADY_OPEN', 'You are already punched in. Punch out first.');
      throw e;
    }
    return { shift: shiftView(shift, this.storage, now), online, ...(b.goOnline && r.pausedAt ? { note: 'Ops have paused you, so you are punched in but not receiving jobs. Contact the hub.' } : {}) };
  }

  async startBreak(userId: string) {
    const r = await this.rider(userId);
    const s = await this.openShift(r.id);
    if (!s) throw new ApiError(HttpStatus.CONFLICT, 'NOT_PUNCHED_IN', 'Punch in first');
    if (s.breaks.some((x) => !x.endedAt)) throw new ApiError(HttpStatus.CONFLICT, 'ALREADY_ON_BREAK', 'You are already on a break');
    if (await this.activeDeliveries(r.id)) throw new ApiError(HttpStatus.CONFLICT, 'DELIVERIES_IN_PROGRESS', 'Finish your deliveries before taking a break');
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.riderShiftBreak.create({ data: { shiftId: s.id } });
        await this.goOffline(tx, r.id, 'RIDER_ON_BREAK');
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw new ApiError(HttpStatus.CONFLICT, 'ALREADY_ON_BREAK', 'You are already on a break');
      throw e;
    }
    return this.status(userId);
  }

  async endBreak(userId: string) {
    const r = await this.rider(userId);
    const s = await this.openShift(r.id);
    const open = s?.breaks.find((x) => !x.endedAt);
    if (!s || !open) throw new ApiError(HttpStatus.CONFLICT, 'NOT_ON_BREAK', 'You are not on a break');
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.riderShiftBreak.update({ where: { id: open.id }, data: { endedAt: now } });
      if (!r.pausedAt) await tx.rider.update({ where: { id: r.id }, data: { isOnline: true, lastSeenAt: now } });
    });
    return this.status(userId);
  }

  async punchOut(userId: string, b: PunchOutBody) {
    const r = await this.rider(userId);
    const now = new Date();
    const s = await this.openShift(r.id);
    if (!s) throw new ApiError(HttpStatus.CONFLICT, 'NOT_PUNCHED_IN', 'You are not punched in');
    if (await this.activeDeliveries(r.id)) throw new ApiError(HttpStatus.CONFLICT, 'DELIVERIES_IN_PROGRESS', 'Finish your deliveries before punching out');
    this.location(b.location);
    await this.photo(r.id, b.selfie, 'selfie', now);

    let vehicleReturn: Prisma.InputJsonValue | undefined;
    let odometer: number | undefined;
    if (s.vehicleId && s.vehicle) {
      const v = b.vehicleReturn;
      if (!v) throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'VEHICLE_RETURN_REQUIRED', `Return ${s.vehicle.registration} before punching out`);
      if (v.vehicleId !== s.vehicleId) throw new ApiError(HttpStatus.CONFLICT, 'WRONG_VEHICLE', `Return the vehicle you took at punch-in (${s.vehicle.registration})`);
      const list = isVehicleCategory(s.vehicle.category) ? VEHICLE_CHECKS[s.vehicle.category].returnChecks : [];
      this.checks(list, v.confirmedCheckIds, 'punch-out');
      await this.photo(r.id, v.photo, 'vehicle photo', now);
      const note = v.issueNote?.trim() ?? '';
      if (v.newDamage && note.length < ATTENDANCE_POLICY.minIssueNoteLength) throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'ISSUE_NOTE_REQUIRED', `Describe the damage or issue you noticed (at least ${ATTENDANCE_POLICY.minIssueNoteLength} characters)`);
      const last = (await this.prisma.fleetVehicle.findUnique({ where: { id: s.vehicleId }, select: { lastOdometerKm: true } }))?.lastOdometerKm;
      if (v.closingOdometerKm != null && last != null && v.closingOdometerKm < last) throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'ODOMETER_BACKWARDS', `The closing reading is below the last one recorded (${last} km)`);
      odometer = v.closingOdometerKm;
      vehicleReturn = { checks: list, photoKey: v.photo.fileKey, photoCapturedAt: v.photo.capturedAt.toISOString(), newDamage: v.newDamage, issueNote: note, closingOdometerKm: v.closingOdometerKm ?? null, returnedAt: now.toISOString() };
    }

    const done = await this.prisma.$transaction(async (tx) => {
      const closed = await tx.riderShift.updateMany({
        where: { id: s.id, punchOutAt: null },
        data: {
          punchOutAt: now,
          punchOutSelfieKey: b.selfie.fileKey,
          punchOutSelfieAt: b.selfie.capturedAt,
          punchOutLat: b.location.lat,
          punchOutLng: b.location.lng,
          punchOutAccuracyM: b.location.accuracyM ?? null,
          punchOutAddress: b.location.address ?? null,
          endedBy: 'RIDER',
          ...(vehicleReturn ? { vehicleReturn } : {}),
        },
      });
      if (!closed.count) throw new ApiError(HttpStatus.CONFLICT, 'NOT_PUNCHED_IN', 'You are not punched in');
      await tx.riderShiftBreak.updateMany({ where: { shiftId: s.id, endedAt: null }, data: { endedAt: now } });
      await this.goOffline(tx, r.id, 'RIDER_PUNCHED_OUT');
      if (s.vehicleId && odometer != null) await tx.fleetVehicle.update({ where: { id: s.vehicleId }, data: { lastOdometerKm: odometer } });
      return tx.riderShift.findUniqueOrThrow({ where: { id: s.id }, include: SHIFT_INCLUDE });
    });
    if ((vehicleReturn as { newDamage?: boolean } | undefined)?.newDamage) {
      await this.audit.log({ actorUserId: userId, actorType: 'USER', entity: 'FleetVehicle', entityId: s.vehicleId!, action: 'UPDATE', after: { damageReported: true, shiftId: s.id, note: b.vehicleReturn?.issueNote } });
    }
    return { shift: shiftView(done, this.storage, now), online: false };
  }
}
