import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Put, Req, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { ApiError } from '../../common/api-exception.filter';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { z } from 'zod';
import type { ApiRequest, AuthUser } from '../../common/request-context';
import { ZodValidationPipe } from '../../common/zod-validation.pipe';
import { ZodQuery } from '../../common/zod-query';
import { Apps, CurrentUser } from '../identity/auth.decorators';
import { OnboardingService, type Actor } from '../onboarding/onboarding.service';
import type { StoreAccess } from '../partners/partner-access.service';
import { CurrentStore, PartnerRoles, StoreAccessGuard } from '../partners/store-access.guard';
import { nextPayoutView, payoutStatementCsv } from '../vault/vault-events';
import { VaultSyncService } from '../vault/vault-sync.service';
import { SettingsService } from './settings.service';
import {
  holidaySchema,
  inviteSchema,
  legalAcceptSchema,
  memberUpdateSchema,
  pinSchema,
  pinSwitchSchema,
  reviewReplySchema,
  reviewsQuery,
  settingsSchema,
  timingsSchema,
} from './settings.schemas';
import { ReviewsService } from './reviews.service';
import { StaffService } from './staff.service';

const actorOf = (user: AuthUser, req: ApiRequest): Actor => ({ userId: user.userId, ip: req.ip, userAgent: req.header('user-agent'), correlationId: req.correlationId, channel: 'WEB' });

// Store settings (P25) and staff (P24) — plan §5.5, §4.3.
@ApiTags('store settings')
@ApiBearerAuth()
@Apps('PARTNERS')
@UseGuards(StoreAccessGuard)
@Controller('partners/stores/:storeId')
export class StoresController {
  constructor(
    private readonly settings: SettingsService,
    private readonly staff: StaffService,
    private readonly onboarding: OnboardingService,
    private readonly reviews: ReviewsService,
    private readonly vault: VaultSyncService,
  ) {}

  // Settings -----------------------------------------------------------

  @Get('settings')
  @PartnerRoles('OWNER', 'MANAGER')
  getSettings(@Param('storeId', ParseUUIDPipe) storeId: string) {
    return this.settings.get(storeId);
  }

  @Patch('settings')
  @PartnerRoles('OWNER', 'MANAGER')
  updateSettings(@Param('storeId', ParseUUIDPipe) storeId: string, @Body(new ZodValidationPipe(settingsSchema)) body: z.infer<typeof settingsSchema>, @CurrentUser() u: AuthUser, @Req() r: ApiRequest) {
    return this.settings.update(storeId, body, actorOf(u, r));
  }

  @Put('timings')
  @PartnerRoles('OWNER', 'MANAGER')
  timings(@Param('storeId', ParseUUIDPipe) storeId: string, @Body(new ZodValidationPipe(timingsSchema)) body: z.infer<typeof timingsSchema>, @CurrentUser() u: AuthUser, @Req() r: ApiRequest) {
    return this.settings.replaceTimings(storeId, body.timings, actorOf(u, r));
  }

  @Post('holidays')
  @PartnerRoles('OWNER', 'MANAGER')
  addHoliday(@Param('storeId', ParseUUIDPipe) storeId: string, @Body(new ZodValidationPipe(holidaySchema)) body: z.infer<typeof holidaySchema>, @CurrentUser() u: AuthUser, @Req() r: ApiRequest) {
    return this.settings.addHoliday(storeId, body.date, body.reason, actorOf(u, r));
  }

  @Delete('holidays/:holidayId')
  @PartnerRoles('OWNER', 'MANAGER')
  removeHoliday(@Param('storeId', ParseUUIDPipe) storeId: string, @Param('holidayId', ParseUUIDPipe) holidayId: string, @CurrentUser() u: AuthUser, @Req() r: ApiRequest) {
    return this.settings.removeHoliday(storeId, holidayId, actorOf(u, r));
  }

  @Get('payouts')
  @PartnerRoles('OWNER', 'ACCOUNTANT')
  payouts(@Param('storeId', ParseUUIDPipe) storeId: string) {
    return this.settings.payouts(storeId);
  }

  /** What the shop is owed but not yet paid and when it will be, read live from Delivez Vault (finance). */
  @Get('payouts/next')
  @PartnerRoles('OWNER', 'ACCOUNTANT')
  async nextPayout(@Param('storeId', ParseUUIDPipe) storeId: string) {
    try {
      return nextPayoutView(await this.vault.merchantBalance(storeId));
    } catch {
      return { state: 'UNAVAILABLE' as const };
    }
  }

  /** One payout's statement as CSV: every payment, fee, refund and reserve line Vault put into it. */
  @Get('payouts/:payoutId/statement.csv')
  @PartnerRoles('OWNER', 'ACCOUNTANT')
  async payoutStatement(@Param('storeId', ParseUUIDPipe) storeId: string, @Param('payoutId', ParseUUIDPipe) payoutId: string, @Res() res: Response) {
    const ref = await this.settings.payoutRef(storeId, payoutId);
    let lines;
    try {
      lines = await this.vault.payoutLines(ref.vaultPayoutId);
    } catch {
      throw new ApiError(HttpStatus.SERVICE_UNAVAILABLE, 'STATEMENT_UNAVAILABLE', 'The statement could not be loaded just now. Please try again in a few minutes.');
    }
    if (!lines || lines.payout.merchantId !== storeId) throw new ApiError(HttpStatus.NOT_FOUND, 'STATEMENT_NOT_AVAILABLE', 'There is no statement for this payout. Ask partner support for its details.');
    const csv = payoutStatementCsv(ref.storeName, lines);
    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.setHeader('content-disposition', `attachment; filename="${csv.filename}"`);
    res.setHeader('x-row-count', String(csv.count));
    res.send(csv.body);
  }

