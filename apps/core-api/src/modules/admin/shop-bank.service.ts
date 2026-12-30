import { HttpStatus, Injectable } from '@nestjs/common';
import type { BankAccount, BankVerificationStatus, Prisma } from '@delivez/db';
import { ApiError } from '../../common/api-exception.filter';
import { decryptSecret } from '../../common/crypto';
import { AuditService } from '../../events/audit.service';
import { EventBus } from '../../events/event-bus.service';
import { PrismaService } from '../../prisma/prisma.service';
import { BankChangeService, changeView } from '../onboarding/bank-change.service';
import { OnboardingService } from '../onboarding/onboarding.service';
import type { AdminContext } from './admin.guard';
import { storeFilter } from './geo-scope';
import { assertCityScope } from './store-lifecycle.service';

export type ShopBankTab = 'PENDING' | 'VERIFIED' | 'FAILED';
const STATUS_OF: Record<ShopBankTab, BankVerificationStatus> = { PENDING: 'PENNY_DROP_PENDING', VERIFIED: 'VERIFIED', FAILED: 'FAILED' };

const accountView = (b: BankAccount) => ({
  id: b.id,
  accountHolderName: b.accountHolderName,
  accountNumberLast4: b.accountNumberLast4,
  ifsc: b.ifsc,
  bankName: b.bankName,
  upiId: b.upiId,
  verificationStatus: b.verificationStatus,
  nameMatchScore: b.nameMatchScore,
  reviewNote: b.reviewNote,
  reviewedAt: b.reviewedAt,
  createdAt: b.createdAt,
});

/**
 * Shop bank accounts whose holder name matched the business or owner name less than 80% stay PENNY_DROP_PENDING.
 * Finance compares them with the shop's bank proof (cancelled cheque or passbook) and verifies them — only then
 * does Delivez Vault get the account and pay the shop — or sends them back with a note the owner sees.
 */
