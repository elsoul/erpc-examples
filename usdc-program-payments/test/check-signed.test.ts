import assert from 'node:assert/strict';
import test from 'node:test';
import { keccak256 } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { checkSigned } from '../src/check-signed.ts';
import { transferData } from '../src/verify.ts';
import { OTHER, setup, signTerms } from './helpers.ts';

test('signed bytes are accepted only when every field matches the saved terms', async t => {
  const { key, receiver } = setup(t);
  const { terms } = await receiver.createPurchase('demo-account');
  const good = await signTerms(key, terms);
  assert.deepEqual(await checkSigned(good, terms), { ok: true, txHash: keccak256(good) });

  const cases: Array<[string, Promise<`0x${string}`>]> = [
    ['wrong_transfer_call', signTerms(key, terms, { recipient: OTHER })],
    ['wrong_transfer_call', signTerms(key, terms, { units: terms.units + 1n })],
    // Trailing bytes after a correct transfer call: decoded values alone would match.
    ['wrong_transfer_call', signTerms(key, terms, { data: `${transferData(terms)}ff` })],
    ['wrong_token_contract', signTerms(key, terms, { to: OTHER })],
    ['wrong_chain', signTerms(key, terms, { chainId: 1 })],
    ['wrong_nonce', signTerms(key, terms, { nonce: Number(terms.nonce) + 1 })],
    ['fee_above_terms', signTerms(key, terms, { maxFeePerGas: terms.maxFeePerGas + 1n })],
    ['gas_above_terms', signTerms(key, terms, { gas: terms.gasLimit + 1n })],
    ['sends_eth', signTerms(key, terms, { value: 1n })],
    ['signed_by_another_account', signTerms(generatePrivateKey(), terms)],
  ];
  for (const [reason, signed] of cases) {
    assert.deepEqual(await checkSigned(await signed, terms), { ok: false, reason }, reason);
  }
  assert.deepEqual(await checkSigned('0x02deadbeef', terms), { ok: false, reason: 'malformed_transaction' });
  assert.deepEqual(await checkSigned({ not: 'bytes' }, terms), { ok: false, reason: 'not_an_eip1559_transaction' });
});
