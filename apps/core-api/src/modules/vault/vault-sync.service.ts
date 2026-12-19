import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { Prisma } from '@delivez/db';
import { PrismaService } from '../../prisma/prisma.service';
import {
  codCollected,
  discountApplied,
  orderSettled,
  paymentCaptured,
  refundConfirmed,
  riderEarning,
  type CodRow,
  type PaymentRow,
  type RefundRow,
  type RiderTaskRow,
  type SettleRow,
  type VaultFact,
  type VaultSource,
} from './vault-events';

const TICK_MS = 60_000;
const BATCH = 200;
const SEND_BATCH = 100;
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
  readonly config = vaultConfig();

  constructor(private readonly prisma: PrismaService) {}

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
        WHERE p.provider <> 'COD' AND p."capturedAt" IS NOT NULL AND NOT o."isTestOrder" AND p."capturedAt" >= ${from}
          AND NOT EXISTS (SELECT 1 FROM vault_sync v WHERE v.key = 'now:pay:' || p.id)
        ORDER BY p."capturedAt" LIMIT ${BATCH}`;
      facts.push(...pays.map(paymentCaptured));

      const cods = await this.prisma.$queryRaw<CodRow[]>`
        SELECT o.id, o."orderNumber", o."storeId", o."grandTotal", COALESCE(o."deliveredAt", o."completedAt", o."updatedAt") AS at, r."riderCode"
        FROM orders o LEFT JOIN delivery_tasks t ON t."orderId" = o.id LEFT JOIN riders r ON r.id = t."riderId"
        WHERE o."paymentMode" = 'COD' AND o."paymentStatus" = 'COD_COLLECTED' AND o."fulfilmentType" = 'DELIVERY' AND NOT o."isTestOrder"
          AND COALESCE(o."deliveredAt", o."completedAt", o."updatedAt") >= ${from}
          AND NOT EXISTS (SELECT 1 FROM vault_sync v WHERE v.key = 'now:cod:' || o.id)
        ORDER BY at LIMIT ${BATCH}`;
      facts.push(...cods.map((o) => codCollected(o, cfg.hub)));

      // Settled once delivered (or collected) and any return window has closed, so the figures are final.
      const done = await this.prisma.$queryRaw<SettleRow[]>`
        SELECT o.id, o."orderNumber", o."storeId", COALESCE(o."deliveredAt", o."completedAt") AS at, o."itemsSubtotal", o."deliveryFee", o."discountAmount", s."commissionPct"
        FROM orders o JOIN stores s ON s.id = o."storeId"
        WHERE o.status IN ('DELIVERED', 'COMPLETED') AND NOT o."isTestOrder" AND COALESCE(o."deliveredAt", o."completedAt") >= ${from}
          AND (o."returnWindowEndsAt" IS NULL OR o."returnWindowEndsAt" < ${now} OR o."returnWindowClosedAt" IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM vault_sync v WHERE v.key = 'now:settle:' || o.id)
        ORDER BY at LIMIT ${BATCH}`;
      for (const o of done) {
        facts.push(orderSettled(o));
        const d = discountApplied(o);
        if (d) facts.push(d);
      }

      const refunds = await this.prisma.$queryRaw<RefundRow[]>`
        SELECT r.id, r.amount, r.reason, r."processedAt", o."orderNumber", o."storeId"
        FROM refunds r JOIN orders o ON o.id = r."orderId"
        WHERE r.status = 'PROCESSED' AND r."paymentId" IS NOT NULL AND r."processedAt" IS NOT NULL AND NOT o."isTestOrder" AND r."processedAt" >= ${from}
          AND NOT EXISTS (SELECT 1 FROM vault_sync v WHERE v.key = 'now:refund:' || r.id)
        ORDER BY r."processedAt" LIMIT ${BATCH}`;
      facts.push(...refunds.map(refundConfirmed));
    }

    if (cfg.keys.go) {
      const tasks = await this.prisma.$queryRaw<RiderTaskRow[]>`
        SELECT t.id, t.source::text AS source, r."riderCode", t."riderEarning" AS earning, COALESCE(t."deliveredAt", t."updatedAt") AS at, o."orderNumber"
        FROM delivery_tasks t JOIN riders r ON r.id = t."riderId" LEFT JOIN orders o ON o.id = t."orderId"
        WHERE t."riderEarning" IS NOT NULL AND t."riderEarning" > 0 AND t.status IN ('DELIVERED', 'FAILED') AND NOT COALESCE(o."isTestOrder", false)
          AND COALESCE(t."deliveredAt", t."updatedAt") >= ${from}
          AND NOT EXISTS (SELECT 1 FROM vault_sync v WHERE v.key = 'go:rider:' || t.id)
        ORDER BY at LIMIT ${BATCH}`;
      facts.push(...tasks.map((t) => riderEarning(t, cfg.hub)));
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
      const { occurredAt, ...payload } = row.payload as Record<string, unknown>;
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
