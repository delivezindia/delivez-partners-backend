import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ApiError } from '../../common/api-exception.filter';
import type { AuthUser } from '../../common/request-context';
import { ZodValidationPipe } from '../../common/zod-validation.pipe';
import { PrismaService } from '../../prisma/prisma.service';
import { AdminGuard, AdminRoles, ROLES } from '../admin/admin.guard';
import { Apps, CurrentUser } from '../identity/auth.decorators';
import { DispatchEngineService } from './dispatch-engine.service';
import { DECLINE_REASONS, RIDER_STEPS } from './dispatch-rules';
import { distanceKm } from './driver-assignment';
import { RiderWorkService } from './rider-work.service';
import { HANDOVER_MODES, ITEM_CHECK_STATUSES } from './rider-pay';
import { ZodQuery } from '../../common/zod-query';
import { MAX_UPLOAD_BYTES } from '../files/storage.service';
import { FAIL_CODES } from './sla';
import { COD_MODES, CUSTOMER_STATUSES } from './food-rules';

const lat = z.number().min(-90).max(90);
const lng = z.number().min(-180).max(180);
const dutySchema = z.object({ online: z.boolean(), lat: lat.optional(), lng: lng.optional() });
const locationSchema = z.object({ lat, lng, accuracyM: z.number().min(0).max(10_000).optional() });
const declineSchema = z.object({ reason: z.enum(DECLINE_REASONS).default('OTHER') });
const stepSchema = z.object({
  status: z.enum(RIDER_STEPS).describe('EN_ROUTE_TO_PICKUP · ARRIVED_AT_PICKUP · EN_ROUTE_TO_DROP · ARRIVED_AT_DROP · DELIVERED · FAILED. Picked up is confirmed by the shop with your handover code.'),
  otp: z.string().trim().regex(/^\d{4,6}$/).optional().describe('DELIVERED: the delivery code the customer reads out'),
  cashCollected: z.boolean().optional().describe('DELIVERED on a cash order: you collected the amount'),
  code: z.enum(FAIL_CODES).optional().describe('FAILED: why'),
  reason: z.string().trim().max(300).optional(),
  lat: lat.optional(),
  lng: lng.optional(),
  handoverMode: z.enum(HANDOVER_MODES).optional().describe('DELIVERED: IN_PERSON (default) · CONTACTLESS (code + photo) · SAFE_DROP (photo + place, prepaid only). See task.proof.rules.'),
  proofPhotoKey: z.string().min(10).max(250).optional().describe('DELIVERED, contactless / safe drop: fileKey from POST tasks/:id/proof/presign'),
  safeDropPlace: z.string().trim().max(200).optional().describe('DELIVERED, safe drop: where you left it'),
  codMode: z.enum(COD_MODES).optional().describe('DELIVERED on a COD order: CASH (default) or UPI'),
  codReference: z.string().trim().max(20).optional().describe('DELIVERED, codMode UPI: the 12-digit UTR from the customer’s payment screen'),
  customerStatus: z.enum(CUSTOMER_STATUSES).optional().describe('FAILED: NOT_ANSWERING · ASKED_TO_COME_LATER · REFUSED · ADDRESS_NOT_FOUND · REACHABLE_WAITING · SECURITY_REFUSED'),
  receivedBy: z.string().trim().max(80).optional().describe('DELIVERED, Delivez One: who received it (surprise gift, Airport Luggage, Confidential — see task.proof.rules)'),
  bags: z.array(z.object({ tag: z.string().trim().min(1).max(40), sealIntact: z.boolean() })).max(30).optional().describe('DELIVERED, Airport Luggage: every bag tag scanned at the drop, with its seal intact'),
  sealNumber: z.string().trim().max(40).optional().describe('DELIVERED, Confidential: the envelope seal number (must match the pickup)'),
  idCheck: z.object({ type: z.enum(['AADHAAR', 'PAN', 'PASSPORT', 'DRIVING_LICENCE', 'VOTER_ID', 'EMPLOYEE_ID', 'OTHER']), last4: z.string().trim().regex(/^[A-Za-z0-9]{4}$/, 'Enter the last 4 characters of the ID') }).optional().describe("DELIVERED, Confidential: the recipient's photo ID checked"),
});
const packagingSchema = z.object({
  sealIntact: z.boolean(),
  hotColdSeparated: z.boolean().describe('true when there are no cold items'),
  inThermalBag: z.boolean(),
  spillSafe: z.boolean(),
  photoKey: z.string().min(10).max(250).describe('fileKey from POST tasks/:id/proof/presign'),
  note: z.string().trim().max(300).optional().describe('Needed when any check is false — sent to the shop'),
});
const onePickupSchema = z.object({
  code: z.string().trim().regex(/^\d{4,6}$/, 'Enter the 4-digit pickup code').describe('The pickup code the sender reads out (Delivez One shows it to them)'),
  photoKey: z.string().min(10).max(250).describe('fileKey from POST tasks/:id/proof/presign: a photo of what you collect'),
  handedOverBy: z.string().trim().max(80).optional().describe('Forget Something: who handed the items over'),
  parcels: z.array(z.object({ index: z.number().int().min(0).max(50), condition: z.enum(['OK', 'DAMAGED']), weightKg: z.number().min(0).max(500).optional() })).max(50).optional().describe('Courier: every parcel (index from task.parcels)'),
  items: z.array(z.object({ index: z.number().int().min(0).max(50), status: z.enum(['OK', 'MISSING', 'DAMAGED']), serial: z.string().trim().max(60).optional() })).max(50).optional().describe('Forget Something / Return Pickup: every item (index from task.items)'),
  returnRef: z.string().trim().max(60).optional().describe('Return Pickup: the Return ID / AWB on the parcel label'),
  bags: z.array(z.object({ index: z.number().int().min(0).max(30), tag: z.string().trim().min(1).max(40), sealNumber: z.string().trim().min(1).max(40), condition: z.enum(['OK', 'DAMAGED']), weightKg: z.number().min(0).max(100).optional(), note: z.string().trim().max(200).optional() })).max(30).optional().describe('Airport Luggage: every bag (index from task.bags) with the Delivez tag and seal you attach'),
  envelope: z.object({ sealNumber: z.string().trim().min(1).max(40), condition: z.enum(['INTACT', 'TAMPERED']) }).optional().describe('Confidential: the sealed envelope'),
  note: z.string().trim().max(300).optional(),
});
const prepDelaySchema = z.object({ note: z.string().trim().max(300).optional() });
const itemsCheckSchema = z.object({
  items: z.array(z.object({ lineId: z.string().uuid(), status: z.enum(ITEM_CHECK_STATUSES), note: z.string().trim().max(200).optional() })).min(1).max(200),
});
const photoPresignSchema = z.object({
  contentType: z.enum(['image/jpeg', 'image/png', 'image/webp'], { errorMap: () => ({ message: 'Upload a JPG, PNG or WEBP photo' }) }),
  size: z.number().int().positive().max(MAX_UPLOAD_BYTES, 'Photos must be 10 MB or smaller'),
});
const historyQuery = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('YYYY-MM-DD (India time); default today') });
const earningsQuery = z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() });

