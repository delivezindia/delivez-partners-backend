import { createHmac, timingSafeEqual } from 'node:crypto';
import type { DeliveryTaskStatus } from '@delivez/db';
import type { OneService } from './dispatch-rules';

/**
 * Delivez One jobs in the rider fleet (pure rules — no database).
 * Courier ("Send It"), Forget Something ("Fetch It"), Return Pickup ("Return It"), Airport Luggage ("Luggage Go") and
 * Confidential ("Vault Doc") bookings are paid in the Delivez One
 * app, sent here (POST /v1/integrations/one/jobs) and offered to riders of that app module. Unlike shop orders there is no
 * shop to hand over: the rider confirms the pickup with the sender's code and a photo, and delivers with the receiver's code.
 */

export type OneParcel = { ref?: string; description?: string; weightKg?: number; fragile?: boolean; declaredValue?: number };
export type OneItem = { name: string; qty: number; description?: string; serialRequired?: boolean };
export type OneGift = { occasion?: string; message?: string; surprise?: boolean; anonymous?: boolean; greetingCard?: boolean };
/** One bag of an Airport Luggage booking (one entry per bag; quantity already expanded). */
export type OneBag = { type?: string; size?: string; weightKg?: number; fragile?: boolean; description?: string };
export type OneFlight = { number?: string; airline?: string; time?: string; airport?: string; terminal?: string; kind?: string };
export type OneEnvelope = { documentType?: string; size?: string; pages?: number; containsOriginals?: boolean; securityLevel?: string };
export type OneRecipient = { name?: string; designation?: string; organisation?: string; idRequired?: boolean };
export type OneDetails = {
  bags?: OneBag[];
  flight?: OneFlight;
  /** e.g. "Home to Airport". */
  luggageService?: string;
  envelope?: OneEnvelope;
  recipient?: OneRecipient;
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
/** Airport Luggage: every bag gets a Delivez tag and a tamper-evident seal at pickup. */
export type BagCheck = { index: number; tag: string; sealNumber: string; condition: 'OK' | 'DAMAGED'; weightKg?: number; note?: string };
/** Confidential: the sealed envelope — seal number and whether it is intact. */
export type EnvelopeCheck = { sealNumber: string; condition: 'INTACT' | 'TAMPERED' };
export type OnePickup = { code: string; photoKey: string; handedOverBy?: string; parcels?: ParcelCheck[]; items?: ItemCheck[]; returnRef?: string; note?: string; bags?: BagCheck[]; envelope?: EnvelopeCheck };
/** What the pickup recorded (read back at the drop). */
export type PickedRecord = { bags?: BagCheck[]; envelope?: EnvelopeCheck | null };
/** Drop checks for Airport Luggage (every tag, seal intact) and Confidential (same seal, recipient ID). */
export type OneDrop = { bags?: { tag: string; sealIntact: boolean }[]; sealNumber?: string; idCheck?: { type: string; last4: string } };

/** Booked weight + 20% + 1 kg for luggage; heavier bags need a new quote. */
export const bagWeightOk = (declared: number | undefined, measured: number | undefined) => declared == null || measured == null || measured <= declared * 1.2 + 1;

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
/** The typed / scanned reference is the booking's reference, or at least its last 4 characters. */
export function returnRefMatches(typed: string | undefined, expected: string): boolean {
  const t = norm(typed ?? '');
  const e = norm(expected);
  return !!t && (t === e || (t.length >= 4 && e.endsWith(t)));
}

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
    // The rider confirms the Return ID shown on the job (the customer sees the same one): the whole reference, or its last 4+ characters.
    if (d.returnRef && !returnRefMatches(p.returnRef, d.returnRef)) return p.returnRef ? `This return reference does not match the booking. It should be ${d.returnRef} (the last 4 characters are enough)` : `Enter the Return ID shown on this job: ${d.returnRef} (the last 4 characters are enough)`;
    const items = d.items?.length ? d.items : [{ name: 'Return item', qty: 1 }];
    for (let i = 0; i < items.length; i++) {
      const c = p.items?.find((x) => x.index === i);
      if (!c) return `Check ${items[i].name} (${i + 1} of ${items.length})`;
      if (c.status === 'MISSING') return `${items[i].name} is missing — the customer must hand over every item being returned`;
    }
  }
  if (service === 'AIRPORT_LUGGAGE') {
    if (!p.handedOverBy?.trim()) return 'Enter the name of the passenger (or the person handing over the bags)';
    const bags = d.bags?.length ? d.bags : [{}];
    const tags = new Set<string>(), seals = new Set<string>();
    for (let i = 0; i < bags.length; i++) {
      const c = p.bags?.find((x) => x.index === i);
      if (!c) return `Check bag ${i + 1} of ${bags.length}: tag, seal${bags[i].weightKg != null ? ', weight' : ''} and condition`;
      if ((c.tag?.trim().length ?? 0) < 4) return `Attach a Delivez tag to bag ${i + 1} and enter its number`;
      if ((c.sealNumber?.trim().length ?? 0) < 3) return `Seal bag ${i + 1} and enter the seal number`;
      if (tags.has(norm(c.tag))) return `Tag ${c.tag} is used twice — every bag needs its own tag`;
      if (seals.has(norm(c.sealNumber))) return `Seal ${c.sealNumber} is used twice — every bag needs its own seal`;
      tags.add(norm(c.tag));
      seals.add(norm(c.sealNumber));
      if (c.condition === 'DAMAGED' && (c.note?.trim().length ?? 0) < 5) return `Describe the damage on bag ${i + 1} (it is recorded with the photo before you take it)`;
      if (!bagWeightOk(bags[i].weightKg, c.weightKg)) return `Bag ${i + 1} weighs ${c.weightKg} kg, booked as ${bags[i].weightKg} kg — ask the passenger to update the booking first`;
    }
    const extra = (p.bags ?? []).find((x) => x.index >= bags.length);
    if (extra) return `The booking has ${bags.length} bag(s) — an extra bag needs a new booking`;
  }
  if (service === 'CONFIDENTIAL') {
    if (!p.handedOverBy?.trim()) return 'Enter the name of the person releasing the documents';
    if (!p.envelope) return 'Check the envelope: seal number and condition';
    if ((p.envelope.sealNumber?.trim().length ?? 0) < 3) return 'Seal the envelope and enter the seal number';
    if (p.envelope.condition === 'TAMPERED') return "The envelope looks opened or tampered — don't take it. Report it (FAILED) so security can call the sender";
  }
  return null;
}

