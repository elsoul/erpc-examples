import assert from 'node:assert/strict';
import test from 'node:test';
import { keccak256 } from 'viem';
import { RefusedError } from '../src/receiver.ts';
import { FakeChain } from './fake-chain.ts';
import { setup, signTerms } from './helpers.ts';

test('normal purchase: saved, sent, paid only after the transfer is finalized, entitlement once', async t => {
  const { key, chain, ledger, receiver } = setup(t);
  const { terms } = await receiver.createPurchase('demo-account');
  const signed = await signTerms(key, terms);
  const status = await receiver.acceptSigned(terms.invoiceId, signed);
  assert.equal(status.state, 'pending');
  assert.equal(status.txHash, keccak256(signed));
  assert.equal(ledger.status(terms.invoiceId).submission, 'accepted');
  assert.equal(status.reason, 'accepted_by_node', 'accepted by a node, not paid');

  chain.mine();
  assert.deepEqual((await receiver.tick())[0]!.result, { state: 'open', reason: 'awaiting_finality' });
  assert.equal(receiver.hasEntitlement('demo-account'), false);
  chain.finalize();
  assert.deepEqual((await receiver.tick())[0]!.result, { state: 'paid', reason: 'verified_finalized_transfer' });
  assert.equal(receiver.status(terms.invoiceId).state, 'paid');
  assert.equal(receiver.hasEntitlement('demo-account'), true);
  // Paid purchases are no longer tracked: further passes cannot grant again.
  assert.deepEqual(await receiver.tick(), []);
  assert.deepEqual(ledger.counts(), { allocations: 1, entitlements: 1 });
});

test('the hash is saved before sending: a timeout before the node accepted keeps the same bytes, never new ones', async t => {
  const { key, chain, ledger, receiver, advance } = setup(t);
  const { terms } = await receiver.createPurchase('demo-account');
  const signed = await signTerms(key, terms);
  chain.submission = 'timeout-before-accept';
  const status = await receiver.acceptSigned(terms.invoiceId, signed);
  assert.equal(status.state, 'pending');
  assert.equal(ledger.status(terms.invoiceId).submission, 'submission_unknown');
  assert.equal(status.reason, 'submission_result_unknown');
  assert.equal(ledger.signed(terms.invoiceId)!.txHash, keccak256(signed));

  chain.submission = 'ok';
  assert.deepEqual((await receiver.tick())[0]!.result, { state: 'open', reason: 'receipt_unknown' });
  assert.equal(chain.sentCount(), 1, 'no re-send before the interval');
  advance(60_000);
  await receiver.tick();
  assert.deepEqual(chain.sent, [signed, signed], 'the re-send is the same signed bytes');
  chain.mine(); chain.finalize();
  assert.equal((await receiver.tick())[0]!.result.state, 'paid');
});

test('lost reply after the node accepted: tracked by the saved hash and paid once, across a restart', async t => {
  const first = setup(t);
  const { terms } = await first.receiver.createPurchase('demo-account');
  const signed = await signTerms(first.key, terms);
  first.chain.submission = 'timeout-after-accept';
  assert.equal((await first.receiver.acceptSigned(terms.invoiceId, signed)).state, 'pending');
  first.ledger.close();

  // Restart: a new process opens the same ledger and keeps tracking the same hash.
  const second = setup(t, { dbPath: first.dbPath, chain: first.chain, key: first.key });
  first.chain.submission = 'ok';
  first.chain.mine(); first.chain.finalize();
  const [result] = await second.receiver.tick();
  assert.deepEqual(result, { invoiceId: terms.invoiceId, result: { state: 'paid', reason: 'verified_finalized_transfer' } });
  assert.equal(first.chain.sentCount(), 1, 'nothing was sent again');
  assert.deepEqual(second.ledger.counts(), { allocations: 1, entitlements: 1 });
});

test('the same signed bytes uploaded twice are a no-op; different bytes for the same invoice are refused', async t => {
  const { key, chain, receiver } = setup(t);
  const { terms } = await receiver.createPurchase('demo-account');
  const signed = await signTerms(key, terms);
  await receiver.acceptSigned(terms.invoiceId, signed);
  assert.equal((await receiver.acceptSigned(terms.invoiceId, signed)).state, 'pending');
  assert.equal(chain.sentCount(), 1);
  const cheaper = await signTerms(key, terms, { maxFeePerGas: terms.maxFeePerGas - 1n });
  await assert.rejects(receiver.acceptSigned(terms.invoiceId, cheaper), (error: unknown) =>
    error instanceof RefusedError && error.code === 'different_payment_already_saved');
});

