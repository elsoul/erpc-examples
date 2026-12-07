import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { encodeAbiParameters, encodeEventTopics, erc20Abi } from 'viem';
import { Ledger, reconcile, recover } from '../src/ledger.ts';
import { BLOCK_HASH, FixtureRpc, OTHER_HASH, fixtureLog, submitFixture } from '../src/fixture.ts';
import { INVOICE_ID, MERCHANT, PAYER, UNITS, USDC, exampleTerms, inspectPayment, makeFixtureIntent } from '../src/payment.ts';
import { inspectBeforeSigning, usdcUnits } from '../src/preflight.ts';

const wrongAddress = '0x3333333333333333333333333333333333333333';
function setup(path = ':memory:') {
  const intent = makeFixtureIntent();
  const ledger = new Ledger(path);
  ledger.createFixturePayment(intent);
  return { intent, ledger, rpc: new FixtureRpc(intent) };
}
function receipt(rpc: FixtureRpc) { return rpc.receipt as Record<string, unknown>; }
function logs(rpc: FixtureRpc) { return receipt(rpc).logs as Array<Record<string, unknown>>; }
function tempDatabase(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'erpc-payment-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'ledger.sqlite');
}

test('preflight uses native USDC integer units and a separate ETH gas budget; it only creates unsigned data', async t => {
  const { intent, ledger, rpc } = setup(); t.after(() => ledger.close());
  const preflight = await inspectBeforeSigning(rpc, intent, { maxFeePerGas: 20_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n });
  assert.equal(UNITS, 100_000_000n);
  assert.equal(preflight.tokenBalance, 150_000_000n);
  assert.equal(preflight.unsignedTransaction.to, USDC);
  assert.equal(preflight.unsignedTransaction.value, 0n);
  assert.equal(preflight.unsignedTransaction.data.slice(0, 10), '0xa9059cbb');
  assert.equal(rpc.submittedPayloads.length, 0);
  assert.equal(usdcUnits('100.000001'), 100_000_001n);
  for (const bad of ['100.0000001', '1e2', '-100', ' 100', '100USD', '0']) assert.throws(() => usdcUnits(bad));
});

test('a finalized canonical 100 USDC transfer pays the bound invoice and creates one downstream notification', async t => {
  const { intent, ledger, rpc } = setup(); t.after(() => ledger.close());
  assert.equal(await submitFixture(ledger, rpc, INVOICE_ID), 'accepted');
  assert.equal(ledger.status(INVOICE_ID).state, 'unpaid');
  assert.deepEqual(await reconcile(ledger, rpc, INVOICE_ID), { state: 'paid', reason: 'verified_finalized_transfer' });
  assert.deepEqual(ledger.counts(), { allocations: 1, notifications: 1 });
  assert.equal(ledger.evidence(INVOICE_ID)?.units, '100000000');
  assert.equal(ledger.evidence(INVOICE_ID)?.txHash, intent.txHash);
  assert.equal(ledger.evidence(INVOICE_ID)?.to, MERCHANT);
});

