import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger, reconcile, recover } from './ledger.ts';
import { FixtureRpc, submitFixture } from './fixture.ts';
import { INVOICE_ID, json, makeFixtureIntent } from './payment.ts';
import { inspectBeforeSigning } from './preflight.ts';

const directory = mkdtempSync(join(tmpdir(), 'erpc-usdc-demo-'));
const dbPath = join(directory, 'ledger.sqlite');
let ledger = new Ledger(dbPath);
try {
  const intent = makeFixtureIntent();
  const rpc = new FixtureRpc(intent);
  const before = await inspectBeforeSigning(rpc, intent, { maxFeePerGas: 20_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n });
  console.log(json({ phase: 'preflight_fixture', invoiceId: INVOICE_ID, units: intent.units, tokenBalance: before.tokenBalance }));
  ledger.createFixturePayment(intent);
  rpc.submissionMode = 'timeout-after-accept';
  console.log(json({ phase: 'submission_fixture', result: await submitFixture(ledger, rpc, INVOICE_ID), stored: ledger.status(INVOICE_ID) }));
  rpc.finalized = { number: '0x63', hash: `0x${'cc'.repeat(32)}` };
  console.log(json({ phase: 'observation_fixture', result: await reconcile(ledger, rpc, INVOICE_ID) }));
  ledger.close();
  ledger = new Ledger(dbPath);
  const recoveredRpc = new FixtureRpc(ledger.intent(INVOICE_ID));
  console.log(json({ phase: 'restart_recovery_fixture', result: await recover(ledger, recoveredRpc), broadcastCount: recoveredRpc.submittedPayloads.length }));
  console.log(json({ phase: 'duplicate_notification_fixture', result: await reconcile(ledger, recoveredRpc, INVOICE_ID), entries: ledger.counts() }));
} finally {
  ledger.close();
  rmSync(directory, { recursive: true, force: true });
}
