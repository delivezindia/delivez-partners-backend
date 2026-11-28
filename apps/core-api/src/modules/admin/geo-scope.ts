import { HttpStatus } from '@nestjs/common';
import type { AdminRole, GeoLevel, Prisma, PrismaClient } from '@delivez/db';
import { ApiError } from '../../common/api-exception.filter';

/**
 * Admin areas of work. The map, top down: Zone → State → District → City → Area → PIN code.
 * An admin's area is a level plus the ids at that level; from it the API keeps three derived lists on admin_users
 * (cityIds / areaIds / pincodes) that every screen filters by. Empty cityIds = the whole country.
 */

export const LEVELS: GeoLevel[] = ['NATIONAL', 'ZONE', 'STATE', 'DISTRICT', 'CITY', 'AREA', 'PINCODE'];
export const rank = (l: GeoLevel) => LEVELS.indexOf(l);

/** Area-manager roles always work at exactly this level. */
export const ROLE_LEVEL: Partial<Record<AdminRole, GeoLevel>> = {
  ZONE_HEAD: 'ZONE',
  STATE_HEAD: 'STATE',
  DISTRICT_MANAGER: 'DISTRICT',
  AREA_MANAGER: 'AREA',
  PINCODE_EXECUTIVE: 'PINCODE',
};
export const GEO_ROLES = Object.keys(ROLE_LEVEL) as AdminRole[];
/** Roles an area manager may give to people inside their area (besides the area roles below their own). */
export const FIELD_ROLES: AdminRole[] = ['DISPATCHER', 'SUPPORT', 'ACCOUNT_MANAGER'];

/** Matches nothing: used when an area has no cities yet, so "empty" never means "everywhere". */
export const NO_MATCH = '00000000-0000-0000-0000-000000000000';

export interface ScopeLike {
  cityIds: string[];
  areaIds?: string[];
  pincodes?: string[];
}
export const EVERYWHERE: ScopeLike = { cityIds: [], areaIds: [], pincodes: [] };
/** An admin's area of work, or (older callers) just its city ids. */
export type Area = ScopeLike | string[];
export const asScope = (a: Area): ScopeLike => (Array.isArray(a) ? { cityIds: a } : a);

type Db = Pick<PrismaClient, 'city' | 'zone' | 'pincode' | 'district' | 'geoState' | 'region' | 'adminUser'>;

/** The cities / areas / PIN codes an area of work covers. */
export async function resolveScope(db: Db, level: GeoLevel, ids: string[]): Promise<Required<ScopeLike>> {
  if (level === 'NATIONAL') return { cityIds: [], areaIds: [], pincodes: [] };
  let cityIds: string[] = [];
  let areaIds: string[] = [];
  let pincodes: string[] = [];
  const cityWhere: Record<string, Prisma.CityWhereInput> = {
    ZONE: { district: { state: { regionId: { in: ids } } } },
    STATE: { district: { stateId: { in: ids } } },
    DISTRICT: { districtId: { in: ids } },
    CITY: { id: { in: ids } },
  };
  if (cityWhere[level]) {
    cityIds = (await db.city.findMany({ where: cityWhere[level], select: { id: true } })).map((c) => c.id);
  } else if (level === 'AREA') {
    const areas = await db.zone.findMany({ where: { id: { in: ids } }, select: { id: true, cityId: true } });
    cityIds = [...new Set(areas.map((a) => a.cityId))];
    areaIds = areas.map((a) => a.id);
    pincodes = (await db.pincode.findMany({ where: { zoneId: { in: areaIds } }, select: { code: true } })).map((p) => p.code);
    if (!areaIds.length) areaIds = [NO_MATCH];
  } else if (level === 'PINCODE') {
    const rows = await db.pincode.findMany({ where: { code: { in: ids } }, select: { code: true, cityId: true } });
    cityIds = [...new Set(rows.map((r) => r.cityId))];
    pincodes = rows.length ? rows.map((r) => r.code) : [NO_MATCH];
  }
  return { cityIds: cityIds.length ? cityIds : [NO_MATCH], areaIds, pincodes };
}

/** Recomputes the derived lists for every admin with an area of work (after the map or a person's area changes). */
export async function refreshAdminScopes(db: Db, onlyIds?: string[]) {
  const admins = await db.adminUser.findMany({ where: { scopeLevel: { not: 'NATIONAL' }, ...(onlyIds && { id: { in: onlyIds } }) }, select: { id: true, scopeLevel: true, scopeIds: true } });
  for (const a of admins) {
    const s = await resolveScope(db, a.scopeLevel, a.scopeIds);
    await db.adminUser.update({ where: { id: a.id }, data: s });
  }
}

