import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { keccak256 } from 'viem';
import { checkPolicy, PaymentRecords, runPayer } from '../src/payer.ts';
import type { PayerPolicy } from '../src/payer.ts';
import { signRequest } from '../src/receiver.ts';
import { NETWORKS } from '../src/config.ts';
import { listen, MERCHANT, OTHER, produceBlocks, setup, signTerms, tempDir } from './helpers.ts';

const policy: PayerPolicy = {
  network: NETWORKS.sepolia, allowedRecipient: MERCHANT, maxUnitsPerPayment: 1_000_000n,
  budgetUnits: 5_000_000n, maxFeePerGas: 50_000_000_000n,
};

test('the payer signs only inside the owner policy', async t => {
  const { receiver } = setup(t);
  const request = signRequest((await receiver.createPurchase('demo-account')).terms);
  assert.equal(checkPolicy(request, policy, 0n), null);
  assert.equal(checkPolicy({ ...request, chainId: '1' }, policy, 0n), 'wrong_chain');
  assert.equal(checkPolicy({ ...request, token: OTHER }, policy, 0n), 'not_usdc');
  assert.equal(checkPolicy({ ...request, recipient: OTHER }, policy, 0n), 'recipient_not_allowed');
  assert.equal(checkPolicy({ ...request, units: '1000001' }, policy, 0n), 'over_per_payment_limit');
  assert.equal(checkPolicy(request, policy, 4_500_000n), 'over_budget');
  assert.equal(checkPolicy({ ...request, maxFeePerGas: '50000000001' }, policy, 0n), 'fee_above_policy');
});

test('the budget counts signed payments on the same network only', async t => {
  const { receiver } = setup(t);
  const request = signRequest((await receiver.createPurchase('demo-account')).terms);
  const records = new PaymentRecords(join(tempDir(t), 'payer-record.json'));
  records.upsert({ invoiceId: request.invoiceId, units: request.units, state: 'needs_review', request });
  assert.equal(records.committedUnits(NETWORKS.sepolia.chainId), 1_000_000n);
  assert.equal(records.committedUnits(NETWORKS.ethereum.chainId), 0n);
});

test('a payer without funds is told so and the program stops cleanly', async t => {
  const { key, chain, receiver } = setup(t);
  chain.usdcBalance = 0n;
  const serverUrl = await listen(t, receiver);
  const lines: string[] = [];
  const records = new PaymentRecords(join(tempDir(t), 'payer-record.json'));
  assert.equal(await runPayer({ serverUrl, accountId: 'demo-account', privateKey: key, policy, records, pollMs: 5, log: line => lines.push(line) }), 'refused');
  assert.match(lines.join('\n'), /The payer holds 0 USDC/);
  assert.deepEqual(records.all(), []);
});

test('end to end: one purchase, one payment, then the paid API answers', async t => {
  const { key, chain, ledger, receiver } = setup(t);
  const serverUrl = await listen(t, receiver);
  const records = new PaymentRecords(join(tempDir(t), 'payer-record.json'));
  const stop = produceBlocks(chain, receiver);
  try {
    const result = await runPayer({ serverUrl, accountId: 'demo-account', privateKey: key, policy, records, pollMs: 5 });
    assert.equal(result, 'paid');
  } finally { await stop(); }
  assert.equal(chain.sentCount(), 1);
  assert.deepEqual(ledger.counts(), { allocations: 1, entitlements: 1 });
  assert.deepEqual(records.all().map(item => item.state), ['paid']);
});

test('after a crash while signing, the payer resumes the same invoice with the same bytes and creates no new purchase', async t => {
  const { key, chain, receiver } = setup(t);
  const serverUrl = await listen(t, receiver);
  const { terms } = await receiver.createPurchase('demo-account');
  const request = signRequest(terms);
  const records = new PaymentRecords(join(tempDir(t), 'payer-record.json'));
  records.upsert({ invoiceId: request.invoiceId, units: request.units, state: 'signing', request });
  const calls: string[] = [];
  const watched: typeof fetch = (input, init) => { calls.push(`${init?.method} ${new URL(String(input)).pathname}`); return fetch(input, init); };
  const stop = produceBlocks(chain, receiver);
  try {
    assert.equal(await runPayer({ serverUrl, accountId: 'demo-account', privateKey: key, policy, records, pollMs: 5, fetch: watched }), 'paid');
  } finally { await stop(); }
  assert.equal(calls.includes('POST /purchases'), false);
  assert.deepEqual(chain.sent, [await signTerms(key, terms)], 'deterministic signing: same bytes as the first attempt would have had');
  assert.equal(records.all()[0]!.txHash, keccak256(chain.sent[0]!));
});

test('after needs_review, neither the payer nor the server lets a new payment start, even with budget left', async t => {
  const { key, chain, receiver } = setup(t);
  chain.failExecution = true;
  const serverUrl = await listen(t, receiver);
  const records = new PaymentRecords(join(tempDir(t), 'payer-record.json'));
  const run = (recordsFile: PaymentRecords) =>
    runPayer({ serverUrl, accountId: 'demo-account', privateKey: key, policy, records: recordsFile, pollMs: 5 });
  const stop = produceBlocks(chain, receiver);
  try {
    assert.equal(await run(records), 'needs_review');
    // The same program again: its own record stops it.
    assert.equal(await run(records), 'needs_review');
    // A program that lost its record: the server stops it.
    assert.equal(await run(new PaymentRecords(join(tempDir(t), 'fresh-record.json'))), 'needs_review');
  } finally { await stop(); }
  assert.equal(chain.sentCount(), 1);
});
