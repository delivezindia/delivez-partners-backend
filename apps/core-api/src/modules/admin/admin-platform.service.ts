import { createHash } from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import type { AdminRole, GeoLevel, LegalDocType, Prisma } from '@delivez/db';
import { ApiError } from '../../common/api-exception.filter';
import { AuditService } from '../../events/audit.service';
import { PrismaService } from '../../prisma/prisma.service';
import { SENIOR_ROLES, type AdminContext } from './admin.guard';
import { assertWithin, describeScope, FIELD_ROLES, GEO_ROLES, isWithin, namesOf, NO_MATCH, rank, refreshAdminScopes, resolveScope, ROLE_LEVEL, type AreaOfWork } from './geo-scope';

type Ctx = { ip?: string };
type TeamInput = { scopeLevel?: GeoLevel; scopeIds?: string[]; cityIds?: string[] };
const roleWords = (r: AdminRole) => r.replace(/_/g, ' ').toLowerCase();

/**
 * Platform settings run from the admin console: the admin team, cities/zones/PIN codes,
 * legal document versions and the audit log (plan §7).
 */
@Injectable()
export class AdminPlatformService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  // -------------------------------------------------------------------
  // Admin team
  // -------------------------------------------------------------------

  /** The team: everyone for national admins; for an area manager, only the people inside their area (and themselves). */
  async team(me: AdminContext) {
    const admins = await this.prisma.adminUser.findMany({
      orderBy: [{ isActive: 'desc' }, { createdAt: 'asc' }],
      include: { user: { select: { phone: true, fullName: true, lastLoginAt: true } } },
    });
    const cities = await this.prisma.city.findMany({ select: { id: true, name: true } });
    const cityName = new Map(cities.map((c) => [c.id, c.name]));
    const rows = [];
    for (const a of admins) {
      if (me.scopeLevel !== 'NATIONAL' && a.id !== me.adminId && !(await isWithin(this.prisma, me, a.scopeLevel, a.scopeIds))) continue;
      rows.push({
        id: a.id,
        userId: a.userId,
        phone: a.user.phone,
        fullName: a.user.fullName,
        role: a.role,
        cityIds: a.cityIds,
        cities: a.cityIds.filter((id) => id !== NO_MATCH).map((id) => cityName.get(id) ?? 'Unknown city'),
        scope: { level: a.scopeLevel, ids: a.scopeIds, label: await describeScope(this.prisma, a.scopeLevel, a.scopeIds) },
        isActive: a.isActive,
        lastLoginAt: a.user.lastLoginAt,
        createdAt: a.createdAt,
      });
    }
    return rows;
  }

  async addAdmin(input: TeamInput & { phone: string; fullName: string; role: AdminRole }, me: AdminContext, ctx: Ctx) {
    const area = await this.areaFor(input.role, input);
    await this.assertCanManage(me, input.role, area);
    const derived = await resolveScope(this.prisma, area.scopeLevel, area.scopeIds);
    const phone = input.phone; // already normalised to +91XXXXXXXXXX by the controller schema

    return this.prisma.$transaction(async (tx) => {
      const user = await tx.user.upsert({
        where: { phone },
        update: {},
        create: { phone, fullName: input.fullName.trim(), phoneVerified: false },
        include: { adminUser: true },
      });
      if (user.adminUser) throw new ApiError(HttpStatus.CONFLICT, 'ADMIN_EXISTS', 'This number already has admin access — edit it instead');
      if (!user.fullName) await tx.user.update({ where: { id: user.id }, data: { fullName: input.fullName.trim() } });
      const admin = await tx.adminUser.create({ data: { userId: user.id, role: input.role, ...area, ...derived } });
      await this.audit.log({ actorUserId: me.userId, actorType: 'ADMIN', entity: 'AdminUser', entityId: admin.id, action: 'CREATE', after: { phone, role: input.role, ...area }, ip: ctx.ip }, tx);
      return { id: admin.id };
    });
  }

  async updateAdmin(id: string, patch: TeamInput & { role?: AdminRole; isActive?: boolean }, me: AdminContext, ctx: Ctx) {
    const target = await this.prisma.adminUser.findUnique({ where: { id } });
    if (!target) throw new ApiError(HttpStatus.NOT_FOUND, 'ADMIN_NOT_FOUND', 'Admin not found');
    if (target.id === me.adminId) throw new ApiError(HttpStatus.CONFLICT, 'CANNOT_EDIT_SELF', 'Ask another senior admin to change your own access');
    // You may only touch someone you could have added (same rules as adding), before and after the change.
    await this.assertCanManage(me, target.role, target);
    const role = patch.role ?? target.role;
    const areaChanged = patch.role !== undefined || patch.scopeLevel !== undefined || patch.scopeIds !== undefined || patch.cityIds !== undefined;
    const area = areaChanged ? await this.areaFor(role, { scopeLevel: patch.scopeLevel, scopeIds: patch.scopeIds, cityIds: patch.cityIds }, target) : { scopeLevel: target.scopeLevel, scopeIds: target.scopeIds };
    if (areaChanged) await this.assertCanManage(me, role, area);
    if (patch.isActive === false && target.role === 'FOUNDER') {
      const founders = await this.prisma.adminUser.count({ where: { role: 'FOUNDER', isActive: true } });
      if (founders <= 1) throw new ApiError(HttpStatus.CONFLICT, 'LAST_FOUNDER', 'There must always be one active founder');
    }
    const derived = areaChanged ? await resolveScope(this.prisma, area.scopeLevel, area.scopeIds) : {};
    const data = { ...(patch.role && { role: patch.role }), ...(patch.isActive !== undefined && { isActive: patch.isActive }), ...(areaChanged && { ...area, ...derived }) };
    const updated = await this.prisma.$transaction(async (tx) => {
      const u = await tx.adminUser.update({ where: { id }, data });
      await this.audit.log(
        { actorUserId: me.userId, actorType: 'ADMIN', entity: 'AdminUser', entityId: id, action: 'UPDATE', before: { role: target.role, scopeLevel: target.scopeLevel, scopeIds: target.scopeIds, isActive: target.isActive }, after: { ...patch, ...(areaChanged && area) }, ip: ctx.ip },
        tx,
      );
      return u;
    });
    return { id: updated.id, role: updated.role, scopeLevel: updated.scopeLevel, scopeIds: updated.scopeIds, cityIds: updated.cityIds, isActive: updated.isActive };
  }

  /**
   * The area of work for a role. Area-manager roles always work at their own level (Zone head → a zone…).
   * Older clients send only `cityIds`: that becomes a CITY-level area (or national when empty).
   */
  private async areaFor(role: AdminRole, input: TeamInput, current?: AreaOfWork): Promise<AreaOfWork> {
    const fixed = ROLE_LEVEL[role];
    let scopeLevel: GeoLevel = input.scopeLevel ?? fixed ?? (input.cityIds ? (input.cityIds.length ? 'CITY' : 'NATIONAL') : (current?.scopeLevel ?? 'NATIONAL'));
    let scopeIds = input.scopeIds ?? (input.scopeLevel === undefined && input.cityIds ? input.cityIds : (current && current.scopeLevel === scopeLevel ? current.scopeIds : []));
    if (scopeLevel === 'NATIONAL') scopeIds = [];
    if (fixed && scopeLevel !== fixed) throw new ApiError(HttpStatus.BAD_REQUEST, 'WRONG_LEVEL', `A ${roleWords(role)} works on one ${fixed.toLowerCase()} level: choose ${fixed === 'PINCODE' ? 'PIN codes' : `${fixed.toLowerCase()}s`}`);
    if (scopeLevel !== 'NATIONAL' && !scopeIds.length) throw new ApiError(HttpStatus.BAD_REQUEST, 'AREA_REQUIRED', `Choose the ${scopeLevel === 'PINCODE' ? 'PIN codes' : `${scopeLevel.toLowerCase()}(s)`} this person works in`);
    if (SENIOR_ROLES.includes(role) && scopeLevel !== 'NATIONAL') {
      scopeLevel = 'NATIONAL';
      scopeIds = [];
    }
    if ((await namesOf(this.prisma, scopeLevel, scopeIds)).length !== new Set(scopeIds).size || (scopeLevel === 'PINCODE' && (await this.prisma.pincode.count({ where: { code: { in: scopeIds } } })) !== new Set(scopeIds).size)) {
      throw new ApiError(HttpStatus.BAD_REQUEST, 'PLACE_NOT_FOUND', 'One of the chosen places does not exist');
    }
    return { scopeLevel, scopeIds: [...new Set(scopeIds)] };
  }

  /**
   * Who may give whom access. National admins: as before (only a founder manages founders / heads of ops).
   * Area managers: only area roles below their own level, or field roles (dispatcher, support, account manager),
   * and only inside their own area.
   */
  private async assertCanManage(me: AdminContext, role: AdminRole, area: AreaOfWork) {
    if (SENIOR_ROLES.includes(role) && me.role !== 'FOUNDER') {
      throw new ApiError(HttpStatus.FORBIDDEN, 'ROLE_NOT_ALLOWED', 'Only a founder can manage founders and heads of ops');
    }
    if (me.scopeLevel === 'NATIONAL') return;
    const myRank = rank(me.scopeLevel);
    const level = ROLE_LEVEL[role];
    const allowed = level ? rank(level) > myRank : FIELD_ROLES.includes(role);
    if (!allowed) {
      throw new ApiError(HttpStatus.FORBIDDEN, 'ROLE_NOT_ALLOWED', `You can add only people below you (${GEO_ROLES.filter((r) => rank(ROLE_LEVEL[r]!) > myRank).map(roleWords).join(', ') || 'none'}) or a ${FIELD_ROLES.map(roleWords).join(' / ')}`);
    }
    if (!(await isWithin(this.prisma, me, area.scopeLevel, area.scopeIds))) {
      throw new ApiError(HttpStatus.FORBIDDEN, 'OUTSIDE_YOUR_AREA', 'You can give access only inside your own area of work');
    }
  }

  // -------------------------------------------------------------------
  // Cities, zones and serviceable PIN codes
  // -------------------------------------------------------------------

  /** National admins: anything. Area managers: only places below their own level, inside their area. */
  private async assertCanEditPlace(me: AdminContext, level: GeoLevel, id: string) {
    if (me.scopeLevel === 'NATIONAL') return;
    if (rank(level) <= rank(me.scopeLevel)) throw new ApiError(HttpStatus.FORBIDDEN, 'ABOVE_YOUR_LEVEL', `Only someone above you can change a ${level.toLowerCase()} at your level`);
    await assertWithin(this.prisma, me, level, [id]);
  }

  /** Adding a place (child level) under a parent: the child must be below the admin's level and the parent inside their area. */
  private async assertCanAddUnder(me: AdminContext, child: GeoLevel, parentLevel: GeoLevel, parentId: string) {
    if (me.scopeLevel === 'NATIONAL') return;
    if (rank(child) <= rank(me.scopeLevel)) throw new ApiError(HttpStatus.FORBIDDEN, 'ABOVE_YOUR_LEVEL', `You cannot add a ${child.toLowerCase()}: it is not below your level`);
    await assertWithin(this.prisma, me, parentLevel, [parentId], 'That place');
  }

  async cities(me?: AdminContext) {
    const mine = me && me.cityIds.length ? me.cityIds : null;
    const cities = await this.prisma.city.findMany({
      where: mine ? { id: { in: mine } } : {},
      orderBy: { name: 'asc' },
      include: {
        zones: { orderBy: { name: 'asc' }, select: { id: true, name: true, isActive: true, _count: { select: { stores: true, pincodes: true } } } },
        _count: { select: { stores: true, pincodes: true } },
      },
    });
    const serviceable = await this.prisma.pincode.groupBy({ by: ['cityId'], where: { serviceable: true }, _count: { _all: true } });
    const sv = new Map(serviceable.map((g) => [g.cityId, g._count._all]));
    return cities.map((c) => ({
      id: c.id,
      name: c.name,
      state: c.state,
      isActive: c.isActive,
      centerLat: c.centerLat,
      centerLng: c.centerLng,
      stores: c._count.stores,
      pincodes: c._count.pincodes,
      serviceablePincodes: sv.get(c.id) ?? 0,
      zones: c.zones.map((z) => ({ id: z.id, name: z.name, isActive: z.isActive, stores: z._count.stores, pincodes: z._count.pincodes })),
    }));
  }

  /**
   * A new city goes into a district (`districtId`). Older clients send only the state name: the city then gets a
   * district of its own name in that state.
   */
  async addCity(input: { name: string; state?: string; districtId?: string; centerLat: number; centerLng: number }, me: AdminContext, ctx: Ctx) {
    let districtId = input.districtId;
    let stateName = input.state?.trim();
    if (districtId) {
      const d = await this.prisma.district.findUnique({ where: { id: districtId }, include: { state: true } });
      if (!d) throw new ApiError(HttpStatus.NOT_FOUND, 'DISTRICT_NOT_FOUND', 'District not found');
      stateName = d.state.name;
    } else {
      if (!stateName) throw new ApiError(HttpStatus.BAD_REQUEST, 'DISTRICT_REQUIRED', 'Choose the district this city is in');
      if (me.scopeLevel !== 'NATIONAL') throw new ApiError(HttpStatus.BAD_REQUEST, 'DISTRICT_REQUIRED', 'Choose the district this city is in');
      const st = await this.prisma.geoState.findFirst({ where: { name: { equals: stateName, mode: 'insensitive' } } });
      if (!st) throw new ApiError(HttpStatus.BAD_REQUEST, 'STATE_NOT_FOUND', `${stateName} is not a state on the map: add it under a zone first`);
      stateName = st.name;
      districtId = (await this.prisma.district.upsert({ where: { stateId_name: { stateId: st.id, name: input.name.trim() } }, update: {}, create: { stateId: st.id, name: input.name.trim() } })).id;
    }
    await this.assertCanAddUnder(me, 'CITY', 'DISTRICT', districtId);
    const exists = await this.prisma.city.findFirst({ where: { name: { equals: input.name.trim(), mode: 'insensitive' }, state: { equals: stateName!, mode: 'insensitive' } } });
    if (exists) throw new ApiError(HttpStatus.CONFLICT, 'CITY_EXISTS', `${exists.name} already exists`);
    // New cities start inactive so nothing goes live there by accident.
    const city = await this.prisma.city.create({ data: { name: input.name.trim(), state: stateName!, districtId, centerLat: input.centerLat, centerLng: input.centerLng, isActive: false } });
    await this.audit.log({ actorUserId: me.userId, actorType: 'ADMIN', entity: 'City', entityId: city.id, action: 'CREATE', after: { ...input, districtId }, ip: ctx.ip });
    await refreshAdminScopes(this.prisma);
    return { id: city.id };
  }

  async updateCity(id: string, patch: { isActive?: boolean; centerLat?: number; centerLng?: number; districtId?: string }, me: AdminContext, ctx: Ctx) {
    const before = await this.prisma.city.findUnique({ where: { id } });
    if (!before) throw new ApiError(HttpStatus.NOT_FOUND, 'CITY_NOT_FOUND', 'City not found');
    await this.assertCanEditPlace(me, 'CITY', id);
    let state: string | undefined;
    if (patch.districtId) {
      // Moving a city to another district: the new district must be inside the admin's area too.
      await this.assertCanAddUnder(me, 'CITY', 'DISTRICT', patch.districtId);
      const d = await this.prisma.district.findUnique({ where: { id: patch.districtId }, include: { state: true } });
      if (!d) throw new ApiError(HttpStatus.NOT_FOUND, 'DISTRICT_NOT_FOUND', 'District not found');
      state = d.state.name;
    }
    await this.prisma.city.update({ where: { id }, data: { ...patch, ...(state && { state }) } });
    await this.audit.log({ actorUserId: me.userId, actorType: 'ADMIN', entity: 'City', entityId: id, action: 'UPDATE', before: { isActive: before.isActive, districtId: before.districtId }, after: patch, ip: ctx.ip });
    if (patch.districtId) await refreshAdminScopes(this.prisma);
    return { id, ...patch };
  }

  async addZone(cityId: string, name: string, me: AdminContext, ctx: Ctx) {
    const city = await this.prisma.city.findUnique({ where: { id: cityId } });
    if (!city) throw new ApiError(HttpStatus.NOT_FOUND, 'CITY_NOT_FOUND', 'City not found');
    await this.assertCanAddUnder(me, 'AREA', 'CITY', cityId);
    const dup = await this.prisma.zone.findFirst({ where: { cityId, name: { equals: name.trim(), mode: 'insensitive' } } });
    if (dup) throw new ApiError(HttpStatus.CONFLICT, 'ZONE_EXISTS', `${dup.name} already exists in ${city.name}`);
    // Polygon boundaries come with the dispatch/maps work; zones group PIN codes until then.
    const zone = await this.prisma.zone.create({ data: { cityId, name: name.trim(), polygon: { type: 'Polygon', coordinates: [] } } });
    await this.audit.log({ actorUserId: me.userId, actorType: 'ADMIN', entity: 'Zone', entityId: zone.id, action: 'CREATE', after: { cityId, name }, ip: ctx.ip });
    return { id: zone.id };
  }

  async updateZone(id: string, patch: { isActive?: boolean; name?: string }, me: AdminContext, ctx: Ctx) {
    const zone = await this.prisma.zone.findUnique({ where: { id } });
    if (!zone) throw new ApiError(HttpStatus.NOT_FOUND, 'ZONE_NOT_FOUND', 'Zone not found');
    await this.assertCanEditPlace(me, 'AREA', id);
    await this.prisma.zone.update({ where: { id }, data: { ...patch, name: patch.name?.trim() } });
    await this.audit.log({ actorUserId: me.userId, actorType: 'ADMIN', entity: 'Zone', entityId: id, action: 'UPDATE', before: { isActive: zone.isActive, name: zone.name }, after: patch, ip: ctx.ip });
    return { id, ...patch };
  }

  async pincodes(cityId: string, me?: AdminContext) {
    if (me?.cityIds.length && !me.cityIds.includes(cityId)) throw new ApiError(HttpStatus.FORBIDDEN, 'OUTSIDE_YOUR_AREA', 'This city is outside your area of work');
    return this.prisma.pincode.findMany({
      where: { cityId },
      orderBy: { code: 'asc' },
      select: { code: true, serviceable: true, zone: { select: { id: true, name: true } } },
    });
  }

  /** Adds or updates PIN codes for a city (bulk paste). */
  async upsertPincodes(cityId: string, input: { codes: string[]; zoneId?: string | null; serviceable: boolean }, me: AdminContext, ctx: Ctx) {
    const city = await this.prisma.city.findUnique({ where: { id: cityId } });
    if (!city) throw new ApiError(HttpStatus.NOT_FOUND, 'CITY_NOT_FOUND', 'City not found');
    if (input.zoneId) {
      const zone = await this.prisma.zone.findFirst({ where: { id: input.zoneId, cityId } });
      if (!zone) throw new ApiError(HttpStatus.BAD_REQUEST, 'ZONE_NOT_FOUND', 'That zone is not in this city');
    }
    // A PIN code goes into an area (when given) or the city; an area manager can add only inside their own areas.
    if (input.zoneId) await this.assertCanAddUnder(me, 'PINCODE', 'AREA', input.zoneId);
    else await this.assertCanAddUnder(me, 'PINCODE', 'CITY', cityId);
    const codes = [...new Set(input.codes)];
    const taken = await this.prisma.pincode.findMany({ where: { code: { in: codes }, NOT: { cityId } }, select: { code: true } });
    if (taken.length) throw new ApiError(HttpStatus.CONFLICT, 'PINCODE_OTHER_CITY', `Already in another city: ${taken.map((t) => t.code).join(', ')}`);
    // Existing PIN codes being moved or switched off must be inside the admin's area too.
    const existing = (await this.prisma.pincode.findMany({ where: { code: { in: codes } }, select: { code: true } })).map((p) => p.code);
    if (existing.length && me.scopeLevel !== 'NATIONAL' && !(await isWithin(this.prisma, me, 'PINCODE', existing))) {
      throw new ApiError(HttpStatus.FORBIDDEN, 'OUTSIDE_YOUR_AREA', 'Some of these PIN codes are outside your area of work');
    }

    await this.prisma.$transaction(
      codes.map((code) =>
        this.prisma.pincode.upsert({
          where: { code },
          update: { serviceable: input.serviceable, ...(input.zoneId !== undefined && { zoneId: input.zoneId }) },
          create: { code, cityId, zoneId: input.zoneId ?? null, serviceable: input.serviceable },
        }),
      ),
    );
    await this.audit.log({ actorUserId: me.userId, actorType: 'ADMIN', entity: 'City', entityId: cityId, action: 'UPDATE', after: { pincodes: codes, zoneId: input.zoneId, serviceable: input.serviceable }, ip: ctx.ip });
    await refreshAdminScopes(this.prisma); // area managers' PIN-code lists follow their areas
    return { saved: codes.length };
  }

  // -------------------------------------------------------------------
  // Legal document versions (what partners must accept)
  // -------------------------------------------------------------------

  async legalDocs() {
    const docs = await this.prisma.legalDocumentVersion.findMany({
      orderBy: [{ type: 'asc' }, { effectiveFrom: 'desc' }],
      include: { _count: { select: { consents: true } } },
    });
    const now = new Date();
    return docs.map((d) => ({
      id: d.id,
      type: d.type,
      version: d.version,
      state: d.state,
      vertical: d.vertical,
      contentUrl: d.contentUrl,
      contentHash: d.contentHash,
      effectiveFrom: d.effectiveFrom,
      isActive: d.isActive,
      inForce: d.isActive && d.effectiveFrom <= now,
      acceptances: d._count.consents,
    }));
  }

  /**
   * Publishes a new version. Partners see it on their next visit once `effectiveFrom` passes; earlier versions
   * of the same document stay on record (consents point at them) but stop being asked for.
   */
  async publishLegal(input: { type: LegalDocType; version: string; state?: string | null; contentUrl: string; effectiveFrom: Date }, me: AdminContext, ctx: Ctx) {
    if (input.type === 'STATE_RIDER' && !input.state) throw new ApiError(HttpStatus.BAD_REQUEST, 'STATE_REQUIRED', 'A state rider needs a state');
    const state = input.type === 'STATE_RIDER' ? input.state!.trim() : null;
    const dup = await this.prisma.legalDocumentVersion.findFirst({ where: { type: input.type, version: input.version, state } });
    if (dup) throw new ApiError(HttpStatus.CONFLICT, 'VERSION_EXISTS', `Version ${input.version} already exists`);

    const doc = await this.prisma.$transaction(async (tx) => {
      const created = await tx.legalDocumentVersion.create({
        data: {
          type: input.type,
          version: input.version.trim(),
          state,
          contentUrl: input.contentUrl.trim(),
          contentHash: createHash('sha256').update(`${input.type}:${input.version}:${state ?? ''}:${input.contentUrl}`).digest('hex'),
          effectiveFrom: input.effectiveFrom,
        },
      });
      await this.audit.log({ actorUserId: me.userId, actorType: 'ADMIN', entity: 'LegalDocumentVersion', entityId: created.id, action: 'CREATE', after: { ...input, state }, ip: ctx.ip }, tx);
      return created;
    });
    return { id: doc.id };
  }

  async setLegalActive(id: string, isActive: boolean, me: AdminContext, ctx: Ctx) {
    const doc = await this.prisma.legalDocumentVersion.findUnique({ where: { id } });
    if (!doc) throw new ApiError(HttpStatus.NOT_FOUND, 'LEGAL_NOT_FOUND', 'Document not found');
    await this.prisma.legalDocumentVersion.update({ where: { id }, data: { isActive } });
    await this.audit.log({ actorUserId: me.userId, actorType: 'ADMIN', entity: 'LegalDocumentVersion', entityId: id, action: 'UPDATE', before: { isActive: doc.isActive }, after: { isActive }, ip: ctx.ip });
    return { id, isActive };
  }

  // -------------------------------------------------------------------
  // Audit log
  // -------------------------------------------------------------------

  async auditLog(q: { entity?: string; entityId?: string; actorType?: string; action?: string; before?: Date; limit: number }) {
    const where: Prisma.AuditLogWhereInput = {
      ...(q.entity && { entity: q.entity }),
      ...(q.entityId && { entityId: q.entityId }),
      ...(q.actorType && { actorType: q.actorType }),
      ...(q.action && { action: q.action }),
      ...(q.before && { createdAt: { lt: q.before } }),
    };
    const rows = await this.prisma.auditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: q.limit + 1,
      include: { actor: { select: { phone: true, fullName: true } } },
    });
    const page = rows.slice(0, q.limit);
    return {
      items: page.map((r) => ({
        id: r.id,
        at: r.createdAt,
        actorType: r.actorType,
        actor: r.actor ? (r.actor.fullName ?? r.actor.phone) : null,
        entity: r.entity,
        entityId: r.entityId,
        action: r.action,
        before: r.before,
        after: r.after,
        ip: r.ip,
      })),
      // Cursor = timestamp of the last row; pass it back as `before` for the next page.
      nextBefore: rows.length > q.limit ? page[page.length - 1].createdAt : null,
    };
  }
}
