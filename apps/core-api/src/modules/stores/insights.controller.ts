import { Controller, Get, Param, ParseUUIDPipe, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodQuery } from '../../common/zod-query';
import { PrismaService } from '../../prisma/prisma.service';
import { Apps } from '../identity/auth.decorators';
import { PartnerRoles, StoreAccessGuard } from '../partners/store-access.guard';
import { computeInsights, periodOf, type InsightDays } from './insights';
import { storeRecord } from './store-record';

const query = z.object({ days: z.enum(['7', '30', '90']).default('7').describe('The last 7, 30 or 90 days, today included (India time)') });

// Orders the shop really received: not unpaid carts or prescriptions still being checked. Like the sales card, live servers
// also leave out simulator test orders, while development keeps them so the screen isn't empty.
const REAL = () => ({ status: { notIn: ['DRAFT', 'AWAITING_RX_REVIEW'] as ('DRAFT' | 'AWAITING_RX_REVIEW')[] }, ...(process.env.NODE_ENV === 'production' ? { isTestOrder: false } : {}) });

/** Partner app → Insights (P23): sales, orders, busy hours, top items, prep time and ratings. */
@ApiTags('store insights')
@ApiBearerAuth()
@Apps('PARTNERS')
@UseGuards(StoreAccessGuard)
@Controller('partners/stores/:storeId')
export class InsightsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('insights')
  @PartnerRoles('OWNER', 'MANAGER', 'ACCOUNTANT')
  async insights(@Param('storeId', ParseUUIDPipe) storeId: string, @ZodQuery(query) q: z.infer<typeof query>) {
    const days = Number(q.days) as InsightDays;
    const now = new Date();
    const { from, prevFrom } = periodOf(days, now);
    const select = {
      status: true, placedAt: true, acceptedAt: true, readyAt: true, grandTotal: true, discountAmount: true, promisedPrepMinutes: true, fulfilmentType: true, cancelCode: true, cancelFault: true, orderNumber: true,
      items: { select: { productName: true, qty: true, lineTotal: true } },
    } as const;
    const [orders, previous, reviews] = await Promise.all([
      this.prisma.order.findMany({ where: { storeId, ...REAL(), placedAt: { gte: from, lte: now } }, select }),
      this.prisma.order.findMany({ where: { storeId, ...REAL(), placedAt: { gte: prevFrom, lt: from } }, select: { ...select, items: false } }),
      this.prisma.review.findMany({ where: { storeId, isHidden: false, createdAt: { gte: from, lte: now } }, select: { rating: true, createdAt: true } }),
    ]);
    const withValue = <T extends { grandTotal: number; discountAmount: number }>(o: T) => ({ ...o, value: o.grandTotal + o.discountAmount });
    return { ...computeInsights(days, orders.map(withValue), previous.map((o) => ({ ...withValue(o), items: [] })), reviews, now), record: storeRecord(orders, previous) };
  }
}
