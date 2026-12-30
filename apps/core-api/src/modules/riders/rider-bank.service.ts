import { HttpStatus, Injectable } from '@nestjs/common';
import type { RiderBankAccount } from '@delivez/db';
import { PrismaService } from '../../prisma/prisma.service';
import { ApiError } from '../../common/api-exception.filter';
import { decryptSecret, encryptSecret } from '../../common/crypto';
import { AuditService } from '../../events/audit.service';
import type { AdminContext } from '../admin/admin.guard';

export const IFSC = /^[A-Z]{4}0[A-Z0-9]{6}$/;

export interface PayoutAccountInput {
  accountHolderName: string;
  accountNumber: string;
  ifsc: string;
}

/** The account as the rider app shows it: never the full number. */
export function accountView(b: RiderBankAccount | null) {
  if (!b) return null;
  return { accountHolderName: b.accountHolderName, accountNumberLast4: b.accountNumberLast4, ifsc: b.ifsc, status: b.status, reviewNote: b.reviewNote, updatedAt: b.updatedAt };
}

/**
 * A rider's payout account (Delivez Go). The rider enters it in the rider app; ops check it against the rider's bank
 * proof and verify or reject it. Only a verified account is sent to Delivez Vault, which pays rider payouts into it
 * (a different account for a rider Vault already pays needs finance's approval there). Any change by the rider sets
 * it back to PENDING.
 */
@Injectable()
export class RiderBankService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  private async riderOf(userId: string) {
    const r = await this.prisma.rider.findUnique({ where: { userId }, include: { bankAccount: true } });
    if (!r) throw new ApiError(HttpStatus.NOT_FOUND, 'RIDER_NOT_FOUND', 'Register as a rider first');
    return r;
  }

  async mine(userId: string) {
    const r = await this.riderOf(userId);
    return { account: accountView(r.bankAccount) };
  }

  async save(userId: string, body: PayoutAccountInput, ip?: string) {
    const r = await this.riderOf(userId);
    if (r.status === 'SUSPENDED') throw new ApiError(HttpStatus.CONFLICT, 'RIDER_SUSPENDED', 'Your account is restricted; contact your hub to change your payout account');
    const number = body.accountNumber.replace(/\s/g, '');
    const ifsc = body.ifsc.trim().toUpperCase();
    const name = body.accountHolderName.trim();
    const cur = r.bankAccount;
    if (cur && cur.accountHolderName === name && cur.ifsc === ifsc && cur.status !== 'REJECTED' && decryptSecret(cur.accountNumberEnc) === number) return { account: accountView(cur) };
    if (cur && cur.status === 'REJECTED' && cur.reviewNote?.startsWith('Your bank sent back') && cur.ifsc === ifsc && decryptSecret(cur.accountNumberEnc) === number)
      throw new ApiError(HttpStatus.CONFLICT, 'ACCOUNT_SENT_BACK', 'Your bank sent a payout back from this account. Enter a different bank account');
    const data = { accountHolderName: name, accountNumberEnc: encryptSecret(number), accountNumberLast4: number.slice(-4), ifsc, status: 'PENDING', reviewNote: null, reviewedById: null, reviewedAt: null };
    const b = await this.prisma.riderBankAccount.upsert({ where: { riderId: r.id }, create: { riderId: r.id, ...data }, update: data });
    await this.audit.log({ actorUserId: userId, actorType: 'USER', entity: 'RiderBankAccount', entityId: b.id, action: cur ? 'UPDATE' : 'CREATE', before: cur ? { last4: cur.accountNumberLast4, ifsc: cur.ifsc, status: cur.status } : undefined, after: { last4: b.accountNumberLast4, ifsc, status: 'PENDING' }, ip });
    return { account: accountView(b) };
  }

  /** Riders of the admin's cities (and ones in no city yet). */
  private async scoped(admin: AdminContext, riderId: string) {
    const r = await this.prisma.rider.findUnique({ where: { id: riderId }, include: { bankAccount: true, application: { select: { cityId: true } }, user: { select: { fullName: true } } } });
    const city = r?.cityId ?? r?.application?.cityId ?? null;
    if (!r || (admin.cityIds.length && city && !admin.cityIds.includes(city))) throw new ApiError(HttpStatus.NOT_FOUND, 'RIDER_NOT_FOUND', 'Rider not found');
    return r;
  }

  /** For ops: accounts to check (or all), with the rider. */
  async list(admin: AdminContext, status?: string) {
    const rows = await this.prisma.riderBankAccount.findMany({
      where: {
        ...(status ? { status } : {}),
        ...(admin.cityIds.length ? { rider: { OR: [{ cityId: { in: admin.cityIds } }, { cityId: null }] } } : {}),
      },
      include: { rider: { select: { id: true, riderCode: true, status: true, hubName: true, user: { select: { fullName: true, phone: true } }, application: { select: { id: true } } } } },
      orderBy: { updatedAt: 'asc' },
      take: 200,
    });
    const counts = await this.prisma.riderBankAccount.groupBy({ by: ['status'], _count: true });
    return {
      counts: Object.fromEntries(counts.map((c) => [c.status, c._count])),
      accounts: rows.map((b) => ({ riderId: b.rider.id, riderCode: b.rider.riderCode, riderName: b.rider.user.fullName, riderStatus: b.rider.status, hub: b.rider.hubName, applicationId: b.rider.application?.id ?? null, ...accountView(b) })),
    };
  }

  /** The full number, for checking it against the bank proof. Reading it is audited. */
  async get(admin: AdminContext, riderId: string, ip?: string) {
    const r = await this.scoped(admin, riderId);
    const b = r.bankAccount;
    if (b) await this.audit.log({ actorUserId: admin.userId, actorType: 'ADMIN', entity: 'RiderBankAccount', entityId: b.id, action: 'UPDATE', after: { viewedFullNumber: true }, ip });
    return { riderId: r.id, riderCode: r.riderCode, riderName: r.user.fullName, account: b ? { ...accountView(b), accountNumber: decryptSecret(b.accountNumberEnc) } : null };
  }

  async review(admin: AdminContext, riderId: string, decision: 'VERIFIED' | 'REJECTED', note: string | undefined, ip?: string) {
    const r = await this.scoped(admin, riderId);
    const b = r.bankAccount;
    if (!b) throw new ApiError(HttpStatus.NOT_FOUND, 'NO_PAYOUT_ACCOUNT', 'This rider has not entered a payout account');
    if (b.status !== 'PENDING') throw new ApiError(HttpStatus.CONFLICT, 'ALREADY_REVIEWED', `This account is already ${b.status.toLowerCase()}; the rider must enter it again to be checked again`);
    const x = await this.prisma.riderBankAccount.update({ where: { id: b.id }, data: { status: decision, reviewNote: decision === 'REJECTED' ? (note ?? null) : null, reviewedById: admin.userId, reviewedAt: new Date() } });
    await this.audit.log({ actorUserId: admin.userId, actorType: 'ADMIN', entity: 'RiderBankAccount', entityId: b.id, action: 'STATUS_CHANGE', before: { status: b.status }, after: { status: decision, ...(note ? { note } : {}) }, ip });
    return { riderId: r.id, riderCode: r.riderCode, account: accountView(x) };
  }
}
