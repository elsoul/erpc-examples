import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { FIXTURE_SESSIONS } from '../src/application.ts';
import { INVOICE_ID, MERCHANT, PAYER, USDC } from '../src/payment.ts';
import { startDemoServer } from '../src/server.ts';

type Running = Awaited<ReturnType<typeof startDemoServer>>;
type Role = keyof typeof FIXTURE_SESSIONS;
const customerPath = `/api/invoices/${INVOICE_ID}`;
const adminPath = `/api/admin/invoices/${INVOICE_ID}`;
const checkPath = `${customerPath}/check`;
function database(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'example-api-http-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'example.sqlite');
}
async function setup(t: TestContext, monitorIntervalMs = 0) {
  const dbPath = database(t);
  const app = await startDemoServer({ dbPath, monitorIntervalMs });
  t.after(() => app.close());
  return { app, dbPath };
}
async function request(app: Running, path: string, role: Role, data?: Record<string, unknown>) {
  const response = await fetch(app.origin + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: { 'x-fixture-session': FIXTURE_SESSIONS[role].header, 'content-type': 'application/json' },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  return { status: response.status, data: await response.json() as any };
}
async function choose(app: Running, scenario: string) {
  assert.equal((await request(app, '/api/training/reset', 'training', { scenario })).status, 200);
}
async function finalizeAndCheck(app: Running) {
  assert.equal((await request(app, '/api/training/finalize', 'training', {})).status, 200);
  return request(app, checkPath, 'training', {});
}

test('HTTP: loopback server serves separate checkout, admin and training applications', async t => {
  const { app } = await setup(t);
  assert.match(app.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  for (const path of ['/', '/admin', '/training']) {
    const response = await fetch(app.origin + path);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Local fixture demo/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  const initial = await request(app, '/api/checkout', 'shopper');
  assert.equal(initial.data.invoice, null);
  assert.equal(initial.data.product.priceUsdCents, 10_000);
  assert.equal(initial.data.service.enabled, false);
  assert.equal((await request(app, '/api/service/run', 'shopper', {})).status, 403);
});

test('HTTP: server creates one fixed purchase; customer and admin read the same persisted invoice', async t => {
  const { app } = await setup(t);
  const checkout = await request(app, '/api/checkout', 'shopper', {});
  assert.equal(checkout.status, 200);
  const invoice = checkout.data.invoice;
  assert.equal(invoice.id, INVOICE_ID);
  assert.equal(invoice.intentId, `${INVOICE_ID}/attempt-1`);
  assert.equal(invoice.chainId, 1);
  assert.equal(invoice.token, USDC);
  assert.equal(invoice.units, '100000000');
  assert.equal(invoice.payer, PAYER);
  assert.equal(invoice.recipient, MERCHANT);
  assert.equal(invoice.nonce, '7');
  assert.equal(invoice.gasPaidIn, 'ETH');
  assert.equal(invoice.state, 'unpaid');
  assert.equal(checkout.data.service.enabled, false);
  assert.deepEqual((await request(app, customerPath, 'shopper')).data.invoice, invoice);
  const admin = (await request(app, adminPath, 'operator')).data;
  assert.deepEqual(admin.invoice, invoice);
  assert.equal(admin.purchase.accountId, 'account-demo-001');
  assert.equal(admin.purchase.creditUsdCents, 10000);
  assert.deepEqual(admin.counts, { allocations: 0, notifications: 0, entitlements: 0 });
});

test('HTTP: background monitor enables service after finality without an open checkout or client check', async t => {
  const { app } = await setup(t, 20);
  await request(app, '/api/checkout', 'shopper', {});
  assert.equal((await request(app, '/api/service/run', 'shopper', {})).status, 403);
  await request(app, '/api/training/finalize', 'training', {});
  // No checkout page or /check request is involved. The server owns monitoring.
  const deadline = Date.now() + 2000;
  let admin: any;
  do {
    await new Promise(resolve => setTimeout(resolve, 20));
    admin = (await request(app, adminPath, 'operator')).data;
  } while (admin.invoice.state !== 'paid' && Date.now() < deadline);
  assert.equal(admin.invoice.state, 'paid');
  assert.equal(admin.service.enabled, true);
  assert.equal(admin.service.entitlementInvoiceId, INVOICE_ID);
  assert.equal(admin.service.activationEventId, `invoice-paid:${INVOICE_ID}`);
  assert.equal(admin.evidence.units, '100000000');
  assert.equal(admin.evidence.blockNumber, '100');
  assert.equal(admin.evidence.finalizedNumber, '101');
  assert.deepEqual(admin.counts, { allocations: 1, notifications: 1, entitlements: 1 });
  const customer = (await request(app, customerPath, 'shopper')).data;
  assert.deepEqual(customer.invoice, admin.invoice);
  assert.equal(customer.payment.state, 'paid');
  const service = await request(app, '/api/service/run', 'shopper', {});
  assert.equal(service.status, 200);
  assert.equal(service.data.result.status, 'ok');
  assert.equal(service.data.entitlement.creditUsdCents, 10000);
});

test('HTTP: pending is not paid and cannot authorize application service', async t => {
  const { app } = await setup(t);
  await request(app, '/api/checkout', 'shopper', {});
  const checked = await request(app, checkPath, 'training', {});
  assert.deepEqual(checked.data.result, { state: 'hold', reason: 'awaiting_finality' });
  assert.equal(checked.data.view.payment.state, 'pending');
  assert.equal(checked.data.view.service.enabled, false);
  assert.equal((await request(app, '/api/service/run', 'shopper', {})).status, 403);
});

for (const [scenario, reason] of [
  ['insufficient-99', 'amount_mismatch'], ['wrong-recipient', 'wrong_recipient'], ['wrong-contract', 'no_usdc_transfer'],
] as const) {
  test(`HTTP: ${scenario} fixture stays on hold and never grants a usage pack`, async t => {
    const { app } = await setup(t);
    await choose(app, scenario);
    await request(app, '/api/checkout', 'shopper', {});
    const checked = await finalizeAndCheck(app);
    assert.equal(checked.status, 200);
    assert.deepEqual(checked.data.result, { state: 'hold', reason });
    assert.equal(checked.data.view.invoice.units, '100000000');
    assert.equal(checked.data.view.invoice.state, 'hold');
    assert.equal(checked.data.view.payment.state, 'needs_review');
    assert.equal(checked.data.view.service.enabled, false);
    assert.equal(checked.data.view.evidence, null);
    assert.deepEqual(checked.data.view.counts, { allocations: 0, notifications: 0, entitlements: 0 });
    assert.equal((await request(app, '/api/service/run', 'shopper', {})).status, 403);
  });
}

test('HTTP: browser cannot override invoice terms, submit evidence, mark paid or activate service', async t => {
  const { app } = await setup(t);
  for (const input of [{ units: '1' }, { invoiceId: 'OTHER' }, { token: PAYER }, { paid: true },
    { recipient: PAYER }, { payer: MERCHANT }, { txHash: '0x1234' }]) {
    assert.equal((await request(app, '/api/checkout', 'shopper', input)).status, 400);
  }
  assert.equal((await request(app, '/api/checkout', 'shopper')).data.invoice, null);
  await request(app, '/api/checkout', 'shopper', {});
  assert.equal((await request(app, checkPath, 'training', { evidence: { units: '100000000' } })).status, 400);
  assert.equal((await request(app, '/api/service/run', 'shopper', { enabled: true })).status, 400);
  assert.equal((await request(app, customerPath, 'shopper', { state: 'paid' })).status, 404);
  assert.equal((await request(app, '/api/service/run', 'shopper', {})).status, 403);
  assert.equal((await request(app, adminPath, 'operator')).data.counts.entitlements, 0);
});

test('HTTP: fixture roles and same-origin boundary are explicit and fail closed', async t => {
  const { app } = await setup(t);
  assert.equal((await fetch(app.origin + '/api/checkout')).status, 403);
  assert.equal((await request(app, adminPath, 'shopper')).status, 403);
  assert.equal((await request(app, checkPath, 'shopper', {})).status, 403);
  assert.equal((await request(app, '/api/training/reset', 'shopper', { scenario: 'normal' })).status, 403);
  assert.equal((await request(app, '/api/checkout', 'operator', {})).status, 403);
  const crossOrigin = await fetch(app.origin + '/api/checkout', {
    method: 'POST', headers: { origin: 'https://unrelated.example', 'x-fixture-session': 'shopper-fixture' },
  });
  assert.equal(crossOrigin.status, 403);
  assert.equal((await request(app, '/api/checkout', 'shopper')).data.invoice, null);
});

test('HTTP: duplicate clicks, duplicated log and repeated observations grant exactly one local pack', async t => {
  const { app } = await setup(t);
  await choose(app, 'duplicate-observation');
  const clicks = await Promise.all([
    request(app, '/api/checkout', 'shopper', {}), request(app, '/api/checkout', 'shopper', {}),
  ]);
  assert.deepEqual(clicks[0]!.data.invoice, clicks[1]!.data.invoice);
  assert.equal((await finalizeAndCheck(app)).data.result.state, 'paid');
  for (let i = 0; i < 3; i++) assert.equal((await request(app, checkPath, 'training', {})).data.result.state, 'already_paid');
  const admin = (await request(app, adminPath, 'operator')).data;
  assert.equal(admin.fixture.submissionCalls, 1);
  assert.deepEqual(admin.counts, { allocations: 1, notifications: 1, entitlements: 1 });
  assert.equal(admin.service.creditUsdCents, 10000);
});

test('HTTP: lost submission response and process restart preserve invoice, intent and pending fixture without resubmitting', async t => {
  const dbPath = database(t);
  const first = await startDemoServer({ dbPath, monitorIntervalMs: 0 });
  await choose(first, 'lost-submission-response');
  const before = (await request(first, '/api/checkout', 'shopper', {})).data;
  assert.equal(before.invoice.submission, 'submission_unknown');
  await first.close();
  const reopened = await startDemoServer({ dbPath, monitorIntervalMs: 0 });
  t.after(() => reopened.close());
  const reload = (await request(reopened, customerPath, 'shopper')).data;
  assert.deepEqual(reload.invoice, before.invoice);
  const repeat = (await request(reopened, '/api/checkout', 'shopper', {})).data;
  assert.equal(repeat.invoice.txHash, before.invoice.txHash);
  assert.equal(repeat.invoice.nonce, '7');
  assert.deepEqual((await request(reopened, checkPath, 'training', {})).data.result,
    { state: 'hold', reason: 'awaiting_finality' });
  const pending = (await request(reopened, adminPath, 'operator')).data;
  assert.equal(pending.fixture.phase, 'pending');
  assert.equal(pending.fixture.submissionCalls, 1);
  assert.equal(pending.service.enabled, false);
  assert.equal((await request(reopened, '/api/service/run', 'shopper', {})).status, 403);
  assert.equal((await finalizeAndCheck(reopened)).data.result.state, 'paid');
  const paid = (await request(reopened, adminPath, 'operator')).data;
  assert.equal(paid.fixture.submissionCalls, 1);
  assert.equal(paid.invoice.txHash, before.invoice.txHash);
  assert.equal(paid.invoice.submission, 'submission_unknown');
  assert.deepEqual(paid.counts, { allocations: 1, notifications: 1, entitlements: 1 });
});

test('HTTP: committed service entitlement survives a server restart and is never recreated', async t => {
  const dbPath = database(t);
  const first = await startDemoServer({ dbPath, monitorIntervalMs: 0 });
  await request(first, '/api/checkout', 'shopper', {});
  await finalizeAndCheck(first);
  const before = (await request(first, adminPath, 'operator')).data;
  await first.close();
  const reopened = await startDemoServer({ dbPath, monitorIntervalMs: 0 });
  t.after(() => reopened.close());
  assert.equal((await request(reopened, '/api/service/run', 'shopper', {})).status, 200);
  assert.equal((await request(reopened, checkPath, 'training', {})).data.result.state, 'already_paid');
  const after = (await request(reopened, adminPath, 'operator')).data;
  assert.deepEqual(after.service, before.service);
  assert.deepEqual(after.counts, { allocations: 1, notifications: 1, entitlements: 1 });
  assert.equal(after.fixture.submissionCalls, 1);
});

test('HTTP: entitlement insert failure rolls back allocation, paid status, outbox and entitlement together', async t => {
  const { app, dbPath } = await setup(t);
  await request(app, '/api/checkout', 'shopper', {});
  await request(app, '/api/training/finalize', 'training', {});
  const control = new DatabaseSync(dbPath);
  t.after(() => control.close());
  control.exec("CREATE TRIGGER fail_entitlement BEFORE INSERT ON service_entitlements BEGIN SELECT RAISE(ABORT,'simulated entitlement failure'); END;");
  assert.equal((await request(app, checkPath, 'training', {})).status, 500);
  const failed = (await request(app, adminPath, 'operator')).data;
  assert.equal(failed.invoice.state, 'unpaid');
  assert.equal(failed.service.enabled, false);
  assert.deepEqual(failed.counts, { allocations: 0, notifications: 0, entitlements: 0 });
  assert.equal((await request(app, '/api/service/run', 'shopper', {})).status, 403);
  control.exec('DROP TRIGGER fail_entitlement');
  assert.equal((await request(app, checkPath, 'training', {})).data.result.state, 'paid');
  assert.equal((await request(app, '/api/service/run', 'shopper', {})).status, 200);
});

test('HTTP: unaccepted mismatch details survive restart without evidence, allocation or service access', async t => {
  const dbPath = database(t);
  const first = await startDemoServer({ dbPath, monitorIntervalMs: 0 });
  let firstOpen = true;
  t.after(async () => { if (firstOpen) await first.close(); });
  await choose(first, 'insufficient-99');
  await request(first, '/api/checkout', 'shopper', {});
  await request(first, checkPath, 'training', {});
  const before = (await request(first, adminPath, 'operator')).data;
  assert.equal(before.fixture.phase, 'pending');
  assert.equal(before.invoice.units, '100000000');
  assert.equal(before.latestObservation.decision.reason, 'amount_mismatch');
  assert.equal(before.latestObservation.decision.diagnostic.units, '99000000');
  assert.equal(before.latestObservation.decision.diagnostic.finality, 'not_checked');
  assert.equal(before.latestObservation.decision.diagnostic.canonicality, 'not_checked');
  assert.equal(before.latestObservation.decision.diagnostic.txHash, before.invoice.txHash);
  assert.equal(before.evidence, null);
  assert.deepEqual(before.counts, { allocations: 0, notifications: 0, entitlements: 0 });
  await first.close(); firstOpen = false;

  const reopened = await startDemoServer({ dbPath, monitorIntervalMs: 0 });
  t.after(() => reopened.close());
  const after = (await request(reopened, adminPath, 'operator')).data;
  assert.deepEqual(after.latestObservation, before.latestObservation);
  assert.deepEqual(after.invoice, before.invoice);
  assert.equal(after.payment.state, 'needs_review');
  assert.equal(after.evidence, null);
  assert.equal(after.service.enabled, false);
  assert.deepEqual(after.counts, { allocations: 0, notifications: 0, entitlements: 0 });
  assert.equal((await request(reopened, '/api/service/run', 'shopper', {})).status, 403);
  await request(reopened, '/api/checkout', 'shopper', {});
  const stillHeld = (await finalizeAndCheck(reopened)).data;
  assert.deepEqual(stillHeld.result, { state: 'hold', reason: 'amount_mismatch' });
  assert.equal(stillHeld.view.fixture.phase, 'finalized');
  // A training phase is not proof that the verifier reached its finality check.
  assert.equal(stillHeld.view.latestObservation.decision.diagnostic.finality, 'not_checked');
  assert.equal(stillHeld.view.latestObservation.decision.diagnostic.canonicality, 'not_checked');
  assert.equal(stillHeld.view.fixture.submissionCalls, 1);
  assert.equal(stillHeld.view.evidence, null);
  assert.deepEqual(stillHeld.view.counts, { allocations: 0, notifications: 0, entitlements: 0 });
});

test('HTTP: needs-review guidance keeps the invoice and directs the customer to their existing contact', async t => {
  const { app } = await setup(t);
  for (const scenario of ['insufficient-99', 'wrong-recipient', 'wrong-contract']) {
    await choose(app, scenario);
    await request(app, '/api/checkout', 'shopper', {});
    await request(app, checkPath, 'training', {});
    const customer = (await request(app, customerPath, 'shopper')).data;
    assert.equal(customer.invoice.id, INVOICE_ID);
    assert.equal(customer.payment.state, 'needs_review');
    assert.match(customer.payment.message, /Do not send another payment/);
    assert.match(customer.payment.message, /invoice ID/);
    assert.match(customer.payment.message, /usual support or billing contact/);
    assert.doesNotMatch(customer.payment.message, /received amount|refund|ticket created|support has been notified/i);
    assert.equal(customer.service.enabled, false);
    assert.equal(customer.latestObservation, undefined);
    if (scenario === 'wrong-contract') {
      const admin = (await request(app, adminPath, 'operator')).data;
      assert.equal(admin.latestObservation.decision.reason, 'no_usdc_transfer');
      assert.equal(admin.latestObservation.decision.diagnostic, undefined);
    }
  }
});
