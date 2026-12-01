import { Body, Controller, Get, HttpCode, HttpStatus, Injectable, Param, Post, UseGuards, type CanActivate, type ExecutionContext, type RawBodyRequest } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { z } from 'zod';
import { ApiError } from '../../common/api-exception.filter';
import { ZodValidationPipe } from '../../common/zod-validation.pipe';
import { Public } from '../identity/auth.decorators';
import { ONE_SERVICES, type OneService } from './dispatch-rules';
import { OneJobsService } from './one-jobs.service';
import { bridgeBlocker } from './one-rules';

const lat = z.number().min(-90).max(90);
const lng = z.number().min(-180).max(180);
const phone = z.string().trim().regex(/^\+?\d{10,13}$/, 'Enter a valid phone number');
const place = z.object({
  name: z.string().trim().min(2).max(80),
  phone,
  address: z.object({ line1: z.string().trim().min(3).max(200), line2: z.string().trim().max(200).optional(), landmark: z.string().trim().max(120).optional(), city: z.string().trim().max(80).optional(), pincode: z.string().trim().max(10).optional() }),
  lat,
  lng,
  instructions: z.string().trim().max(300).optional(),
});
const code = z.string().regex(/^\d{4,6}$/);
const intakeSchema = z.object({
  service: z.enum(ONE_SERVICES).describe('COURIER · FORGOT_SOMETHING · RETURN_PICKUP · AIRPORT_LUGGAGE · CONFIDENTIAL'),
  bookingId: z.string().trim().min(3).max(64).describe('The booking id in Delivez One (sending it again returns the same job)'),
  bookingNumber: z.string().trim().min(3).max(40),
  customerName: z.string().trim().max(80).optional(),
  pickup: place,
  drop: place,
  pickupCode: code.optional().describe('Code the sender reads out to the rider; generated when missing'),
  deliveryCode: code.optional().describe('Code the receiver reads out at the drop; generated when missing'),
  codAmount: z.number().int().min(0).max(10_000_000).optional().describe('Paise to collect at the drop (0 = prepaid)'),
  distanceKm: z.number().min(0).max(2000).optional(),
  pickupAt: z.coerce.date().optional().describe('Scheduled pickup; riders are looked for shortly before'),
  details: z
    .object({
      parcels: z.array(z.object({ ref: z.string().max(60).optional(), description: z.string().max(200).optional(), weightKg: z.number().min(0).max(500).optional(), fragile: z.boolean().optional(), declaredValue: z.number().min(0).optional() })).max(20).optional(),
      gift: z.object({ occasion: z.string().max(60).optional(), message: z.string().max(300).optional(), surprise: z.boolean().optional(), anonymous: z.boolean().optional(), greetingCard: z.boolean().optional() }).optional(),
      items: z.array(z.object({ name: z.string().trim().min(1).max(120), qty: z.number().int().min(1).max(100), description: z.string().max(200).optional(), serialRequired: z.boolean().optional() })).max(30).optional(),
      authorizedContact: z.object({ name: z.string().trim().max(80), phone: z.string().trim().max(15).optional() }).optional(),
      returnRef: z.string().trim().max(60).optional(),
      returnType: z.string().trim().max(40).optional(),
      destinationType: z.string().trim().max(40).optional(),
      bags: z.array(z.object({ type: z.string().max(40).optional(), size: z.string().max(30).optional(), weightKg: z.number().min(0).max(100).optional(), fragile: z.boolean().optional(), description: z.string().max(200).optional() })).max(30).optional(),
      flight: z.object({ number: z.string().max(20).optional(), airline: z.string().max(60).optional(), time: z.string().max(40).optional(), airport: z.string().max(120).optional(), terminal: z.string().max(40).optional(), kind: z.string().max(20).optional() }).optional(),
      luggageService: z.string().max(60).optional(),
      envelope: z.object({ documentType: z.string().max(40).optional(), size: z.string().max(30).optional(), pages: z.number().int().min(0).max(5000).optional(), containsOriginals: z.boolean().optional(), securityLevel: z.string().max(40).optional() }).optional(),
      recipient: z.object({ name: z.string().max(80).optional(), designation: z.string().max(80).optional(), organisation: z.string().max(120).optional(), idRequired: z.boolean().optional() }).optional(),
      contactlessAllowed: z.boolean().optional(),
      safeDropAllowed: z.boolean().optional(),
    })
    .optional(),
});
const cancelSchema = z.object({ reason: z.string().trim().max(200).optional() });

/** Runs before body validation: a call that isn't signed by Delivez One is refused (401) whatever its body. */
@Injectable()
export class OneBridgeGuard implements CanActivate {
  canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest<RawBodyRequest<Request>>();
    const raw = req.rawBody ?? Buffer.from(req.method === 'GET' ? '' : JSON.stringify(req.body ?? {}));
    const why = bridgeBlocker(process.env.ONE_BRIDGE_SECRET, req.header('x-delivez-timestamp'), req.header('x-delivez-signature'), raw);
    if (why) throw new ApiError(HttpStatus.UNAUTHORIZED, 'BRIDGE_SIGNATURE_INVALID', why);
    return true;
  }
}

/**
 * Server-to-server: the Delivez One backend hands paid bookings to the rider fleet. Every call is signed:
 * x-delivez-timestamp (unix seconds) and x-delivez-signature = hex HMAC-SHA256(ONE_BRIDGE_SECRET, "<timestamp>.<raw body>").
 * Status updates come back to Delivez One the same way (POST ONE_BRIDGE_URL).
 */
@ApiTags('integrations · Delivez One')
@Public()
@Controller('integrations/one/jobs')
@UseGuards(OneBridgeGuard)
export class OneIntegrationController {
  constructor(private readonly one: OneJobsService) {}

  private service(s: string): OneService {
    if (!(ONE_SERVICES as readonly string[]).includes(s)) throw new ApiError(HttpStatus.BAD_REQUEST, 'UNKNOWN_SERVICE', 'service: COURIER · FORGOT_SOMETHING · RETURN_PICKUP · AIRPORT_LUGGAGE · CONFIDENTIAL');
    return s as OneService;
  }

  /** A paid booking → a rider job. Returns the pickup and delivery codes to show the sender and the receiver. */
  @Post()
  @HttpCode(200)
  create(@Body(new ZodValidationPipe(intakeSchema)) b: z.infer<typeof intakeSchema>) {
    return this.one.intake(b);
  }

  /** The customer cancelled: allowed until the rider has the parcel (409 ALREADY_PICKED_UP after). */
  @Post(':service/:bookingId/cancel')
  @HttpCode(200)
  cancel(@Param('service') service: string, @Param('bookingId') bookingId: string, @Body(new ZodValidationPipe(cancelSchema)) b: z.infer<typeof cancelSchema>) {
    return this.one.cancel(this.service(service), bookingId, b.reason);
  }

  /** Where the delivery stands (signature over an empty body). */
  @Get(':service/:bookingId')
  status(@Param('service') service: string, @Param('bookingId') bookingId: string) {
    return this.one.status(this.service(service), bookingId);
  }
}
