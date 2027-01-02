import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { Prisma } from '@delivez/db';
import { decryptSecret } from '../../common/crypto';
import { EventBus } from '../../events/event-bus.service';
import { PrismaService } from '../../prisma/prisma.service';
import {
  accountFingerprint,
  bounceNote,
  codCollected,
  discountApplied,
  merchantProfile,
  orderCancelled,
  orderSettled,
  paymentCaptured,
  refundConfirmed,
  settlementFromPayout,
  riderEarning,
  riderProfile,
  type CancelRow,
  type CodRow,
  type PaymentRow,
  type RefundRow,
  type RiderBankRow,
  type RiderTaskRow,
  type SettleRow,
  payoutIsFresh,
  type VaultBalance,
  type VaultPayoutLines,
  type StoreProfileRow,
  type VaultFact,
  type VaultPayout,
  type VaultRiderReturn,
  type VaultSource,
} from './vault-events';

const TICK_MS = 60_000;
const BATCH = 200;
const SEND_BATCH = 100;
/** Shop details change rarely: look for changed ones every 10 minutes, not every minute. */
const PROFILE_EVERY_MS = 10 * 60_000;
/** A cancelled order is closed for the shop this long after it ended, once its refunds have gone through. */
export const CANCEL_SETTLE_MS = 30 * 60_000;
/** Minutes to wait after the 1st, 2nd… failed attempt to reach Vault; after the last one the row is FAILED. */
export const RETRY_MINUTES = [1, 5, 15, 60, 240, 240, 240, 240, 240, 240];

export interface VaultConfig {
  url: string;
  keys: Partial<Record<VaultSource, string>>;
  /** Vault hub (cost centre) that COD cash and rider costs are booked to, e.g. BLR-KRM. */
  hub: string;
  /** Only facts on or after this moment are sent (unset: everything, i.e. a full backfill). */
  from: Date | null;
}

/**
 * A moment as the database's own clock reads it. Timestamps here are stored in UTC without a zone; a Date sent as a
 * query value carries a zone, and Postgres would then read the stored times in the database's time zone (Asia/Kolkata
 * on some servers), 5½ hours off. Sending the UTC wall time as plain text cast to timestamp compares like with like.
 */
export const utcStamp = (d: Date) => d.toISOString().slice(0, 23).replace('T', ' ');

export function vaultConfig(env: NodeJS.ProcessEnv = process.env): VaultConfig | null {
  const url = (env.VAULT_URL ?? '').trim().replace(/\/+$/, '');
  const keys = { now: env.VAULT_KEY_NOW?.trim() || undefined, go: env.VAULT_KEY_GO?.trim() || undefined };
  if (!url || (!keys.now && !keys.go)) return null;
  const from = env.VAULT_SYNC_FROM ? new Date(env.VAULT_SYNC_FROM) : null;
  return { url, keys, hub: env.VAULT_HUB?.trim() || 'BLR-KRM', from: from && !Number.isNaN(from.getTime()) ? from : null };
}

/** What to do with a row after one attempt to send it (pure, for tests). */
export function afterSend(attempts: number, res: { status: number; body: unknown } | { error: string }, now = new Date()) {
  if ('error' in res) return retryOrFail(attempts, res.error, now);
  const body = (res.body ?? {}) as { event?: { status?: string; lastError?: string | null }; error?: { code?: string; message?: string } };
  // 200 duplicate · 201 posted · 202 Vault will retry itself · 422 Vault stored it as failed (bad payload).
  if ([200, 201, 202, 422].includes(res.status) && body.event)
    return { status: 'SENT', vaultStatus: body.event.status ?? null, lastError: body.event.lastError ?? null, sentAt: now, nextAt: now };
  const why = body.error ? `${body.error.code}: ${body.error.message}` : `HTTP ${res.status}`;
  // Wrong key, unknown type, not allowed for this source: sending again won't help until someone fixes it.
  if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) return { status: 'FAILED', vaultStatus: null, lastError: why, sentAt: null, nextAt: now };
  return retryOrFail(attempts, why, now);
}

