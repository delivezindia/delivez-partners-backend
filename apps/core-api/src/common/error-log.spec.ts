import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fingerprint, normalizeWhere, prepare, reportError, scrub, setErrorSink, type ErrorReport } from './error-log';
import { ErrorLogService } from '../modules/system/error-log.service';

describe('error log: what is stored', () => {
  it('removes phone numbers, emails, tokens and query strings', () => {
    const s = scrub('Failed for +91 98450 12345 / asha@example.com with Bearer abc.def.ghi-jkl at https://now.delivez.com/orders?otp=1234&q=milk and eyJhbGciOi.eyJzdWIi.sig_1');
    assert.doesNotMatch(s, /98450|12345|asha@|abc\.def|otp=1234|milk|eyJhbGciOi/);
    assert.match(s, /\[number\]/);
    assert.match(s, /\[email\]/);
    assert.match(s, /Bearer \[token\]/);
    assert.match(s, /https:\/\/now\.delivez\.com\/orders\?…/);
  });

  it('removes login codes', () => {
    assert.equal(scrub('Wrong code 482913 for request'), 'Wrong code [number] for request');
  });

  it('keeps ordinary error text readable', () => {
    assert.equal(scrub("TypeError: Cannot read properties of undefined (reading 'lat')"), "TypeError: Cannot read properties of undefined (reading 'lat')");
  });

  it('names pages and routes without ids or queries', () => {
    assert.equal(normalizeWhere('/stores/3f0c1e2a-1b2c-4d5e-8f90-123456789abc/orders?tab=NEW'), '/stores/:id/orders');
    assert.equal(normalizeWhere('/orders/DEL-123456'), '/orders/:ref');
    assert.equal(normalizeWhere('/v1/rider/tasks/42/status'), '/v1/rider/tasks/:n/status');
  });

  it('groups the same error from different builds, numbers and ids', () => {
    const a = fingerprint({ source: 'LOCAL', message: "TypeError: x is undefined (order 12)", stack: 'TypeError\n    at render (https://now.delivez.com/assets/index-AbC12345.js:10:20)' });
    const b = fingerprint({ source: 'LOCAL', message: "TypeError: x is undefined (order 99)", stack: 'TypeError\n    at render (https://now.delivez.com/assets/index-ZyX98765.js:11:5)' });
    const other = fingerprint({ source: 'ADMIN', message: "TypeError: x is undefined (order 12)", stack: 'TypeError\n    at render (https://now.delivez.com/assets/index-AbC12345.js:10:20)' });
    assert.equal(a, b);
    assert.notEqual(a, other);
  });

  it('trims long messages and stacks', () => {
    const r = prepare({ source: 'API', message: 'x'.repeat(2000), stack: 'y'.repeat(9000) });
    assert.equal(r.message.length, 500);
    assert.equal(r.stack!.length, 4000);
  });

  it('never throws from the exception filter, even when storing fails', async () => {
    setErrorSink(async () => { throw new Error('db down'); });
    assert.doesNotThrow(() => reportError({ source: 'API', message: 'boom' }));
    setErrorSink(null);
    assert.doesNotThrow(() => reportError({ source: 'API', message: 'boom' }));
  });
});

describe('error log: storing', () => {
  function fakePrisma() {
    const rows = new Map<string, any>();
    return {
      rows,
      appError: {
        upsert: async ({ where, create, update }: any) => {
          const row = rows.get(where.fingerprint);
          if (!row) return rows.set(where.fingerprint, { ...create, count: 1, resolvedAt: null }).get(where.fingerprint);
          const { count, ...rest } = update;
          Object.assign(row, rest, { count: row.count + count.increment });
          return row;
        },
        deleteMany: async () => ({ count: 0 }),
      },
    };
  }
  const report: ErrorReport = { source: 'PARTNERS', message: 'TypeError: boom', stack: 'TypeError: boom\n    at Orders (http://x/assets/Orders-abcdefgh.js:1:2)', where: '/stores/3f0c1e2a-1b2c-4d5e-8f90-123456789abc/orders' };

  it('counts a repeat instead of adding a row', async () => {
    const prisma = fakePrisma();
    const svc = new ErrorLogService(prisma as any);
    await svc.record(report);
    await svc.record(report);
    assert.equal(prisma.rows.size, 1);
    assert.equal([...prisma.rows.values()][0].count, 2);
    assert.equal([...prisma.rows.values()][0].where, '/stores/:id/orders');
  });

  it('opens an error marked fixed again when it comes back', async () => {
    const prisma = fakePrisma();
    const svc = new ErrorLogService(prisma as any);
    await svc.record(report);
    const row = [...prisma.rows.values()][0];
    row.resolvedAt = new Date();
    row.resolvedBy = 'u1';
    await svc.record(report);
    assert.equal(row.resolvedAt, null);
    assert.equal(row.resolvedBy, null);
  });

  it('stops writing during an error storm', async () => {
    const prisma = fakePrisma();
    const svc = new ErrorLogService(prisma as any);
    const now = new Date();
    const results = [];
    for (let i = 0; i < 130; i++) results.push(await svc.record({ source: 'API', message: `Error ${'x'.repeat(i)}` }, now));
    assert.equal(results.filter((r) => r === 'saved').length, 120);
    assert.equal(await svc.record({ source: 'API', message: 'later' }, new Date(now.getTime() + 61_000)), 'saved');
  });
});
