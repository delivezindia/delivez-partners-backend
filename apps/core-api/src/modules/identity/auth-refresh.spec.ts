import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { ApiError } from '../../common/api-exception.filter';
import { AuthService, REFRESH_GRACE_MS } from './auth.service';

type Sess = { id: string; userId: string; app: string; refreshTokenHash: string; prevRefreshTokenHash: string | null; rotatedAt: Date | null; revokedAt: Date | null; expiresAt: Date; user: { status: string } };
const hash = (t: string) => createHash('sha256').update(t).digest('hex');
let n = 0;
const tokens = {
  hashRefresh: hash,
  newRefreshToken: () => { const token = `rt-${++n}`; return { token, hash: hash(token) }; },
  signAccess: (c: { sid: string }) => `access-${c.sid}-${n}`,
};

/** One sessions row in memory, with the three queries refresh() makes. */
function setup(over: Partial<Sess> = {}) {
  const row: Sess = { id: 's1', userId: 'u1', app: 'ADMIN', refreshTokenHash: hash('rt-0'), prevRefreshTokenHash: null, rotatedAt: null, revokedAt: null, expiresAt: new Date(Date.now() + 86400e3), user: { status: 'ACTIVE' }, ...over };
  const matches = (w: Record<string, unknown>) =>
    Object.entries(w).every(([k, v]) => (k === 'rotatedAt' ? !!row.rotatedAt && row.rotatedAt > (v as { gt: Date }).gt : (row as Record<string, unknown>)[k] === v));
  const prisma = {
    session: {
      findUnique: async ({ where }: { where: { refreshTokenHash: string } }) => (row.refreshTokenHash === where.refreshTokenHash ? { ...row } : null),
      findFirst: async ({ where }: { where: Record<string, unknown> }) => (matches(where) ? { ...row } : null),
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Partial<Sess> }) => {
        if (!matches(where)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
  };
  const svc = new AuthService(prisma as never, tokens as never, {} as never, {} as never, {} as never);
  return { svc, row };
}
const refused = (e: unknown) => e instanceof ApiError && (e as ApiError & { code: string }).code === 'REFRESH_INVALID';

describe('refresh token rotation', () => {
  it('rotates: the new token works, the replaced one is remembered for the grace minute', async () => {
    const { svc, row } = setup();
    const t0 = new Date();
    const r = await svc.refresh('rt-0', t0);
    assert.equal(row.refreshTokenHash, hash(r.refreshToken));
    assert.equal(row.prevRefreshTokenHash, hash('rt-0'));
    assert.equal(row.rotatedAt, t0);
    const r2 = await svc.refresh(r.refreshToken, new Date(t0.getTime() + 1000));
    assert.notEqual(r2.refreshToken, r.refreshToken);
  });

  it('a refresh whose answer was lost: the old token works once more inside the minute', async () => {
    const { svc, row } = setup();
    const t0 = new Date();
    await svc.refresh('rt-0', t0); // the browser never saw this answer
    const again = await svc.refresh('rt-0', new Date(t0.getTime() + 5000));
    assert.equal(row.refreshTokenHash, hash(again.refreshToken), 'the browser carries on with a fresh token');
    assert.equal(row.prevRefreshTokenHash, null, 'and the old one is spent for good');
    await assert.rejects(svc.refresh('rt-0', new Date(t0.getTime() + 6000)), refused, 'a second reuse is refused');
  });

  it('the old token after the grace minute is refused', async () => {
    const { svc } = setup();
    const t0 = new Date();
    await svc.refresh('rt-0', t0);
    await assert.rejects(svc.refresh('rt-0', new Date(t0.getTime() + REFRESH_GRACE_MS + 1)), refused);
  });

  it('a logged-out, expired or blocked session is refused even in the grace minute', async () => {
    for (const over of [{ revokedAt: new Date() }, { expiresAt: new Date(Date.now() - 1000) }, { user: { status: 'BLOCKED' } }]) {
      const { svc, row } = setup(over);
      const t0 = new Date();
      await assert.rejects(svc.refresh('rt-0', t0), refused, JSON.stringify(over));
      Object.assign(row, { prevRefreshTokenHash: hash('rt-0'), refreshTokenHash: hash('other'), rotatedAt: t0 }, over);
      await assert.rejects(svc.refresh('rt-0', new Date(t0.getTime() + 1000)), refused, `grace, ${JSON.stringify(over)}`);
    }
  });

  it('an unknown token is refused', async () => {
    const { svc } = setup();
    await assert.rejects(svc.refresh('nope'), refused);
  });
});