/**
 * The body sent to Vault for a stored row. A merchant profile keeps the bank account number encrypted in vault_sync;
 * it is decrypted only here. If it cannot be read the bank is left out, and Vault holds the profile as incomplete.
 */
export function outgoing(payload: Record<string, unknown>, decrypt: (enc: string) => string = decryptSecret) {
  const { bankAccountNoEnc, ...rest } = payload;
  if (typeof bankAccountNoEnc !== 'string') return rest;
  try {
    return { ...rest, bankAccountNo: decrypt(bankAccountNoEnc) };
  } catch {
    const { ifsc: _ifsc, ...noBank } = rest;
    return noBank;
  }
}

function retryOrFail(attempts: number, why: string, now: Date) {
  const wait = RETRY_MINUTES[attempts - 1];
  if (wait === undefined) return { status: 'FAILED', vaultStatus: null, lastError: `Gave up after ${attempts} attempts: ${why}`, sentAt: null, nextAt: now };
  return { status: 'RETRY', vaultStatus: null, lastError: why, sentAt: null, nextAt: new Date(now.getTime() + wait * 60_000) };
}

/**
 * Sends Delivez Now and Delivez Go money events to Delivez Vault. Every minute it
 *  1. collects new facts from core-api's records (captured payments, COD collected, delivered orders, coupons,
 *     processed refunds, riders' earnings) into vault_sync, one row each, and
 *  2. sends the rows that are due to Vault's POST /events with that app's key.
 * Off unless VAULT_URL and VAULT_KEY_NOW / VAULT_KEY_GO are set. Test orders are never sent.
 */
