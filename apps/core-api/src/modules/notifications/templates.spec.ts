import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { render } from './templates';

describe('PAYOUT_PAID copy', () => {
  it('says how much, to which account, when, and the bank reference, in every language', () => {
    for (const lang of ['EN', 'HI', 'KN']) {
      const { title, body } = render('PAYOUT_PAID', lang, { store: 'Fresh Mart', amount: 105840, last4: '1122', date: '31 Dec', utr: 'HDFC123' });
      assert.match(title, /₹1,058\.40/);
      assert.match(title, /Fresh Mart/);
      for (const part of ['1122', '31 Dec', 'HDFC123']) assert.ok(body.includes(part), `${lang}: ${body}`);
    }
    assert.equal(render('PAYOUT_PAID', 'EN', { store: 'S', amount: 120000, date: '31 Dec', utr: 'U1' }).body, 'Delivez sent ₹1,200 to your account on 31 Dec. Bank reference (UTR) U1. The statement is in Settings > Bank & payouts.');
  });
});

describe('STORE_STATUS copy', () => {
  it('a resume tells the shop to tap Open (the store stays closed until it does)', () => {
    for (const lang of ['EN', 'HI', 'KN']) {
      const { title, body } = render('STORE_STATUS', lang, { store: "Ravi's Kitchen", to: 'LIVE', action: 'RESUME' });
      assert.match(title, /Ravi's Kitchen/);
      assert.match(body, /Open|खुला|ತೆರೆದಿದೆ/);
    }
    assert.equal(render('STORE_STATUS', 'EN', { store: 'S', to: 'LIVE', action: 'RESUME' }).title, 'Orders resumed for S');
  });
  it('other changes keep the status line and the reason', () => {
    const paused = render('STORE_STATUS', 'EN', { store: 'S', to: 'PAUSED', reason: 'Hygiene check', action: 'PAUSE' });
    assert.equal(paused.title, 'S is paused by Delivez');
    assert.equal(paused.body, 'Hygiene check');
    assert.equal(render('STORE_STATUS', 'EN', { store: 'S', to: 'LIVE', action: 'APPROVE_LIVE' }).title, 'S is approved and live');
  });
});
