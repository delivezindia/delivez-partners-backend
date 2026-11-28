import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import type { ApiRequest } from '../../common/request-context';
import { ZodValidationPipe } from '../../common/zod-validation.pipe';
import { Apps } from '../identity/auth.decorators';
import { AdminGuard, AdminRoles, CurrentAdmin, ROLES, type AdminContext } from './admin.guard';
import { AdminGeoService } from './admin-geo.service';

const name = z.string().trim().min(2).max(60);
const zoneSchema = z.object({ name });
const updateSchema = z.object({ name: name.optional(), isActive: z.boolean().optional() }).refine((v) => Object.keys(v).length > 0, 'Nothing to change');
const stateSchema = z.object({ name, code: z.string().trim().toUpperCase().regex(/^[A-Z]{2,3}$/, 'State code: 2–3 letters, e.g. KA'), regionId: z.string().uuid() });
const updateStateSchema = z.object({ name: name.optional(), isActive: z.boolean().optional(), regionId: z.string().uuid().optional() }).refine((v) => Object.keys(v).length > 0, 'Nothing to change');
const districtSchema = z.object({ name, stateId: z.string().uuid() });

/**
 * The map behind admin areas of work: Zone → State → District → City → Area → PIN code.
 * Area managers see only their own branch and can add / switch off places only below their own level.
 */
@ApiTags('admin')
@ApiBearerAuth()
@Apps('ADMIN')
@UseGuards(AdminGuard)
@Controller('admin/geo')
export class AdminGeoController {
  constructor(private readonly geo: AdminGeoService) {}

  @Get('tree')
  tree(@CurrentAdmin() me: AdminContext) {
    return this.geo.tree(me);
  }

  /** Every role, its level, what it may do and whom it may add (with what you yourself may grant). */
  @Get('permissions')
  @AdminRoles(...ROLES.READ, 'DISPATCHER')
  permissions(@CurrentAdmin() me: AdminContext) {
    return this.geo.permissions(me);
  }

  @Post('zones')
  @AdminRoles(...ROLES.MANAGE_GEO)
  addZone(@Body(new ZodValidationPipe(zoneSchema)) b: z.infer<typeof zoneSchema>, @CurrentAdmin() me: AdminContext, @Req() r: ApiRequest) {
    return this.geo.addZone(b.name, me, { ip: r.ip });
  }

  @Patch('zones/:id')
  @AdminRoles(...ROLES.MANAGE_GEO)
  updateZone(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodValidationPipe(updateSchema)) b: z.infer<typeof updateSchema>, @CurrentAdmin() me: AdminContext, @Req() r: ApiRequest) {
    return this.geo.updateZone(id, b, me, { ip: r.ip });
  }

  @Post('states')
  @AdminRoles(...ROLES.MANAGE_GEO)
  addState(@Body(new ZodValidationPipe(stateSchema)) b: z.infer<typeof stateSchema>, @CurrentAdmin() me: AdminContext, @Req() r: ApiRequest) {
    return this.geo.addState(b, me, { ip: r.ip });
  }

  @Patch('states/:id')
  @AdminRoles(...ROLES.MANAGE_GEO)
  updateState(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodValidationPipe(updateStateSchema)) b: z.infer<typeof updateStateSchema>, @CurrentAdmin() me: AdminContext, @Req() r: ApiRequest) {
    return this.geo.updateState(id, b, me, { ip: r.ip });
  }

  @Post('districts')
  @AdminRoles(...ROLES.MANAGE_GEO)
  addDistrict(@Body(new ZodValidationPipe(districtSchema)) b: z.infer<typeof districtSchema>, @CurrentAdmin() me: AdminContext, @Req() r: ApiRequest) {
    return this.geo.addDistrict(b, me, { ip: r.ip });
  }

  @Patch('districts/:id')
  @AdminRoles(...ROLES.MANAGE_GEO)
  updateDistrict(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodValidationPipe(updateSchema)) b: z.infer<typeof updateSchema>, @CurrentAdmin() me: AdminContext, @Req() r: ApiRequest) {
    return this.geo.updateDistrict(id, b, me, { ip: r.ip });
  }
}
