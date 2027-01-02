import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { prepare, setErrorSink, type ErrorReport, type ErrorSource } from '../../common/error-log';
import { BUILD } from '../../common/version';
import { PrismaService } from '../../prisma/prisma.service';

/** Errors kept after they were last seen. */
const KEEP_DAYS = 90;
/** At most this many writes a minute, so an error storm (or spam on the public endpoint) can't flood the database. */
const MAX_WRITES_PER_MINUTE = 120;

@Injectable()
export class ErrorLogService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('ErrorLog');
  private window = { start: 0, writes: 0 };

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit() {
    setErrorSink(async (r) => { await this.record(r); });
  }

  onModuleDestroy() {
    setErrorSink(null);
  }

  /** Stores an error, or counts it again if it has been seen before (and opens it again if it was marked fixed). */
  async record(report: ErrorReport, now = new Date()): Promise<'saved' | 'dropped'> {
    if (now.getTime() - this.window.start > 60_000) this.window = { start: now.getTime(), writes: 0 };
    if (++this.window.writes > MAX_WRITES_PER_MINUTE) return 'dropped';
    const row = prepare({ ...report, release: report.release ?? (report.source === 'API' ? BUILD.commit : null) });
    const { fingerprint, source, message, stack, where, release, lastCorrelationId, userAgent } = row;
    try {
      await this.prisma.appError.upsert({
        where: { fingerprint },
        create: { fingerprint, source, message, stack, where, release, lastCorrelationId, userAgent, firstSeenAt: now, lastSeenAt: now },
        update: {
          count: { increment: 1 },
          lastSeenAt: now,
          message,
          ...(stack ? { stack } : {}),
          ...(where ? { where } : {}),
          ...(release ? { release } : {}),
          lastCorrelationId,
          userAgent,
          resolvedAt: null,
          resolvedBy: null,
        },
      });
      // Now and then, forget errors nobody has seen for a long time.
      if (Math.random() < 0.01) await this.prisma.appError.deleteMany({ where: { lastSeenAt: { lt: new Date(now.getTime() - KEEP_DAYS * 86_400_000) } } });
      return 'saved';
    } catch (e) {
      this.logger.warn(`Could not store an error: ${e instanceof Error ? e.message : String(e)}`);
      return 'dropped';
    }
  }

  async list(state: 'open' | 'fixed' | 'all', source?: ErrorSource) {
    const where = {
      ...(state === 'open' ? { resolvedAt: null } : state === 'fixed' ? { resolvedAt: { not: null } } : {}),
      ...(source ? { source } : {}),
    };
    const since = new Date(Date.now() - 24 * 3600_000);
    const [items, open, last24h] = await Promise.all([
      this.prisma.appError.findMany({ where, orderBy: { lastSeenAt: 'desc' }, take: 100 }),
      this.prisma.appError.count({ where: { resolvedAt: null } }),
      this.prisma.appError.count({ where: { resolvedAt: null, lastSeenAt: { gte: since } } }),
    ]);
    return { items, open, last24h };
  }

  async resolve(id: string, by: string | null) {
    return this.prisma.appError.update({ where: { id }, data: { resolvedAt: new Date(), resolvedBy: by } });
  }

  async reopen(id: string) {
    return this.prisma.appError.update({ where: { id }, data: { resolvedAt: null, resolvedBy: null } });
  }
}