const holdCases: Array<{ name: string; reason: string; mutate: (rpc: FixtureRpc) => void }> = [
  { name: 'wrong token contract with identical Transfer ABI', reason: 'no_usdc_transfer', mutate: rpc => { logs(rpc)[0]!.address = wrongAddress; } },
  { name: 'wrong recipient', reason: 'wrong_recipient', mutate: rpc => { logs(rpc)[0]!.topics = encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: { from: PAYER, to: wrongAddress } }); } },
  { name: 'underpayment', reason: 'amount_mismatch', mutate: rpc => { logs(rpc)[0]!.data = encodeAbiParameters([{ type: 'uint256' }], [99_000_000n]); } },
  { name: 'overpayment under the exact amount policy', reason: 'amount_mismatch', mutate: rpc => { logs(rpc)[0]!.data = encodeAbiParameters([{ type: 'uint256' }], [101_000_000n]); } },
  { name: 'wrong payer', reason: 'wrong_payer', mutate: rpc => { logs(rpc)[0]!.topics = encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: { from: wrongAddress, to: MERCHANT } }); } },
  { name: 'nonzero padding in the sender address topic', reason: 'malformed_transfer', mutate: rpc => { (logs(rpc)[0]!.topics as string[])[1] = '0x' + 'ff'.repeat(12) + PAYER.slice(2); } },
  { name: 'nonzero padding in the recipient address topic', reason: 'malformed_transfer', mutate: rpc => { (logs(rpc)[0]!.topics as string[])[2] = '0x' + 'ff'.repeat(12) + MERCHANT.slice(2); } },
  { name: 'wrong chain', reason: 'wrong_chain', mutate: rpc => { rpc.chainId = '0xaa36a7'; } },
  { name: 'receipt reports failed execution', reason: 'execution_failed', mutate: rpc => { receipt(rpc).status = '0x0'; } },
  { name: 'receipt is not finalized', reason: 'awaiting_finality', mutate: rpc => { rpc.finalized = { number: '0x63', hash: OTHER_HASH }; } },
  { name: 'canonical block mismatch after a reorg', reason: 'canonical_mismatch', mutate: rpc => { rpc.canonical = { number: '0x64', hash: OTHER_HASH }; } },
  { name: 'finalized anchor disagrees with canonical block', reason: 'finalized_anchor_mismatch', mutate: rpc => { rpc.finalizedAnchor = { number: '0x65', hash: OTHER_HASH }; } },
  { name: 'receipt disappears during revalidation', reason: 'receipt_changed_during_check', mutate: rpc => { rpc.receiptOnSecondRead = null; } },
  { name: 'RPC read timeout', reason: 'rpc_timeout', mutate: rpc => { rpc.timeoutOn = 'eth_getTransactionReceipt'; } },
  { name: 'receipt is unknown', reason: 'receipt_unknown', mutate: rpc => { rpc.receipt = null; } },
  { name: 'finality unavailable', reason: 'finality_unavailable', mutate: rpc => { rpc.finalized = null; } },
  { name: 'receipt belongs to another transaction', reason: 'wrong_transaction', mutate: rpc => { receipt(rpc).transactionHash = OTHER_HASH; } },
  { name: 'transaction nonce is not the reserved intent nonce', reason: 'transaction_intent_mismatch', mutate: rpc => { (rpc.transaction as Record<string, unknown>).nonce = '0x8'; } },
  { name: 'transaction calldata differs from the authorized transfer', reason: 'transaction_intent_mismatch', mutate: rpc => { (rpc.transaction as Record<string, unknown>).input = '0x'; } },
  { name: 'removed event', reason: 'log_provenance_mismatch', mutate: rpc => { logs(rpc)[0]!.removed = true; } },
  { name: 'event block does not match receipt block', reason: 'log_provenance_mismatch', mutate: rpc => { logs(rpc)[0]!.blockHash = OTHER_HASH; } },
  { name: 'malformed RPC quantity', reason: 'rpc_unavailable_or_malformed', mutate: rpc => { rpc.chainId = '1'; } },
  { name: 'two distinct transfers need an explicit allocation policy', reason: 'ambiguous_transfers', mutate: rpc => { logs(rpc).push({ ...structuredClone(logs(rpc)[0]!), logIndex: '0x1' }); } },
  { name: 'conflicting content under the same event identity', reason: 'conflicting_duplicate_log', mutate: rpc => { logs(rpc).push({ ...structuredClone(logs(rpc)[0]!), data: encodeAbiParameters([{ type: 'uint256' }], [1n]) }); } },
];
for (const item of holdCases) {
  test(`hold: ${item.name}`, async t => {
    const { ledger, rpc } = setup(); t.after(() => ledger.close()); item.mutate(rpc);
    assert.deepEqual(await reconcile(ledger, rpc, INVOICE_ID), { state: 'hold', reason: item.reason });
    assert.equal(ledger.status(INVOICE_ID).state, 'hold');
    assert.deepEqual(ledger.counts(), { allocations: 0, notifications: 0 });
  });
}

test('repeated events and repeated notifications allocate one payment once', async t => {
  const { intent, ledger, rpc } = setup(); t.after(() => ledger.close());
  logs(rpc).push(fixtureLog(intent));
  assert.equal((await reconcile(ledger, rpc, INVOICE_ID)).state, 'paid');
  assert.equal((await reconcile(ledger, rpc, INVOICE_ID)).state, 'already_paid');
  assert.deepEqual(ledger.counts(), { allocations: 1, notifications: 1 });
});

test('equivalent log object member ordering does not cause a false hold', async t => {
  const { ledger, rpc } = setup(); t.after(() => ledger.close());
  const again = structuredClone(receipt(rpc));
  again.logs = (again.logs as Array<Record<string, unknown>>).map(log =>
    Object.fromEntries(Object.entries(log).reverse()));
  assert.deepStrictEqual(again, rpc.receipt);
  rpc.receiptOnSecondRead = again;
  assert.equal((await reconcile(ledger, rpc, INVOICE_ID)).state, 'paid');
  assert.deepEqual(ledger.counts(), { allocations: 1, notifications: 1 });
});

