import { WalletStepError, connectAccount, ensureChain, sendPayment } from './wallet-adapter.js';
import { createLocalMockWallet } from './mock-wallet.js';

const page = document.body.dataset.page;
const INVOICE = 'INV-20261201-001';
const roles = { checkout: 'shopper-fixture', admin: 'operator-fixture', training: 'training-fixture' };
const $ = id => document.getElementById(id);
const text = (id, value) => { const element = $(id); if (element && element.textContent !== String(value)) element.textContent = String(value); };
let lastPayment = null;
let loading = false;
let busy = false;
let view = null;
let walletFlow = null;
let refusal = null;
let wallet = null;
async function api(path, data, role = roles[page]) {
  const response = await fetch(path, { method: data === undefined ? 'GET' : 'POST',
    headers: { 'x-fixture-session': role, 'content-type': 'application/json' },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? 'The local request failed.');
  return result;
}
function error(message) { text('app-error', message); $('app-error').hidden = !message; }
function badge(id, label, style) { const element = $(id); element.textContent = label; element.className = `badge ${style}`; }
function details(id, rows) {
  const target = $(id);
  target.replaceChildren(...rows.map(([label, value, mono]) => {
    const row = document.createElement('div'), term = document.createElement('dt'), description = document.createElement('dd');
    term.textContent = label; description.textContent = value == null ? '—' : String(value);
    if (mono) description.className = 'mono';
    row.append(term, description); return row;
  }));
}
function usdcAmount(units) {
  const value = BigInt(units), scale = 1_000_000n;
  const fraction = (value % scale).toString().padStart(6, '0').replace(/0+$/, '');
  return `${value / scale}${fraction ? `.${fraction}` : ''} USDC`;
}
const clock = ms => ms == null ? '—' : new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const REFUSALS = {
  wallet_account_not_registered: 'Connect the account registered for this workspace. Nothing was sent.',
  insufficient_eth: 'Your registered account needs more ETH to pay the network fee. Nothing was sent. Add ETH, then try again.',
  insufficient_usdc: 'Your registered account does not hold 100 USDC. Nothing was sent.',
  wrong_chain: 'Switch your wallet to Ethereum mainnet, then try again. Nothing was sent.',
  wallet_not_connected: 'Your wallet did not connect. Nothing was sent. You can try again.',
  wallet_preflight_unavailable: 'We could not check the payment conditions. Nothing was sent. Try again shortly.',
};
function nextStep(data) {
  const state = data.payment.state, attempt = data.wallet?.state;
  if (state === 'paid') return 'Your usage pack is ready. Try the sample API in your workspace.';
  if (state === 'needs_review') return 'Keep this invoice ID and contact your usual support or billing contact. Do not pay again.';
  if (state === 'pending') return data.timing.longWait
    ? 'This is taking longer than usual for this service. You do not need to pay again. If it is still pending later, contact support with this invoice ID.'
    : 'Nothing to do now. You can close this page; the server keeps checking.';
  if (attempt === 'awaiting_wallet') return 'Finish in your wallet. If you closed it, open the request again below; we check first that nothing was sent.';
  if (attempt === 'wallet_rejected') return 'No payment was sent. Try again when you are ready.';
  return '';
}
function mockWallet() {
  wallet ??= createLocalMockWallet({ dialog: $('mock-wallet'),
    send: request => api('/api/training/mock-wallet/send', request, roles.training) });
  return wallet;
}
async function payWithWallet() {
  const provider = mockWallet();
  try {
    walletFlow = { title: 'Connecting your wallet', message: 'Choose the account registered for this workspace.' }; renderCheckout(view);
    const account = await connectAccount(provider);
    await ensureChain(provider);
    const started = await api('/api/wallet/start', { account });
    view = started.view;
    if (started.refusal) { refusal = started.refusal; return; }
    if (!started.request) return; // The server is still checking an earlier wallet request.
    walletFlow = { title: 'Approve in your wallet', message: 'Check the amount, network and recipient. Nothing is sent until you approve.' }; renderCheckout(view);
    const result = await sendPayment(provider, started.request);
    walletFlow = { title: 'Saving the wallet result', message: 'One moment.' }; renderCheckout(view);
    await api('/api/wallet/result', result);
  } catch (cause) {
    if (!(cause instanceof WalletStepError)) throw cause;
    refusal = { code: cause.step === 'chain' ? 'wrong_chain' : 'wallet_not_connected', detail: cause.message };
  } finally { walletFlow = null; }
}
function renderCheckout(data) {
  const payment = data.payment, invoice = data.invoice, enabled = data.service.enabled;
  const walletMode = data.paymentMethod === 'browser-wallet-mock', attempt = data.wallet;
  const shown = walletFlow ?? payment;
  text('payment-title', shown.title); text('payment-message', shown.message);
  $('payment-status').dataset.state = walletFlow ? 'pending' : payment.state;
  text('status-symbol', payment.state === 'paid' ? '✓' : payment.state === 'needs_review' ? '!' : payment.state === 'pending' || walletFlow ? '…' : '1');
  const purchase = !!(invoice || attempt);
  document.body.dataset.purchase = purchase ? 'active' : 'none';
  document.body.dataset.state = payment.state;
  $('purchase-banner').hidden = !purchase;
  if (purchase) {
    text('banner-invoice', invoice?.id ?? INVOICE); text('banner-title', payment.title); text('banner-next', nextStep(data));
    text('banner-timing', `Started ${clock(data.timing.startedAt)} · Last checked ${clock(data.timing.lastCheckedAt)}`);
  }
  $('pay').hidden = walletMode ? !!invoice || (!!attempt && !attempt.canPromptAgain) : !!invoice;
  $('pay').disabled = busy;
  text('pay-label', !walletMode ? 'Pay 100 USDC' : !attempt ? 'Pay with wallet' : attempt.state === 'wallet_rejected'
    ? 'Try again in wallet' : attempt.state === 'awaiting_wallet' ? 'Open the wallet request again' : 'Check, then open the wallet again');
  text('fixture-note', walletMode
    ? 'This exercise uses an in-page mock wallet. It never opens an installed wallet, signs anything or moves funds. Do not send funds to any address in this demo.'
    : 'This button uses an authorized test fixture. It does not open a wallet, sign a transaction or move funds. Do not send funds to any address in this demo.');
  $('wallet-refusal').hidden = !refusal;
  if (refusal) text('wallet-refusal', REFUSALS[refusal.code] ?? refusal.detail);
  $('invoice-note').hidden = !purchase;
  if (purchase) text('invoice-id', invoice?.id ?? INVOICE);
  $('step-order').className = purchase ? 'done' : 'current';
  $('step-confirm').className = payment.state === 'paid' ? 'done' : purchase ? 'current' : '';
  $('step-enable').className = enabled ? 'done' : '';
  text('workspace-title', enabled ? '100 USD usage pack enabled' : 'Usage pack not enabled');
  text('workspace-description', enabled ? 'Your purchase is ready. Try a sample API call from this workspace.' : 'Your purchased pack will appear here after payment is confirmed.');
  badge('service-badge', enabled ? 'Enabled' : 'Not enabled', enabled ? 'good' : 'neutral');
  $('run-service').disabled = !enabled || busy;
  if (!enabled) $('service-result').hidden = true;
  if (lastPayment !== payment.state) { lastPayment = payment.state; }
}
function renderAdmin(data) {
  const invoice = data.invoice, enabled = data.service.enabled, state = data.payment.state;
  const statusText = state === 'paid' ? 'Paid' : state === 'pending' ? 'Confirming' : state === 'needs_review' ? 'Needs review' : data.wallet ? 'Awaiting wallet' : 'Not started';
  const statusStyle = state === 'paid' ? 'good' : state === 'pending' ? 'pending' : state === 'needs_review' ? 'review' : 'neutral';
  text('admin-invoice', invoice?.id ?? (data.wallet ? data.wallet.attemptId.split('/')[0] : 'No purchase yet')); badge('admin-payment-badge', statusText, statusStyle);
  text('admin-state', statusText);
  text('admin-state-detail', state === 'paid' ? 'Accepted for this invoice' : state === 'pending' ? 'Monitoring the same saved payment' : state === 'needs_review' ? 'Review the saved payment details' : 'Waiting for checkout');
  text('admin-entitlement', enabled ? 'Enabled' : 'Disabled');
  text('admin-entitlement-detail', enabled ? '100 USD usage pack enabled once' : '100 USD · one-time purchase');
  badge('monitor-badge', data.monitor.error ? 'Monitor needs attention' : data.monitor.active ? 'Server monitor active' : 'Manual test mode', data.monitor.error ? 'review' : 'good');
  const showHold = (invoice && invoice.state !== 'paid' && invoice.reason !== 'prepared') || state === 'pending' || state === 'needs_review';
  $('admin-hold').hidden = !showHold;
  if (showHold) {
    const timing = `Started ${clock(data.timing.startedAt)} · last checked ${clock(data.timing.lastCheckedAt)}.`;
    text('admin-hold-title', state === 'needs_review' ? 'Review this saved payment' : data.timing.longWait ? 'Long wait: investigate this purchase' : 'Waiting for payment confirmation');
    text('admin-hold-description', state === 'needs_review'
      ? `Compare the saved terms and observation details. Keep this invoice ID for follow-up through your existing support or billing process. ${timing}`
      : data.timing.longWait
        ? `This purchase passed your long-wait threshold. Check the saved transaction, RPC connection and finality before contacting the customer. ${timing}`
        : `The server is monitoring the same saved payment. You can close this page and return later. ${timing}`);
  }
  $('wallet-panel').hidden = !data.wallet;
  if (data.wallet) {
    const w = data.wallet;
    badge('wallet-badge', w.state, w.state === 'bound' ? 'good' : w.state === 'needs_review' ? 'review' : 'pending');
    details('wallet-details', [
      ['Attempt', w.attemptId, true], ['Reason', w.reason, true], ['Registered account', w.registeredAccount, true],
      ['Minimum nonce', w.minNonce, true], ['Searched from block', w.fromBlock, true], ['Wallet prompts', w.walletPrompts, true],
      ['Bound transaction', w.boundTransaction, true], ['Found by', w.boundBy, true],
      ['Reported hashes', w.reports.length ? w.reports.map(r => `${r.txHash.slice(0, 10)}… · ${r.source} · ${r.verdict}`).join('\n') : null, true],
    ]);
  }
  details('intent-details', [
    ['Account', data.purchase?.accountId], ['Product', data.product.name], ['Payment method', data.paymentMethod, true],
    ['Started', clock(data.timing.startedAt)], ['Last checked', clock(data.timing.lastCheckedAt)],
    ['Long-wait threshold', data.timing.longWaitAfterMs == null ? 'Not set' : `${Math.round(data.timing.longWaitAfterMs / 60000)} min`],
    ['Intent', invoice?.intentId, true],
    ['Internal state', invoice?.state, true], ['Reason', invoice?.reason, true],
    ['Terms version', invoice?.termsVersion, true], ['Network', invoice ? `${invoice.network} · chain ${invoice.chainId}` : null],
    ['Token', invoice?.token, true], ['Required units', invoice?.units, true], ['Payer', invoice?.payer, true],
    ['Merchant', invoice?.recipient, true], ['Transaction', invoice?.txHash, true], ['Reserved nonce', invoice?.nonce, true],
    ['Submission', invoice?.submission, true], ['API entitlement', data.service.activationEventId, true],
  ]);
  const evidence = data.evidence;
  $('evidence-empty').hidden = !!evidence; $('evidence-details').hidden = !evidence;
  badge('evidence-badge', evidence ? 'Accepted' : 'None accepted', evidence ? 'good' : 'neutral');
  if (evidence) details('evidence-details', [
    ['Invoice', evidence.invoiceId, true], ['Event identity', `${evidence.chainId} / ${evidence.txHash} / ${evidence.logIndex}`, true],
    ['Accepted amount', usdcAmount(evidence.units)], ['Integer units', evidence.units, true],
    ['From', evidence.from, true], ['To', evidence.to, true],
    ['Receipt block', evidence.blockNumber, true], ['Block hash', evidence.blockHash, true],
    ['Finalized block', evidence.finalizedNumber, true], ['Finalized hash', evidence.finalizedHash, true],
  ]);
  const observation = data.latestObservation;
  const diagnostic = observation?.decision.kind === 'hold' && observation.decision.diagnostic?.kind === 'unaccepted_transfer'
    ? observation.decision.diagnostic : null;
  $('investigation-panel').hidden = !diagnostic;
  if (diagnostic) {
    text('expected-amount', usdcAmount(invoice.units)); text('expected-units', `${invoice.units} integer units`);
    text('observed-amount', usdcAmount(diagnostic.units)); text('observed-units', `${diagnostic.units} integer units`);
    details('observation-details', [
      ['Observation', `#${observation.id} · ${observation.decision.reason}`, true],
      ['Token contract', diagnostic.token, true], ['Observed from', diagnostic.from, true], ['Observed to', diagnostic.to, true],
      ['Event identity', `${diagnostic.chainId} / ${diagnostic.txHash} / ${diagnostic.logIndex}`, true],
      ['Reported block', diagnostic.blockNumber, true], ['Reported hash', diagnostic.blockHash, true],
    ]);
  }
  text('allocation-count', data.counts.allocations); text('notification-count', data.counts.notifications); text('entitlement-count', data.counts.entitlements);
}
function renderTraining(data) {
  badge('monitor-badge', data.monitor.error ? 'Monitor needs attention' : data.monitor.active ? 'Server monitor active' : 'Manual test mode', data.monitor.error ? 'review' : 'good');
  text('training-scenario', data.fixture.scenario); text('training-phase', data.fixture.phase);
  text('submission-count', data.fixture.submissionCalls); text('observation-count', data.fixture.observationCalls);
  text('training-invoice-state', data.invoice?.state ?? 'Not started'); text('training-entitlements', data.counts.entitlements);
  $('finalize-fixture').disabled = busy || !data.invoice || data.fixture.phase !== 'pending';
  $('diagnostic-check').disabled = busy || !data.invoice;
  if (!busy) text('training-feedback', data.fixture.lastCheck ? `${data.fixture.lastCheck.state} · ${data.fixture.lastCheck.reason}` : 'Ready for checkout');
}
async function refresh() {
  if (loading) return;
  loading = true;
  try {
    view = await api(page === 'checkout' ? '/api/checkout' : page === 'admin' ? `/api/admin/invoices/${INVOICE}` : '/api/training');
    if (page === 'checkout') renderCheckout(view);
    else if (page === 'admin') renderAdmin(view);
    else renderTraining(view);
    text('connection-status', 'Connected to local server · Updates automatically');
    error('');
  } catch (cause) {
    text('connection-status', 'Local server disconnected · Reconnecting…');
    error(cause.message || 'The local server is unavailable. Restart npm run web and this page will reconnect.');
  } finally { loading = false; }
}
async function action(button, operation) {
  if (busy) return;
  busy = true; button.disabled = true;
  let actionError = '';
  try { await operation(); error(''); }
  catch (cause) { actionError = cause.message || 'The local action failed.'; }
  finally { busy = false; button.disabled = false; await refresh(); if (actionError) error(actionError); }
}
if (page === 'checkout') {
  $('pay').addEventListener('click', event => action(event.currentTarget, async () => {
    refusal = null;
    if (view?.paymentMethod === 'browser-wallet-mock') await payWithWallet();
    else await api('/api/checkout', {});
  }));
  $('run-service').addEventListener('click', event => action(event.currentTarget, async () => {
    const result = await api('/api/service/run', {});
    text('service-output', JSON.stringify(result.result, null, 2)); $('service-result').hidden = false;
  }));
} else if (page === 'training') {
  $('reset-exercise').addEventListener('click', event => action(event.currentTarget, async () => {
    await api('/api/training/reset', { scenario: $('scenario').value });
    text('training-feedback', 'New exercise ready. Open the customer app.');
  }));
  $('finalize-fixture').addEventListener('click', event => action(event.currentTarget, async () => { await api('/api/training/finalize', {}); }));
  $('diagnostic-check').addEventListener('click', event => action(event.currentTarget, async () => { await api(`/api/invoices/${INVOICE}/check`, {}); }));
}
await refresh();
// Polling reads saved state only. The server monitor runs independently, even
// when every customer/admin browser tab is closed. No client asserts `paid`.
setInterval(() => { void refresh(); }, 1200);
