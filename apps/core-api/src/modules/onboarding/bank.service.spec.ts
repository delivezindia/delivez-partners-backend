import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sameAsSentBack } from './bank.service';

const SENT_BACK = { verificationStatus: 'FAILED', reviewNote: 'Name on the cheque is another business', accountNumberEnc: 'enc:50100012349012', ifsc: 'HDFC0001234' };
const dec = (e: string) => e.slice(4);

describe('sameAsSentBack', () => {
  it('refuses the account finance just sent back, whatever the IFSC case', () => {
    assert.equal(sameAsSentBack(SENT_BACK, { accountNumber: '50100012349012', ifsc: 'hdfc0001234' }, dec), true);
  });
  it('a different number or branch is a new account', () => {
    assert.equal(sameAsSentBack(SENT_BACK, { accountNumber: '50100012349013', ifsc: 'HDFC0001234' }, dec), false);
    assert.equal(sameAsSentBack(SENT_BACK, { accountNumber: '50100012349012', ifsc: 'HDFC0009999' }, dec), false);
  });
  it('only an account finance reviewed counts: a failed penny drop, or a UPI ID, may be entered again', () => {
    assert.equal(sameAsSentBack({ ...SENT_BACK, reviewNote: null }, { accountNumber: '50100012349012', ifsc: 'HDFC0001234' }, dec), false);
    assert.equal(sameAsSentBack({ ...SENT_BACK, verificationStatus: 'PENNY_DROP_PENDING' }, { accountNumber: '50100012349012', ifsc: 'HDFC0001234' }, dec), false);
    assert.equal(sameAsSentBack(SENT_BACK, { ifsc: 'HDFC0001234' }, dec), false);
    assert.equal(sameAsSentBack(undefined, { accountNumber: '50100012349012', ifsc: 'HDFC0001234' }, dec), false);
  });
});