const upperHexDigits = (value: unknown): string => '0x' + String(value).slice(2).toUpperCase();
function recaseLog(log: Record<string, unknown>): void {
  log.address = String(log.address).toLowerCase();
  log.transactionHash = upperHexDigits(log.transactionHash);
  log.blockHash = upperHexDigits(log.blockHash);
  log.topics = (log.topics as string[]).map(upperHexDigits);
  log.data = upperHexDigits(log.data);
}

test('equivalent hex casing on receipt reread preserves the verified payment', async t => {
  const { intent, ledger, rpc } = setup(); t.after(() => ledger.close());
  logs(rpc)[0]!.logIndex = '0xa';
  const again = structuredClone(receipt(rpc));
  again.to = String(again.to).toLowerCase();
  again.transactionHash = upperHexDigits(again.transactionHash);
  again.blockHash = upperHexDigits(again.blockHash);
  const againLog = (again.logs as Array<Record<string, unknown>>)[0]!;
  recaseLog(againLog);
  againLog.logIndex = '0xA';
  rpc.receiptOnSecondRead = again;
  const decision = await inspectPayment(rpc, intent);
  assert.equal(decision.kind, 'verified');
  if (decision.kind === 'verified') assert.equal(decision.evidence.logIndex, 10);
});

test('equivalent hex casing is consistent for initial Transfer decoding and duplicate logs', async t => {
  const { ledger, rpc } = setup(); t.after(() => ledger.close());
  const original = structuredClone(logs(rpc)[0]!);
  recaseLog(logs(rpc)[0]!);
  logs(rpc).push(original);
  const transaction = rpc.transaction as Record<string, unknown>;
  transaction.input = upperHexDigits(transaction.input);
  assert.equal((await reconcile(ledger, rpc, INVOICE_ID)).state, 'paid');
  assert.deepEqual(ledger.counts(), { allocations: 1, notifications: 1 });
});

test('hex comparison does not hide noncanonical quantities, malformed bytes or real changes', async t => {
  const mutations: Array<(r: Record<string, unknown>, log: Record<string, unknown>) => void> = [
    r => { r.blockNumber = '0x064'; },
    (_, log) => { log.logIndex = '0x00'; },
    r => { r.blockHash = String(r.blockHash).replace('0x', '0X'); },
    (_, log) => { log.data = String(log.data) + '0'; },
    (_, log) => { delete log.data; },
    (_, log) => { log.data = encodeAbiParameters([{ type: 'uint256' }], [99_000_000n]); },
  ];
  for (const mutate of mutations) {
    const { ledger, rpc } = setup(); t.after(() => ledger.close());
    const again = structuredClone(receipt(rpc));
    const log = (again.logs as Array<Record<string, unknown>>)[0]!;
    recaseLog(log);
    mutate(again, log);
    rpc.receiptOnSecondRead = again;
    assert.deepEqual(await reconcile(ledger, rpc, INVOICE_ID), { state: 'hold', reason: 'receipt_changed_during_check' });
    assert.deepEqual(ledger.counts(), { allocations: 0, notifications: 0 });
  }
});

test('a timeout after acceptance persists unknown; the optional fixture retry reuses identical bytes and hash', async t => {
  const { intent, ledger, rpc } = setup(); t.after(() => ledger.close());
  rpc.submissionMode = 'timeout-after-accept';
  assert.equal(await submitFixture(ledger, rpc, INVOICE_ID), 'unknown');
  assert.equal(rpc.accepted, true);
  assert.equal(ledger.status(INVOICE_ID).submission, 'submission_unknown');
  rpc.submissionMode = 'accepted';
  assert.equal(await submitFixture(ledger, rpc, INVOICE_ID), 'accepted');
  assert.deepEqual(rpc.submittedPayloads, [intent.payload, intent.payload]);
  assert.equal(ledger.intent(INVOICE_ID).txHash, intent.txHash);
  assert.equal((await reconcile(ledger, rpc, INVOICE_ID)).state, 'paid');
});

test('timeout before acceptance and timeout after acceptance look the same to the caller', async t => {
  for (const mode of ['timeout-before-accept', 'timeout-after-accept'] as const) {
    const { ledger, rpc } = setup(); t.after(() => ledger.close()); rpc.submissionMode = mode;
    assert.equal(await submitFixture(ledger, rpc, INVOICE_ID), 'unknown');
    rpc.receipt = null;
    assert.equal((await reconcile(ledger, rpc, INVOICE_ID)).state, 'hold');
    assert.deepEqual(ledger.counts(), { allocations: 0, notifications: 0 });
  }
});

