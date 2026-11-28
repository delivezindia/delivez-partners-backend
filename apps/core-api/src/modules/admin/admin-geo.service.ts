import { HttpStatus, Injectable } from '@nestjs/common';
import type { AdminRole, GeoLevel } from '@delivez/db';
import { ApiError } from '../../common/api-exception.filter';
import { AuditService } from '../../events/audit.service';
import { PrismaService } from '../../prisma/prisma.service';
import { PERMISSION_LABELS, permissionsOf, ROLES, SENIOR_ROLES, type AdminContext, type Permission } from './admin.guard';
import { assertWithin, FIELD_ROLES, GEO_ROLES, LEVELS, rank, refreshAdminScopes, ROLE_LEVEL } from './geo-scope';

type Ctx = { ip?: string };

const ROLE_ORDER: AdminRole[] = ['FOUNDER', 'HEAD_OF_OPS', 'ZONE_HEAD', 'STATE_HEAD', 'DISTRICT_MANAGER', 'AREA_MANAGER', 'PINCODE_EXECUTIVE', 'REGIONAL_HEAD', 'CITY_OPS', 'DISPATCHER', 'COMPLIANCE', 'FINANCE', 'LEGAL', 'SUPPORT', 'AUDITOR', 'ACCOUNT_MANAGER', 'SALES_AGENT'];

/**
 * The map of India as the admin console sees it: Zone → State → District → City → Area → PIN code, with what
 * each part holds (stores, riders, team), and adding / switching off zones, states and districts.
 * Cities, areas and PIN codes are added through the existing city endpoints (AdminPlatformService).
 */