test('while a purchase is open, the server returns it instead of creating a second payment', async t => {
  const { receiver } = setup(t);
  const first = await receiver.createPurchase('demo-account');
  const second = await receiver.createPurchase('demo-account');
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.terms.invoiceId, first.terms.invoiceId);
});

test('a failed execution or a nonce used by another transaction needs review only once finalized history shows it', async t => {
  const failed = setup(t);
  failed.chain.failExecution = true;
  const a = await failed.receiver.createPurchase('demo-account');
  await failed.receiver.acceptSigned(a.terms.invoiceId, await signTerms(failed.key, a.terms));
  failed.chain.mine();
  assert.deepEqual((await failed.receiver.tick())[0]!.result, { state: 'open', reason: 'execution_failed_before_finality' });
  failed.chain.finalize();
  assert.deepEqual((await failed.receiver.tick())[0]!.result, { state: 'needs_review', reason: 'execution_failed' });
  assert.equal(failed.receiver.hasEntitlement('demo-account'), false);

  const used = setup(t);
  const b = await used.receiver.createPurchase('demo-account');
  used.chain.submission = 'timeout-before-accept';
  await used.receiver.acceptSigned(b.terms.invoiceId, await signTerms(used.key, b.terms));
  used.chain.useNonceElsewhere(used.payer.address);
  assert.deepEqual((await used.receiver.tick())[0]!.result, { state: 'open', reason: 'nonce_used_unconfirmed' });
  used.advance(60_000);
  assert.deepEqual((await used.receiver.tick())[0]!.result, { state: 'needs_review', reason: 'nonce_used_by_another_transaction' });
  assert.equal(used.chain.sentCount(), 1, 'nothing was signed or sent again');
});

test('a faulty RPC view that clears before the re-send interval is looked at again, not turned into a review', async t => {
  const { key, chain, receiver } = setup(t);
  const { terms } = await receiver.createPurchase('demo-account');
  await receiver.acceptSigned(terms.invoiceId, await signTerms(key, terms));
  chain.mine(); chain.finalize();
  chain.reportedChainId = 1n;
  assert.deepEqual((await receiver.tick())[0]!.result, { state: 'open', reason: 'rpc_wrong_chain' });
  chain.reportedChainId = null;
  chain.hideTransactions = true;
  assert.deepEqual((await receiver.tick())[0]!.result, { state: 'open', reason: 'nonce_used_unconfirmed' });
  chain.hideTransactions = false;
  assert.deepEqual((await receiver.tick())[0]!.result, { state: 'paid', reason: 'verified_finalized_transfer' });
});

test('one stale receipt that shows a failure is read again before any review', async t => {
  const { key, chain, receiver } = setup(t);
  const { terms } = await receiver.createPurchase('demo-account');
  await receiver.acceptSigned(terms.invoiceId, await signTerms(key, terms));
  chain.mine(); chain.finalize();
  chain.staleFailedReceiptOnce = true;
  assert.deepEqual((await receiver.tick())[0]!.result, { state: 'paid', reason: 'verified_finalized_transfer' });
});

test('while a purchase needs review, the account gets no new purchase', async t => {
  const { key, chain, receiver } = setup(t);
  chain.failExecution = true;
  const { terms } = await receiver.createPurchase('demo-account');
  await receiver.acceptSigned(terms.invoiceId, await signTerms(key, terms));
  chain.mine(); chain.finalize();
  await receiver.tick();
  await assert.rejects(receiver.createPurchase('demo-account'), (error: unknown) =>
    error instanceof RefusedError && error.code === 'purchase_needs_review' && error.status === 409);
});

test('a payer without enough USDC is told before any purchase is saved', async t => {
  const chain = new FakeChain();
  chain.usdcBalance = 999_999n;
  const { receiver, ledger } = setup(t, { chain });
  await assert.rejects(receiver.createPurchase('demo-account'), (error: unknown) =>
    error instanceof RefusedError && error.code === 'payer_needs_usdc');
  assert.deepEqual(ledger.trackedInvoiceIds(), []);
});