@Injectable()
export class ShopBankService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly events: EventBus,
    private readonly onboarding: OnboardingService,
    private readonly bankChange: BankChangeService,
  ) {}

  /** Changes of verified accounts waiting for their 48 hours, soonest first. */
  async changes(admin: AdminContext) {
    const rows = await this.prisma.bankAccount.findMany({
      where: { isPrimary: false, activatesAt: { not: null }, activatedAt: null, cancelledAt: null, partnerAccount: { stores: { some: storeFilter(admin) } } },
      include: {
        partnerAccount: {
          select: {
            legalName: true,
            stores: { where: storeFilter(admin), select: { id: true, name: true, status: true }, take: 20 },
            bankAccounts: { where: { isPrimary: true }, select: { accountNumberLast4: true, ifsc: true }, take: 1 },
          },
        },
      },
      orderBy: { activatesAt: 'asc' },
      take: 200,
    });
    return {
      changes: rows.map((b) => ({
        ...changeView(b),
        legalName: b.partnerAccount.legalName,
        current: b.partnerAccount.bankAccounts[0] ?? null,
        stores: [...b.partnerAccount.stores].sort((x, y) => Number(x.status === 'DRAFT') - Number(y.status === 'DRAFT')),
      })),
    };
  }

  async cancelChange(admin: AdminContext, storeId: string, reason: string, ctx: { ip?: string; correlationId?: string }) {
    await this.scoped(admin, storeId);
    return this.bankChange.cancel(storeId, { type: 'ADMIN', userId: admin.userId, role: admin.role, ip: ctx.ip, reason, correlationId: ctx.correlationId });
  }

  /** Primary accounts of partners with a store in the admin's area, oldest first. */
  async list(admin: AdminContext, tab?: ShopBankTab) {
    const inScope: Prisma.BankAccountWhereInput = { isPrimary: true, accountNumberEnc: { not: null }, partnerAccount: { stores: { some: storeFilter(admin) } } };
    const rows = await this.prisma.bankAccount.findMany({
      where: { ...inScope, ...(tab ? { verificationStatus: STATUS_OF[tab] } : { verificationStatus: { in: Object.values(STATUS_OF) } }) },
      include: {
        partnerAccount: {
          select: {
            legalName: true,
            stores: { where: storeFilter(admin), select: { id: true, name: true, status: true }, orderBy: { createdAt: 'asc' }, take: 20 },
            members: { where: { role: 'OWNER' }, select: { user: { select: { fullName: true } } }, take: 1 },
          },
        },
      },
      orderBy: { createdAt: 'asc' },
      take: 200,
    });
    const counts = await this.prisma.bankAccount.groupBy({ by: ['verificationStatus'], where: inScope, _count: true });
    const byStatus = Object.fromEntries(counts.map((c) => [c.verificationStatus, c._count]));
    return {
      counts: Object.fromEntries((Object.keys(STATUS_OF) as ShopBankTab[]).map((t) => [t, byStatus[STATUS_OF[t]] ?? 0])),
      accounts: rows.map((b) => ({
        ...accountView(b),
        legalName: b.partnerAccount.legalName,
        ownerName: b.partnerAccount.members[0]?.user.fullName ?? null,
        // Trading shops first: a partner's abandoned drafts are not the shop finance is looking for.
        stores: [...b.partnerAccount.stores].sort((x, y) => Number(x.status === 'DRAFT') - Number(y.status === 'DRAFT')),
      })),
    };
  }

  /** The store's partner and its primary account, if the store is in the admin's area. */
  private async scoped(admin: AdminContext, storeId: string) {
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: {
        id: true, name: true, cityId: true, zoneId: true, pincode: true, partnerAccountId: true,
        partnerAccount: {
          select: {
            legalName: true,
            bankAccounts: { where: { isPrimary: true }, orderBy: { createdAt: 'desc' }, take: 1 },
            members: { where: { role: 'OWNER' }, select: { user: { select: { fullName: true } } }, take: 1 },
          },
        },
      },
    });
    if (!store) throw new ApiError(HttpStatus.NOT_FOUND, 'STORE_NOT_FOUND', 'Store not found');
    assertCityScope(admin, store);
    return { store, bank: store.partnerAccount.bankAccounts[0] ?? null };
  }

  /** The full number, for checking against the bank proof. Reading it is audited. */
  async get(admin: AdminContext, storeId: string, ip?: string) {
    const { store, bank } = await this.scoped(admin, storeId);
    if (bank) await this.audit.log({ actorUserId: admin.userId, actorType: 'ADMIN', entity: 'BankAccount', entityId: bank.id, action: 'UPDATE', after: { viewedFullNumber: true }, ip });
    return {
      storeId: store.id,
      storeName: store.name,
      legalName: store.partnerAccount.legalName,
      ownerName: store.partnerAccount.members[0]?.user.fullName ?? null,
      account: bank ? { ...accountView(bank), accountNumber: bank.accountNumberEnc ? decryptSecret(bank.accountNumberEnc) : null } : null,
    };
  }

  async review(admin: AdminContext, storeId: string, decision: 'VERIFIED' | 'FAILED', note: string | undefined, ctx: { ip?: string; correlationId?: string }) {
    const { store, bank } = await this.scoped(admin, storeId);
    if (!bank) throw new ApiError(HttpStatus.NOT_FOUND, 'NO_BANK_ACCOUNT', 'This shop has not added a bank account');
    if (bank.verificationStatus !== 'PENNY_DROP_PENDING') {
      throw new ApiError(HttpStatus.CONFLICT, 'BANK_NOT_PENDING', `This account is ${bank.verificationStatus.replace(/_/g, ' ').toLowerCase()}; only accounts waiting for a check can be reviewed`);
    }
    const reviewNote = decision === 'FAILED' ? (note?.trim() ?? null) : null;
    const saved = await this.prisma.$transaction(async (tx) => {
      // Only the row that is still pending: two finance people checking at once cannot both decide.
      const n = await tx.bankAccount.updateMany({
        where: { id: bank.id, verificationStatus: 'PENNY_DROP_PENDING' },
        data: { verificationStatus: decision, reviewNote, reviewedById: admin.userId, reviewedAt: new Date() },
      });
      if (!n.count) throw new ApiError(HttpStatus.CONFLICT, 'BANK_NOT_PENDING', 'Someone has just reviewed this account');
      await this.audit.log(
        {
          actorUserId: admin.userId,
          actorType: 'ADMIN',
          entity: 'BankAccount',
          entityId: bank.id,
          action: 'STATUS_CHANGE',
          before: { status: bank.verificationStatus },
          after: { status: decision, ...(reviewNote ? { note: reviewNote } : {}) },
          ip: ctx.ip,
        },
        tx,
      );
      await this.events.publish(tx, {
        type: 'bank.verification_updated',
        data: { storeId: store.id, bankAccountId: bank.id, status: decision, nameMatchScore: bank.nameMatchScore, reviewNote },
        actor: { type: 'ADMIN', userId: admin.userId, role: admin.role },
        correlationId: ctx.correlationId,
      });
      return tx.bankAccount.findUniqueOrThrow({ where: { id: bank.id } });
    });
    // Every store of this partner uses the account.
    const stores = await this.prisma.store.findMany({ where: { partnerAccountId: store.partnerAccountId }, select: { id: true } });
    for (const s of stores) await this.onboarding.refreshReadiness(s.id).catch(() => undefined);
    return { storeId: store.id, account: accountView(saved) };
  }
}