/** Where in the map a place sits: its own id plus every level above it. */
export async function pathOf(db: Db, level: GeoLevel, id: string): Promise<Partial<Record<GeoLevel, string>>> {
  const p: Partial<Record<GeoLevel, string>> = { [level]: id };
  let cityId: string | null = null;
  let districtId: string | null = null;
  let stateId: string | null = null;
  if (level === 'PINCODE') {
    const pin = await db.pincode.findUnique({ where: { code: id }, select: { cityId: true, zoneId: true } });
    if (!pin) return p;
    if (pin.zoneId) p.AREA = pin.zoneId;
    cityId = pin.cityId;
  } else if (level === 'AREA') {
    cityId = (await db.zone.findUnique({ where: { id }, select: { cityId: true } }))?.cityId ?? null;
  } else if (level === 'CITY') cityId = id;
  else if (level === 'DISTRICT') districtId = id;
  else if (level === 'STATE') stateId = id;
  if (cityId) {
    p.CITY = cityId;
    districtId = (await db.city.findUnique({ where: { id: cityId }, select: { districtId: true } }))?.districtId ?? null;
  }
  if (districtId) {
    p.DISTRICT = districtId;
    stateId = (await db.district.findUnique({ where: { id: districtId }, select: { stateId: true } }))?.stateId ?? null;
  }
  if (stateId) {
    p.STATE = stateId;
    const regionId = (await db.geoState.findUnique({ where: { id: stateId }, select: { regionId: true } }))?.regionId;
    if (regionId) p.ZONE = regionId;
  }
  return p;
}

export interface AreaOfWork {
  scopeLevel: GeoLevel;
  scopeIds: string[];
}

/** True when every place (level + ids) lies inside `me`'s area (the same level counts as inside). */
export async function isWithin(db: Db, me: AreaOfWork, level: GeoLevel, ids: string[]): Promise<boolean> {
  if (me.scopeLevel === 'NATIONAL') return true;
  if (level === 'NATIONAL' || rank(level) < rank(me.scopeLevel)) return false;
  for (const id of ids) {
    const at = (await pathOf(db, level, id))[me.scopeLevel];
    if (!at || !me.scopeIds.includes(at)) return false;
  }
  return true;
}

export async function assertWithin(db: Db, me: AreaOfWork, level: GeoLevel, ids: string[], what = 'This place') {
  if (!(await isWithin(db, me, level, ids))) throw new ApiError(HttpStatus.FORBIDDEN, 'OUTSIDE_YOUR_AREA', `${what} is outside your area of work`);
}

/** "South zone", "Karnataka", "Bengaluru district", "Indiranagar (Bengaluru)", "PIN 560038, 560008". */
export async function describeScope(db: Db, level: GeoLevel, ids: string[]): Promise<string> {
  if (level === 'NATIONAL') return 'All of India';
  const names = await namesOf(db, level, ids);
  const list = names.join(', ') || 'nothing yet';
  return level === 'ZONE' ? `${list} zone` : level === 'DISTRICT' ? `${list} district` : level === 'PINCODE' ? `PIN ${list}` : list;
}

export async function namesOf(db: Db, level: GeoLevel, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  switch (level) {
    case 'ZONE':
      return (await db.region.findMany({ where: { id: { in: ids } }, select: { name: true } })).map((r) => r.name);
    case 'STATE':
      return (await db.geoState.findMany({ where: { id: { in: ids } }, select: { name: true } })).map((r) => r.name);
    case 'DISTRICT':
      return (await db.district.findMany({ where: { id: { in: ids } }, select: { name: true } })).map((r) => r.name);
    case 'CITY':
      return (await db.city.findMany({ where: { id: { in: ids } }, select: { name: true } })).map((r) => r.name);
    case 'AREA':
      return (await db.zone.findMany({ where: { id: { in: ids } }, select: { name: true, city: { select: { name: true } } } })).map((r) => `${r.name} (${r.city.name})`);
    case 'PINCODE':
      return ids;
    default:
      return [];
  }
}

/** Stores an admin may see: the cities of their area, narrowed to their areas / PIN codes for area-level admins. */
export function storeFilter(s: ScopeLike): Prisma.StoreWhereInput {
  const w: Prisma.StoreWhereInput = {};
  if (s.cityIds.length) w.cityId = { in: s.cityIds };
  const fine: Prisma.StoreWhereInput[] = [];
  if (s.areaIds?.length) fine.push({ zoneId: { in: s.areaIds } });
  if (s.pincodes?.length) fine.push({ pincode: { in: s.pincodes } });
  if (fine.length) w.OR = fine;
  return w;
}

export const isScoped = (s: ScopeLike) => s.cityIds.length > 0;

/** Whether one store is inside the admin's area. */
export function storeInScope(s: ScopeLike, store: { cityId: string | null; zoneId?: string | null; pincode?: string | null }): boolean {
  if (!s.cityIds.length) return true;
  if (!store.cityId || !s.cityIds.includes(store.cityId)) return false;
  const fine = !!(s.areaIds?.length || s.pincodes?.length);
  if (!fine) return true;
  return (!!store.zoneId && !!s.areaIds?.includes(store.zoneId)) || (!!store.pincode && !!s.pincodes?.includes(store.pincode));
}