@Injectable()
export class AdminGeoService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** The whole tree for national admins; an area manager gets only their own branch (and the path above it, read-only). */
  async tree(me: AdminContext) {
    const [regions, states, districts, cities, areas, pins, storeByCity, storeByArea, riderByCity, admins] = await Promise.all([
      this.prisma.region.findMany({ orderBy: { name: 'asc' } }),
      this.prisma.geoState.findMany({ orderBy: { name: 'asc' } }),
      this.prisma.district.findMany({ orderBy: { name: 'asc' } }),
      this.prisma.city.findMany({ orderBy: { name: 'asc' }, select: { id: true, name: true, state: true, districtId: true, isActive: true } }),
      this.prisma.zone.findMany({ orderBy: { name: 'asc' }, select: { id: true, name: true, cityId: true, isActive: true } }),
      this.prisma.pincode.findMany({ orderBy: { code: 'asc' }, select: { code: true, cityId: true, zoneId: true, serviceable: true } }),
      this.prisma.store.groupBy({ by: ['cityId'], _count: { _all: true } }),
      this.prisma.store.groupBy({ by: ['zoneId'], _count: { _all: true } }),
      this.prisma.rider.groupBy({ by: ['cityId'], _count: { _all: true } }),
      this.prisma.adminUser.findMany({ where: { isActive: true }, select: { scopeLevel: true, scopeIds: true } }),
    ]);
    const storesInCity = new Map(storeByCity.map((g) => [g.cityId, g._count._all]));
    const storesInArea = new Map(storeByArea.map((g) => [g.zoneId, g._count._all]));
    const ridersInCity = new Map(riderByCity.map((g) => [g.cityId, g._count._all]));
    const teamAt = (level: GeoLevel, id: string) => admins.filter((a) => a.scopeLevel === level && a.scopeIds.includes(id)).length;

    // Which ids at each level the admin covers (their own level and everything below it).
    const national = me.scopeLevel === 'NATIONAL';
    const myRank = rank(me.scopeLevel);
    const mine = new Set(me.scopeIds);
    const pinOk = (p: (typeof pins)[number], up: { area?: string | null; city: string; district?: string | null; state?: string; region?: string }) =>
      national ||
      (me.scopeLevel === 'PINCODE' ? mine.has(p.code) : me.scopeLevel === 'AREA' ? !!up.area && mine.has(up.area) : me.scopeLevel === 'CITY' ? mine.has(up.city) : me.scopeLevel === 'DISTRICT' ? !!up.district && mine.has(up.district) : me.scopeLevel === 'STATE' ? !!up.state && mine.has(up.state) : !!up.region && mine.has(up.region));
    const canEdit = (level: GeoLevel, covered: boolean) => covered && (national || rank(level) > myRank) && ROLES.MANAGE_GEO.includes(me.role);

    const districtState = new Map(districts.map((d) => [d.id, d.stateId]));
    const stateRegion = new Map(states.map((s) => [s.id, s.regionId]));

    const cityNode = (c: (typeof cities)[number]) => {
      const district = c.districtId;
      const state = district ? districtState.get(district) : undefined;
      const region = state ? stateRegion.get(state) : undefined;
      const up = { city: c.id, district, state, region };
      const coveredCity = national || (myRank <= rank('CITY') && ((me.scopeLevel === 'CITY' && mine.has(c.id)) || (me.scopeLevel === 'DISTRICT' && !!district && mine.has(district)) || (me.scopeLevel === 'STATE' && !!state && mine.has(state)) || (me.scopeLevel === 'ZONE' && !!region && mine.has(region))));
      const cityAreas = areas
        .filter((a) => a.cityId === c.id)
        .map((a) => {
          const covered = coveredCity || (me.scopeLevel === 'AREA' && mine.has(a.id));
          const apins = pins.filter((p) => p.zoneId === a.id && (covered || pinOk(p, { ...up, area: a.id })));
          return { id: a.id, name: a.name, isActive: a.isActive, covered, canEdit: canEdit('AREA', covered), canAddPincodes: canEdit('PINCODE', covered), stores: storesInArea.get(a.id) ?? 0, team: teamAt('AREA', a.id), pincodes: apins.map((p) => ({ code: p.code, serviceable: p.serviceable, covered: covered || pinOk(p, { ...up, area: a.id }), team: teamAt('PINCODE', p.code) })) };
        })
        .filter((a) => a.covered || a.pincodes.length);
      const loose = pins.filter((p) => p.cityId === c.id && !p.zoneId && (coveredCity || pinOk(p, up)));
      return {
        id: c.id,
        name: c.name,
        isActive: c.isActive,
        covered: coveredCity,
        canEdit: canEdit('CITY', coveredCity),
        canAddAreas: canEdit('AREA', coveredCity),
        stores: storesInCity.get(c.id) ?? 0,
        riders: ridersInCity.get(c.id) ?? 0,
        team: teamAt('CITY', c.id),
        areas: cityAreas,
        pincodes: loose.map((p) => ({ code: p.code, serviceable: p.serviceable, covered: coveredCity || pinOk(p, up), team: teamAt('PINCODE', p.code) })),
      };
    };
    const visibleCity = (n: ReturnType<typeof cityNode>) => n.covered || n.areas.length > 0 || n.pincodes.length > 0;

    const sum = <T extends { stores: number; riders: number }>(xs: T[]) => ({ stores: xs.reduce((s, x) => s + x.stores, 0), riders: xs.reduce((s, x) => s + x.riders, 0) });
    const districtNode = (d: (typeof districts)[number]) => {
      const state = d.stateId;
      const region = stateRegion.get(state);
      const covered = national || (me.scopeLevel === 'DISTRICT' && mine.has(d.id)) || (me.scopeLevel === 'STATE' && mine.has(state)) || (me.scopeLevel === 'ZONE' && !!region && mine.has(region));
      const cs = cities.filter((c) => c.districtId === d.id).map(cityNode).filter(visibleCity);
      return { id: d.id, name: d.name, isActive: d.isActive, covered, canEdit: canEdit('DISTRICT', covered), canAddCities: canEdit('CITY', covered), team: teamAt('DISTRICT', d.id), ...sum(cs), cities: cs };
    };
    const stateNode = (s: (typeof states)[number]) => {
      const covered = national || (me.scopeLevel === 'STATE' && mine.has(s.id)) || (me.scopeLevel === 'ZONE' && mine.has(s.regionId));
      const ds = districts.filter((d) => d.stateId === s.id).map(districtNode).filter((d) => d.covered || d.cities.length);
      return { id: s.id, name: s.name, code: s.code, isActive: s.isActive, covered, canEdit: canEdit('STATE', covered), canAddDistricts: canEdit('DISTRICT', covered), team: teamAt('STATE', s.id), ...sum(ds), districts: ds };
    };
    const zones = regions
      .map((r) => {
        const covered = national || (me.scopeLevel === 'ZONE' && mine.has(r.id));
        const ss = states.filter((s) => s.regionId === r.id).map(stateNode).filter((s) => s.covered || s.districts.length);
        return { id: r.id, name: r.name, isActive: r.isActive, covered, canEdit: canEdit('ZONE', covered), canAddStates: canEdit('STATE', covered), team: teamAt('ZONE', r.id), ...sum(ss), states: ss };
      })
      .filter((z) => z.covered || z.states.length);
    const unplaced = national ? cities.filter((c) => !c.districtId).map(cityNode) : [];
    return { me: { level: me.scopeLevel, canAddZones: national && ROLES.MANAGE_GEO.includes(me.role) }, zones, unplacedCities: unplaced };
  }

  // ------------------------------------------------------------------ zones / states / districts

  private async assertCanAdd(me: AdminContext, child: GeoLevel, parent?: { level: GeoLevel; id: string }) {
    if (me.scopeLevel === 'NATIONAL') return;
    if (rank(child) <= rank(me.scopeLevel)) throw new ApiError(HttpStatus.FORBIDDEN, 'ABOVE_YOUR_LEVEL', `You cannot add a ${child.toLowerCase()}: it is not below your level`);
    if (parent) await assertWithin(this.prisma, me, parent.level, [parent.id], 'That place');
  }

  private async assertCanEdit(me: AdminContext, level: GeoLevel, id: string) {
    if (me.scopeLevel === 'NATIONAL') return;
    if (rank(level) <= rank(me.scopeLevel)) throw new ApiError(HttpStatus.FORBIDDEN, 'ABOVE_YOUR_LEVEL', `Only someone above you can change a ${level.toLowerCase()} at your level`);
    await assertWithin(this.prisma, me, level, [id]);
  }

  async addZone(name: string, me: AdminContext, ctx: Ctx) {
    await this.assertCanAdd(me, 'ZONE');
    if (await this.prisma.region.findFirst({ where: { name: { equals: name, mode: 'insensitive' } } })) throw new ApiError(HttpStatus.CONFLICT, 'ZONE_EXISTS', `${name} already exists`);
    const z = await this.prisma.region.create({ data: { name } });
    await this.audit.log({ actorUserId: me.userId, actorType: 'ADMIN', entity: 'Region', entityId: z.id, action: 'CREATE', after: { name }, ip: ctx.ip });
    return { id: z.id };
  }

  async updateZone(id: string, patch: { name?: string; isActive?: boolean }, me: AdminContext, ctx: Ctx) {
    await this.assertCanEdit(me, 'ZONE', id);
    const before = await this.prisma.region.findUnique({ where: { id } });
    if (!before) throw new ApiError(HttpStatus.NOT_FOUND, 'ZONE_NOT_FOUND', 'Zone not found');
    await this.prisma.region.update({ where: { id }, data: patch });
    await this.audit.log({ actorUserId: me.userId, actorType: 'ADMIN', entity: 'Region', entityId: id, action: 'UPDATE', before: { name: before.name, isActive: before.isActive }, after: patch, ip: ctx.ip });
    return { id, ...patch };
  }

  async addState(input: { name: string; code: string; regionId: string }, me: AdminContext, ctx: Ctx) {
    await this.assertCanAdd(me, 'STATE', { level: 'ZONE', id: input.regionId });
    if (!(await this.prisma.region.findUnique({ where: { id: input.regionId } }))) throw new ApiError(HttpStatus.NOT_FOUND, 'ZONE_NOT_FOUND', 'Zone not found');
    const dup = await this.prisma.geoState.findFirst({ where: { OR: [{ name: { equals: input.name, mode: 'insensitive' } }, { code: input.code }] } });
    if (dup) throw new ApiError(HttpStatus.CONFLICT, 'STATE_EXISTS', `${dup.name} (${dup.code}) already exists`);
    const s = await this.prisma.geoState.create({ data: input });
    await this.audit.log({ actorUserId: me.userId, actorType: 'ADMIN', entity: 'GeoState', entityId: s.id, action: 'CREATE', after: input, ip: ctx.ip });
    return { id: s.id };
  }

  /** Rename, switch off, or move a state to another zone (moving needs both zones inside the admin's area). */
  async updateState(id: string, patch: { name?: string; isActive?: boolean; regionId?: string }, me: AdminContext, ctx: Ctx) {
    await this.assertCanEdit(me, 'STATE', id);
    if (patch.regionId) await this.assertCanAdd(me, 'STATE', { level: 'ZONE', id: patch.regionId });
    const before = await this.prisma.geoState.findUnique({ where: { id } });
    if (!before) throw new ApiError(HttpStatus.NOT_FOUND, 'STATE_NOT_FOUND', 'State not found');
    await this.prisma.geoState.update({ where: { id }, data: patch });
    if (patch.name && patch.name !== before.name) await this.prisma.city.updateMany({ where: { state: before.name }, data: { state: patch.name } });
    await this.audit.log({ actorUserId: me.userId, actorType: 'ADMIN', entity: 'GeoState', entityId: id, action: 'UPDATE', before: { name: before.name, isActive: before.isActive, regionId: before.regionId }, after: patch, ip: ctx.ip });
    if (patch.regionId) await refreshAdminScopes(this.prisma);
    return { id, ...patch };
  }

  async addDistrict(input: { name: string; stateId: string }, me: AdminContext, ctx: Ctx) {
    await this.assertCanAdd(me, 'DISTRICT', { level: 'STATE', id: input.stateId });
    if (!(await this.prisma.geoState.findUnique({ where: { id: input.stateId } }))) throw new ApiError(HttpStatus.NOT_FOUND, 'STATE_NOT_FOUND', 'State not found');
    const dup = await this.prisma.district.findFirst({ where: { stateId: input.stateId, name: { equals: input.name, mode: 'insensitive' } } });
    if (dup) throw new ApiError(HttpStatus.CONFLICT, 'DISTRICT_EXISTS', `${dup.name} already exists in this state`);
    const d = await this.prisma.district.create({ data: input });
    await this.audit.log({ actorUserId: me.userId, actorType: 'ADMIN', entity: 'District', entityId: d.id, action: 'CREATE', after: input, ip: ctx.ip });
    return { id: d.id };
  }

  async updateDistrict(id: string, patch: { name?: string; isActive?: boolean }, me: AdminContext, ctx: Ctx) {
    await this.assertCanEdit(me, 'DISTRICT', id);
    const before = await this.prisma.district.findUnique({ where: { id } });
    if (!before) throw new ApiError(HttpStatus.NOT_FOUND, 'DISTRICT_NOT_FOUND', 'District not found');
    await this.prisma.district.update({ where: { id }, data: patch });
    await this.audit.log({ actorUserId: me.userId, actorType: 'ADMIN', entity: 'District', entityId: id, action: 'UPDATE', before: { name: before.name, isActive: before.isActive }, after: patch, ip: ctx.ip });
    return { id, ...patch };
  }

  // ------------------------------------------------------------------ roles & permissions table

  /** Every role: its level of the map, what it may do, and whom it may add (for the console's permissions page). */
  permissions(me: AdminContext) {
    const myRank = rank(me.scopeLevel);
    const canGrant = (r: AdminRole) => {
      if (!ROLES.MANAGE_TEAM.includes(me.role)) return false;
      if (SENIOR_ROLES.includes(r)) return me.role === 'FOUNDER';
      if (me.scopeLevel === 'NATIONAL') return true;
      const l = ROLE_LEVEL[r];
      return l ? rank(l) > myRank : FIELD_ROLES.includes(r);
    };
    const levelOf = (r: AdminRole): GeoLevel | 'ANY' => (SENIOR_ROLES.includes(r) ? 'NATIONAL' : (ROLE_LEVEL[r] ?? 'ANY'));
    const adds = (r: AdminRole) => {
      if (!ROLES.MANAGE_TEAM.includes(r)) return [];
      if (SENIOR_ROLES.includes(r)) return r === 'FOUNDER' ? ['everyone'] : ['everyone except founders and heads of ops'];
      const l = ROLE_LEVEL[r]!;
      return [...GEO_ROLES.filter((g) => rank(ROLE_LEVEL[g]!) > rank(l)), ...FIELD_ROLES].map((x) => x.replace(/_/g, ' ').toLowerCase());
    };
    return {
      levels: LEVELS,
      permissions: (Object.keys(PERMISSION_LABELS) as Permission[]).map((p) => ({ key: p, label: PERMISSION_LABELS[p] })),
      roles: ROLE_ORDER.map((r) => ({ role: r, level: levelOf(r), isAreaRole: GEO_ROLES.includes(r), permissions: permissionsOf(r), canAdd: adds(r), youCanGrant: canGrant(r) })),
    };
  }
}
