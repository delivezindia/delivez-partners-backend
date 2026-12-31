import { CanActivate, createParamDecorator, ExecutionContext, HttpStatus, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { AdminRole, GeoLevel } from '@delivez/db';
import { ApiError } from '../../common/api-exception.filter';
import type { ApiRequest } from '../../common/request-context';
import { PrismaService } from '../../prisma/prisma.service';

export interface AdminContext {
  adminId: string;
  userId: string;
  role: AdminRole;
  /** Cities of the admin's area of work. Empty = all cities. */
  cityIds: string[];
  /** Area / PIN-code admins: only stores in these areas or PIN codes (inside cityIds). */
  areaIds: string[];
  pincodes: string[];
  /** The area of work as set on the Team page (level + ids at that level). */
  scopeLevel: GeoLevel;
  scopeIds: string[];
}

// Area managers (one per level of the map). Each sees and acts only inside their own area.
const ZONE: AdminRole = 'ZONE_HEAD';
const STATE: AdminRole = 'STATE_HEAD';
const DISTRICT: AdminRole = 'DISTRICT_MANAGER';
const AREA: AdminRole = 'AREA_MANAGER';
const PIN: AdminRole = 'PINCODE_EXECUTIVE';

const ADMIN_ROLES = 'adminRoles';

/** Restricts an admin route to these roles (plan §4.2). Without it, any active admin may read. */
export const AdminRoles = (...roles: AdminRole[]) => SetMetadata(ADMIN_ROLES, roles);

// Role groups used across the admin console (plan §4.2 role model).
// Area managers' powers shrink level by level: a zone head can do almost everything a regional head can (inside
// the zone); a PIN-code executive watches orders, pauses a store, assigns drivers and answers support.
export const ROLES = {
  READ: ['FOUNDER', 'HEAD_OF_OPS', 'REGIONAL_HEAD', 'CITY_OPS', 'COMPLIANCE', 'FINANCE', 'LEGAL', 'SUPPORT', 'AUDITOR', ZONE, STATE, DISTRICT, AREA, PIN] as AdminRole[],
  VERIFY_DOCUMENTS: ['FOUNDER', 'HEAD_OF_OPS', 'COMPLIANCE', ZONE, STATE] as AdminRole[],
  APPROVE_STORES: ['FOUNDER', 'HEAD_OF_OPS', 'REGIONAL_HEAD', 'CITY_OPS', 'COMPLIANCE', ZONE, STATE, DISTRICT] as AdminRole[],
  SUSPEND_STORES: ['FOUNDER', 'HEAD_OF_OPS', 'REGIONAL_HEAD', 'COMPLIANCE', ZONE, STATE] as AdminRole[],
  REINSTATE_STORES: ['FOUNDER', 'HEAD_OF_OPS', 'REGIONAL_HEAD', ZONE] as AdminRole[],
  /** Day-to-day store control: pause/resume new orders, send notices. */
  OPERATE_STORES: ['FOUNDER', 'HEAD_OF_OPS', 'REGIONAL_HEAD', 'CITY_OPS', ZONE, STATE, DISTRICT, AREA, PIN] as AdminRole[],
  /** Turning a partner's staff login on/off (lost phone, ex-employee). */
  MANAGE_PARTNER_USERS: ['FOUNDER', 'HEAD_OF_OPS', 'REGIONAL_HEAD', 'CITY_OPS', 'SUPPORT', ZONE, STATE, DISTRICT, AREA] as AdminRole[],
  /** Area managers manage only people below them, inside their own area (checked in the service). */
  MANAGE_TEAM: ['FOUNDER', 'HEAD_OF_OPS', ZONE, STATE, DISTRICT, AREA] as AdminRole[],
  /** Area managers add / switch off places only below their own level, inside their area (checked in the service). */
  MANAGE_GEO: ['FOUNDER', 'HEAD_OF_OPS', 'REGIONAL_HEAD', ZONE, STATE, DISTRICT, AREA] as AdminRole[],
  MANAGE_LEGAL: ['FOUNDER', 'LEGAL'] as AdminRole[],
  /** Customer coupons — Delivez pays for them. */
  MANAGE_COUPONS: ['FOUNDER', 'HEAD_OF_OPS', 'FINANCE'] as AdminRole[],
  VIEW_AUDIT: ['FOUNDER', 'HEAD_OF_OPS', 'COMPLIANCE', 'LEGAL', 'AUDITOR'] as AdminRole[],
  /** Rider sign-ups: verify documents, approve / reject, suspend / reinstate riders. */
  MANAGE_RIDERS: ['FOUNDER', 'HEAD_OF_OPS', 'REGIONAL_HEAD', 'CITY_OPS', 'COMPLIANCE', ZONE, STATE, DISTRICT] as AdminRole[],
  /** Shop bank accounts whose name did not match: compare with the bank proof, then verify or send back. */
  VERIFY_BANK: ['FOUNDER', 'HEAD_OF_OPS', 'FINANCE'] as AdminRole[],
  /** Stop a shop's waiting change of payout account (the owner calls support: "that was not me"). */
  CANCEL_BANK_CHANGE: ['FOUNDER', 'HEAD_OF_OPS', 'FINANCE', 'SUPPORT'] as AdminRole[],
  /** A shop's next payout, payout history and statements ("where is my payout?"). */
  VIEW_PAYOUTS: ['FOUNDER', 'HEAD_OF_OPS', 'REGIONAL_HEAD', 'FINANCE', 'SUPPORT', 'AUDITOR'] as AdminRole[],
  /** Customer refunds that failed or are stuck at the gateway ("I never got my money back"). */
  VIEW_REFUNDS: ['FOUNDER', 'HEAD_OF_OPS', 'REGIONAL_HEAD', 'FINANCE', 'SUPPORT', 'AUDITOR'] as AdminRole[],
  /** Send a failed refund again: money leaves Delivez, so finance only. */
  RETRY_REFUNDS: ['FOUNDER', 'HEAD_OF_OPS', 'FINANCE'] as AdminRole[],
  /** Driver assignment, read: every console role plus city dispatchers (who see nothing else). */
  DISPATCH_READ: ['FOUNDER', 'HEAD_OF_OPS', 'REGIONAL_HEAD', 'CITY_OPS', 'COMPLIANCE', 'FINANCE', 'LEGAL', 'SUPPORT', 'AUDITOR', 'DISPATCHER', ZONE, STATE, DISTRICT, AREA, PIN] as AdminRole[],
  /** Driver assignment, change: assign / reassign / unassign drivers. */
  DISPATCH: ['FOUNDER', 'HEAD_OF_OPS', 'REGIONAL_HEAD', 'CITY_OPS', 'DISPATCHER', ZONE, STATE, DISTRICT, AREA, PIN] as AdminRole[],
  /** Support tickets: reply, resolve, refund requests (mirrors SUPPORT_ROLES in support.controller). */
  SUPPORT: ['FOUNDER', 'HEAD_OF_OPS', 'REGIONAL_HEAD', 'CITY_OPS', 'SUPPORT', ZONE, STATE, DISTRICT, AREA, PIN] as AdminRole[],
};
export type Permission = keyof typeof ROLES;

/** What a role may do, in words, for the console (Team page and the permissions table). */
export const PERMISSION_LABELS: Record<Permission, string> = {
  READ: 'See stores, orders, riders, reports',
  VERIFY_DOCUMENTS: 'Verify shop documents',
  APPROVE_STORES: 'Approve shops to go live',
  SUSPEND_STORES: 'Suspend shops',
  REINSTATE_STORES: 'Reinstate suspended shops',
  OPERATE_STORES: 'Pause / resume shops, send notices, cancel orders',
  MANAGE_PARTNER_USERS: 'Switch shop staff logins on / off',
  MANAGE_TEAM: 'Add / edit team members',
  MANAGE_GEO: 'Add / switch off places on the map',
  MANAGE_LEGAL: 'Publish legal documents',
  MANAGE_COUPONS: 'Create customer coupons',
  VIEW_AUDIT: 'Read the audit log',
  MANAGE_RIDERS: 'Approve, suspend riders; vehicles and attendance',
  VERIFY_BANK: 'Check shop bank accounts before payouts',
  CANCEL_BANK_CHANGE: 'Stop a shop\'s change of payout account',
  VIEW_PAYOUTS: 'See a shop\'s payouts and statements',
  VIEW_REFUNDS: 'See customer refunds that failed or are stuck',
  RETRY_REFUNDS: 'Send a failed customer refund again',
  DISPATCH_READ: 'See driver assignment',
  DISPATCH: 'Assign / change / remove drivers',
  SUPPORT: 'Handle support tickets',
};
export const permissionsOf = (role: AdminRole) => (Object.keys(ROLES) as Permission[]).filter((p) => ROLES[p].includes(role));
/** Roles that must be given at least one city. (Dispatchers may have none = driver assignment in every city.) */
export const CITY_BOUND_ROLES: AdminRole[] = [];
/** Roles only a FOUNDER may grant. */
export const SENIOR_ROLES: AdminRole[] = ['FOUNDER', 'HEAD_OF_OPS'];

type AdminRequest = ApiRequest & { admin?: AdminContext };

export const CurrentAdmin = createParamDecorator((_: unknown, ctx: ExecutionContext): AdminContext => {
  return ctx.switchToHttp().getRequest<AdminRequest>().admin!;
});

/** Loads the caller's admin_users row and checks the role list. City scope is checked per store in the service. */
@Injectable()
export class AdminGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AdminRequest>();
    if (!req.user) throw new ApiError(HttpStatus.UNAUTHORIZED, 'AUTH_REQUIRED', 'Please log in');
    const admin = await this.prisma.adminUser.findUnique({ where: { userId: req.user.userId } });
    if (!admin?.isActive) throw new ApiError(HttpStatus.FORBIDDEN, 'NOT_AN_ADMIN', 'This account has no admin access');

    const roles = this.reflector.getAllAndOverride<AdminRole[] | undefined>(ADMIN_ROLES, [context.getHandler(), context.getClass()]) ?? ROLES.READ;
    if (!roles.includes(admin.role)) {
      throw new ApiError(HttpStatus.FORBIDDEN, 'ROLE_NOT_ALLOWED', `Your role (${admin.role}) cannot do this`);
    }
    req.admin = { adminId: admin.id, userId: admin.userId, role: admin.role, cityIds: admin.cityIds, areaIds: admin.areaIds, pincodes: admin.pincodes, scopeLevel: admin.scopeLevel, scopeIds: admin.scopeIds };
    return true;
  }
}