/**
 * Delivery partner app (Delivez Agent) — work. Go online, send GPS every ~30 s, get one job offer at a time (accept within
 * the window or it moves to the next rider), then report each step. Offers also arrive live on the socket as `rider.offer`.
 */
@ApiTags('rider · work')
@ApiBearerAuth()
@Apps('RIDER')
@Controller('rider')
export class RiderWorkController {
  constructor(private readonly work: RiderWorkService) {}

  /** Online state, why jobs aren't coming (if not), deliveries on board, and the live offer. */
  @Get('duty')
  duty(@CurrentUser() u: AuthUser) {
    return this.work.duty(u.userId);
  }

  /** Go online / offline. You can't go offline while carrying an order. */
  @Put('duty')
  setDuty(@CurrentUser() u: AuthUser, @Body(new ZodValidationPipe(dutySchema)) b: z.infer<typeof dutySchema>) {
    return this.work.setDuty(u.userId, b.online, b.lat != null && b.lng != null ? { lat: b.lat, lng: b.lng } : undefined);
  }

  /** GPS ping. Returns the live offer (if any). Without pings for a few minutes you stop getting jobs, then go offline. */
  @Post('location')
  @HttpCode(200)
  location(@CurrentUser() u: AuthUser, @Body(new ZodValidationPipe(locationSchema)) b: z.infer<typeof locationSchema>) {
    return this.work.location(u.userId, b);
  }

