import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import type { ApiRequest } from '../../common/request-context';
import { ZodValidationPipe } from '../../common/zod-validation.pipe';
import { ZodQuery } from '../../common/zod-query';
import { Apps } from '../identity/auth.decorators';
import { AdminGuard, AdminRoles, CurrentAdmin, ROLES, type AdminContext } from './admin.guard';
import { AdminService } from './admin.service';
import { ShopBankService } from './shop-bank.service';
import { RefundsService } from './refunds.service';
import { ShopPayoutsService } from './shop-payouts.service';
import { StoreLifecycleService, type LifecycleAction } from './store-lifecycle.service';

const STORE_STATUSES = ['DRAFT', 'SUBMITTED', 'UNDER_REVIEW', 'LIVE', 'LIMITED', 'PAUSED', 'SUSPENDED', 'REJECTED', 'CLOSED'] as const;

const pipelineQuery = z.object({
  status: z.enum(STORE_STATUSES).optional(),
  vertical: z.enum(['EAT', 'GROCERY', 'PHARMACY', 'DIAGNOSTICS', 'LOCAL_STORES']).optional(),
  q: z.string().trim().max(80).optional(),
});
const docQueueQuery = z.object({ status: z.enum(['PENDING', 'VERIFIED', 'REJECTED', 'EXPIRING']).default('PENDING') });
const byStoreQuery = z.object({
  filter: z.enum(['NEEDS_REVIEW', 'MISSING', 'COMPLETE', 'ALL']).default('NEEDS_REVIEW'),
  vertical: z.enum(['EAT', 'GROCERY', 'PHARMACY', 'DIAGNOSTICS', 'LOCAL_STORES']).optional(),
  q: z.string().trim().max(80).optional(),
});
const retryRefundSchema = z.object({ note: z.string().trim().max(200).optional() });
const manualRefundSchema = z.object({
  method: z.enum(['BANK_TRANSFER', 'UPI']),
  reference: z.string().trim().min(6, 'Enter the UTR or UPI reference').max(40).regex(/^[A-Za-z0-9/-]+$/, 'Letters, digits, / and - only'),
  bank: z.string().trim().max(20).regex(/^[A-Za-z0-9-]*$/).optional(),
  note: z.string().trim().max(200).optional(),
});
const noticeSchema = z.object({ message: z.string().trim().min(5, 'Write at least 5 characters').max(500) });
const memberSchema = z.object({ isActive: z.boolean(), reason: z.string().trim().max(300).optional() });
const verifySchema = z.object({
  documentNumber: z.string().trim().max(40).optional(),
  expiresAt: z.coerce.date().optional(),
});
const rejectSchema = z.object({ reason: z.string().trim().min(5, 'Tell the partner what to fix (5+ characters)').max(300) });
const reasonSchema = z.object({ reason: z.string().trim().max(500).optional() });
const bankListQuery = z.object({ status: z.enum(['PENDING', 'VERIFIED', 'FAILED']).optional() });
const bankCancelSchema = z.object({ reason: z.string().trim().min(5, 'Say why it is stopped (5+ characters)').max(300) });
const bankRejectSchema = z.object({ note: z.string().trim().min(5, 'Tell the shop what is wrong (5+ characters)').max(300) });

const ACTIONS: Record<string, { action: LifecycleAction; roles: typeof ROLES.READ }> = {
  'start-review': { action: 'START_REVIEW', roles: ROLES.APPROVE_STORES },
  'approve-live': { action: 'APPROVE_LIVE', roles: ROLES.APPROVE_STORES },
  'approve-limited': { action: 'APPROVE_LIMITED', roles: ROLES.APPROVE_STORES },
  'request-changes': { action: 'REQUEST_CHANGES', roles: ROLES.APPROVE_STORES },
  reject: { action: 'REJECT', roles: ROLES.APPROVE_STORES },
  suspend: { action: 'SUSPEND', roles: ROLES.SUSPEND_STORES },
  reinstate: { action: 'REINSTATE', roles: ROLES.REINSTATE_STORES },
  pause: { action: 'PAUSE', roles: ROLES.OPERATE_STORES },
  resume: { action: 'RESUME', roles: ROLES.OPERATE_STORES },
};