test('after closing and reopening the database, recovery observes the same hash and never broadcasts', async t => {
  const path = tempDatabase(t);
  const first = setup(path); first.rpc.submissionMode = 'timeout-after-accept';
  await submitFixture(first.ledger, first.rpc, INVOICE_ID);
  const persistedHash = first.intent.txHash;
  first.ledger.close();
  const reopened = new Ledger(path); t.after(() => reopened.close());
  const rpc = new FixtureRpc(reopened.intent(INVOICE_ID));
  assert.equal(reopened.intent(INVOICE_ID).txHash, persistedHash);
  assert.equal(reopened.intent(INVOICE_ID).nonce, 7n);
  assert.equal((await recover(reopened, rpc))[0]!.result.state, 'paid');
  assert.equal(rpc.submittedPayloads.length, 0);
  assert.deepEqual(reopened.counts(), { allocations: 1, notifications: 1 });
});

test('same account and nonce cannot create a fresh payment or silently replace an existing intent', t => {
  const { ledger } = setup(); t.after(() => ledger.close());
  const other = makeFixtureIntent({ ...exampleTerms(), invoiceId: 'OTHER-INVOICE', intentId: 'other-attempt' }, '0x02deadbeef02');
  assert.throws(() => ledger.createFixturePayment(other), /UNIQUE constraint/);
  assert.throws(() => ledger.status('OTHER-INVOICE'), /Unknown invoice/);
  assert.equal(ledger.intent(INVOICE_ID).nonce, 7n);
});

test('one historical transaction cannot be registered to another invoice', t => {
  const { ledger } = setup(); t.after(() => ledger.close());
  const other = makeFixtureIntent({ ...exampleTerms(), invoiceId: 'OTHER-INVOICE', intentId: 'other-attempt', nonce: 8n });
  assert.throws(() => ledger.createFixturePayment(other), /UNIQUE constraint/);
  assert.throws(() => ledger.status('OTHER-INVOICE'), /Unknown invoice/);
});

test('evidence from one invoice is rejected for a different authorized intent', async t => {
  const { ledger, intent, rpc } = setup(); t.after(() => ledger.close());
  const other = makeFixtureIntent({ ...exampleTerms(), invoiceId: 'OTHER-INVOICE', intentId: 'other-attempt', nonce: 8n }, '0x02deadbeef02');
  ledger.createFixturePayment(other);
  const decision = await inspectPayment(rpc, intent);
  assert.throws(() => ledger.applyDecision('OTHER-INVOICE', decision), /not bound/);
  assert.equal(ledger.status('OTHER-INVOICE').state, 'unpaid');
  assert.deepEqual(ledger.counts(), { allocations: 0, notifications: 0 });
});

test('competing reconcilers on two connections commit one allocation and one notification', async t => {
  const path = tempDatabase(t);
  const first = setup(path); const second = new Ledger(path);
  t.after(() => { first.ledger.close(); second.close(); });
  const results = await Promise.all([
    reconcile(first.ledger, new FixtureRpc(first.intent), INVOICE_ID),
    reconcile(second, new FixtureRpc(first.intent), INVOICE_ID),
  ]);
  assert.deepEqual(results.map(x => x.state).sort(), ['already_paid', 'paid']);
  assert.deepEqual(first.ledger.counts(), { allocations: 1, notifications: 1 });
});

test('if notification insert fails, allocation and paid status roll back together', async t => {
  const path = tempDatabase(t);
  const { ledger, rpc } = setup(path); t.after(() => ledger.close());
  const control = new DatabaseSync(path); t.after(() => control.close());
  control.exec("CREATE TRIGGER fail_notification BEFORE INSERT ON notification_outbox BEGIN SELECT RAISE(ABORT,'simulated write failure'); END;");
  await assert.rejects(() => reconcile(ledger, rpc, INVOICE_ID), /simulated write failure/);
  assert.equal(ledger.status(INVOICE_ID).state, 'unpaid');
  assert.deepEqual(ledger.counts(), { allocations: 0, notifications: 0 });
  control.exec('DROP TRIGGER fail_notification');
  assert.equal((await reconcile(ledger, rpc, INVOICE_ID)).state, 'paid');
});

test('later contradictory observations require review and do not silently reverse a posted invoice', async t => {
  const { ledger, rpc } = setup(); t.after(() => ledger.close());
  await reconcile(ledger, rpc, INVOICE_ID);
  rpc.canonical = { number: '0x64', hash: OTHER_HASH };
  assert.deepEqual(await reconcile(ledger, rpc, INVOICE_ID), { state: 'review_required', reason: 'canonical_mismatch' });
  assert.equal(ledger.status(INVOICE_ID).state, 'paid');
  assert.deepEqual(ledger.counts(), { allocations: 1, notifications: 1 });
});