  @Get('offers/current')
  async offer(@CurrentUser() u: AuthUser) {
    return { offer: await this.work.currentOffer(u.userId) };
  }

  @Post('offers/:offerId/accept')
  @HttpCode(200)
  accept(@CurrentUser() u: AuthUser, @Param('offerId', ParseUUIDPipe) id: string) {
    return this.work.accept(u.userId, id);
  }

  @Post('offers/:offerId/decline')
  @HttpCode(200)
  decline(@CurrentUser() u: AuthUser, @Param('offerId', ParseUUIDPipe) id: string, @Body(new ZodValidationPipe(declineSchema)) b: z.infer<typeof declineSchema>) {
    return this.work.decline(u.userId, id, b.reason);
  }

  /** Deliveries you're carrying now, with addresses, phone numbers, handover code and next allowed steps. */
  @Get('tasks')
  tasks(@CurrentUser() u: AuthUser) {
    return this.work.tasks(u.userId);
  }

  /** Deliveries you finished that day (delivered, failed, cancelled, returned), with what each earned. */
  @Get('tasks/history')
  history(@CurrentUser() u: AuthUser, @ZodQuery(historyQuery) q: z.infer<typeof historyQuery>) {
    return this.work.history(u.userId, q.date);
  }

  /** Earnings per day (default the last 7 days), today's totals, and cash collected to hand in. Paise. */
  @Get('earnings')
  earnings(@CurrentUser() u: AuthUser, @ZodQuery(earningsQuery) q: z.infer<typeof earningsQuery>) {
    return this.work.earnings(u.userId, q);
  }

  @Get('tasks/:taskId')
  task(@CurrentUser() u: AuthUser, @Param('taskId', ParseUUIDPipe) id: string) {
    return this.work.task(u.userId, id);
  }

  @Post('tasks/:taskId/status')
  @HttpCode(200)
  step(@CurrentUser() u: AuthUser, @Param('taskId', ParseUUIDPipe) id: string, @Body(new ZodValidationPipe(stepSchema)) b: z.infer<typeof stepSchema>) {
    return this.work.step(u.userId, id, b);
  }

  /** At the shop, before pickup: OK / MISSING / WRONG / DAMAGED for every item (lineId from the task). Problems go to the shop's screen. */
  @Post('tasks/:taskId/items-check')
  @HttpCode(200)
  itemsCheck(@CurrentUser() u: AuthUser, @Param('taskId', ParseUUIDPipe) id: string, @Body(new ZodValidationPipe(itemsCheckSchema)) b: z.infer<typeof itemsCheckSchema>) {
    return this.work.itemsCheck(u.userId, id, b.items);
  }

  /** Food orders, at the counter: seal, hot/cold, thermal bag, spills + a photo. Any problem needs a note and goes to the shop. */
  @Post('tasks/:taskId/packaging-check')
  @HttpCode(200)
  packagingCheck(@CurrentUser() u: AuthUser, @Param('taskId', ParseUUIDPipe) id: string, @Body(new ZodValidationPipe(packagingSchema)) b: z.infer<typeof packagingSchema>) {
    return this.work.packagingCheck(u.userId, id, b);
  }

  /** Waiting at the shop and the food is past its ready time (+5 min): tells the shop and the hub. */
  @Post('tasks/:taskId/prep-delay')
  @HttpCode(200)
  prepDelay(@CurrentUser() u: AuthUser, @Param('taskId', ParseUUIDPipe) id: string, @Body(new ZodValidationPipe(prepDelaySchema)) b: z.infer<typeof prepDelaySchema>) {
    return this.work.prepDelay(u.userId, id, b.note);
  }

