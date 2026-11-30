import { createHmac, timingSafeEqual } from 'node:crypto';
import type { DeliveryTaskStatus } from '@delivez/db';
import type { OneService } from './dispatch-rules';

/**
 * Delivez One jobs in the rider fleet (pure rules — no database).
 * Courier ("Send It"), Forget Something ("Fetch It") and Return Pickup ("Return It") bookings are paid in the Delivez One
 * app, sent here (POST /v1/integrations/one/jobs) and offered to riders of that app module. Unlike shop orders there is no
 * shop to hand over: the rider confirms the pickup with the sender's code and a photo, and delivers with the receiver's code.
 */

export type OneParcel = { ref?: string; description?: string; weightKg?: number; fragile?: boolean; declaredValue?: number };
export type OneItem = { name: string; qty: number; description?: string; serialRequired?: boolean };
export type OneGift = { occasion?: string; message?: string; surprise?: boolean; anonymous?: boolean; greetingCard?: boolean };
export type OneDetails = {
  parcels?: OneParcel[];
  gift?: OneGift;
  items?: OneItem[];
  authorizedContact?: { name: string; phone?: string };
  returnRef?: string;
  returnType?: string;
  destinationType?: string;
  contactlessAllowed?: boolean;
  safeDropAllowed?: boolean;
};

export type ParcelCheck = { index: number; condition: 'OK' | 'DAMAGED'; weightKg?: number };
export type ItemCheck = { index: number; status: 'OK' | 'MISSING' | 'DAMAGED'; serial?: string };
export type OnePickup = { code: string; photoKey: string; handedOverBy?: string; parcels?: ParcelCheck[]; items?: ItemCheck[]; returnRef?: string; note?: string };

/** Wrong codes allowed before the code is locked and ops must help. */
export const MAX_CODE_ATTEMPTS = 5;

/** What a rider may report from each status on a Delivez One job (pickup itself is POST one-pickup). */
export const ONE_NEXT: Partial<Record<DeliveryTaskStatus, string[]>> = {
  ASSIGNED: ['EN_ROUTE_TO_PICKUP', 'ARRIVED_AT_PICKUP', 'FAILED'],
  EN_ROUTE_TO_PICKUP: ['ARRIVED_AT_PICKUP', 'FAILED'],
  ARRIVED_AT_PICKUP: ['PICKED_UP', 'FAILED'],
  PICKED_UP: ['EN_ROUTE_TO_DROP', 'FAILED'],
  EN_ROUTE_TO_DROP: ['ARRIVED_AT_DROP', 'DELIVERED', 'FAILED'],
  ARRIVED_AT_DROP: ['DELIVERED', 'FAILED'],
};

/** Booked weight + 20% + 0.5 kg; heavier parcels need a new quote (the sender pays the difference). */
export const weightOk = (declared: number | undefined, measured: number | undefined) => declared == null || measured == null || measured <= declared * 1.2 + 0.5;

const norm = (s: string) => s.replace(/[\s-]/g, '').toUpperCase();

/** Null when the pickup can be confirmed; otherwise what is missing (shown to the rider as it is). */
export function pickupBlocker(service: OneService, d: OneDetails, p: OnePickup): string | null {
  if (!p.photoKey) return 'Take a photo of what you are collecting';
  if (service === 'COURIER') {
    const parcels = d.parcels?.length ? d.parcels : [{}];
    for (let i = 0; i < parcels.length; i++) {
      const c = p.parcels?.find((x) => x.index === i);
      if (!c) return `Check parcel ${i + 1} of ${parcels.length} (condition${parcels[i].weightKg != null ? ' and weight' : ''})`;
      if (c.condition === 'DAMAGED') return `Parcel ${i + 1} is damaged — don't take it. Report it (FAILED, reason: damaged) so support can call the sender`;
      if (!weightOk(parcels[i].weightKg, c.weightKg)) return `Parcel ${i + 1} weighs ${c.weightKg} kg, booked as ${parcels[i].weightKg} kg — ask the sender to update the booking first`;
    }
  }
  if (service === 'FORGOT_SOMETHING') {
    if (!p.handedOverBy?.trim()) return 'Enter the name of the person handing the items over';
    const items = d.items?.length ? d.items : [{ name: 'Item', qty: 1 }];
    for (let i = 0; i < items.length; i++) {
      const c = p.items?.find((x) => x.index === i);
      if (!c) return `Check ${items[i].name} (${i + 1} of ${items.length})`;
      if (c.status === 'MISSING') return `${items[i].name} is missing — call the customer before you leave`;
      if (items[i].serialRequired && !c.serial?.trim()) return `Note the serial number of ${items[i].name}`;
    }
  }
  if (service === 'RETURN_PICKUP') {
    if (d.returnRef && (!p.returnRef || norm(p.returnRef) !== norm(d.returnRef))) return p.returnRef ? 'This return reference does not match the booking — check the label' : 'Scan or type the return reference (Return ID / AWB) on the parcel';
    const items = d.items?.length ? d.items : [{ name: 'Return item', qty: 1 }];
    for (let i = 0; i < items.length; i++) {
      const c = p.items?.find((x) => x.index === i);
      if (!c) return `Check ${items[i].name} (${i + 1} of ${items.length})`;
      if (c.status === 'MISSING') return `${items[i].name} is missing — the customer must hand over every item being returned`;
    }
  }
  return null;
}