test('an observed 99 USDC mismatch stays unaccepted and stops before finality reads', async t => {
  const { intent, ledger, rpc } = setup(); t.after(() => ledger.close());
  logs(rpc)[0]!.data = encodeAbiParameters([{ type: 'uint256' }], [99_000_000n]);
  const decision = await inspectPayment(rpc, intent);
  assert.deepEqual(decision, { kind: 'hold', reason: 'amount_mismatch', diagnostic: {
    kind: 'unaccepted_transfer', finality: 'not_checked', canonicality: 'not_checked',
    chainId: 1n, token: USDC, from: PAYER, to: MERCHANT, units: 99_000_000n,
    txHash: intent.txHash, logIndex: 0, blockNumber: 100n, blockHash: BLOCK_HASH,
  } });
  assert.deepEqual(rpc.calls, [
    { method: 'eth_chainId', params: [] },
    { method: 'eth_getTransactionReceipt', params: [intent.txHash] },
    { method: 'eth_getTransactionByHash', params: [intent.txHash] },
  ]);
  assert.deepEqual(ledger.applyDecision(INVOICE_ID, decision), { state: 'hold', reason: 'amount_mismatch' });
  assert.equal(ledger.evidence(INVOICE_ID), null);
  assert.equal(ledger.entitlement(INVOICE_ID), null);
  assert.deepEqual(ledger.counts(), { allocations: 0, notifications: 0 });
  // A later valid fixture must earn acceptance through the original full check.
  assert.equal((await reconcile(ledger, new FixtureRpc(intent), INVOICE_ID)).state, 'paid');
  assert.equal(ledger.evidence(INVOICE_ID)?.units, '100000000');
  assert.equal(ledger.evidence(INVOICE_ID)?.diagnostic, undefined);
  assert.equal(ledger.latestObservation(INVOICE_ID)?.decision.kind, 'verified');
  assert.equal(ledger.latestObservation(INVOICE_ID)?.decision.diagnostic, undefined);
  assert.deepEqual(ledger.counts(), { allocations: 1, notifications: 1 });
});

for (const party of ['payer', 'recipient'] as const) {
  test(`a wrong ${party} diagnostic preserves the observed address without accepting payment`, async t => {
    const { intent, ledger, rpc } = setup(); t.after(() => ledger.close());
    const from = party === 'payer' ? wrongAddress : PAYER;
    const to = party === 'recipient' ? wrongAddress : MERCHANT;
    logs(rpc)[0]!.topics = encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: { from, to } });
    const decision = await inspectPayment(rpc, intent);
    assert.equal(decision.kind, 'hold');
    if (decision.kind !== 'hold') throw new Error('Expected hold');
    assert.equal(decision.reason, `wrong_${party}`);
    assert.equal(decision.diagnostic?.from, from);
    assert.equal(decision.diagnostic?.to, to);
    assert.equal(decision.diagnostic?.units, 100_000_000n);
    assert.equal(decision.diagnostic?.finality, 'not_checked');
    assert.equal(decision.diagnostic?.canonicality, 'not_checked');
    assert.equal(rpc.calls.length, 3);
    assert.equal(ledger.applyDecision(INVOICE_ID, decision).state, 'hold');
    assert.equal(ledger.evidence(INVOICE_ID), null);
    assert.deepEqual(ledger.counts(), { allocations: 0, notifications: 0 });
  });
}

test('missing, ambiguous or malformed native-USDC candidates never invent an observed amount', async t => {
  for (const mutate of [
    (rpc: FixtureRpc) => { logs(rpc)[0]!.address = wrongAddress; },
    (rpc: FixtureRpc) => { logs(rpc).push({ ...structuredClone(logs(rpc)[0]!), logIndex: '0x1' }); },
    (rpc: FixtureRpc) => { logs(rpc)[0]!.data = '0x01'; },
  ]) {
    const { intent, ledger, rpc } = setup(); t.after(() => ledger.close()); mutate(rpc);
    const decision = await inspectPayment(rpc, intent);
    assert.equal(decision.kind, 'hold');
    if (decision.kind !== 'hold') throw new Error('Expected hold');
    assert.equal(decision.diagnostic, undefined);
    assert.equal(ledger.applyDecision(INVOICE_ID, decision).state, 'hold');
    assert.equal(ledger.latestObservation(INVOICE_ID)?.decision.diagnostic, undefined);
    assert.equal(ledger.evidence(INVOICE_ID), null);
    assert.deepEqual(ledger.counts(), { allocations: 0, notifications: 0 });
  }
});