@Injectable()
export class VaultSyncService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(VaultSyncService.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private profilesAt = 0;
  private payoutsAt = 0;
  private riderBanksAt = 0;
  private returnsAt = 0;
  readonly config = vaultConfig();

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventBus,
  ) {}

  onModuleInit() {
    if (!this.config) return;
    this.logger.log(`Delivez Vault sync on → ${this.config.url} (hub ${this.config.hub}${this.config.from ? `, from ${this.config.from.toISOString()}` : ''})`);
    if (process.env.DISABLE_SCHEDULERS === 'true') return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    setTimeout(() => void this.tick(), 5_000).unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  async tick() {
    if (this.running || !this.config) return;
    this.running = true;
    try {
      const found = await this.collect();
      const sent = await this.send();
      if (this.config.keys.now && Date.now() - this.payoutsAt >= PROFILE_EVERY_MS) {
        this.payoutsAt = Date.now();
        const got = await this.pullPayouts();
        if (got.stored) this.logger.log(`Vault payouts: ${got.stored} new shop payouts stored`);
      }
      if (this.config.keys.go && Date.now() - this.returnsAt >= PROFILE_EVERY_MS) {
        this.returnsAt = Date.now();
        const got = await this.pullRiderReturns();
        if (got.flagged) this.logger.log(`Vault rider returns: ${got.flagged} rider payout accounts sent back by the bank`);
      }
      if (found || sent.tried) this.logger.log(`Vault sync: ${found} new, ${sent.sent} sent, ${sent.retry} to retry, ${sent.failed} failed`);
    } catch (e) {
      this.logger.error(`Vault sync failed: ${(e as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  /** Finds facts not yet in vault_sync and records them. Returns how many were added. */
  async collect(now = new Date()): Promise<number> {
    const cfg = this.config!;
    const from = cfg.from ?? new Date(0);
    const facts: VaultFact[] = [];

    if (cfg.keys.now) {
      const pays = await this.prisma.$queryRaw<PaymentRow[]>`
        SELECT p.id, p."providerPaymentId", p.amount, p.method::text AS method, p."capturedAt", o."orderNumber", o."storeId", o."grandTotal", o.channel::text AS channel
        FROM payments p JOIN orders o ON o.id = p."orderId"
        WHERE p.provider <> 'COD' AND p."capturedAt" IS NOT NULL AND NOT o."isTestOrder" AND p."capturedAt" >= ${utcStamp(from)}::timestamp
          AND NOT EXISTS (SELECT 1 FROM vault_sync v WHERE v.key = 'now:pay:' || p.id)
        ORDER BY p."capturedAt" LIMIT ${BATCH}`;
      facts.push(...pays.map(paymentCaptured));

      const cods = await this.prisma.$queryRaw<CodRow[]>`
        SELECT o.id, o."orderNumber", o."storeId", o."grandTotal", COALESCE(o."deliveredAt", o."completedAt", o."updatedAt") AS at, r."riderCode"
        FROM orders o LEFT JOIN delivery_tasks t ON t."orderId" = o.id LEFT JOIN riders r ON r.id = t."riderId"
        WHERE o."paymentMode" = 'COD' AND o."paymentStatus" = 'COD_COLLECTED' AND o."fulfilmentType" = 'DELIVERY' AND NOT o."isTestOrder"
          AND COALESCE(o."deliveredAt", o."completedAt", o."updatedAt") >= ${utcStamp(from)}::timestamp
          AND NOT EXISTS (SELECT 1 FROM vault_sync v WHERE v.key = 'now:cod:' || o.id)
        ORDER BY at LIMIT ${BATCH}`;
      facts.push(...cods.map((o) => codCollected(o, cfg.hub)));

      // Settled once delivered (or collected) and any return window has closed, so the figures are final.
      const done = await this.prisma.$queryRaw<SettleRow[]>`
        SELECT o.id, o."orderNumber", o."storeId", COALESCE(o."deliveredAt", o."completedAt") AS at, o."itemsSubtotal", o."deliveryFee", o."discountAmount", s."commissionPct"
        FROM orders o JOIN stores s ON s.id = o."storeId"
        WHERE o.status IN ('DELIVERED', 'COMPLETED') AND NOT o."isTestOrder" AND COALESCE(o."deliveredAt", o."completedAt") >= ${utcStamp(from)}::timestamp
          AND (o."returnWindowEndsAt" IS NULL OR o."returnWindowEndsAt" < ${utcStamp(now)}::timestamp OR o."returnWindowClosedAt" IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM vault_sync v WHERE v.key = 'now:settle:' || o.id)
        ORDER BY at LIMIT ${BATCH}`;
      for (const o of done) {
        facts.push(orderSettled(o));
        const d = discountApplied(o);
        if (d) facts.push(d);
      }

      const refunds = await this.prisma.$queryRaw<RefundRow[]>`
        SELECT r.id, r.amount, r.reason, r."processedAt", o."orderNumber", o."storeId", r."manualBank", r."manualRef"
        FROM refunds r JOIN orders o ON o.id = r."orderId"
        WHERE r.status = 'PROCESSED' AND r."paymentId" IS NOT NULL AND r."processedAt" IS NOT NULL AND NOT o."isTestOrder" AND r."processedAt" >= ${utcStamp(from)}::timestamp
          AND NOT EXISTS (SELECT 1 FROM vault_sync v WHERE v.key = 'now:refund:' || r.id)
        ORDER BY r."processedAt" LIMIT ${BATCH}`;
      facts.push(...refunds.map(refundConfirmed));

      // Cancelled orders, closed for the shop once their money has settled down: at least half an hour after the end,
      // no refund on its way or failed (and not yet sent again), and every payment and refund of theirs already accepted by Vault (those from
      // before VAULT_SYNC_FROM never go, so they are not waited for or counted). Only a customer's own cancel keeps a
      // charge; any other order waits until the customer's refund has gone, so the shop holds no more than it is owed.
      const settleBy = new Date(now.getTime() - CANCEL_SETTLE_MS);
      const cancels = await this.prisma.$queryRaw<CancelRow[]>`
        SELECT o.id, o."orderNumber", o."storeId", COALESCE(o."cancelledAt", o."updatedAt") AS at, o."cancelCode" AS code, o."storeCompensation" AS owed, m.paid, m.refunded
        FROM orders o
        CROSS JOIN LATERAL (SELECT
          COALESCE((SELECT SUM(p.amount) FROM payments p JOIN vault_sync v ON v.key = 'now:pay:' || p.id WHERE p."orderId" = o.id AND v.status = 'SENT'), 0)::int AS paid,
          COALESCE((SELECT SUM(r.amount) FROM refunds r JOIN vault_sync v ON v.key = 'now:refund:' || r.id WHERE r."orderId" = o.id AND v.status = 'SENT'), 0)::int AS refunded) m
        WHERE o."cancelCode" IS NOT NULL AND o.status::text IN ('REJECTED', 'CANCELLED', 'DELIVERY_FAILED', 'REFUNDED') AND NOT o."isTestOrder"
          AND COALESCE(o."cancelledAt", o."updatedAt") >= ${utcStamp(from)}::timestamp AND COALESCE(o."cancelledAt", o."updatedAt") < ${utcStamp(settleBy)}::timestamp
          AND (o."cancelFault" = 'CUSTOMER' OR m.paid - m.refunded <= o."storeCompensation")
          AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r."orderId" = o.id AND (r.status = 'INITIATED' OR (r.status = 'FAILED' AND r."retriedAs" IS NULL)))
          AND NOT EXISTS (SELECT 1 FROM payments p WHERE p."orderId" = o.id AND p.provider <> 'COD' AND p."capturedAt" >= ${utcStamp(from)}::timestamp
            AND NOT EXISTS (SELECT 1 FROM vault_sync v WHERE v.key = 'now:pay:' || p.id AND v.status = 'SENT'))
          AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r."orderId" = o.id AND r.status = 'PROCESSED' AND r."paymentId" IS NOT NULL AND r."processedAt" >= ${utcStamp(from)}::timestamp
            AND NOT EXISTS (SELECT 1 FROM vault_sync v WHERE v.key = 'now:refund:' || r.id AND v.status = 'SENT'))
          AND NOT EXISTS (SELECT 1 FROM vault_sync v WHERE v.key = 'now:cxl:' || o.id)
        ORDER BY at LIMIT ${BATCH}`;
      facts.push(...cancels.map(orderCancelled));

      // Shops, so Vault can set each up as a merchant. Only shops that have been submitted for review or are trading.
      if (now.getTime() - this.profilesAt >= PROFILE_EVERY_MS) {
        this.profilesAt = now.getTime();
        const stores = await this.prisma.$queryRaw<StoreProfileRow[]>`
          SELECT s.id, s.name, s.email, s.phone, s."settlementCycle", p."legalName", p.gstin, p.pan, p."contactEmail", b."accountNumberEnc", b.ifsc
          FROM stores s JOIN partner_accounts p ON p.id = s."partnerAccountId"
          LEFT JOIN LATERAL (
            SELECT ba."accountNumberEnc", ba.ifsc FROM bank_accounts ba
            WHERE ba."partnerAccountId" = p.id AND ba."isPrimary" AND ba."verificationStatus" = 'VERIFIED' AND ba."accountNumberEnc" IS NOT NULL
            ORDER BY ba."createdAt" DESC LIMIT 1
          ) b ON true
          WHERE s.status::text IN ('UNDER_REVIEW', 'LIVE', 'LIMITED', 'PAUSED')`;
        const fresh = stores.map((x) => merchantProfile(x, now));
        const known = fresh.length
          ? new Set((await this.prisma.vaultSync.findMany({ where: { key: { in: fresh.map((f) => f.key) } }, select: { key: true } })).map((r) => r.key))
          : new Set<string>();
        facts.push(...fresh.filter((f) => !known.has(f.key)));
      }
    }

    if (cfg.keys.go) {
      const tasks = await this.prisma.$queryRaw<RiderTaskRow[]>`
        SELECT t.id, t.source::text AS source, r."riderCode", t."riderEarning" AS earning, COALESCE(t."deliveredAt", t."updatedAt") AS at, o."orderNumber"
        FROM delivery_tasks t JOIN riders r ON r.id = t."riderId" LEFT JOIN orders o ON o.id = t."orderId"
        WHERE t."riderEarning" IS NOT NULL AND t."riderEarning" > 0 AND t.status IN ('DELIVERED', 'FAILED') AND NOT COALESCE(o."isTestOrder", false)
          AND COALESCE(t."deliveredAt", t."updatedAt") >= ${utcStamp(from)}::timestamp
          AND NOT EXISTS (SELECT 1 FROM vault_sync v WHERE v.key = 'go:rider:' || t.id)
        ORDER BY at LIMIT ${BATCH}`;
      facts.push(...tasks.map((t) => riderEarning(t, cfg.hub)));

      // Riders' payout accounts that ops have verified, so Vault pays the riders into them.
      if (now.getTime() - this.riderBanksAt >= PROFILE_EVERY_MS) {
        this.riderBanksAt = now.getTime();
        const banks = await this.prisma.$queryRaw<RiderBankRow[]>`
          SELECT r."riderCode", b."accountHolderName", b."accountNumberEnc", b.ifsc
          FROM rider_bank_accounts b JOIN riders r ON r.id = b."riderId"
          WHERE b.status = 'VERIFIED'`;
        const fresh = banks.map((x) => riderProfile(x, now));
        const known = fresh.length
          ? new Set((await this.prisma.vaultSync.findMany({ where: { key: { in: fresh.map((f) => f.key) } }, select: { key: true } })).map((r) => r.key))
          : new Set<string>();
        facts.push(...fresh.filter((f) => !known.has(f.key)));
      }
    }

    if (!facts.length) return 0;
    const out = await this.prisma.vaultSync.createMany({
      data: facts.map((f) => ({
        key: f.key,
        source: f.source,
        type: f.type,
        status: f.payload ? 'RETRY' : 'SKIPPED',
        payload: { occurredAt: f.occurredAt.toISOString(), ...(f.payload ?? {}) } as Prisma.InputJsonValue,
        nextAt: now,
      })),
      skipDuplicates: true,
    });
    return out.count;
  }

  /** Sends due rows to Vault. */
  async send(now = new Date(), fetcher: typeof fetch = fetch) {
    const cfg = this.config!;
    const rows = await this.prisma.vaultSync.findMany({ where: { status: 'RETRY', nextAt: { lte: now } }, orderBy: { createdAt: 'asc' }, take: SEND_BATCH });
    const tally = { tried: rows.length, sent: 0, retry: 0, failed: 0 };
    for (const row of rows) {
      const key = cfg.keys[row.source as VaultSource];
      const { occurredAt, ...stored } = row.payload as Record<string, unknown>;
      const payload = outgoing(stored);
      let res: { status: number; body: unknown } | { error: string };
      if (!key) res = { status: 401, body: { error: { code: 'NO_KEY', message: `VAULT_KEY_${row.source.toUpperCase()} is not set` } } };
      else {
        try {
          const r = await fetcher(`${cfg.url}/events`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-api-key': key },
            body: JSON.stringify({ eventId: row.key, type: row.type, occurredAt, payload }),
            signal: AbortSignal.timeout(20_000),
          });
          res = { status: r.status, body: await r.json().catch(() => null) };
        } catch (e) {
          res = { error: `Vault not reachable: ${(e as Error).message}` };
        }
      }
      const attempts = row.attempts + 1;
      const next = afterSend(attempts, res, new Date());
      await this.prisma.vaultSync.update({ where: { key: row.key }, data: { attempts, ...next, lastError: next.lastError?.slice(0, 1000) ?? null } });
      if (next.status === 'SENT') tally.sent++;
      else if (next.status === 'RETRY') tally.retry++;
      else tally.failed++;
    }
    return tally;
  }

  /**
   * Reads the shop payouts Vault has made since the newest one stored here, into settlements (one row per payout,
   * keyed by the Vault id). Payouts to merchant ids that are not stores here are left out. Each new payout paid in
   * the last week also raises payout.paid, saved with it, so the owner hears the money was sent.
   */
  async pullPayouts(fetcher: typeof fetch = fetch, now = new Date()) {
    const cfg = this.config!;
    const key = cfg.keys.now;
    if (!key) return { read: 0, stored: 0 };
    const top = await this.prisma.settlement.aggregate({ _max: { vaultPayoutId: true } });
    let after = top._max.vaultPayoutId ?? 0;
    let read = 0;
    let stored = 0;
    for (let page = 0; page < 20; page++) {
      const r = await fetcher(`${cfg.url}/integrations/merchant-payouts?after=${after}&limit=100`, { headers: { accept: 'application/json', 'x-api-key': key }, signal: AbortSignal.timeout(20_000) });
      if (!r.ok) throw new Error(`Vault payouts: HTTP ${r.status}`);
      const body = (await r.json()) as { payouts: VaultPayout[]; next: number; more: boolean };
      read += body.payouts.length;
      const ids = [...new Set(body.payouts.map((p) => p.merchantId))];
      const stores = ids.length ? new Set((await this.prisma.store.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((x) => x.id)) : new Set<string>();
      for (const p of body.payouts.filter((x) => stores.has(x.merchantId))) {
        const row = settlementFromPayout(p);
        try {
          const made = await this.prisma.$transaction(async (tx) => {
            if (await tx.settlement.findUnique({ where: { vaultPayoutId: row.vaultPayoutId }, select: { id: true } })) return false;
            const s = await tx.settlement.create({ data: row, select: { id: true } });
            if (payoutIsFresh(p.paidOn, now)) {
              await this.events.publish(tx, { type: 'payout.paid', data: { storeId: p.merchantId, settlementId: s.id, amount: p.amount, utr: row.utr, paidOn: p.paidOn, last4: p.bankLast4 ?? null }, actor: { type: 'SYSTEM' } });
            }
            return true;
          });
          if (made) stored++;
        } catch (e) {
          // The same Vault payout stored by another pull a moment ago (vaultPayoutId is unique): already done.
          if ((e as { code?: string }).code !== 'P2002') throw e;
        }
      }
      if (!body.more || body.next <= after) break;
      after = body.next;
    }
    return { read, stored };
  }

  /**
   * What one shop is owed but not yet paid, read live from Vault for the shop's Payouts card. null when Vault is not
   * connected; NOT_SET_UP when Vault does not know the shop yet (it is set up from the shop's first merchant.profile).
   */
  async merchantBalance(storeId: string, fetcher: typeof fetch = fetch): Promise<VaultBalance | 'NOT_SET_UP' | null> {
    const key = this.config?.keys.now;
    if (!this.config || !key) return null;
    const r = await fetcher(`${this.config.url}/integrations/merchant-balance/${encodeURIComponent(storeId)}`, { headers: { accept: 'application/json', 'x-api-key': key }, signal: AbortSignal.timeout(8_000) });
    if (r.status === 404) return 'NOT_SET_UP';
    if (!r.ok) throw new Error(`Vault balance: HTTP ${r.status}`);
    return (await r.json()) as VaultBalance;
  }

  /** One payout's statement lines from Vault, by Vault's payout id. null when Vault is off or has no such payout. */
  async payoutLines(vaultPayoutId: number, fetcher: typeof fetch = fetch): Promise<VaultPayoutLines | null> {
    const key = this.config?.keys.now;
    if (!this.config || !key) return null;
    const r = await fetcher(`${this.config.url}/integrations/merchant-payouts/${vaultPayoutId}/lines`, { headers: { accept: 'application/json', 'x-api-key': key }, signal: AbortSignal.timeout(15_000) });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`Vault payout lines: HTTP ${r.status}`);
    return (await r.json()) as VaultPayoutLines;
  }

  /**
   * Reads the riders whose payout Vault's bank sent back. If the account it names (by fingerprint) is still the
   * rider's verified account here, it is marked not accepted with the reason, so the rider app asks for a different
   * one and it is no longer sent to Vault. An account the rider has already changed is left alone.
   */
  async pullRiderReturns(fetcher: typeof fetch = fetch, now = new Date()) {
    const cfg = this.config!;
    const key = cfg.keys.go;
    if (!key) return { read: 0, flagged: 0 };
    const r = await fetcher(`${cfg.url}/integrations/rider-returns`, { headers: { accept: 'application/json', 'x-api-key': key }, signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new Error(`Vault rider returns: HTTP ${r.status}`);
    const { returned } = (await r.json()) as { returned: VaultRiderReturn[] };
    if (!returned.length) return { read: 0, flagged: 0 };
    const riders = await this.prisma.rider.findMany({ where: { riderCode: { in: returned.map((x) => x.riderId) } }, select: { riderCode: true, bankAccount: true } });
    const byCode = new Map(riders.map((x) => [x.riderCode, x.bankAccount]));
    let flagged = 0;
    for (const x of returned) {
      const b = byCode.get(x.riderId);
      if (!b || b.status !== 'VERIFIED') continue;
      let number: string;
      try {
        number = decryptSecret(b.accountNumberEnc);
      } catch {
        continue;
      }
      if (accountFingerprint(number, b.ifsc) !== x.account) continue;
      const note = bounceNote(x);
      await this.prisma.$transaction([
        this.prisma.riderBankAccount.update({ where: { id: b.id }, data: { status: 'REJECTED', reviewNote: note, reviewedById: null, reviewedAt: now } }),
        this.prisma.auditLog.create({ data: { actorType: 'SYSTEM', entity: 'RiderBankAccount', entityId: b.id, action: 'STATUS_CHANGE', before: { status: b.status }, after: { status: 'REJECTED', note, vaultBatch: x.batch } } }),
      ]);
      flagged++;
    }
    return { read: returned.length, flagged };
  }

  /** Counts by status and the latest problems, for the admin screen. */
  async summary() {
    const byStatus = await this.prisma.vaultSync.groupBy({ by: ['source', 'type', 'status'], _count: { _all: true } });
    const problems = await this.prisma.vaultSync.findMany({
      where: { OR: [{ status: { in: ['FAILED', 'RETRY'] }, attempts: { gt: 0 } }, { vaultStatus: { in: ['FAILED', 'RETRY'] } }] },
      orderBy: { updatedAt: 'desc' },
      take: 50,
      select: { key: true, type: true, status: true, vaultStatus: true, attempts: true, lastError: true, nextAt: true, updatedAt: true },
    });
    return {
      enabled: !!this.config,
      url: this.config?.url ?? null,
      hub: this.config?.hub ?? null,
      sources: { now: !!this.config?.keys.now, go: !!this.config?.keys.go },
      counts: byStatus.map((x) => ({ source: x.source, type: x.type, status: x.status, count: x._count._all })),
      problems,
    };
  }

  /** Sends FAILED rows again (after the cause is fixed, e.g. a key or a Vault hub). */
  async retryFailed() {
    const r = await this.prisma.vaultSync.updateMany({ where: { status: 'FAILED' }, data: { status: 'RETRY', attempts: 0, nextAt: new Date() } });
    return { queued: r.count };
  }
}
