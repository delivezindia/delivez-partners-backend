import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import type { AuthUser } from '../../common/request-context';
import { ZodQuery } from '../../common/zod-query';
import { ZodValidationPipe } from '../../common/zod-validation.pipe';
import { MAX_UPLOAD_BYTES } from '../files/storage.service';
import { Apps, CurrentUser } from '../identity/auth.decorators';
import { ATTENDANCE_POLICY } from './rider-attendance';
import { RiderAttendanceService } from './rider-attendance.service';

const photo = z.object({
  fileKey: z.string().min(10).max(200).describe('From POST /rider/attendance/photos/presign, after the PUT upload'),
  capturedAt: z.coerce.date().describe('When the camera took it (ISO 8601). Must be within 10 minutes.'),
});
const location = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  accuracyM: z.number().min(0).max(100_000).optional().describe('GPS error radius; above 100 m is refused'),
  address: z.string().trim().max(300).optional().describe('Reverse-geocoded address, if the phone has one'),
});
const checkIds = z.array(z.string().trim().min(1).max(40)).max(20);
const presignSchema = z.object({
  contentType: z.enum(ATTENDANCE_POLICY.photoTypes, { errorMap: () => ({ message: 'Upload a JPG, PNG or WEBP photo' }) }),
  size: z.number().int().positive().max(MAX_UPLOAD_BYTES, 'Photos must be 10 MB or smaller'),
});
const punchInSchema = z.object({
  clientRef: z.string().trim().min(6).max(64).optional().describe("The app's own shift id. Sending the same punch-in again returns the same shift."),
  selfie: photo,
  location,
  vehicle: z.object({ vehicleId: z.string().uuid(), confirmedCheckIds: checkIds, photo }).optional().describe('Required when the rider has a company vehicle (GET /rider/vehicle → required: true)'),
  goOnline: z.boolean().default(true).describe('Go online for jobs straight away (default true)'),
});
const punchOutSchema = z.object({
  selfie: photo,
  location,
  vehicleReturn: z
    .object({
      vehicleId: z.string().uuid(),
      confirmedCheckIds: checkIds,
      photo,
      newDamage: z.boolean().describe('Any new damage or issue on the vehicle?'),
      issueNote: z.string().trim().max(1000).optional().describe('Required (10+ characters) when newDamage is true'),
      closingOdometerKm: z.number().int().min(0).max(9_999_999).optional(),
    })
    .optional()
    .describe('Required when the shift started with a company vehicle'),
});
const historyQuery = z.object({
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

/**
 * Delivez Agent app — attendance (lib/features/attendance). Punch In with a selfie + GPS (and the company vehicle check),
 * take breaks, Punch Out with a selfie + GPS (and the vehicle return). Punching in puts you online for jobs; a break and
 * punching out take you offline. Photos: presign → PUT the bytes → send the fileKey.
 */
@ApiTags('rider · attendance')
@ApiBearerAuth()
@Apps('RIDER')
@Controller('rider')
export class RiderAttendanceController {
  constructor(private readonly att: RiderAttendanceService) {}

  /** Status (NOT_PUNCHED_IN · SHIFT_ACTIVE · ON_BREAK · SHIFT_COMPLETED), the open or last shift, today's minutes, the company vehicle and the rules. */
  @Get('attendance')
  status(@CurrentUser() u: AuthUser) {
    return this.att.status(u.userId);
  }

  /** Your past shifts, newest first. */
  @Get('attendance/shifts')
  history(@CurrentUser() u: AuthUser, @ZodQuery(historyQuery) q: z.infer<typeof historyQuery>) {
    return this.att.history(u.userId, q);
  }

  /** Upload link for a selfie or vehicle photo (JPG / PNG / WEBP, 10 MB). PUT the bytes to uploadUrl, then send fileKey. */
  @Post('attendance/photos/presign')
  @HttpCode(200)
  presign(@CurrentUser() u: AuthUser, @Body(new ZodValidationPipe(presignSchema)) b: z.infer<typeof presignSchema>) {
    return this.att.presignPhoto(u.userId, b.contentType, b.size);
  }

  @Post('attendance/punch-in')
  @HttpCode(200)
  punchIn(@CurrentUser() u: AuthUser, @Body(new ZodValidationPipe(punchInSchema)) b: z.infer<typeof punchInSchema>) {
    return this.att.punchIn(u.userId, b);
  }

  /** Takes you offline for jobs. Not while you carry an order. */
  @Post('attendance/breaks/start')
  @HttpCode(200)
  startBreak(@CurrentUser() u: AuthUser) {
    return this.att.startBreak(u.userId);
  }

  /** Back online for jobs. */
  @Post('attendance/breaks/end')
  @HttpCode(200)
  endBreak(@CurrentUser() u: AuthUser) {
    return this.att.endBreak(u.userId);
  }

  /** Ends the shift and takes you offline. Not while you carry an order. */
  @Post('attendance/punch-out')
  @HttpCode(200)
  punchOut(@CurrentUser() u: AuthUser, @Body(new ZodValidationPipe(punchOutSchema)) b: z.infer<typeof punchOutSchema>) {
    return this.att.punchOut(u.userId, b);
  }

  /** The company vehicle ops assigned to you, with the punch-in and return checklists. `vehicle: null` = none yet. */
  @Get('vehicle')
  vehicle(@CurrentUser() u: AuthUser) {
    return this.att.vehicle(u.userId);
  }
}
