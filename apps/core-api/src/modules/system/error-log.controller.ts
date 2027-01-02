import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ERROR_SOURCES } from '../../common/error-log';
import { KvService } from '../../common/kv/kv.service';
import { ZodValidationPipe } from '../../common/zod-validation.pipe';
import { ZodQuery } from '../../common/zod-query';
import type { ApiRequest } from '../../common/request-context';
import { AdminGuard, AdminRoles, CurrentAdmin, ROLES, type AdminContext } from '../admin/admin.guard';
import { Apps, Public } from '../identity/auth.decorators';
import { ErrorLogService } from './error-log.service';

/** Reports from one browser: at most this many a minute (the rest are ignored). */
const REPORTS_PER_MINUTE = 20;

const reportSchema = z.object({
  app: z.enum(['PARTNERS', 'ADMIN', 'LOCAL', 'RIDER']),
  message: z.string().trim().min(1).max(1000),
  stack: z.string().max(8000).optional(),
  where: z.string().max(500).optional(),
  release: z.string().max(40).optional(),
});

/** The web apps report errors that crash a screen or go unhandled. Anyone can send one (the login screen can crash too). */
@ApiTags('errors')
@Controller('client-errors')
export class ClientErrorsController {
  constructor(
    private readonly errors: ErrorLogService,
    private readonly kv: KvService,
  ) {}

  @Public()
  @Post()
  @HttpCode(204)
  async report(@Body(new ZodValidationPipe(reportSchema)) b: z.infer<typeof reportSchema>, @Req() req: ApiRequest) {
    if ((await this.kv.incr(`client-errors:${req.ip}`, 60)) > REPORTS_PER_MINUTE) return;
    await this.errors.record({ source: b.app, message: b.message, stack: b.stack, where: b.where, release: b.release, correlationId: req.correlationId, userAgent: req.header('user-agent') });
  }
}

const listQuery = z.object({
  state: z.enum(['open', 'fixed', 'all']).default('open').describe('open = not marked fixed · fixed = marked fixed · all'),
  source: z.enum(ERROR_SOURCES).optional(),
});

/** Admin → System → App errors. */
@ApiTags('admin')
@ApiBearerAuth()
@Apps('ADMIN')
@UseGuards(AdminGuard)
@Controller('admin/system/errors')
export class AdminErrorsController {
  constructor(private readonly errors: ErrorLogService) {}

  @Get()
  @AdminRoles(...ROLES.MANAGE_TEAM)
  list(@ZodQuery(listQuery) q: z.infer<typeof listQuery>) {
    return this.errors.list(q.state, q.source);
  }

  /** Marks an error fixed. It opens again by itself if it happens again. */
  @Post(':id/resolve')
  @HttpCode(200)
  @AdminRoles(...ROLES.MANAGE_TEAM)
  resolve(@Param('id', ParseUUIDPipe) id: string, @CurrentAdmin() a: AdminContext) {
    return this.errors.resolve(id, a.userId);
  }

  @Post(':id/reopen')
  @HttpCode(200)
  @AdminRoles(...ROLES.MANAGE_TEAM)
  reopen(@Param('id', ParseUUIDPipe) id: string) {
    return this.errors.reopen(id);
  }
}
