import type { PrismaService } from '../../prisma/prisma.service';

/**
 * Rider test mode (ops console → Driver assignment → "Test mode"). While it is ON, riders can report "arrived" and
 * "delivered" from anywhere: the location check (within DISPATCH_GEOFENCE_KM of the pickup / drop point) is skipped,
 * so the flow can be tested without travelling. Everything else stays as normal — pickup and delivery codes, photos,
 * item / bag / seal checks, cash. OFF (the default) = normal rules.
 *
 * Stored as feature flag RIDER_TEST_MODE, so every API server sees the same value; read at most every few seconds.
 */
export const RIDER_TEST_MODE_KEY = 'RIDER_TEST_MODE';
const CACHE_MS = 5_000;
let cached: { on: boolean; at: number } | null = null;

export async function riderTestMode(prisma: PrismaService): Promise<boolean> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.on;
  const flag = await prisma.featureFlag.findUnique({ where: { key: RIDER_TEST_MODE_KEY }, select: { enabled: true } }).catch(() => null);
  cached = { on: !!flag?.enabled, at: Date.now() };
  return cached.on;
}

export async function riderTestModeState(prisma: PrismaService) {
  const flag = await prisma.featureFlag.findUnique({ where: { key: RIDER_TEST_MODE_KEY } });
  return { enabled: !!flag?.enabled, updatedAt: flag?.updatedAt ?? null };
}

export async function setRiderTestMode(prisma: PrismaService, enabled: boolean) {
  const flag = await prisma.featureFlag.upsert({ where: { key: RIDER_TEST_MODE_KEY }, update: { enabled }, create: { key: RIDER_TEST_MODE_KEY, enabled } });
  cached = { on: flag.enabled, at: Date.now() };
  return { enabled: flag.enabled, updatedAt: flag.updatedAt };
}