/** Extra checks at the drop for Airport Luggage and Confidential; null when everything matches. */
export function dropBlocker(service: OneService, d: OneDetails, picked: PickedRecord, b: OneDrop): string | null {
  if (service === 'AIRPORT_LUGGAGE') {
    const tags = picked.bags ?? [];
    for (const bag of tags) {
      const c = b.bags?.find((x) => norm(x.tag) === norm(bag.tag));
      if (!c) return `Scan bag ${bag.tag} before you hand over (${tags.length} bag(s) in total)`;
      if (!c.sealIntact) return `The seal on bag ${bag.tag} is broken — don't hand over. Report it (FAILED) so support can call the passenger`;
    }
    const unknown = (b.bags ?? []).find((x) => !tags.some((t) => norm(t.tag) === norm(x.tag)));
    if (unknown) return `Bag ${unknown.tag} is not part of this booking`;
  }
  if (service === 'CONFIDENTIAL') {
    const seal = picked.envelope?.sealNumber;
    if (!b.sealNumber?.trim()) return 'Check the envelope seal and enter its number';
    if (seal && norm(b.sealNumber) !== norm(seal)) return "The seal number doesn't match the one recorded at pickup — don't hand over. Report it (FAILED)";
    if (d.recipient?.idRequired !== false && (!b.idCheck?.type || !/^[A-Za-z0-9]{4}$/.test(b.idCheck.last4 ?? ''))) return "Check the recipient's government photo ID and enter its type and last 4 characters";
  }
  return null;
}

export type OneHandover = 'IN_PERSON' | 'CONTACTLESS' | 'SAFE_DROP';

/** Handover modes allowed at the drop. Cash jobs, fragile parcels and returns are always handed over in person. */
export function oneHandoverModes(service: OneService, d: OneDetails, cod: boolean): OneHandover[] {
  const modes: OneHandover[] = ['IN_PERSON'];
  // Cash, returns, luggage and confidential documents: always into the receiver's hands.
  if (cod || service === 'RETURN_PICKUP' || service === 'AIRPORT_LUGGAGE' || service === 'CONFIDENTIAL') return modes;
  if (d.contactlessAllowed !== false) modes.push('CONTACTLESS');
  if (d.safeDropAllowed && !d.parcels?.some((p) => p.fragile) && !d.gift?.surprise) modes.push('SAFE_DROP');
  return modes;
}

/** What the drop needs: the receiver's code; a surprise gift is proved with a photo and the receiver's name instead. */
export function dropProof(service: OneService, d: OneDetails, mode: OneHandover) {
  const surprise = service === 'COURIER' && !!d.gift?.surprise;
  // Luggage and confidential documents: the receiver's code, a photo of the handover and the receiver's name.
  if (service === 'AIRPORT_LUGGAGE' || service === 'CONFIDENTIAL') return { code: true, photo: true, receivedBy: true, place: false };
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
    AIRPORT_LUGGAGE: { ASSIGNED: 'AGENT_ASSIGNED', UNASSIGNED: 'BOOKING_CONFIRMED', ARRIVED_AT_PICKUP: 'PICKUP_IN_PROGRESS', PICKED_UP: 'LUGGAGE_PICKED', IN_TRANSIT: 'IN_TRANSIT', ARRIVED_AT_DROP: 'OUT_FOR_DELIVERY', DELIVERED: 'DELIVERED', FAILED: 'DELIVERY_FAILED', CANCELLED: 'CANCELLED' },
    CONFIDENTIAL: { ASSIGNED: 'PICKUP_ASSIGNED', UNASSIGNED: 'CONFIRMED', PICKED_UP: 'PICKED_UP', IN_TRANSIT: 'IN_TRANSIT', ARRIVED_AT_DROP: 'IN_TRANSIT', DELIVERED: 'DELIVERED', FAILED: 'DELIVERY_FAILED', CANCELLED: 'CANCELLED' },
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