export type OneHandover = 'IN_PERSON' | 'CONTACTLESS' | 'SAFE_DROP';

/** Handover modes allowed at the drop. Cash jobs, fragile parcels and returns are always handed over in person. */
export function oneHandoverModes(service: OneService, d: OneDetails, cod: boolean): OneHandover[] {
  const modes: OneHandover[] = ['IN_PERSON'];
  if (cod || service === 'RETURN_PICKUP') return modes;
  if (d.contactlessAllowed !== false) modes.push('CONTACTLESS');
  if (d.safeDropAllowed && !d.parcels?.some((p) => p.fragile) && !d.gift?.surprise) modes.push('SAFE_DROP');
  return modes;
}

/** What the drop needs: the receiver's code; a surprise gift is proved with a photo and the receiver's name instead. */
export function dropProof(service: OneService, d: OneDetails, mode: OneHandover) {
  const surprise = service === 'COURIER' && !!d.gift?.surprise;
  return {
    code: !surprise && mode !== 'SAFE_DROP',
    photo: surprise || mode !== 'IN_PERSON',
    receivedBy: surprise,
    place: mode === 'SAFE_DROP',
  };
}

/** Status names the Delivez One booking tables use, per service. */
export function oneBookingStatus(service: OneService, event: string): string | null {
  const map: Record<OneService, Record<string, string>> = {
    COURIER: { ASSIGNED: 'PICKUP_ASSIGNED', UNASSIGNED: 'CONFIRMED', PICKED_UP: 'PICKED_UP', IN_TRANSIT: 'IN_TRANSIT', ARRIVED_AT_DROP: 'IN_TRANSIT', DELIVERED: 'DELIVERED', FAILED: 'DELIVERY_FAILED', CANCELLED: 'CANCELLED' },
    FORGOT_SOMETHING: { ASSIGNED: 'PARTNER_ASSIGNED', UNASSIGNED: 'CONFIRMED', ARRIVED_AT_PICKUP: 'PICKUP_IN_PROGRESS', PICKED_UP: 'PICKED_UP', IN_TRANSIT: 'IN_TRANSIT', ARRIVED_AT_DROP: 'IN_TRANSIT', DELIVERED: 'DELIVERED', FAILED: 'DELIVERY_FAILED', CANCELLED: 'CANCELLED' },
    RETURN_PICKUP: { ASSIGNED: 'PARTNER_ON_THE_WAY', UNASSIGNED: 'CONFIRMED', ARRIVED_AT_PICKUP: 'ARRIVED_AT_PICKUP', PICKED_UP: 'PICKED_UP', IN_TRANSIT: 'IN_TRANSIT', ARRIVED_AT_DROP: 'AT_DESTINATION', DELIVERED: 'DELIVERED', FAILED: 'DELIVERY_FAILED', CANCELLED: 'CANCELLED' },
  };
  return map[service][event] ?? null;
}

/** Task status → the event sent to Delivez One. */
export const TASK_EVENT: Partial<Record<DeliveryTaskStatus, string>> = {
  ASSIGNED: 'ASSIGNED',
  EN_ROUTE_TO_PICKUP: 'EN_ROUTE_TO_PICKUP',
  ARRIVED_AT_PICKUP: 'ARRIVED_AT_PICKUP',
  PICKED_UP: 'PICKED_UP',
  EN_ROUTE_TO_DROP: 'IN_TRANSIT',
  ARRIVED_AT_DROP: 'ARRIVED_AT_DROP',
  DELIVERED: 'DELIVERED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
};

// ------------------------------------------------------------------ server-to-server signature
/** HMAC-SHA256 over "<timestamp>.<raw body>", hex. Both servers share ONE_BRIDGE_SECRET. */
export const bridgeSignature = (secret: string, timestamp: string, rawBody: string | Buffer) => createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');

/** Null when the request is genuine and fresh (5 minutes either way); otherwise why not. */
export function bridgeBlocker(secret: string | undefined, timestamp: string | undefined, signature: string | undefined, rawBody: Buffer | undefined, now = Date.now()): string | null {
  if (!secret) return 'ONE_BRIDGE_SECRET is not set on this server';
  if (!timestamp || !signature || !rawBody) return 'Missing signature';
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(now - ts * 1000) > 5 * 60_000) return 'Signature expired';
  const want = Buffer.from(bridgeSignature(secret, timestamp, rawBody), 'hex');
  const got = Buffer.from(signature, 'hex');
  return want.length === got.length && timingSafeEqual(want, got) ? null : 'Bad signature';
}

/** Retry delay for a status update Delivez One didn't accept: 15 s, 30 s, 1 min … up to 30 min. */
export const callbackDelayMs = (attempts: number) => Math.min(30 * 60_000, 15_000 * 2 ** Math.max(0, attempts - 1));
export const CALLBACK_MAX_ATTEMPTS = 20;

/** A 4-digit code (pickup / delivery). */
export const fourDigits = (rand: () => number = Math.random) => String(Math.floor(rand() * 10_000)).padStart(4, '0');
