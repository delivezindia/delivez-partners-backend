import { HttpStatus, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { BankAccount } from '@delivez/db';
import { ApiError } from '../../common/api-exception.filter';
import { decryptSecret, encryptSecret } from '../../common/crypto';
import { AuditService } from '../../events/audit.service';
import { EventBus } from '../../events/event-bus.service';
import { PrismaService } from '../../prisma/prisma.service';
import { OtpService } from '../identity/otp.service';
import { pennyDrop, type BankInput } from './bank.service';
import { IfscService } from './ifsc.service';
import type { Actor } from './onboarding.service';

/** A verified account changed after go-live takes effect this long after the OTP-confirmed request. */
export const BANK_CHANGE_HOLD_HOURS = 48;
const TICK_MS = 60_000;

export const activatesAt = (from: Date) => new Date(from.getTime() + BANK_CHANGE_HOLD_HOURS * 3600_000);
/** A change still waiting: not yet the payout account and not cancelled. */
export const isWaiting = (b: Pick<BankAccount, 'activatesAt' | 'activatedAt' | 'cancelledAt'>) => !!b.activatesAt && !b.activatedAt && !b.cancelledAt;
export const isDue = (b: Pick<BankAccount, 'activatesAt' | 'activatedAt' | 'cancelledAt'>, now: Date) => isWaiting(b) && b.activatesAt! <= now;

export const changeView = (b: BankAccount) => ({
  id: b.id,
  accountHolderName: b.accountHolderName,
  accountNumberLast4: b.accountNumberLast4,
  ifsc: b.ifsc,
  bankName: b.bankName,
  activatesAt: b.activatesAt,
  createdAt: b.createdAt,
});

/**
 * Changing a verified payout account after go-live (plan §5.3). The owner confirms with an OTP sent to their own phone;
 * the new account must pass the penny drop with a matching name (an account in another name goes through support).
 * It then waits 48 hours — payouts keep going to the current account, the owner is told by SMS and WhatsApp, and the
 * owner or support can cancel — before it becomes the payout account. Delivez Vault then gets it as a bank change,
 * which holds the shop's payouts there until a CFO approves it.
 */
@Injectable()
export class BankChangeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BankChangeService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly otp: OtpService,
    private readonly audit: AuditService,
    private readonly events: EventBus,
    private readonly ifsc: IfscService,
  ) {}

  onModuleInit() {
    if (process.env.DISABLE_SCHEDULERS === 'true') return;
    this.timer = setInterval(() => void this.activateDue().catch((e) => this.logger.error(`Bank change activation failed: ${(e as Error).message}`)), TICK_MS);
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  private async context(storeId: string) {
    const store = await this.prisma.store.findUniqueOrThrow({
      where: { id: storeId },
      select: {
        id: true,
        status: true,
        partnerAccountId: true,
        partnerAccount: { select: { legalName: true, bankAccounts: { where: { OR: [{ isPrimary: true }, { activatesAt: { not: null }, activatedAt: null, cancelledAt: null }] }, orderBy: { createdAt: 'desc' } } } },
      },
    });
    const current = store.partnerAccount.bankAccounts.find((b) => b.isPrimary) ?? null;
    const waiting = store.partnerAccount.bankAccounts.find((b) => !b.isPrimary && isWaiting(b)) ?? null;
    return { store, current, waiting };
  }

  private async ready(storeId: string) {
    const c = await this.context(storeId);
    if (c.current?.verificationStatus !== 'VERIFIED') {
      throw new ApiError(HttpStatus.CONFLICT, 'BANK_NOT_VERIFIED', 'Your payout account is not verified yet: enter a different account instead (no code needed)');
    }
    if (c.waiting) throw new ApiError(HttpStatus.CONFLICT, 'BANK_CHANGE_WAITING', 'A change of payout account is already waiting. Cancel it first to enter another one.');
    return c;
  }

  /** Step 1: a code to the owner's own phone. */
  async requestOtp(storeId: string, actor: Actor) {
    await this.ready(storeId);
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: actor.userId }, select: { phone: true } });
    const r = await this.otp.request(user.phone, 'BANK_CHANGE', 'SMS');
    return { ...r, phoneLast4: user.phone.slice(-4) };
  }

  /** Step 2: the new account with the code. Waits 48 hours before it is used. */
  async request(storeId: string, input: BankInput & { otpRequestId: string; otp: string }, actor: Actor) {
    const { store, current } = await this.ready(storeId);
    if (!input.accountNumber || !input.ifsc) throw new ApiError(HttpStatus.BAD_REQUEST, 'BANK_DETAILS_REQUIRED', 'Enter the account number and IFSC');
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: actor.userId }, select: { phone: true, fullName: true } });
    const ok = await this.otp.verify(input.otpRequestId, input.otp);
    if (ok.phone !== user.phone || ok.purpose !== 'BANK_CHANGE') throw new ApiError(HttpStatus.BAD_REQUEST, 'OTP_INVALID', 'This code is not for this change. Request a new one.');

    if (current!.accountNumberEnc && decryptSecret(current!.accountNumberEnc) === input.accountNumber && current!.ifsc === input.ifsc) {
      throw new ApiError(HttpStatus.CONFLICT, 'SAME_ACCOUNT', 'This is already your payout account');
    }
    const branch = await this.ifsc.check(input.ifsc);
    const pd = pennyDrop(input.accountNumber, input.accountHolderName, store.partnerAccount.legalName, user.fullName);
    if (pd.status === 'FAILED') throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'PENNY_DROP_FAILED', 'We could not verify this account. Check the account number and IFSC.');
    if (pd.status !== 'VERIFIED') {
      throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'BANK_CHANGE_NAME_MISMATCH', `The name on this account does not match ${store.partnerAccount.legalName} or your name. For an account in another name, contact partner support with a cancelled cheque.`);
    }

    const now = new Date();
    const saved = await this.prisma.$transaction(async (tx) => {
      const b = await tx.bankAccount.create({
        data: {
          partnerAccountId: store.partnerAccountId,
          accountHolderName: input.accountHolderName,
          accountNumberEnc: encryptSecret(input.accountNumber!),
          accountNumberLast4: input.accountNumber!.slice(-4),
          ifsc: input.ifsc!,
          bankName: input.bankName?.trim() || branch?.bank || null,
          verificationStatus: 'VERIFIED',
          pennyDropRef: `pd_${randomUUID().slice(0, 12)}`,
          nameMatchScore: pd.score,
          isPrimary: false,
          activatesAt: activatesAt(now),
        },
      });
      await this.audit.log({ actorUserId: actor.userId, actorType: 'USER', entity: 'BankAccount', entityId: b.id, action: 'CREATE', after: { change: true, last4: b.accountNumberLast4, ifsc: b.ifsc, activatesAt: b.activatesAt, replaces: current!.id }, ip: actor.ip }, tx);
      await this.events.publish(tx, {
        type: 'bank.change_requested',
        data: { storeId, bankAccountId: b.id, last4: b.accountNumberLast4, activatesAt: b.activatesAt!.toISOString() },
        actor: { type: 'PARTNER', userId: actor.userId },
        correlationId: actor.correlationId,
      });
      return b;
    });
    return { change: changeView(saved) };
  }

  /** The owner (or support, `by: 'ADMIN'`) stops a change before it takes effect. */
  async cancel(storeId: string, by: { type: 'PARTNER' | 'ADMIN'; userId: string; role?: string; ip?: string; reason?: string; correlationId?: string }) {
    const { waiting } = await this.context(storeId);
    if (!waiting) throw new ApiError(HttpStatus.NOT_FOUND, 'NO_BANK_CHANGE', 'No change of payout account is waiting');
    await this.prisma.$transaction(async (tx) => {
      const n = await tx.bankAccount.updateMany({ where: { id: waiting.id, activatedAt: null, cancelledAt: null }, data: { cancelledAt: new Date() } });
      if (!n.count) throw new ApiError(HttpStatus.CONFLICT, 'NO_BANK_CHANGE', 'This change has just taken effect or been cancelled');
      await this.audit.log({ actorUserId: by.userId, actorType: by.type === 'ADMIN' ? 'ADMIN' : 'USER', entity: 'BankAccount', entityId: waiting.id, action: 'STATUS_CHANGE', after: { cancelled: true, ...(by.reason ? { reason: by.reason } : {}) }, ip: by.ip }, tx);
      await this.events.publish(tx, {
        type: 'bank.change_cancelled',
        data: { storeId, bankAccountId: waiting.id, last4: waiting.accountNumberLast4, by: by.type, reason: by.reason },
        actor: by.type === 'ADMIN' ? { type: 'ADMIN', userId: by.userId, role: by.role } : { type: 'PARTNER', userId: by.userId },
        correlationId: by.correlationId,
      });
    });
    return { cancelled: true };
  }

  /** The waiting change of this store, for the Settings screen and the admin console. */
  async waitingFor(storeId: string) {
    const { waiting } = await this.context(storeId);
    return waiting ? changeView(waiting) : null;
  }

  /** Changes whose 48 hours are over become the payout account (runs every minute). */
  async activateDue(now = new Date()) {
    const due = await this.prisma.bankAccount.findMany({ where: { activatesAt: { lte: now }, activatedAt: null, cancelledAt: null, isPrimary: false }, take: 50 });
    let done = 0;
    for (const b of due) {
      const ok = await this.prisma.$transaction(async (tx) => {
        const n = await tx.bankAccount.updateMany({ where: { id: b.id, activatedAt: null, cancelledAt: null }, data: { activatedAt: now, isPrimary: true } });
        if (!n.count) return false;
        await tx.bankAccount.updateMany({ where: { partnerAccountId: b.partnerAccountId, isPrimary: true, id: { not: b.id } }, data: { isPrimary: false } });
        await this.audit.log({ actorType: 'SYSTEM', entity: 'BankAccount', entityId: b.id, action: 'STATUS_CHANGE', after: { activated: true, last4: b.accountNumberLast4 } }, tx);
        // The partner's trading shop, not an abandoned draft.
        const store =
          (await tx.store.findFirst({ where: { partnerAccountId: b.partnerAccountId, status: { not: 'DRAFT' } }, orderBy: { createdAt: 'asc' }, select: { id: true } })) ??
          (await tx.store.findFirst({ where: { partnerAccountId: b.partnerAccountId }, orderBy: { createdAt: 'asc' }, select: { id: true } }));
        if (store) {
          await this.events.publish(tx, { type: 'bank.verification_updated', data: { storeId: store.id, bankAccountId: b.id, status: 'VERIFIED', nameMatchScore: b.nameMatchScore }, actor: { type: 'SYSTEM' } });
        }
        return true;
      });
      if (ok) done++;
    }
    if (done) this.logger.log(`${done} payout account change(s) took effect`);
    return done;
  }
}