@ApiTags('admin')
@ApiBearerAuth()
@Apps('ADMIN')
@UseGuards(AdminGuard)
@Controller('admin')
export class AdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly lifecycle: StoreLifecycleService,
    private readonly shopBank: ShopBankService,
    private readonly shopPayouts: ShopPayoutsService,
    private readonly refunds: RefundsService,
  ) {}

  /** Customer refunds that failed or are stuck at the gateway, in the admin's area. */
  @Get('refunds/attention')
  @AdminRoles(...ROLES.VIEW_REFUNDS)
  refundsAttention(@CurrentAdmin() admin: AdminContext) {
    return this.refunds.attention(admin);
  }

  /** Record a failed refund finance paid another way (bank transfer / UPI), with its reference; audited. */
  @Post('refunds/:refundId/paid-manually')
  @HttpCode(200)
  @AdminRoles(...ROLES.RETRY_REFUNDS)
  refundPaidManually(
    @Param('refundId', ParseUUIDPipe) refundId: string,
    @Body(new ZodValidationPipe(manualRefundSchema)) body: z.infer<typeof manualRefundSchema>,
    @CurrentAdmin() admin: AdminContext,
    @Req() req: ApiRequest,
  ) {
    return this.refunds.paidManually(admin, refundId, body, { ip: req.ip });
  }

  /** Send a failed refund again (same amount, same payment); audited. */
  @Post('refunds/:refundId/retry')
  @HttpCode(200)
  @AdminRoles(...ROLES.RETRY_REFUNDS)
  retryRefund(
    @Param('refundId', ParseUUIDPipe) refundId: string,
    @Body(new ZodValidationPipe(retryRefundSchema)) body: z.infer<typeof retryRefundSchema>,
    @CurrentAdmin() admin: AdminContext,
    @Req() req: ApiRequest,
  ) {
    return this.refunds.retry(admin, refundId, body.note, { ip: req.ip });
  }

  /** The shop's next payout (live from Vault) and payout history, as the shop sees them. */
  @Get('stores/:storeId/payouts')
  @AdminRoles(...ROLES.VIEW_PAYOUTS)
  storePayouts(@Param('storeId', ParseUUIDPipe) storeId: string, @CurrentAdmin() admin: AdminContext) {
    return this.shopPayouts.get(admin, storeId);
  }

  /** One payout's statement (CSV), the same file the shop downloads. */
  @Get('stores/:storeId/payouts/:payoutId/statement.csv')
  @AdminRoles(...ROLES.VIEW_PAYOUTS)
  async storePayoutStatement(@Param('storeId', ParseUUIDPipe) storeId: string, @Param('payoutId', ParseUUIDPipe) payoutId: string, @CurrentAdmin() admin: AdminContext, @Res() res: Response) {
    const csv = await this.shopPayouts.statement(admin, storeId, payoutId);
    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.setHeader('content-disposition', `attachment; filename="${csv.filename}"`);
    res.setHeader('x-row-count', String(csv.count));
    res.send(csv.body);
  }

  /** Shop bank accounts; status=PENDING for the ones whose name did not match and need a check. */
  @Get('shop-bank-accounts')
  shopBankAccounts(@ZodQuery(bankListQuery) q: z.infer<typeof bankListQuery>, @CurrentAdmin() admin: AdminContext) {
    return this.shopBank.list(admin, q.status);
  }

  /** Changes of verified payout accounts waiting for their 48 hours. */
  @Get('shop-bank-changes')
  @AdminRoles(...ROLES.CANCEL_BANK_CHANGE)
  shopBankChanges(@CurrentAdmin() admin: AdminContext) {
    return this.shopBank.changes(admin);
  }

  /** Stop a waiting change (the owner says it was not them): payouts stay with the current account. */
  @Post('stores/:storeId/bank-account/cancel-change')
  @HttpCode(200)
  @AdminRoles(...ROLES.CANCEL_BANK_CHANGE)
  cancelStoreBankChange(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Body(new ZodValidationPipe(bankCancelSchema)) body: z.infer<typeof bankCancelSchema>,
    @CurrentAdmin() admin: AdminContext,
    @Req() req: ApiRequest,
  ) {
    return this.shopBank.cancelChange(admin, storeId, body.reason, { ip: req.ip, correlationId: req.correlationId });
  }

  /** The shop's account with the full number, to compare with the bank proof (audited). */
  @Get('stores/:storeId/bank-account')
  @AdminRoles(...ROLES.VERIFY_BANK)
  storeBankAccount(@Param('storeId', ParseUUIDPipe) storeId: string, @CurrentAdmin() admin: AdminContext, @Req() req: ApiRequest) {
    return this.shopBank.get(admin, storeId, req.ip);
  }

  /** It matches the bank proof: verified, so Delivez Vault can pay the shop into it. */
  @Post('stores/:storeId/bank-account/verify')
  @HttpCode(200)
  @AdminRoles(...ROLES.VERIFY_BANK)
  verifyStoreBank(@Param('storeId', ParseUUIDPipe) storeId: string, @CurrentAdmin() admin: AdminContext, @Req() req: ApiRequest) {
    return this.shopBank.review(admin, storeId, 'VERIFIED', undefined, { ip: req.ip, correlationId: req.correlationId });
  }

  /** It does not match: the owner sees the note and enters the account again. */
  @Post('stores/:storeId/bank-account/reject')
  @HttpCode(200)
  @AdminRoles(...ROLES.VERIFY_BANK)
  rejectStoreBank(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Body(new ZodValidationPipe(bankRejectSchema)) body: z.infer<typeof bankRejectSchema>,
    @CurrentAdmin() admin: AdminContext,
    @Req() req: ApiRequest,
  ) {
    return this.shopBank.review(admin, storeId, 'FAILED', body.note, { ip: req.ip, correlationId: req.correlationId });
  }

  @Get('dashboard')
  dashboard(@CurrentAdmin() admin: AdminContext) {
    return this.admin.dashboard(admin);
  }

  @Get('me')
  @AdminRoles(...ROLES.READ, 'ACCOUNT_MANAGER', 'DISPATCHER')
  me(@CurrentAdmin() admin: AdminContext) {
    return this.admin.me(admin);
  }

  @Get('onboarding/pipeline')
  pipeline(@ZodQuery(pipelineQuery) query: z.infer<typeof pipelineQuery>, @CurrentAdmin() admin: AdminContext) {
    return this.admin.pipeline(admin, query);
  }

  @Get('stores/:storeId')
  store(@Param('storeId', ParseUUIDPipe) storeId: string, @CurrentAdmin() admin: AdminContext) {
    return this.admin.storeDetail(storeId, admin);
  }

  @Get('documents')
  documents(@ZodQuery(docQueueQuery) query: z.infer<typeof docQueueQuery>, @CurrentAdmin() admin: AdminContext) {
    return this.admin.documentQueue(admin, query.status);
  }

  @Get('documents/by-store')
  documentsByStore(@ZodQuery(byStoreQuery) query: z.infer<typeof byStoreQuery>, @CurrentAdmin() admin: AdminContext) {
    return this.admin.documentsByStore(admin, query);
  }

  @Post('documents/:id/verify')
  @HttpCode(200)
  @AdminRoles(...ROLES.VERIFY_DOCUMENTS)
  verify(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(verifySchema)) body: z.infer<typeof verifySchema>,
    @CurrentAdmin() admin: AdminContext,
    @Req() req: ApiRequest,
  ) {
    return this.admin.reviewDocument(id, { action: 'VERIFY', ...body }, admin, { ip: req.ip, correlationId: req.correlationId });
  }

  @Post('documents/:id/reject')
  @HttpCode(200)
  @AdminRoles(...ROLES.VERIFY_DOCUMENTS)
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(rejectSchema)) body: z.infer<typeof rejectSchema>,
    @CurrentAdmin() admin: AdminContext,
    @Req() req: ApiRequest,
  ) {
    return this.admin.reviewDocument(id, { action: 'REJECT', reason: body.reason }, admin, { ip: req.ip, correlationId: req.correlationId });
  }

  // Store lifecycle actions share one handler; each still has its own role list.
  @Post('stores/:storeId/start-review')
  @HttpCode(200)
  @AdminRoles(...ACTIONS['start-review'].roles)
  startReview(@Param('storeId', ParseUUIDPipe) id: string, @CurrentAdmin() a: AdminContext, @Req() r: ApiRequest) {
    return this.lifecycle.transition(id, 'START_REVIEW', a, { ip: r.ip, correlationId: r.correlationId });
  }

  @Post('stores/:storeId/approve-live')
  @HttpCode(200)
  @AdminRoles(...ACTIONS['approve-live'].roles)
  approveLive(@Param('storeId', ParseUUIDPipe) id: string, @Body(new ZodValidationPipe(reasonSchema)) b: z.infer<typeof reasonSchema>, @CurrentAdmin() a: AdminContext, @Req() r: ApiRequest) {
    return this.lifecycle.transition(id, 'APPROVE_LIVE', a, { reason: b.reason, ip: r.ip, correlationId: r.correlationId });
  }

  @Post('stores/:storeId/approve-limited')
  @HttpCode(200)
  @AdminRoles(...ACTIONS['approve-limited'].roles)
  approveLimited(@Param('storeId', ParseUUIDPipe) id: string, @Body(new ZodValidationPipe(reasonSchema)) b: z.infer<typeof reasonSchema>, @CurrentAdmin() a: AdminContext, @Req() r: ApiRequest) {
    return this.lifecycle.transition(id, 'APPROVE_LIMITED', a, { reason: b.reason, ip: r.ip, correlationId: r.correlationId });
  }

  @Post('stores/:storeId/request-changes')
  @HttpCode(200)
  @AdminRoles(...ACTIONS['request-changes'].roles)
  requestChanges(@Param('storeId', ParseUUIDPipe) id: string, @Body(new ZodValidationPipe(reasonSchema)) b: z.infer<typeof reasonSchema>, @CurrentAdmin() a: AdminContext, @Req() r: ApiRequest) {
    return this.lifecycle.transition(id, 'REQUEST_CHANGES', a, { reason: b.reason, ip: r.ip, correlationId: r.correlationId });
  }

  @Post('stores/:storeId/reject')
  @HttpCode(200)
  @AdminRoles(...ACTIONS.reject.roles)
  rejectStore(@Param('storeId', ParseUUIDPipe) id: string, @Body(new ZodValidationPipe(reasonSchema)) b: z.infer<typeof reasonSchema>, @CurrentAdmin() a: AdminContext, @Req() r: ApiRequest) {
    return this.lifecycle.transition(id, 'REJECT', a, { reason: b.reason, ip: r.ip, correlationId: r.correlationId });
  }

  @Post('stores/:storeId/suspend')
  @HttpCode(200)
  @AdminRoles(...ACTIONS.suspend.roles)
  suspend(@Param('storeId', ParseUUIDPipe) id: string, @Body(new ZodValidationPipe(reasonSchema)) b: z.infer<typeof reasonSchema>, @CurrentAdmin() a: AdminContext, @Req() r: ApiRequest) {
    return this.lifecycle.transition(id, 'SUSPEND', a, { reason: b.reason, ip: r.ip, correlationId: r.correlationId });
  }

  @Post('stores/:storeId/reinstate')
  @HttpCode(200)
  @AdminRoles(...ACTIONS.reinstate.roles)
  reinstate(@Param('storeId', ParseUUIDPipe) id: string, @Body(new ZodValidationPipe(reasonSchema)) b: z.infer<typeof reasonSchema>, @CurrentAdmin() a: AdminContext, @Req() r: ApiRequest) {
    return this.lifecycle.transition(id, 'REINSTATE', a, { reason: b.reason, ip: r.ip, correlationId: r.correlationId });
  }

  @Post('stores/:storeId/pause')
  @HttpCode(200)
  @AdminRoles(...ACTIONS.pause.roles)
  pause(@Param('storeId', ParseUUIDPipe) id: string, @Body(new ZodValidationPipe(reasonSchema)) b: z.infer<typeof reasonSchema>, @CurrentAdmin() a: AdminContext, @Req() r: ApiRequest) {
    return this.lifecycle.transition(id, 'PAUSE', a, { reason: b.reason, ip: r.ip, correlationId: r.correlationId });
  }

  @Post('stores/:storeId/resume')
  @HttpCode(200)
  @AdminRoles(...ACTIONS.resume.roles)
  resume(@Param('storeId', ParseUUIDPipe) id: string, @Body(new ZodValidationPipe(reasonSchema)) b: z.infer<typeof reasonSchema>, @CurrentAdmin() a: AdminContext, @Req() r: ApiRequest) {
    return this.lifecycle.transition(id, 'RESUME', a, { reason: b.reason, ip: r.ip, correlationId: r.correlationId });
  }

  @Post('stores/:storeId/notices')
  @AdminRoles(...ROLES.OPERATE_STORES)
  notice(@Param('storeId', ParseUUIDPipe) id: string, @Body(new ZodValidationPipe(noticeSchema)) b: z.infer<typeof noticeSchema>, @CurrentAdmin() a: AdminContext, @Req() r: ApiRequest) {
    return this.admin.sendNotice(id, b.message, a, { ip: r.ip, correlationId: r.correlationId });
  }

  @Post('stores/:storeId/members/:memberId/access')
  @HttpCode(200)
  @AdminRoles(...ROLES.MANAGE_PARTNER_USERS)
  memberAccess(
    @Param('storeId', ParseUUIDPipe) id: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @Body(new ZodValidationPipe(memberSchema)) b: z.infer<typeof memberSchema>,
    @CurrentAdmin() a: AdminContext,
    @Req() r: ApiRequest,
  ) {
    return this.admin.setMemberActive(id, memberId, b.isActive, b.reason, a, { ip: r.ip, correlationId: r.correlationId });
  }
}
