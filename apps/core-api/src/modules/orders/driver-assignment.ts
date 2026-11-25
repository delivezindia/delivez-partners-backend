import type { DeliveryTaskStatus, RiderStatus } from '@delivez/db';

/** Lists the hub's driver assignment screen shows. */
export const ASSIGNMENT_TABS = ['UNASSIGNED', 'ASSIGNED', 'ON_THE_WAY', 'DONE', 'ALL'] as const;
export type AssignmentTab = (typeof ASSIGNMENT_TABS)[number];

export const TAB_STATUSES: Record<Exclude<AssignmentTab, 'ALL'>, DeliveryTaskStatus[]> = {
  UNASSIGNED: ['CREATED', 'SEARCHING_RIDER'],
  ASSIGNED: ['ASSIGNED', 'EN_ROUTE_TO_PICKUP', 'ARRIVED_AT_PICKUP', 'WAITING_AT_PICKUP'],
  ON_THE_WAY: ['PICKED_UP', 'EN_ROUTE_TO_DROP', 'ARRIVED_AT_DROP'],
  DONE: ['DELIVERED', 'FAILED', 'CANCELLED', 'RETURNED_TO_STORE'],
};

/** A driver is carrying this task (it counts towards their load). */
export const OPEN_WITH_RIDER: DeliveryTaskStatus[] = [...TAB_STATUSES.ASSIGNED, ...TAB_STATUSES.ON_THE_WAY];

export type AssignmentAction = 'ASSIGN' | 'REASSIGN' | 'UNASSIGN';

/** Why this action can't be done on a task in this state; null when it can. The driver can change until the pickup. */
export function actionBlocked(action: AssignmentAction, status: DeliveryTaskStatus, hasRider: boolean): string | null {
  const text = status.toLowerCase().replace(/_/g, ' ');
  if (action === 'ASSIGN') {
    if (hasRider || !TAB_STATUSES.UNASSIGNED.includes(status)) return TAB_STATUSES.DONE.includes(status) ? `This delivery is ${text}` : 'This delivery already has a driver; change the driver instead';
    return null;
  }
  if (TAB_STATUSES.DONE.includes(status)) return `This delivery is ${text}`;
  if (TAB_STATUSES.ON_THE_WAY.includes(status)) return 'The driver has already picked up the order';
  if (!hasRider) return 'This delivery has no driver yet';
  return null;
}

/** Why this driver can't be given deliveries; null when they can. Offline drivers can (they see it when they open the app). */
export function riderBlocked(r: { status: RiderStatus; pausedAt: Date | null; suspendedAt: Date | null }): string | null {
  if (r.status === 'SUSPENDED' || r.suspendedAt) return 'This driver is suspended';
  if (r.status === 'ONBOARDING') return 'This driver is not approved yet';
  if (r.pausedAt) return 'This driver is paused by ops';
  return null;
}

/** Straight-line km between two points. */
export function distanceKm(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(rad(bLat - aLat) / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(rad(bLng - aLng) / 2) ** 2;
  return Math.round(6371 * 2 * Math.asin(Math.sqrt(h)) * 10) / 10;
}

/** Rough minutes for a bike to cover this distance in city traffic (20 km/h, 3 minutes minimum). */
export const etaMinutes = (km: number) => Math.max(3, Math.round((km / 20) * 60));
