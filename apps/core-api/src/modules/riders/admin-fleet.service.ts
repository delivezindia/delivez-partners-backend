import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma, type FleetVehicleStatus } from '@delivez/db';
import { ApiError } from '../../common/api-exception.filter';
import { AuditService } from '../../events/audit.service';
import { PrismaService } from '../../prisma/prisma.service';
import type { AdminContext } from '../admin/admin.guard';
import { StorageService } from '../files/storage.service';
import { OPEN_WITH_RIDER } from '../orders/driver-assignment';
import { needsCompanyVehicle, shiftMinutes, type VehicleCategory } from './rider-attendance';
import { istDay, SHIFT_INCLUDE, shiftView } from './rider-attendance.service';
import { isPlate, normalizePlate } from './rider-options';

const VEHICLE_INCLUDE = {
  assignedRider: { select: { id: true, riderCode: true, isOnline: true, user: { select: { fullName: true, phone: true } } } },
  shifts: { where: { punchOutAt: null }, select: { id: true, riderId: true, punchInAt: true } },
} satisfies Prisma.FleetVehicleInclude;
type VehicleFull = Prisma.FleetVehicleGetPayload<{ include: typeof VEHICLE_INCLUDE }>;

/** Ops: company vehicles (add, assign to a rider, repair / retire) and rider attendance (who punched in, photos, hours). */
@Injectable()
export class AdminFleetService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
  ) {}

  private cityScope(admin: AdminContext) {
    return admin.cityIds.length ? { OR: [{ cityId: { in: admin.cityIds } }, { cityId: null }] } : {};
  }
  private assertCity(admin: AdminContext, cityId: string | null | undefined) {
    if (admin.cityIds.length && cityId && !admin.cityIds.includes(cityId)) throw new ApiError(HttpStatus.FORBIDDEN, 'CITY_NOT_ALLOWED', 'This is outside your cities');
  }

  private view(v: VehicleFull) {
    const open = v.shifts[0];
    return {
      id: v.id,
      registration: v.registration,
      category: v.category,
      description: v.description,
      cityId: v.cityId,
      hubName: v.hubName,
      status: v.status,
      lastOdometerKm: v.lastOdometerKm,
      assignedAt: v.assignedAt,
      rider: v.assignedRider ? { id: v.assignedRider.id, code: v.assignedRider.riderCode, name: v.assignedRider.user.fullName, phone: v.assignedRider.user.phone, online: v.assignedRider.isOnline } : null,
      /** On an open shift right now (taken at punch-in, not yet returned). */
      inUse: open ? { shiftId: open.id, riderId: open.riderId, since: open.punchInAt } : null,
    };
  }
  private async load(admin: AdminContext, id: string) {
    const v = await this.prisma.fleetVehicle.findUnique({ where: { id }, include: VEHICLE_INCLUDE });
    if (!v) throw new ApiError(HttpStatus.NOT_FOUND, 'VEHICLE_NOT_FOUND', 'Vehicle not found');
    this.assertCity(admin, v.cityId);
    return v;
  }

  // ------------------------------------------------------------------ vehicles
  async list(admin: AdminContext, q: { cityId?: string; status?: FleetVehicleStatus; category?: string; search?: string }) {
    const s = q.search?.trim();
    const rows = await this.prisma.fleetVehicle.findMany({
      where: {
        AND: [
          this.cityScope(admin),
          q.cityId ? { cityId: q.cityId } : {},
          q.status ? { status: q.status } : {},
          q.category ? { category: q.category } : {},
          s
            ? { OR: [{ registration: { contains: normalizePlate(s) || s } }, { description: { contains: s, mode: 'insensitive' } }, { assignedRider: { riderCode: { contains: s, mode: 'insensitive' } } }, { assignedRider: { user: { fullName: { contains: s, mode: 'insensitive' } } } }] }
            : {},
        ],
      },
      include: VEHICLE_INCLUDE,
      orderBy: [{ status: 'asc' }, { registration: 'asc' }],
      take: 500,
    });
    return { items: rows.map((v) => this.view(v)) };
  }

  async create(admin: AdminContext, b: { registration: string; category: VehicleCategory; description?: string; cityId?: string; hubName?: string }) {
    const registration = normalizePlate(b.registration);
    if (!isPlate(registration)) throw new ApiError(HttpStatus.BAD_REQUEST, 'REGISTRATION_INVALID', 'Enter the registration as on the RC, e.g. KA 51 AB 1234');
    this.assertCity(admin, b.cityId);
    if (b.cityId && !(await this.prisma.city.findUnique({ where: { id: b.cityId }, select: { id: true } }))) throw new ApiError(HttpStatus.BAD_REQUEST, 'CITY_NOT_FOUND', 'City not found');
    try {
      const v = await this.prisma.fleetVehicle.create({
        data: { registration, category: b.category, description: b.description?.trim() ?? '', cityId: b.cityId ?? (admin.cityIds.length === 1 ? admin.cityIds[0] : null), hubName: b.hubName?.trim() || null },
        include: VEHICLE_INCLUDE,
      });
      await this.audit.log({ actorUserId: admin.userId, actorType: 'ADMIN', entity: 'FleetVehicle', entityId: v.id, action: 'CREATE', after: { registration, category: b.category } });
      return this.view(v);
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw new ApiError(HttpStatus.CONFLICT, 'VEHICLE_EXISTS', `${registration} is already in the fleet`);
      throw e;
    }
  }

  async update(admin: AdminContext, id: string, b: { description?: string; hubName?: string | null; cityId?: string | null; status?: FleetVehicleStatus }) {
    const v = await this.load(admin, id);
    if (b.cityId) this.assertCity(admin, b.cityId);
    if (b.status && b.status !== 'ACTIVE' && v.shifts.length) throw new ApiError(HttpStatus.CONFLICT, 'VEHICLE_IN_USE', `${v.registration} is out on a shift. Mark it after the rider returns it.`);
    const retire = b.status === 'RETIRED';
    const next = await this.prisma.fleetVehicle.update({
      where: { id },
      data: {
        ...(b.description != null ? { description: b.description.trim() } : {}),
        ...(b.hubName !== undefined ? { hubName: b.hubName?.trim() || null } : {}),
        ...(b.cityId !== undefined ? { cityId: b.cityId } : {}),
        ...(b.status ? { status: b.status } : {}),
        // A retired vehicle is taken off its rider.
        ...(retire ? { assignedRiderId: null, assignedAt: null } : {}),
      },
      include: VEHICLE_INCLUDE,
    });
    await this.audit.log({ actorUserId: admin.userId, actorType: 'ADMIN', entity: 'FleetVehicle', entityId: id, action: b.status ? 'STATUS_CHANGE' : 'UPDATE', before: { status: v.status, hubName: v.hubName, cityId: v.cityId }, after: b });
    return this.view(next);
  }

  /** Gives the vehicle to a rider (taking any other vehicle off them). Only riders who chose a company vehicle, same category. */
  async assign(admin: AdminContext, id: string, riderId: string) {
    const v = await this.load(admin, id);
    if (v.status !== 'ACTIVE') throw new ApiError(HttpStatus.CONFLICT, 'VEHICLE_NOT_AVAILABLE', `${v.registration} is ${v.status === 'IN_REPAIR' ? 'in repair' : 'retired'}`);
    if (v.shifts.length && v.shifts[0].riderId !== riderId) throw new ApiError(HttpStatus.CONFLICT, 'VEHICLE_IN_USE', `${v.registration} is out on another rider's shift. Assign it after they punch out.`);
    const r = await this.prisma.rider.findUnique({ where: { id: riderId }, include: { application: { select: { legalVehicle: true } }, fleetVehicle: { include: VEHICLE_INCLUDE }, user: { select: { fullName: true } } } });
    if (!r) throw new ApiError(HttpStatus.NOT_FOUND, 'RIDER_NOT_FOUND', 'Rider not found');
    this.assertCity(admin, r.cityId);
    if (r.status === 'ONBOARDING') throw new ApiError(HttpStatus.CONFLICT, 'RIDER_NOT_APPROVED', 'Approve the rider first');
    if (!needsCompanyVehicle(r.application?.legalVehicle)) throw new ApiError(HttpStatus.CONFLICT, 'RIDER_HAS_OWN_VEHICLE', `${r.user.fullName ?? r.riderCode} signed up with their own vehicle`);
    const cat = (r.application?.legalVehicle as { vehicleCategory?: string } | null)?.vehicleCategory;
    if (cat && cat !== v.category) throw new ApiError(HttpStatus.CONFLICT, 'CATEGORY_MISMATCH', `${r.user.fullName ?? r.riderCode} is set up for a company ${cat.toLowerCase().replace('_', '-')}, not a ${v.category.toLowerCase().replace('_', '-')}`);
    const old = r.fleetVehicle;
    if (old && old.id !== v.id && old.shifts.length) throw new ApiError(HttpStatus.CONFLICT, 'VEHICLE_IN_USE', `${r.user.fullName ?? r.riderCode} is out with ${old.registration}. Change it after they punch out.`);
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      if (old && old.id !== v.id) await tx.fleetVehicle.update({ where: { id: old.id }, data: { assignedRiderId: null, assignedAt: null } });
      await tx.fleetVehicle.update({ where: { id: v.id }, data: { assignedRiderId: r.id, assignedAt: now } });
      await this.audit.log({ actorUserId: admin.userId, actorType: 'ADMIN', entity: 'FleetVehicle', entityId: v.id, action: 'UPDATE', before: { riderId: v.assignedRider?.id ?? null }, after: { riderId: r.id, replacedVehicleId: old && old.id !== v.id ? old.id : null } }, tx);
    });
    return this.view(await this.load(admin, id));
  }

  async unassign(admin: AdminContext, id: string) {
    const v = await this.load(admin, id);
    if (v.shifts.length) throw new ApiError(HttpStatus.CONFLICT, 'VEHICLE_IN_USE', `${v.registration} is out on a shift. Take it back after the rider punches out.`);
    if (!v.assignedRiderId) return this.view(v);
    await this.prisma.fleetVehicle.update({ where: { id }, data: { assignedRiderId: null, assignedAt: null } });
    await this.audit.log({ actorUserId: admin.userId, actorType: 'ADMIN', entity: 'FleetVehicle', entityId: id, action: 'UPDATE', before: { riderId: v.assignedRiderId }, after: { riderId: null } });
    return this.view(await this.load(admin, id));
  }

  // ------------------------------------------------------------------ attendance
  /** Shifts that started on `date` (IST, default today), plus every shift still open. */
  async attendance(admin: AdminContext, q: { date?: string; cityId?: string; riderId?: string; open?: boolean }) {
    const base = q.date ? new Date(`${q.date}T12:00:00+05:30`) : new Date();
    const day = istDay(base);
    const riderWhere: Prisma.RiderWhereInput = { AND: [this.cityScope(admin), q.cityId ? { cityId: q.cityId } : {}] };
    const rows = await this.prisma.riderShift.findMany({
      where: {
        rider: riderWhere,
        ...(q.riderId ? { riderId: q.riderId } : {}),
        ...(q.open ? { punchOutAt: null } : { OR: [{ punchInAt: { gte: day.start, lt: day.end } }, { punchOutAt: null }] }),
      },
      include: { ...SHIFT_INCLUDE, rider: { select: { id: true, riderCode: true, cityId: true, hubName: true, isOnline: true, user: { select: { fullName: true, phone: true } } } } },
      orderBy: { punchInAt: 'desc' },
      take: 500,
    });
    const now = new Date();
    const items = rows.map((s) => {
      const m = shiftMinutes(s, now);
      const vr = s.vehicleReturn as { newDamage?: boolean; issueNote?: string } | null;
      return {
        id: s.id,
        rider: { id: s.rider.id, code: s.rider.riderCode, name: s.rider.user.fullName, phone: s.rider.user.phone, hub: s.rider.hubName, online: s.rider.isOnline },
        status: s.punchOutAt ? 'SHIFT_COMPLETED' : s.breaks.some((b) => !b.endedAt) ? 'ON_BREAK' : 'SHIFT_ACTIVE',
        punchInAt: s.punchInAt,
        punchOutAt: s.punchOutAt,
        ...m,
        breaks: s.breaks.length,
        vehicle: s.vehicle?.registration ?? null,
        damageReported: !!vr?.newDamage,
        endedBy: s.endedBy,
        /** Open since an earlier day: probably forgot to punch out. */
        overdue: !s.punchOutAt && s.punchInAt < day.start,
      };
    });
    return {
      date: new Date(day.start.getTime() + 330 * 60_000).toISOString().slice(0, 10),
      summary: { shifts: items.length, onShift: items.filter((i) => i.status !== 'SHIFT_COMPLETED').length, onBreak: items.filter((i) => i.status === 'ON_BREAK').length, damageReports: items.filter((i) => i.damageReported).length },
      items,
    };
  }

  async shift(admin: AdminContext, id: string) {
    const s = await this.prisma.riderShift.findUnique({ where: { id }, include: { ...SHIFT_INCLUDE, rider: { select: { id: true, riderCode: true, cityId: true, user: { select: { fullName: true, phone: true } } } } } });
    if (!s) throw new ApiError(HttpStatus.NOT_FOUND, 'SHIFT_NOT_FOUND', 'Shift not found');
    this.assertCity(admin, s.rider.cityId);
    return { ...shiftView(s, this.storage), rider: { id: s.rider.id, code: s.rider.riderCode, name: s.rider.user.fullName, phone: s.rider.user.phone } };
  }

  /** Closes a shift the rider forgot to punch out of. Takes them offline. Not while they carry an order. */
  async endShift(admin: AdminContext, id: string, note: string) {
    const s = await this.prisma.riderShift.findUnique({ where: { id }, include: { rider: { select: { id: true, cityId: true } } } });
    if (!s) throw new ApiError(HttpStatus.NOT_FOUND, 'SHIFT_NOT_FOUND', 'Shift not found');
    this.assertCity(admin, s.rider.cityId);
    if (s.punchOutAt) throw new ApiError(HttpStatus.CONFLICT, 'SHIFT_ALREADY_ENDED', 'This shift has already ended');
    const busy = await this.prisma.deliveryTask.count({ where: { riderId: s.riderId, status: { in: OPEN_WITH_RIDER } } });
    if (busy) throw new ApiError(HttpStatus.CONFLICT, 'DELIVERIES_IN_PROGRESS', 'The rider is carrying an order. Reassign or finish it first.');
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.riderShift.update({ where: { id }, data: { punchOutAt: now, endedBy: 'ADMIN', endNote: note } });
      await tx.riderShiftBreak.updateMany({ where: { shiftId: id, endedAt: null }, data: { endedAt: now } });
      await tx.rider.update({ where: { id: s.riderId }, data: { isOnline: false } });
      await tx.deliveryOffer.updateMany({ where: { riderId: s.riderId, status: 'OFFERED' }, data: { status: 'CANCELLED', respondedAt: now, reason: 'SHIFT_ENDED_BY_OPS' } });
      await this.audit.log({ actorUserId: admin.userId, actorType: 'ADMIN', entity: 'RiderShift', entityId: id, action: 'STATUS_CHANGE', before: { open: true }, after: { open: false, note } }, tx);
    });
    return this.shift(admin, id);
  }
}
