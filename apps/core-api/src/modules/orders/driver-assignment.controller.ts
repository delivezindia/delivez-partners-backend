import { Body, Controller, Get, HttpCode, Logger, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import type { ApiRequest } from '../../common/request-context';
import { ZodQuery } from '../../common/zod-query';
import { ZodValidationPipe } from '../../common/zod-validation.pipe';
import { AdminGuard, AdminRoles, CurrentAdmin, ROLES, type AdminContext } from '../admin/admin.guard';
import { Apps } from '../identity/auth.decorators';
import { ASSIGNMENT_TABS } from './driver-assignment';
import { DriverAssignmentService } from './driver-assignment.service';
import { PrismaService } from '../../prisma/prisma.service';
import { riderTestModeState, setRiderTestMode } from './rider-test-mode';

const flag = z.enum(['true', 'false']).transform((v) => v === 'true');
const cityFilter = z.string().uuid().optional().describe('Only this city (must be one of yours if you are city-scoped)');
const sourceFilter = z.enum(['LOCAL', 'ONE']).optional().describe('LOCAL = Delivez Now shop orders · ONE = Delivez One bookings (Courier, Forget Something, Return Pickup) · empty = both');
const summaryQuery = z.object({ cityId: cityFilter, source: sourceFilter });
const listQuery = z.object({
  source: sourceFilter,
  tab: z.enum(ASSIGNMENT_TABS).default('UNASSIGNED').describe('UNASSIGNED = waiting for a driver · ASSIGNED = driver going to the shop · ON_THE_WAY = picked up · DONE = delivered, failed or cancelled'),
  search: z.string().trim().max(80).optional().describe('Order number, shop name, driver name or driver code'),
  cityId: cityFilter,
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
const driversQuery = z.object({
  taskId: z.string().uuid().optional().describe('Adds each driver’s distance and ETA to this delivery’s pickup point'),
  search: z.string().trim().max(80).optional().describe('Driver name, code or phone'),
  onlineOnly: flag.optional().describe('Only drivers who are online and not paused'),
  cityId: cityFilter.describe('Only drivers of this city (with taskId: always the delivery’s city)'),
});
const assignSchema = z.object({ riderId: z.string().uuid(), note: z.string().trim().max(300).optional() });
const reassignSchema = z.object({ riderId: z.string().uuid(), reason: z.string().trim().min(5, 'Say why the driver is being changed (5+ characters)').max(300) });
const unassignSchema = z.object({ reason: z.string().trim().min(5, 'Say why the driver is being removed (5+ characters)').max(300) });

/**
 * Driver assignment for Delivez Go store orders — the ops console's "Driver assignment" screen, ADMIN-app token.
 * Reading: any console role or a city dispatcher (DISPATCHER, who can open nothing else). Assigning: ROLES.DISPATCH.
 * City-scoped admins (and every dispatcher) only see deliveries and drivers of their cities; `cityId` narrows to one city.
 * A delivery can only go to a driver of its own city.
 */
@ApiTags('admin · driver assignment')
@ApiBearerAuth()
@Apps('ADMIN')
@UseGuards(AdminGuard)
@AdminRoles(...ROLES.DISPATCH_READ)
@Controller('admin/dispatch')
export class DriverAssignmentController {
  private readonly log = new Logger('RiderTestMode');

  constructor(
    private readonly assignment: DriverAssignmentService,
    private readonly prisma: PrismaService,
  ) {}

  /** Rider test mode: ON = riders can mark arrived / delivered from anywhere (location check skipped). */
  @Get('test-mode')
  testMode() {
    return riderTestModeState(this.prisma);
  }

  @Post('test-mode')
  @HttpCode(200)
  @AdminRoles(...ROLES.MANAGE_TEAM)
  async setTestMode(@Body(new ZodValidationPipe(z.object({ enabled: z.boolean() }))) b: { enabled: boolean }, @CurrentAdmin() a: AdminContext) {
    const state = await setRiderTestMode(this.prisma, b.enabled);
    this.log.warn(`Rider test mode switched ${state.enabled ? 'ON' : 'OFF'} by admin ${a.userId}`);
    return state;
  }

  /** The cities this admin can pick in the city filter. */
  @Get('cities')
  cities(@CurrentAdmin() a: AdminContext) {
    return this.assignment.cities(a);
  }

  /** Counts for the top of the screen: deliveries waiting, assigned, on the way, done today; drivers online, busy, free. */
  @Get('summary')
  summary(@ZodQuery(summaryQuery) q: z.infer<typeof summaryQuery>, @CurrentAdmin() a: AdminContext) {
    return this.assignment.summary(a, q.cityId, q.source);
  }

  /** Deliveries in one tab. The waiting tab lists the longest-waiting delivery first. */
  @Get('tasks')
  tasks(@ZodQuery(listQuery) q: z.infer<typeof listQuery>, @CurrentAdmin() a: AdminContext) {
    return this.assignment.list(a, q);
  }

  /** One delivery with its history: who assigned which driver, when and why. */
  @Get('tasks/:taskId')
  task(@Param('taskId', ParseUUIDPipe) taskId: string, @CurrentAdmin() a: AdminContext) {
    return this.assignment.detail(taskId, a);
  }

  /** Drivers who can take deliveries, best choice first (online, nearest to the pickup, least loaded). */
  @Get('drivers')
  drivers(@ZodQuery(driversQuery) q: z.infer<typeof driversQuery>, @CurrentAdmin() a: AdminContext) {
    return this.assignment.drivers(a, q);
  }

  /** Gives a waiting delivery to a driver. */
  @Post('tasks/:taskId/assign')
  @HttpCode(200)
  @AdminRoles(...ROLES.DISPATCH)
  assign(@Param('taskId', ParseUUIDPipe) taskId: string, @Body(new ZodValidationPipe(assignSchema)) b: z.infer<typeof assignSchema>, @CurrentAdmin() a: AdminContext, @Req() r: ApiRequest) {
    return this.assignment.assign(taskId, b.riderId, b.note, a, { ip: r.ip, correlationId: r.correlationId });
  }

  /** Moves a delivery to another driver. Allowed until the order is picked up. */
  @Post('tasks/:taskId/reassign')
  @HttpCode(200)
  @AdminRoles(...ROLES.DISPATCH)
  reassign(@Param('taskId', ParseUUIDPipe) taskId: string, @Body(new ZodValidationPipe(reassignSchema)) b: z.infer<typeof reassignSchema>, @CurrentAdmin() a: AdminContext, @Req() r: ApiRequest) {
    return this.assignment.reassign(taskId, b.riderId, b.reason, a, { ip: r.ip, correlationId: r.correlationId });
  }

  /** Takes the driver off a delivery; it goes back to waiting. Allowed until the order is picked up. */
  @Post('tasks/:taskId/unassign')
  @HttpCode(200)
  @AdminRoles(...ROLES.DISPATCH)
  unassign(@Param('taskId', ParseUUIDPipe) taskId: string, @Body(new ZodValidationPipe(unassignSchema)) b: z.infer<typeof unassignSchema>, @CurrentAdmin() a: AdminContext, @Req() r: ApiRequest) {
    return this.assignment.unassign(taskId, b.reason, a, { ip: r.ip, correlationId: r.correlationId });
  }
}
