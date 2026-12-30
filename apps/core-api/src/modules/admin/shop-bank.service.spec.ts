import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { ApiError } from '../../common/api-exception.filter';
import { ShopBankService } from './shop-bank.service';

const BANK = {
  id: 'b1',
  accountHolderName: 'R K Traders',
  accountNumberEnc: null,
  accountNumberLast4: '4321',
  ifsc: 'HDFC0001234',
  bankName: 'HDFC Bank',
  upiId: null,
  verificationStatus: 'PENNY_DROP_PENDING',
  nameMatchScore: 0.55,
  reviewNote: null,
  reviewedAt: null,
  reviewedById: null,
  createdAt: new Date('2026-12-30T08:00:00Z'),
};
const ADMIN = { adminId: 'a1', userId: 'u-fin', role: 'FINANCE', cityIds: [] as string[], areaIds: [], pincodes: [], scopeLevel: 'NATIONAL', scopeIds: [] };

function world(bank: Record<string, unknown> | null = { ...BANK }) {
  const log = { audit: [] as unknown[], events: [] as { type: string; data: Record<string, unknown> }[], readiness: [] as string[], updates: [] as Record<string, unknown>[] };
  let row = bank ? { ...bank } : null;
  const tx = {
    bankAccount: {
      updateMany: async ({ where, data }: { where: { verificationStatus: string }; data: Record<string, unknown> }) => {
        if (!row || row.verificationStatus !== where.verificationStatus) return { count: 0 };
        log.updates.push(data);
        row = { ...row, ...data };
        return { count: 1 };
      },
      findUniqueOrThrow: async () => row,
    },
  };
  const prisma = {
    store: {
      findUnique: async () => ({ id: 's1', name: 'RK Kirana', cityId: 'blr', zoneId: null, pincode: '560038', partnerAccountId: 'p1', partnerAccount: { legalName: 'RK Traders Pvt Ltd', bankAccounts: row ? [row] : [], members: [] } }),
      findMany: async () => [{ id: 's1' }, { id: 's2' }],
    },
    $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
  };
  const svc = new ShopBankService(
    prisma as never,
    { log: async (e: unknown) => void log.audit.push(e) } as never,
    { publish: async (_t: unknown, e: { type: string; data: Record<string, unknown> }) => void log.events.push(e) } as never,
    { refreshReadiness: async (id: string) => void log.readiness.push(id) } as never,
    {} as never,
  );
  return { svc, log, setRow: (r: Record<string, unknown>) => (row = r) };
}

const isCode = (c: string) => (e: unknown) => e instanceof ApiError && e.code === c;

describe('ShopBankService.review', () => {
  let w: ReturnType<typeof world>;
  beforeEach(() => (w = world()));

  it('verifies a pending account: audited, the partner is told, every shop of the partner is refreshed', async () => {
    const r = await w.svc.review(ADMIN as never, 's1', 'VERIFIED', undefined, {});
    assert.equal(r.account.verificationStatus, 'VERIFIED');
    assert.equal(w.log.updates[0].reviewedById, 'u-fin');
    assert.equal(w.log.updates[0].reviewNote, null);
    assert.equal(w.log.events[0].type, 'bank.verification_updated');
    assert.equal(w.log.events[0].data.status, 'VERIFIED');
    assert.equal(w.log.audit.length, 1);
    assert.deepEqual(w.log.readiness, ['s1', 's2']);
  });

  it('sends it back as FAILED with the note the owner sees', async () => {
    const r = await w.svc.review(ADMIN as never, 's1', 'FAILED', '  Name on the cheque is another business ', {});
    assert.equal(r.account.verificationStatus, 'FAILED');
    assert.equal(r.account.reviewNote, 'Name on the cheque is another business');
    assert.equal(w.log.events[0].data.status, 'FAILED');
  });

  it('only a pending account can be reviewed, and only once', async () => {
    await w.svc.review(ADMIN as never, 's1', 'VERIFIED', undefined, {});
    await assert.rejects(w.svc.review(ADMIN as never, 's1', 'FAILED', 'too late', {}), isCode('BANK_NOT_PENDING'));
  });

  it('a shop with no account, or outside the admin area, cannot be reviewed', async () => {
    await assert.rejects(world(null).svc.review(ADMIN as never, 's1', 'VERIFIED', undefined, {}), isCode('NO_BANK_ACCOUNT'));
    await assert.rejects(w.svc.review({ ...ADMIN, cityIds: ['del'] } as never, 's1', 'VERIFIED', undefined, {}));
    assert.equal(w.log.updates.length, 0);
  });
});
