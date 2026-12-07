import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { encodeFunctionData, erc20Abi } from 'viem';
import { FIXTURE_SESSIONS } from '../src/application.ts';
import { INVOICE_ID, MERCHANT, PAYER, USDC } from '../src/payment.ts';
import { startDemoServer } from '../src/server.ts';
import { WalletStepError, connectAccount, ensureChain, sendPayment } from '../public/wallet-adapter.js';
import type { Eip1193Provider } from '../public/wallet-adapter.js';

type Running = Awaited<ReturnType<typeof startDemoServer>>;
type Role = keyof typeof FIXTURE_SESSIONS;
const adminPath = `/api/admin/invoices/${INVOICE_ID}`;
const checkPath = `/api/invoices/${INVOICE_ID}/check`;
const OTHER_ACCOUNT = '0x4444444444444444444444444444444444444444';
function database(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'example-api-wallet-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'example.sqlite');
}
async function setup(t: TestContext, scenario = 'wallet-browser', options: { longWaitAfterMs?: number; now?: () => number } = {}) {
  const dbPath = database(t);
  const app = await startDemoServer({ dbPath, monitorIntervalMs: 0, ...options });
  t.after(() => app.close());
  await choose(app, scenario);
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
const start = (app: Running, account: string = PAYER) => request(app, '/api/wallet/start', 'shopper', { account });
const report = (app: Running, result: Record<string, unknown>) => request(app, '/api/wallet/result', 'shopper', result);
/** The mock wallet's own network accepts what the customer approved. */
async function walletSends(app: Running, walletRequest: Record<string, unknown>): Promise<string> {
  const sent = await request(app, '/api/training/mock-wallet/send', 'training', walletRequest);
  assert.equal(sent.status, 200);
  return sent.data.hash;
}
async function finishAndRead(app: Running) {
  assert.equal((await request(app, '/api/training/finalize', 'training', {})).status, 200);
  assert.equal((await request(app, checkPath, 'training', {})).data.result.state, 'paid');
  return (await request(app, adminPath, 'operator')).data;
}
function fakeWallet(answers: Record<string, () => unknown>): Eip1193Provider & { calls: string[] } {
  const calls: string[] = [];
  return { calls, async request({ method }) {
    calls.push(method);
    const answer = answers[method];
    if (!answer) throw Object.assign(new Error('unsupported'), { code: 4200 });
    return answer();
  } };
}
const fail = (code?: number) => () => { throw Object.assign(new Error('wallet error'), code === undefined ? {} : { code }); };

test('adapter: wallet results are classified as sent, rejected (nothing sent) or unknown (may have been sent)', async () => {
  const hash = `0x${'ab'.repeat(32)}`;
  const cases: Array<[string, () => unknown, unknown]> = [
    ['approved', () => hash.toUpperCase().replace('0X', '0x'), { outcome: 'sent', txHash: hash }],
    ['EIP-1193 4001 user rejection', fail(4001), { outcome: 'rejected', code: 4001 }],
    ['EIP-1193 4900 disconnect', fail(4900), { outcome: 'unknown', code: 4900 }],
    ['reply lost without a code', fail(), { outcome: 'unknown' }],
    ['malformed hash', () => '0x1234', { outcome: 'unknown' }],
  ];
  for (const [name, answer, expected] of cases) {
    const provider = fakeWallet({ eth_sendTransaction: answer });
    assert.deepEqual(await sendPayment(provider, { from: PAYER }), expected, name);
    assert.deepEqual(provider.calls, ['eth_sendTransaction'], `${name}: the adapter never retries on its own`);
  }
  await assert.rejects(connectAccount(fakeWallet({ eth_requestAccounts: fail(4001) })),
    (error: unknown) => error instanceof WalletStepError && error.step === 'connect' && error.code === 4001);
});

test('adapter: the wallet is switched to Ethereum mainnet and verified before the payment request', async () => {
  let chain = '0xa';
  const switching = fakeWallet({ eth_chainId: () => chain, wallet_switchEthereumChain: () => { chain = '0x1'; return null; } });
  await ensureChain(switching);
  assert.deepEqual(switching.calls, ['eth_chainId', 'wallet_switchEthereumChain', 'eth_chainId']);
  const stuck = fakeWallet({ eth_chainId: () => '0xa', wallet_switchEthereumChain: () => null });
  await assert.rejects(ensureChain(stuck), (error: unknown) => error instanceof WalletStepError && error.step === 'chain');
});

test('boundary: shipped browser code never looks up or announces an installed wallet', () => {
  const dir = new URL('../public/', import.meta.url);
  for (const file of readdirSync(dir).filter(name => name.endsWith('.js') || name.endsWith('.html'))) {
    const source = readFileSync(new URL(file, dir), 'utf8');
    assert.doesNotMatch(source, /window\.ethereum|globalThis\.ethereum|eip6963:|requestProvider/, file);
  }
});

test('HTTP: approved wallet payment becomes one finalized purchase and one entitlement', async t => {
  const { app } = await setup(t);
  const started = (await start(app)).data;
  assert.equal(started.refusal, null);
  assert.deepEqual(started.request, { from: PAYER, to: USDC, value: '0x0',
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [MERCHANT, 100_000_000n] }) });
  assert.equal(started.view.wallet.state, 'awaiting_wallet');
  assert.equal(started.view.payment.state, 'not_started');
  const hash = await walletSends(app, started.request);
  const reported = (await report(app, { outcome: 'sent', txHash: hash })).data;
  assert.equal(reported.wallet.state, 'bound');
  assert.equal(reported.wallet.boundBy, 'wallet_response');
  assert.equal(reported.invoice.txHash, hash);
  assert.equal(reported.payment.state, 'pending');
  assert.equal((await request(app, '/api/service/run', 'shopper', {})).status, 403);
  const paid = await finishAndRead(app);
  assert.deepEqual(paid.counts, { allocations: 1, notifications: 1, entitlements: 1 });
  assert.equal(paid.fixture.submissionCalls, 1);
  assert.equal((await request(app, '/api/service/run', 'shopper', {})).status, 200);
});