  @Get('bank-account')
  @PartnerRoles('OWNER', 'ACCOUNTANT')
  bank(@Param('storeId', ParseUUIDPipe) storeId: string) {
    return this.settings.bank(storeId);
  }

  @Get('legal')
  legal(@Param('storeId', ParseUUIDPipe) storeId: string) {
    return this.onboarding.legalFor(storeId);
  }

  @Post('legal/accept')
  @HttpCode(200)
  @PartnerRoles('OWNER')
  acceptLegal(@Param('storeId', ParseUUIDPipe) storeId: string, @Body(new ZodValidationPipe(legalAcceptSchema)) body: z.infer<typeof legalAcceptSchema>, @CurrentUser() u: AuthUser, @Req() r: ApiRequest) {
    return this.onboarding.acceptLegal(storeId, body.acceptedDocIds, actorOf(u, r));
  }

  // Staff ----------------------------------------------------------------

  @Get('staff')
  @PartnerRoles('OWNER', 'MANAGER')
  listStaff(@Param('storeId', ParseUUIDPipe) storeId: string, @CurrentStore() access: StoreAccess) {
    return this.staff.list(storeId, access);
  }

  @Post('staff')
  @PartnerRoles('OWNER', 'MANAGER')
  invite(@Param('storeId', ParseUUIDPipe) storeId: string, @Body(new ZodValidationPipe(inviteSchema)) body: z.infer<typeof inviteSchema>, @CurrentStore() access: StoreAccess, @CurrentUser() u: AuthUser, @Req() r: ApiRequest) {
    return this.staff.invite(storeId, body, access, actorOf(u, r));
  }

  @Patch('staff/:memberId')
  @PartnerRoles('OWNER', 'MANAGER')
  updateMember(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @Body(new ZodValidationPipe(memberUpdateSchema)) body: z.infer<typeof memberUpdateSchema>,
    @CurrentStore() access: StoreAccess,
    @CurrentUser() u: AuthUser,
    @Req() r: ApiRequest,
  ) {
    return this.staff.update(storeId, memberId, body, access, actorOf(u, r));
  }

  @Delete('staff/:memberId')
  @HttpCode(204)
  @PartnerRoles('OWNER', 'MANAGER')
  async removeMember(@Param('memberId', ParseUUIDPipe) memberId: string, @CurrentStore() access: StoreAccess, @CurrentUser() u: AuthUser, @Req() r: ApiRequest) {
    await this.staff.remove(memberId, access, actorOf(u, r));
  }

  /** Any team member sets their own 4-digit PIN for shared tablets. */
  @Put('staff/me/pin')
  setPin(@Body(new ZodValidationPipe(pinSchema)) body: z.infer<typeof pinSchema>, @CurrentStore() access: StoreAccess, @CurrentUser() u: AuthUser) {
    return this.staff.setPin(access, u.userId, body.pin);
  }

  @Get('pin-switch')
  switchable(@Param('storeId', ParseUUIDPipe) storeId: string, @CurrentStore() access: StoreAccess) {
    return this.staff.switchable(storeId, access);
  }

  @Post('pin-switch')
  @HttpCode(200)
  pinSwitch(@Param('storeId', ParseUUIDPipe) storeId: string, @Body(new ZodValidationPipe(pinSwitchSchema)) body: z.infer<typeof pinSwitchSchema>, @CurrentStore() access: StoreAccess, @CurrentUser() u: AuthUser, @Req() r: ApiRequest) {
    return this.staff.pinSwitch(storeId, body.memberId, body.pin, { userId: u.userId, sessionId: u.sessionId }, access, {
      ip: r.ip,
      userAgent: r.header('user-agent'),
      correlationId: r.correlationId,
      device: { platform: 'WEB' },
    });
  }

  // Ratings ---------------------------------------------------------------

  @Get('reviews')
  @PartnerRoles('OWNER', 'MANAGER', 'KITCHEN_LEAD', 'COUNTER_STAFF', 'PHARMACIST')
  listReviews(@Param('storeId', ParseUUIDPipe) storeId: string, @ZodQuery(reviewsQuery) q: z.infer<typeof reviewsQuery>) {
    return this.reviews.list(storeId, q);
  }

  @Post('reviews/:reviewId/reply')
  @HttpCode(200)
  @PartnerRoles('OWNER', 'MANAGER')
  replyReview(@Param('storeId', ParseUUIDPipe) storeId: string, @Param('reviewId', ParseUUIDPipe) reviewId: string, @Body(new ZodValidationPipe(reviewReplySchema)) body: z.infer<typeof reviewReplySchema>, @CurrentUser() u: AuthUser) {
    return this.reviews.reply(storeId, reviewId, body.reply, u.userId);
  }
}
