// The access-control matrix: every route of the API and who may call it, checked against the rules below and kept
// in docs/ACCESS_MATRIX.md. A new public route, an admin write open to every console role, or a shop route that no
// longer checks the shop fails here until someone decides it on purpose.
// UPDATE_ACCESS_MATRIX=1 rewrites the document after a deliberate change.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AdminRole, PartnerRole } from '@delivez/db';
import { AppModule } from '../app.module';
import { controllersOf, renderMatrix, routesOf } from './access-matrix';

const rows = routesOf(controllersOf(AppModule));
const key = (r: { method: string; path: string }) => `${r.method} ${r.path}`;
const keys = (f: (r: (typeof rows)[number]) => boolean) => rows.filter(f).map(key).sort();

/** Routes anyone may call, and why that is safe. */
const PUBLIC: Record<string, string> = {
  'POST /v1/auth/otp/request': 'login: asks for a code',
  'POST /v1/auth/otp/verify': 'login: checks the code',
  'POST /v1/auth/refresh': 'the refresh token in the body is the credential',
  'GET /v1/health': 'uptime checks',
  'POST /v1/client-errors': 'web apps report crashes, even on the login screen; scrubbed, 20 a minute per address, 120 writes a minute',
  'GET /v1/i18n/languages': 'app texts',
  'GET /v1/i18n/:code': 'app texts',
  'GET /v1/geo/cities': 'cities Delivez serves',
  'GET /v1/geo/pincodes/:code': 'PIN code lookup for the sign-up forms',
  'GET /v1/geo/search': 'address search (rate-limited by the map provider key)',
  'GET /v1/geo/reverse': 'address of a map pin',
  'PUT /v1/files/upload': 'the signed, expiring token in the link is the authorisation',
  'GET /v1/files/raw': 'the signed, expiring token in the link is the authorisation',
  'GET /v1/files/public/stores/:storeId/products/:file': 'product photos customers see; only that folder',
  'GET /v1/push/config': 'public Firebase web config',
  'POST /v1/integrations/one/jobs': 'Delivez One, checked by OneBridgeGuard (shared key)',
  'GET /v1/integrations/one/jobs/:service/:bookingId': 'Delivez One, checked by OneBridgeGuard',
  'POST /v1/integrations/one/jobs/:service/:bookingId/cancel': 'Delivez One, checked by OneBridgeGuard',
  'GET /v1/local/offers': 'customer app: running offers',
  'GET /v1/local/overview': 'customer app: welcome page',
  'GET /v1/local/serviceable/:pincode': 'customer app: PIN check',
  'GET /v1/local/stores': 'customer app: browse shops before login',
  'GET /v1/local/stores/:idOrSlug': 'customer app: a shop page before login',
  'GET /v1/local/stores/:idOrSlug/lab-slots': 'customer app: lab slots before login',
  'POST /v1/payments/razorpay/webhook': 'Razorpay; the signature header is checked in the handler',
  'GET /v1/rider/registration/options': 'rider app: sign-up choices before login',
};
/** Signed in with a token from any app: only the caller's own session, language and alerts. */
const ANY_APP = [
  'POST /v1/auth/logout', 'POST /v1/auth/logout-all', 'PUT /v1/me/language',
  'GET /v1/me/notifications', 'GET /v1/me/notifications/unread-count', 'POST /v1/me/notifications/read-all',
  'POST /v1/me/notifications/test', 'POST /v1/me/notifications/:id/read', 'POST /v1/me/push-tokens', 'DELETE /v1/me/push-tokens',
];
/** Partner-app routes without a :storeId, so StoreAccessGuard has no shop to check. */
const PARTNER_NO_STORE = ['GET /v1/partners/me', 'POST /v1/partners/onboarding'];
/** Shop writes any member may make: each only changes the caller's own PIN login. */
const PARTNER_ANY_MEMBER_WRITES = ['POST /v1/partners/stores/:storeId/pin-switch', 'PUT /v1/partners/stores/:storeId/staff/me/pin'];

describe('access matrix', () => {
  it('finds the routes', () => {
    assert.ok(rows.length > 300, `only ${rows.length} routes found`);
    assert.equal(new Set(rows.map(key)).size, rows.length, 'no two handlers share a method and path');
  });

  it('public routes are exactly the listed ones', () => {
    assert.deepEqual(keys((r) => r.public), Object.keys(PUBLIC).sort());
  });

  it('every other route is for one app, except the caller-only ones', () => {
    assert.deepEqual(keys((r) => !r.public && !r.apps), [...ANY_APP].sort());
  });

  it('admin routes: only admin tokens, through AdminGuard, and nothing else uses it', () => {
    for (const r of rows.filter((x) => x.path.startsWith('/v1/admin'))) {
      assert.deepEqual(r.apps, ['ADMIN'], key(r));
      assert.ok(r.guards.includes('AdminGuard'), `${key(r)} has no AdminGuard`);
    }
    for (const r of rows.filter((x) => x.guards.includes('AdminGuard'))) assert.deepEqual(r.apps, ['ADMIN'], key(r));
    for (const r of rows.filter((x) => x.apps?.includes('ADMIN'))) assert.ok(r.guards.includes('AdminGuard'), `${key(r)} has no AdminGuard`);
  });

  it('every admin route that changes something names who may do it', () => {
    const open = rows.filter((r) => r.guards.includes('AdminGuard') && r.method !== 'GET' && !r.adminRoles);
    assert.deepEqual(open.map(key), [], 'these fall back to every console role');
  });

  it('role lists name real roles', () => {
    const admin = new Set(Object.values(AdminRole) as string[]), partner = new Set(Object.values(PartnerRole) as string[]);
    for (const r of rows) {
      for (const x of r.adminRoles ?? []) assert.ok(admin.has(x), `${key(r)}: unknown admin role ${x}`);
      for (const x of r.partnerRoles ?? []) assert.ok(partner.has(x), `${key(r)}: unknown shop role ${x}`);
    }
  });

  it('shop routes check the shop: partner tokens, StoreAccessGuard and a :storeId', () => {
    const partner = rows.filter((r) => r.apps?.includes('PARTNERS'));
    for (const r of partner) assert.ok(r.guards.includes('StoreAccessGuard'), `${key(r)} has no StoreAccessGuard`);
    assert.deepEqual(partner.filter((r) => !r.path.includes(':storeId')).map(key).sort(), [...PARTNER_NO_STORE].sort());
    const anyMember = partner.filter((r) => r.path.includes(':storeId') && r.method !== 'GET' && !r.partnerRoles);
    assert.deepEqual(anyMember.map(key).sort(), [...PARTNER_ANY_MEMBER_WRITES].sort());
  });

  it('docs/ACCESS_MATRIX.md is up to date', () => {
    const file = join(__dirname, '../../../../docs/ACCESS_MATRIX.md');
    const doc = renderMatrix(rows, Object.values(AdminRole) as string[]);
    if (process.env.UPDATE_ACCESS_MATRIX === '1') writeFileSync(file, doc);
    let have = '';
    try {
      have = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    } catch {
      /* not written yet */
    }
    assert.ok(have === doc, 'docs/ACCESS_MATRIX.md is out of date: run UPDATE_ACCESS_MATRIX=1 pnpm --filter @delivez/core-api test and commit it');
  });
});