test('HTTP: a declined wallet request keeps the same attempt and can be approved later', async t => {
  const { app } = await setup(t);
  const first = (await start(app)).data;
  const declined = (await report(app, { outcome: 'rejected', code: 4001 })).data;
  assert.equal(declined.wallet.state, 'wallet_rejected');
  assert.equal(declined.payment.state, 'not_started');
  assert.match(declined.payment.message, /no payment was sent/);
  const again = (await start(app)).data;
  assert.deepEqual(again.request, first.request);
  assert.equal(again.view.wallet.attemptId, `${INVOICE_ID}/attempt-1`);
  assert.equal(again.view.wallet.walletPrompts, 2);
  await report(app, { outcome: 'sent', txHash: await walletSends(app, again.request) });
  const paid = await finishAndRead(app);
  assert.equal(paid.fixture.submissionCalls, 1);
  assert.equal(paid.counts.entitlements, 1);
});

test('HTTP: a lost wallet reply is found from the transfer log and the wallet is not asked again', async t => {
  const { app } = await setup(t);
  const started = (await start(app)).data;
  await walletSends(app, started.request); // Sent, but the page never receives the hash.
  const unknown = (await report(app, { outcome: 'unknown' })).data;
  assert.equal(unknown.wallet.state, 'wallet_result_unknown');
  assert.equal(unknown.payment.state, 'pending');
  assert.match(unknown.payment.message, /Do not pay again/);
  const retry = (await start(app)).data;
  assert.equal(retry.request, null, 'a second wallet prompt is not issued');
  assert.equal(retry.view.wallet.boundBy, 'log_scan');
  const paid = await finishAndRead(app);
  assert.equal(paid.fixture.submissionCalls, 1);
  assert.deepEqual(paid.counts, { allocations: 1, notifications: 1, entitlements: 1 });
});

test('HTTP: a wallet speed-up that replaces the reported hash is found and bound to the same attempt', async t => {
  const { app } = await setup(t);
  const started = (await start(app)).data;
  const replaced = `0x${'5e'.repeat(32)}`; // The hash the wallet returned first; it is never included.
  const reported = (await report(app, { outcome: 'sent', txHash: replaced })).data;
  assert.equal(reported.wallet.state, 'transaction_reported');
  assert.equal(reported.invoice, null);
  const included = await walletSends(app, started.request); // The replacement that was actually included.
  assert.deepEqual((await request(app, checkPath, 'training', {})).data.result, { state: 'hold', reason: 'awaiting_finality' });
  const bound = (await request(app, adminPath, 'operator')).data;
  assert.equal(bound.wallet.boundTransaction, included);
  assert.equal(bound.wallet.boundBy, 'log_scan');
  assert.equal(bound.invoice.txHash, included);
  const paid = await finishAndRead(app);
  assert.deepEqual(paid.counts, { allocations: 1, notifications: 1, entitlements: 1 });
});

test('HTTP: a disconnect before sending lets the same attempt prompt again after the server checks', async t => {
  const { app } = await setup(t);
  const first = (await start(app)).data;
  assert.equal((await report(app, { outcome: 'unknown', code: 4900 })).data.wallet.reason, 'wallet_error_4900');
  const again = (await start(app)).data;
  assert.deepEqual(again.request, first.request);
  assert.equal(again.view.wallet.state, 'awaiting_wallet');
  assert.equal(again.view.wallet.attemptId, first.view.wallet.attemptId);
});

