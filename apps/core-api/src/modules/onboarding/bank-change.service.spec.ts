import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { ApiError } from '../../common/api-exception.filter';
import { encryptSecret } from '../../common/crypto';
import { BANK_CHANGE_HOLD_HOURS, BankChangeService, isDue } from './bank-change.service';

process.env.BANK_ENC_KEY ??= Buffer.alloc(32, 7).toString('base64');

type Row = Record<string, any>;
const isCode = (c: string) => (e: unknown) => e instanceof ApiError && e.code === c;
const NOW = new Date('2026-12-31T06:00:00Z');

function world() {
  const rows: Row[] = [
    { id: 'cur', partnerAccountId: 'p1', isPrimary: true, verificationStatus: 'VERIFIED', accountNumberEnc: encryptSecret('50100012340001'), accountNumberLast4: '0001', ifsc: 'HDFC0001234', nameMatchScore: 1, activatesAt: null, activatedAt: null, cancelledAt: null, createdAt: new Date('2026-11-01') },
  ];
  const log = { events: [] as { type: string; data: Row }[], audit: [] as Row[] };
  const match = (r: Row, w: Row): boolean =>
    Object.entries(w).every(([k, v]) => {
      if (k === 'OR') return (v as Row[]).some((x) => match(r, x));
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        if ('not' in v) return r[k] !== v.not && (v.not !== null || r[k] != null);
        if ('lte' in v) return r[k] != null && r[k] <= v.lte;
        return true;
      }
      return r[k] === v;
    });
  const bankAccount = {
    create: async ({ data }: { data: Row }) => {
      const r = { id: `b${rows.length}`, activatedAt: null, cancelledAt: null, createdAt: new Date(), ...data };
      rows.push(r);
      return r;
    },
    findMany: async ({ where }: { where: Row }) => rows.filter((r) => match(r, where)),
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const hit = rows.filter((r) => match(r, where));
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    },
  };
  const tx = { bankAccount, store: { findFirst: async () => ({ id: 's1' }) } };
  const prisma = {
    ...tx,
    store: {
      ...tx.store,
      findUniqueOrThrow: async () => ({
        id: 's1',
        status: 'LIVE',
        partnerAccountId: 'p1',
        partnerAccount: { legalName: 'Meghana Foods Pvt Ltd', bankAccounts: rows.filter((r) => r.isPrimary || (r.activatesAt && !r.activatedAt && !r.cancelledAt)) },
      }),
    },
    user: { findUniqueOrThrow: async () => ({ phone: '+919800000001', fullName: 'Meghana Owner' }) },
    $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
  };
  let otpPhone = '+919800000001';
  const svc = new BankChangeService(
    prisma as never,
    { request: async () => ({ requestId: 'r1' }), verify: async () => ({ phone: otpPhone, purpose: 'BANK_CHANGE' }) } as never,
    { log: async (e: Row) => void log.audit.push(e) } as never,
    { publish: async (_t: unknown, e: { type: string; data: Row }) => void log.events.push(e) } as never,
    { check: async () => ({ bank: 'HDFC Bank' }) } as never,
  );
  return { svc, rows, log, otherPhone: () => (otpPhone = '+919811111111') };
}

const NEW = { accountHolderName: 'Meghana Foods Pvt Ltd', accountNumber: '50100099887755', ifsc: 'HDFC0001234', otpRequestId: 'r1', otp: '123456' };
const ACTOR = { userId: 'u1' };

describe('BankChangeService', () => {
  let w: ReturnType<typeof world>;
  beforeEach(() => (w = world()));

  it('an OTP-confirmed change waits 48 hours; payouts stay with the current account; the owner is told', async () => {
    const before = Date.now();
    const r = await w.svc.request('s1', NEW, ACTOR);
    const waitMs = new Date(r.change.activatesAt!).getTime() - before;
    assert.ok(Math.abs(waitMs - BANK_CHANGE_HOLD_HOURS * 3600_000) < 5000);
    assert.equal(w.rows.find((x) => x.id === 'cur')!.isPrimary, true);
    assert.equal(w.rows.find((x) => x.accountNumberLast4 === '7755')!.isPrimary, false);
    assert.equal(w.log.events[0].type, 'bank.change_requested');
  });

  it('refuses a code sent to another phone, an account in another name, and the same account', async () => {
    w.otherPhone();
    await assert.rejects(w.svc.request('s1', NEW, ACTOR), isCode('OTP_INVALID'));
    w = world();
    await assert.rejects(w.svc.request('s1', { ...NEW, accountHolderName: 'Some Other Person' }, ACTOR), isCode('BANK_CHANGE_NAME_MISMATCH'));
    await assert.rejects(w.svc.request('s1', { ...NEW, accountNumber: '50100012340001' }, ACTOR), isCode('SAME_ACCOUNT'));
    assert.equal(w.rows.length, 1, 'nothing saved');
  });

  it('only one change at a time; it can be cancelled, then never takes effect', async () => {
    await w.svc.request('s1', NEW, ACTOR);
    await assert.rejects(w.svc.request('s1', { ...NEW, accountNumber: '50100099887766' }, ACTOR), isCode('BANK_CHANGE_WAITING'));
    await w.svc.cancel('s1', { type: 'ADMIN', userId: 'a1', reason: 'Owner says it was not them' });
    assert.equal(w.log.events.at(-1)!.type, 'bank.change_cancelled');
    assert.equal(await w.svc.activateDue(new Date(Date.now() + 49 * 3600_000)), 0);
    assert.equal(w.rows.find((x) => x.id === 'cur')!.isPrimary, true);
  });

  it('takes effect only after the 48 hours: the new account becomes the payout account', async () => {
    await w.svc.request('s1', NEW, ACTOR);
    assert.equal(await w.svc.activateDue(new Date(Date.now() + 47 * 3600_000)), 0);
    assert.equal(await w.svc.activateDue(new Date(Date.now() + 49 * 3600_000)), 1);
    assert.equal(w.rows.find((x) => x.accountNumberLast4 === '7755')!.isPrimary, true);
    assert.equal(w.rows.find((x) => x.id === 'cur')!.isPrimary, false);
    assert.equal(w.log.events.at(-1)!.data.status, 'VERIFIED');
  });

  it('isDue', () => {
    const b = { activatesAt: new Date(NOW.getTime() - 1), activatedAt: null, cancelledAt: null };
    assert.equal(isDue(b, NOW), true);
    assert.equal(isDue({ ...b, cancelledAt: NOW }, NOW), false);
    assert.equal(isDue({ ...b, activatesAt: new Date(NOW.getTime() + 1) }, NOW), false);
  });
});
