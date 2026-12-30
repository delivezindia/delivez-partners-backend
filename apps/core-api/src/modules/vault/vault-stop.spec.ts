import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { askVault, refundsHeld, resetRefundStop } from './vault-stop';

const env = { VAULT_URL: 'https://vault.example/v1/', VAULT_KEY_NOW: 'k-now' } as NodeJS.ProcessEnv;
const answer = (status: number, body: unknown) => {
  const calls: { url: string; key: string }[] = [];
  const fn = async (url: string, init: { headers: Record<string, string> }) => {
    calls.push({ url, key: init.headers['x-api-key'] });
    return { status, json: async () => body };
  };
  return { fn, calls };
};

describe('Delivez Vault emergency stop for refunds', () => {
  it('holds new refunds while Vault has refunds suspended, asking with the app key', async () => {
    const v = answer(200, { suspended: { REFUNDS: true, PAYROLL: false } });
    const a = await askVault(env, v.fn);
    assert.equal(a.held, true);
    assert.match(a.reason, /suspended in Delivez Vault/);
    assert.deepEqual(v.calls, [{ url: 'https://vault.example/v1/control/suspensions/status', key: 'k-now' }]);
  });

  it('lets refunds go when they are not suspended', async () => {
    assert.equal((await askVault(env, answer(200, { suspended: { REFUNDS: false } }).fn)).held, false);
  });

  it('uses the Go key when there is no Now key', async () => {
    const v = answer(200, { suspended: { REFUNDS: false } });
    await askVault({ VAULT_URL: 'https://vault.example/v1', VAULT_KEY_GO: 'k-go' } as NodeJS.ProcessEnv, v.fn);
    assert.equal(v.calls[0].key, 'k-go');
  });

  it('without a Vault connection there is nothing to ask', async () => {
    const v = answer(200, { suspended: { REFUNDS: true } });
    const a = await askVault({} as NodeJS.ProcessEnv, v.fn);
    assert.equal(a.held, false);
    assert.equal(v.calls.length, 0);
  });

  it('when Vault cannot be asked, refunds go ahead unless told to block', async () => {
    const down = async () => { throw new Error('ECONNREFUSED'); };
    const a = await askVault(env, down);
    assert.equal(a.held, false);
    assert.match(a.reason, /could not be asked \(ECONNREFUSED\); refunds go ahead/);
    const b = await askVault({ ...env, VAULT_REFUND_STOP_ON_ERROR: 'block' }, down);
    assert.equal(b.held, true);
    assert.equal((await askVault(env, answer(401, { error: {} }).fn)).held, false);
    assert.match((await askVault(env, answer(200, { nope: 1 }).fn)).reason, /unexpected answer/);
  });

  it('caches the answer for a minute', async () => {
    resetRefundStop();
    const v = answer(200, { suspended: { REFUNDS: true } });
    const t = new Date('2026-12-25T10:00:00Z');
    assert.equal((await refundsHeld(env, v.fn, t)).held, true);
    assert.equal((await refundsHeld(env, v.fn, new Date(t.getTime() + 30_000))).held, true);
    assert.equal(v.calls.length, 1, 'cached');
    await refundsHeld(env, v.fn, new Date(t.getTime() + 61_000));
    assert.equal(v.calls.length, 2, 'asked again after a minute');
    resetRefundStop();
  });
});
