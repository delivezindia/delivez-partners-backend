import { HttpStatus, Injectable } from '@nestjs/common';
import type { Prisma } from '@delivez/db';
import { ApiError } from '../../common/api-exception.filter';
import { AuditService } from '../../events/audit.service';
import { PrismaService } from '../../prisma/prisma.service';
import type { AdminContext } from './admin.guard';
import { storeFilter } from './geo-scope';
import { assertCityScope } from './store-lifecycle.service';

/** The Delivez bank a manual refund leaves when finance does not say (a Delivez Vault bank code). */
export const DEFAULT_REFUND_BANK = 'HDFC-OP';

/** A refund still at the gateway this long after it was made is shown as stuck. */
export const REFUND_STUCK_MS = 24 * 60 * 60_000;

/**
 * Customer refunds that need a person (admin → Refunds): ones Razorpay refused or the bank sent back, and ones still
 * not done a day after they were made. A failed refund can be sent again; the new refund goes through the usual
 * Razorpay flow (and Vault's emergency stop), and the failed one is marked as retried so it no longer counts as owed.
 */
@Injectable()
export class RefundsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async attention(admin: AdminContext, now = new Date()) {
    const rows = await this.prisma.refund.findMany({
      where: {
        OR: [{ status: 'FAILED', retriedAs: null }, { status: 'INITIATED', createdAt: { lt: new Date(now.getTime() - REFUND_STUCK_MS) } }],
        order: { isTestOrder: false, store: storeFilter(admin) },
      },
      include: {
        payment: { select: { provider: true, method: true } },
        order: { select: { orderNumber: true, status: true, store: { select: { id: true, name: true } }, customer: { select: { user: { select: { fullName: true, phone: true } } } } } },
      },
      orderBy: { createdAt: 'asc' },
      take: 300,
    });
    const list = rows.map((r) => ({
      id: r.id,
      state: r.status === 'FAILED' ? ('FAILED' as const) : ('STUCK' as const),
      amount: r.amount,
      reason: r.reason,
      failReason: r.failReason,
      /** Sent to Razorpay and waiting for its answer (polled), or not sent yet (e.g. held by Vault's emergency stop). */
      atGateway: Boolean(r.providerRefundId),
      createdAt: r.createdAt,
      failedAt: r.status === 'FAILED' ? r.processedAt : null,
      order: { number: r.order.orderNumber, status: r.order.status },
      store: r.order.store,
      customer: { name: r.order.customer.user.fullName ?? null, phoneLast4: r.order.customer.user.phone?.slice(-4) ?? null },
      paidBy: r.payment ? `${r.payment.provider} ${r.payment.method ?? ''}`.trim() : null,
      canRetry: r.status === 'FAILED' && r.payment?.provider === 'RAZORPAY',
      /** Finance can record paying it another way (bank transfer / UPI) when it failed. */
      canPayManually: r.status === 'FAILED' && Boolean(r.paymentId),
    }));
    return {
      failed: list.filter((x) => x.state === 'FAILED').length,
      stuck: list.filter((x) => x.state === 'STUCK').length,
      owed: list.reduce((n, x) => n + x.amount, 0),
      refunds: list,
    };
  }

  /**
   * A failed refund finance paid another way (bank transfer or UPI to the customer): recorded as done with its reference
   * and the Delivez bank it left, so Vault books it out of that bank (not the gateway) and the order can close for the shop.
   */
  async paidManually(admin: AdminContext, refundId: string, input: { method: 'BANK_TRANSFER' | 'UPI'; reference: string; bank?: string; note?: string }, ctx: { ip?: string }) {
    const bank = (input.bank?.trim() || DEFAULT_REFUND_BANK).toUpperCase();
    return this.prisma.$transaction(async (tx) => {
      const { old } = await this.failedOne(tx, admin, refundId);
      if (!old.payment) throw new ApiError(HttpStatus.CONFLICT, 'NOT_ONLINE', 'This refund has no payment it came from');
      await this.assertLeft(tx, old.payment.id, old.payment.amount, old.amount);
      const how = input.method === 'UPI' ? 'UPI' : 'bank transfer';
      const done = await tx.refund.create({
        data: { orderId: old.orderId, paymentId: old.payment.id, amount: old.amount, reason: `Paid by ${how} (${input.reference}): ${old.reason}`.slice(0, 300), initiatedBy: 'ADMIN', status: 'PROCESSED', processedAt: new Date(), manualMethod: input.method, manualRef: input.reference, manualBank: bank },
      });
      await this.markRetried(tx, old.id, done.id);
      const open = await tx.refund.count({ where: { orderId: old.orderId, status: 'INITIATED' } });
      if (!open) await tx.order.updateMany({ where: { id: old.orderId, paymentStatus: 'REFUND_PENDING' }, data: { paymentStatus: 'REFUNDED' } });
      await this.audit.log(
        { actorUserId: admin.userId, actorType: 'ADMIN', entity: 'Refund', entityId: done.id, action: 'CREATE', before: { failed: old.id, failReason: old.failReason }, after: { paidManually: old.id, method: input.method, reference: input.reference, bank, amount: old.amount, order: old.order.orderNumber, ...(input.note ? { note: input.note } : {}) }, ip: ctx.ip },
        tx,
      );
      return { id: done.id, amount: done.amount, order: old.order.orderNumber, message: `Recorded: ₹${(done.amount / 100).toFixed(2)} for ${old.order.orderNumber} paid to the customer by ${how} (${input.reference}) from ${bank}.` };
    });
  }

  private async failedOne(tx: Prisma.TransactionClient, admin: AdminContext, refundId: string) {
    const old = await tx.refund.findUnique({ where: { id: refundId }, include: { payment: true, order: { select: { orderNumber: true, isTestOrder: true, store: { select: { cityId: true, zoneId: true, pincode: true } } } } } });
    if (!old) throw new ApiError(HttpStatus.NOT_FOUND, 'REFUND_NOT_FOUND', 'Refund not found');
    assertCityScope(admin, old.order.store);
    if (old.status !== 'FAILED' || old.retriedAs) throw new ApiError(HttpStatus.CONFLICT, 'REFUND_NOT_FAILED', 'Only a failed refund that has not been sent again or paid can be dealt with here');
    return { old };
  }

  /** Never more than is left of the payment: refunds done or on their way already count. */
  private async assertLeft(tx: Prisma.TransactionClient, paymentId: string, paid: number, amount: number) {
    const used = await tx.refund.aggregate({ where: { paymentId, status: { in: ['PROCESSED', 'INITIATED'] } }, _sum: { amount: true } });
    const left = paid - (used._sum.amount ?? 0);
    if (amount > left) throw new ApiError(HttpStatus.CONFLICT, 'OVER_REFUND', `Only ₹${(left / 100).toFixed(2)} of this payment is left to refund`);
  }

  private async markRetried(tx: Prisma.TransactionClient, oldId: string, newId: string) {
    const n = await tx.refund.updateMany({ where: { id: oldId, status: 'FAILED', retriedAs: null }, data: { retriedAs: newId } });
    if (!n.count) throw new ApiError(HttpStatus.CONFLICT, 'REFUND_NOT_FAILED', 'Someone has just dealt with this refund');
  }

  /** Send a failed refund again, for the same amount to the same payment. */
  async retry(admin: AdminContext, refundId: string, note: string | undefined, ctx: { ip?: string }) {
    return this.prisma.$transaction(async (tx) => {
      const { old } = await this.failedOne(tx, admin, refundId);
      const p = old.payment;
      if (!p || p.provider !== 'RAZORPAY' || !p.providerPaymentId) throw new ApiError(HttpStatus.CONFLICT, 'NOT_ONLINE', 'This refund has no online payment to go back to; pay the customer another way');
      await this.assertLeft(tx, p.id, p.amount, old.amount);
      const fresh = await tx.refund.create({ data: { orderId: old.orderId, paymentId: p.id, amount: old.amount, reason: `Sent again: ${old.reason}`.slice(0, 300), initiatedBy: 'ADMIN' } });
      await this.markRetried(tx, old.id, fresh.id);
      await tx.order.updateMany({ where: { id: old.orderId, paymentStatus: { not: 'REFUND_PENDING' } }, data: { paymentStatus: 'REFUND_PENDING' } });
      await this.audit.log(
        { actorUserId: admin.userId, actorType: 'ADMIN', entity: 'Refund', entityId: fresh.id, action: 'CREATE', before: { failed: old.id, failReason: old.failReason }, after: { retryOf: old.id, amount: old.amount, order: old.order.orderNumber, ...(note ? { note } : {}) }, ip: ctx.ip },
        tx,
      );
      return { id: fresh.id, amount: fresh.amount, order: old.order.orderNumber, message: `₹${(fresh.amount / 100).toFixed(2)} for ${old.order.orderNumber} is being sent to the customer again. It usually reaches them in 5–7 working days.` };
    });
  }
}
