import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodQuery } from '../../common/zod-query';
import { ZodValidationPipe } from '../../common/zod-validation.pipe';
import { AdminGuard, AdminRoles, CurrentAdmin, ROLES, type AdminContext } from '../admin/admin.guard';
import { Apps } from '../identity/auth.decorators';
import { AdminFleetService } from './admin-fleet.service';
import { VEHICLE_CATEGORIES } from './rider-attendance';

const STATUSES = ['ACTIVE', 'IN_REPAIR', 'RETIRED'] as const;
const listQuery = z.object({
  cityId: z.string().uuid().optional(),
  status: z.enum(STATUSES).optional(),
  category: z.enum(VEHICLE_CATEGORIES).optional(),
  search: z.string().trim().max(80).optional().describe('Registration, note, rider code or name'),
});
const createSchema = z.object({
  registration: z.string().trim().min(6).max(20).describe('As on the RC, e.g. KA 51 AB 1234'),
  category: z.enum(VEHICLE_CATEGORIES),
  description: z.string().trim().max(120).optional().describe('Make / model or a fleet note'),
  cityId: z.string().uuid().optional(),
  hubName: z.string().trim().max(80).optional(),
});
const updateSchema = z.object({
  description: z.string().trim().max(120).optional(),
  hubName: z.string().trim().max(80).nullable().optional(),
  cityId: z.string().uuid().nullable().optional(),
  status: z.enum(STATUSES).optional().describe('IN_REPAIR / RETIRED stop punch-ins with it; RETIRED also takes it off the rider'),
});
const assignSchema = z.object({ riderId: z.string().uuid() });
const attendanceQuery = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('YYYY-MM-DD (India time); default today'),
  cityId: z.string().uuid().optional(),
  riderId: z.string().uuid().optional(),
  open: z.enum(['true', 'false']).transform((v) => v === 'true').optional().describe('true = only shifts not punched out yet'),
});
const endSchema = z.object({ note: z.string().trim().min(5, 'Say why (5+ characters)').max(300) });

/** Ops: company vehicles for riders who signed up with COMPANY_PROVIDED, and rider attendance. Read: any admin; change: MANAGE_RIDERS. */
@ApiTags('admin · fleet & attendance')
@ApiBearerAuth()
@Apps('ADMIN')
@UseGuards(AdminGuard)
@Controller('admin')
export class AdminFleetController {
  constructor(private readonly fleet: AdminFleetService) {}

  @Get('fleet/vehicles')
  list(@CurrentAdmin() a: AdminContext, @ZodQuery(listQuery) q: z.infer<typeof listQuery>) {
    return this.fleet.list(a, q);
  }

  @AdminRoles(...ROLES.MANAGE_RIDERS)
  @Post('fleet/vehicles')
  create(@CurrentAdmin() a: AdminContext, @Body(new ZodValidationPipe(createSchema)) b: z.infer<typeof createSchema>) {
    return this.fleet.create(a, b);
  }

  @AdminRoles(...ROLES.MANAGE_RIDERS)
  @Patch('fleet/vehicles/:id')
  update(@CurrentAdmin() a: AdminContext, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodValidationPipe(updateSchema)) b: z.infer<typeof updateSchema>) {
    return this.fleet.update(a, id, b);
  }

  /** Gives the vehicle to a rider; any vehicle they had before is taken off them. */
  @AdminRoles(...ROLES.MANAGE_RIDERS)
  @Post('fleet/vehicles/:id/assign')
  @HttpCode(200)
  assign(@CurrentAdmin() a: AdminContext, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodValidationPipe(assignSchema)) b: z.infer<typeof assignSchema>) {
    return this.fleet.assign(a, id, b.riderId);
  }

  @AdminRoles(...ROLES.MANAGE_RIDERS)
  @Post('fleet/vehicles/:id/unassign')
  @HttpCode(200)
  unassign(@CurrentAdmin() a: AdminContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.fleet.unassign(a, id);
  }

  /** Shifts that started that day plus every shift still open, with hours, breaks, vehicle and damage reports. */
  @Get('attendance')
  attendance(@CurrentAdmin() a: AdminContext, @ZodQuery(attendanceQuery) q: z.infer<typeof attendanceQuery>) {
    return this.fleet.attendance(a, q);
  }

  /** One shift with its selfies, GPS, breaks and vehicle check / return photos (links valid 10 minutes). */
  @Get('attendance/:shiftId')
  shift(@CurrentAdmin() a: AdminContext, @Param('shiftId', ParseUUIDPipe) id: string) {
    return this.fleet.shift(a, id);
  }

  /** Closes a shift the rider forgot to punch out of. */
  @AdminRoles(...ROLES.MANAGE_RIDERS)
  @Post('attendance/:shiftId/end')
  @HttpCode(200)
  end(@CurrentAdmin() a: AdminContext, @Param('shiftId', ParseUUIDPipe) id: string, @Body(new ZodValidationPipe(endSchema)) b: z.infer<typeof endSchema>) {
    return this.fleet.endShift(a, id, b.note);
  }
}