test('HTTP: an unregistered account or missing ETH is explained before any attempt or wallet prompt', async t => {
  const { app } = await setup(t);
  const other = (await start(app, OTHER_ACCOUNT)).data;
  assert.equal(other.refusal.code, 'wallet_account_not_registered');
  assert.equal(other.request, null);
  assert.equal(other.view.wallet, null);
  await choose(app, 'wallet-low-eth');
  const lowEth = (await start(app)).data;
  assert.equal(lowEth.refusal.code, 'insufficient_eth');
  assert.equal(lowEth.request, null);
  assert.equal(lowEth.view.wallet, null);
  assert.equal(lowEth.view.payment.state, 'not_started');
});

test('HTTP: an older matching transfer cannot pay for a new attempt', async t => {
  const { app } = await setup(t);
  const transfer = { from: PAYER, to: USDC, value: '0x0',
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [MERCHANT, 100_000_000n] }) };
  const older = await walletSends(app, transfer); // Same amount and recipient, sent before this purchase.
  const started = (await start(app)).data;
  assert.equal(started.view.wallet.minNonce, '8');
  const view = (await report(app, { outcome: 'sent', txHash: older })).data;
  assert.equal(view.wallet.state, 'needs_review');
  assert.equal(view.payment.state, 'needs_review');
  assert.equal(view.invoice, null);
  assert.equal(view.wallet.reports[0].verdict, 'rejected');
  assert.equal((await request(app, '/api/service/run', 'shopper', {})).status, 403);
});

test('HTTP: wallet attempt and reports survive a restart; the monitor finishes the purchase', async t => {
  const dbPath = database(t);
  const first = await startDemoServer({ dbPath, monitorIntervalMs: 0 });
  await choose(first, 'wallet-browser');
  const started = (await start(first)).data;
  await walletSends(first, started.request);
  await report(first, { outcome: 'unknown' });
  await first.close();
  const reopened = await startDemoServer({ dbPath, monitorIntervalMs: 0 });
  t.after(() => reopened.close());
  const before = (await request(reopened, adminPath, 'operator')).data;
  assert.equal(before.wallet.attemptId, started.view.wallet.attemptId);
  assert.equal(before.wallet.state, 'wallet_result_unknown');
  // The restarted monitor searches the payer's transfers and binds the one it finds.
  assert.deepEqual((await request(reopened, checkPath, 'training', {})).data.result, { state: 'hold', reason: 'awaiting_finality' });
  const paid = await finishAndRead(reopened);
  assert.equal(paid.wallet.boundBy, 'log_scan');
  assert.equal(paid.fixture.submissionCalls, 1);
  assert.equal(paid.counts.entitlements, 1);
});

test('HTTP: each exercise accepts only its own checkout, and a wallet result is never evidence', async t => {
  const { app } = await setup(t);
  assert.equal((await request(app, '/api/checkout', 'shopper', {})).status, 409);
  assert.equal((await report(app, { outcome: 'sent', txHash: `0x${'ab'.repeat(32)}` })).status, 409, 'no attempt yet');
  await start(app);
  for (const input of [{ outcome: 'paid' }, { outcome: 'sent', txHash: '0x1234' }, { outcome: 'rejected', code: 4900 }]) {
    assert.equal((await report(app, input)).status, 409, JSON.stringify(input));
  }
  assert.equal((await report(app, { outcome: 'sent', txHash: `0x${'ab'.repeat(32)}`, units: '100000000' })).status, 400);
  assert.equal((await request(app, '/api/wallet/start', 'shopper', { account: PAYER, recipient: PAYER })).status, 400);
  await choose(app, 'normal');
  assert.equal((await start(app)).status, 409);
});

test('HTTP: pending purchases show saved timestamps; the long-wait notice appears only when configured', async t => {
  let now = Date.UTC(2026, 11, 1, 10, 0, 0);
  const clock = () => now;
  const configured = await setup(t, 'normal', { longWaitAfterMs: 15 * 60_000, now: clock });
  const unset = await setup(t, 'normal', { now: clock });
  for (const { app } of [configured, unset]) await request(app, '/api/checkout', 'shopper', {});
  now += 15 * 60_000;
  for (const { app } of [configured, unset]) await request(app, checkPath, 'training', {});
  const late = (await request(configured.app, `/api/invoices/${INVOICE_ID}`, 'shopper')).data;
  assert.equal(late.payment.state, 'pending');
  assert.deepEqual(late.timing, { now, startedAt: now - 15 * 60_000, lastCheckedAt: now, longWaitAfterMs: 900_000, longWait: true });
  const noSetting = (await request(unset.app, `/api/invoices/${INVOICE_ID}`, 'shopper')).data;
  assert.equal(noSetting.timing.longWait, false);
  assert.equal(noSetting.timing.longWaitAfterMs, null);
});