  /** Delivez One jobs (Courier · Forget Something · Return Pickup), at the pickup point after ARRIVED_AT_PICKUP: the sender's code, a photo and the checks in task.proof.pickup → PICKED_UP. */
  @Post('tasks/:taskId/one-pickup')
  @HttpCode(200)
  onePickup(@CurrentUser() u: AuthUser, @Param('taskId', ParseUUIDPipe) id: string, @Body(new ZodValidationPipe(onePickupSchema)) b: z.infer<typeof onePickupSchema>) {
    return this.work.onePickup(u.userId, id, b);
  }

  /** Upload link for the delivery photo or the food packaging photo. PUT the bytes to uploadUrl, then send fileKey. */
  @Post('tasks/:taskId/proof/presign')
  @HttpCode(200)
  proofPresign(@CurrentUser() u: AuthUser, @Param('taskId', ParseUUIDPipe) id: string, @Body(new ZodValidationPipe(photoPresignSchema)) b: z.infer<typeof photoPresignSchema>) {
    return this.work.presignProof(u.userId, id, b.contentType, b.size);
  }
}

const simSchema = z.object({
  storeId: z.string().uuid().describe('Riders are placed around this shop'),
  count: z.number().int().min(1).max(10).default(3),
  radiusKm: z.number().min(0.1).max(8).default(2),
});

/** Test servers only: make online riders around a shop and run the dispatch engine on demand. Never in production. */
@ApiTags('admin · driver assignment')
@ApiBearerAuth()
@Apps('ADMIN')
@UseGuards(AdminGuard)
@Controller('dev/dispatch')
export class DevDispatchController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly engine: DispatchEngineService,
  ) {}

  private guard() {
    if (process.env.NODE_ENV === 'production') throw new ApiError(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Not found');
  }

  /** Creates `count` approved, online riders with a fresh GPS fix within `radiusKm` of the shop. Phones +91 98000 1xxxx. */
  @Post('riders')
  @HttpCode(200)
  @AdminRoles(...ROLES.OPERATE_STORES)
  async riders(@Body(new ZodValidationPipe(simSchema)) b: z.infer<typeof simSchema>) {
    this.guard();
    const store = await this.prisma.store.findUnique({ where: { id: b.storeId }, select: { lat: true, lng: true, cityId: true, name: true } });
    if (!store?.lat || !store.lng) throw new ApiError(HttpStatus.NOT_FOUND, 'STORE_NOT_FOUND', 'Shop not found or has no map pin');
    const out = [];
    for (let i = 0; i < b.count; i++) {
      const n = 10000 + Math.floor(Math.random() * 89999);
      const phone = `+9198000${n}`;
      const ang = Math.random() * 2 * Math.PI, r = (b.radiusKm * (0.2 + 0.8 * Math.random())) / 111;
      const at = { lat: store.lat + r * Math.cos(ang), lng: store.lng + (r * Math.sin(ang)) / Math.cos((store.lat * Math.PI) / 180) };
      const user = await this.prisma.user.upsert({ where: { phone }, update: {}, create: { phone, fullName: `Sim Rider ${n}`, phoneVerified: true } });
      const rider = await this.prisma.rider.upsert({
        where: { userId: user.id },
        update: { status: 'ACTIVE', isOnline: true, lastLat: at.lat, lastLng: at.lng, lastSeenAt: new Date(), pausedAt: null, cityId: store.cityId },
        create: { userId: user.id, riderCode: `DZR-SIM${n}`, status: 'ACTIVE', vehicleType: 'BIKE', isOnline: true, lastLat: at.lat, lastLng: at.lng, lastSeenAt: new Date(), cityId: store.cityId },
      });
      out.push({ id: rider.id, code: rider.riderCode, name: user.fullName, phone: phone.slice(3), distanceKm: distanceKm(at.lat, at.lng, store.lat, store.lng) });
    }
    return { store: store.name, riders: out };
  }

  /** Runs one dispatch pass now (expire offers, offline silent riders, make new offers). */
  @Post('tick')
  @HttpCode(200)
  @AdminRoles(...ROLES.OPERATE_STORES)
  tick() {
    this.guard();
    return this.engine.tick();
  }
}
