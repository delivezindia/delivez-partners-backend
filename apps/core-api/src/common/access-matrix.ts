// Who can reach every API route, read from the decorators Nest itself uses (so it cannot drift from the code):
// @Public, @Apps, @UseGuards, @AdminRoles and @PartnerRoles. Used by access-matrix.spec.ts, which checks the rules
// and keeps docs/ACCESS_MATRIX.md up to date.
import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, MODULE_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ROLES, PERMISSION_LABELS, type Permission } from '../modules/admin/admin.guard';

export interface RouteAccess {
  method: string;
  path: string; // as called, with the /v1 prefix
  handler: string; // Controller.method
  public: boolean;
  apps: string[] | null; // null = a token from any app
  guards: string[];
  adminRoles: string[] | null; // null on an admin route = the AdminGuard default, ROLES.READ
  partnerRoles: string[] | null; // null on a shop route = any member of the shop
}

type Ctor = { name: string; prototype: Record<string, unknown> };
const meta = <T>(key: string, ...targets: object[]): T | undefined => {
  for (const t of targets) {
    const v = Reflect.getMetadata(key, t);
    if (v !== undefined) return v as T;
  }
  return undefined;
};
const join = (...parts: (string | undefined)[]) =>
  '/' + parts.flatMap((p) => (p ?? '').split('/')).filter(Boolean).join('/');

/** Every controller reachable from the root module, through static and dynamic imports. */
export function controllersOf(root: unknown): Ctor[] {
  const seen = new Set<unknown>();
  const found = new Set<Ctor>();
  const walk = (m: any) => {
    if (!m || seen.has(m) || m instanceof Promise) return;
    seen.add(m);
    const mod = m.module ?? m;
    for (const c of [...(Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, mod) ?? []), ...(m.controllers ?? [])]) found.add(c);
    for (const i of [...(Reflect.getMetadata(MODULE_METADATA.IMPORTS, mod) ?? []), ...(m.imports ?? [])]) walk(i);
  };
  walk(root);
  return [...found];
}

export function routesOf(controllers: Ctor[], prefix = 'v1'): RouteAccess[] {
  const rows: RouteAccess[] = [];
  for (const c of controllers) {
    const bases: string[] = [meta<string | string[]>(PATH_METADATA, c) ?? ''].flat();
    const classGuards = (meta<{ name: string }[]>(GUARDS_METADATA, c) ?? []).map((g) => g.name);
    for (const name of Object.getOwnPropertyNames(c.prototype)) {
      const h = c.prototype[name];
      if (name === 'constructor' || typeof h !== 'function') continue;
      const m = Reflect.getMetadata(METHOD_METADATA, h) as RequestMethod | undefined;
      if (m === undefined) continue;
      const paths: string[] = [meta<string | string[]>(PATH_METADATA, h) ?? ''].flat();
      for (const base of bases)
        for (const p of paths)
          rows.push({
            method: RequestMethod[m],
            path: join(prefix, base, p),
            handler: `${c.name}.${name}`,
            public: !!meta<boolean>('isPublic', h, c),
            apps: meta<string[]>('allowedApps', h, c) ?? null,
            guards: [...classGuards, ...(meta<{ name: string }[]>(GUARDS_METADATA, h) ?? []).map((g) => g.name)],
            adminRoles: meta<string[]>('adminRoles', h, c) ?? null,
            partnerRoles: meta<string[]>('partnerRoles', h, c) ?? null,
          });
    }
  }
  return rows.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().join() === [...b].sort().join();
/** The named group a role list is (READ, VERIFY_BANK, …), or null when it is a list of its own. */
export const groupOf = (roles: readonly string[]) =>
  (Object.keys(ROLES) as Permission[]).find((k) => sameSet(ROLES[k], roles)) ?? null;

/** Who may call it, in one cell. */
export function whoCell(r: RouteAccess): string {
  if (r.public) return r.guards.length ? `Public, checked by ${r.guards.join(', ')}` : 'Public';
  const app = r.apps ? r.apps.join(' / ') : 'Any signed-in app';
  if (r.guards.includes('AdminGuard')) {
    const roles = r.adminRoles ?? ROLES.READ;
    const g = groupOf(roles);
    return `${app}: ${g ? `**${g}**${r.adminRoles ? '' : ' (default)'}` : [...roles].sort().join(', ')}`;
  }
  if (r.guards.includes('StoreAccessGuard'))
    return `${app}: ${r.partnerRoles ? [...r.partnerRoles].sort().join(', ') : 'any member of the shop'}`;
  return app;
}

/** docs/ACCESS_MATRIX.md: the role groups, what each admin role may do, and every route. */
export function renderMatrix(rows: RouteAccess[], adminRoles: readonly string[]): string {
  const groups = Object.keys(ROLES) as Permission[];
  const out: string[] = [
    '# API access matrix',
    '',
    'Generated from the route decorators by `apps/core-api/src/common/access-matrix.spec.ts`; do not edit by hand.',
    'After changing who can call a route, run `UPDATE_ACCESS_MATRIX=1 pnpm --filter @delivez/core-api test` and commit this file.',
    '',
    `${rows.length} routes: ${rows.filter((r) => r.public).length} public, ${rows.filter((r) => r.guards.includes('AdminGuard')).length} admin console, ${rows.filter((r) => r.guards.includes('StoreAccessGuard')).length} shop (checked per shop and role), the rest for one signed-in app (customer, rider, partner) or any signed-in user.`,
    '',
    '## Admin role groups',
    '',
    `| Group | What it allows | ${adminRoles.join(' | ')} |`,
    `|---|---|${adminRoles.map(() => ':-:').join('|')}|`,
    ...groups.map((g) => `| ${g} | ${PERMISSION_LABELS[g]} | ${adminRoles.map((r) => (ROLES[g].includes(r as never) ? '✓' : '')).join(' | ')} |`),
    '',
    '## Admin console routes each role can reach',
    '',
    '| Role | Read (GET) | Change |',
    '|---|--:|--:|',
    ...adminRoles.map((role) => {
      const mine = rows.filter((r) => r.guards.includes('AdminGuard') && (r.adminRoles ?? ROLES.READ).includes(role as never));
      return `| ${role} | ${mine.filter((r) => r.method === 'GET').length} | ${mine.filter((r) => r.method !== 'GET').length} |`;
    }),
    '',
    '## Every route',
    '',
    '| Method | Path | Who | Handler |',
    '|---|---|---|---|',
    ...rows.map((r) => `| ${r.method} | \`${r.path}\` | ${whoCell(r)} | ${r.handler} |`),
    '',
  ];
  return out.join('\n');
}
