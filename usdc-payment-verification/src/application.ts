import { DatabaseSync } from 'node:sqlite';
import { encodeAbiParameters, encodeEventTopics, erc20Abi } from 'viem';
import { FixtureRpc, OTHER_HASH, fixtureLog, submitFixture } from './fixture.ts';
import { Ledger, reconcile } from './ledger.ts';
import type { Settlement } from './ledger.ts';
import { INVOICE_ID, PAYER, exampleTerms, json, makeFixtureIntent, sameAddress } from './payment.ts';
import type { Intent } from './payment.ts';
import type { Hex } from 'viem';
import { inspectBeforeSigning } from './preflight.ts';
import { LocalWalletChain } from './wallet-mock.ts';
import type { MockBroadcast } from './wallet-mock.ts';
import { WalletAttempts, boundIntent, findWalletTransfers, inspectWalletCandidate, inspectWalletPreconditions,
  isTransactionHash, walletTransactionRequest } from './wallet.ts';
import type { Refusal, WalletAttempt, WalletTransactionRequest } from './wallet.ts';

export const FIXTURE_ACCOUNT = 'account-demo-001';
export const PRODUCT = Object.freeze({
  id: 'api-usage-pack-usd100',
  name: '100 USD API usage pack',
  serviceName: 'Example API',
  priceUsdCents: 10_000,
  purchaseType: 'one_time',
  paymentLabel: '100 USDC',
});
export const SCENARIOS = ['normal', 'insufficient-99', 'lost-submission-response',
  'duplicate-observation', 'wrong-recipient', 'wrong-contract', 'wallet-browser', 'wallet-low-eth'] as const;
export type Scenario = typeof SCENARIOS[number];
type Phase = 'no_receipt' | 'pending' | 'finalized';
interface FixtureState {
  scenario: Scenario;
  phase: Phase;
  submissionCalls: number;
  observationCalls: number;
  lastCheck: Settlement | null;
}

/** Local fixture sessions are test inputs, not production authentication. */
export const FIXTURE_SESSIONS = {
  shopper: { header: 'shopper-fixture', role: 'shopper', accountId: FIXTURE_ACCOUNT },
  operator: { header: 'operator-fixture', role: 'operator' },
  training: { header: 'training-fixture', role: 'training' },
} as const;

/**
 * This is the explicitly authorized fixture signer boundary. It does NOT sign.
 * The server supplies all invoice terms. A real integration must replace this
 * boundary with authenticated account/wallet authority and actual signing.
 */
export function authorizeFixtureIntent(session: typeof FIXTURE_SESSIONS.shopper): Intent {
  if (session !== FIXTURE_SESSIONS.shopper || session.accountId !== FIXTURE_ACCOUNT) {
    throw new Error('The local fixture purchase is not authorized.');
  }
  return makeFixtureIntent(exampleTerms());
}

export type PaymentMethod = 'server-submitted-fixture' | 'browser-wallet-mock';
export interface ApplicationOptions {
  /** Business setting from your own measurements. Unset means no long-wait message. */
  longWaitAfterMs?: number | null;
  now?: () => number;
}
export class RefusedError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}
const WALLET_FEE_QUOTE = { maxFeePerGas: 20_000_000_000n }; // Illustrative fee cap, as in the fixture checkout.

export class PaymentApplication {
  readonly ledger: Ledger;
  readonly wallet: WalletAttempts;
  readonly walletChain: LocalWalletChain;
  private readonly fixtureDb: DatabaseSync;
  private readonly longWaitAfterMs: number | null;
  private readonly now: () => number;
  private serial: Promise<unknown> = Promise.resolve();
  constructor(dbPath: string, options: ApplicationOptions = {}) {
    if (options.longWaitAfterMs !== undefined && options.longWaitAfterMs !== null &&
        (!Number.isSafeInteger(options.longWaitAfterMs) || options.longWaitAfterMs <= 0)) {
      throw new Error('longWaitAfterMs must be a positive integer or null.');
    }
    this.longWaitAfterMs = options.longWaitAfterMs ?? null;
    this.now = options.now ?? Date.now;
    this.ledger = new Ledger(dbPath);
    this.wallet = new WalletAttempts(dbPath);
    this.walletChain = new LocalWalletChain(dbPath);
    this.fixtureDb = new DatabaseSync(dbPath);
    this.fixtureDb.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS local_fixture_runtime (
        id INTEGER PRIMARY KEY CHECK(id=1),
        scenario TEXT NOT NULL,
        phase TEXT NOT NULL,
        submission_calls INTEGER NOT NULL,
        observation_calls INTEGER NOT NULL,
        last_check_json TEXT
      );
      INSERT OR IGNORE INTO local_fixture_runtime VALUES (1,'normal','no_receipt',0,0,NULL);
      CREATE TABLE IF NOT EXISTS purchase_timeline (
        invoice_id TEXT PRIMARY KEY,
        started_at INTEGER NOT NULL,
        last_checked_at INTEGER
      );
    `);
  }
  async close(): Promise<void> {
    await this.serial;
    this.fixtureDb.close();
    this.walletChain.close();
    this.wallet.close();
    this.ledger.close();
  }
  paymentMethod(): PaymentMethod {
    return this.fixtureState().scenario.startsWith('wallet-') ? 'browser-wallet-mock' : 'server-submitted-fixture';
  }
  private started(): void {
    this.fixtureDb.prepare('INSERT OR IGNORE INTO purchase_timeline VALUES (?,?,NULL)').run(INVOICE_ID, this.now());
  }
  private timeline(): { startedAt: number; lastCheckedAt: number | null } | null {
    const row = this.fixtureDb.prepare('SELECT * FROM purchase_timeline WHERE invoice_id=?').get(INVOICE_ID);
    return row ? { startedAt: Number(row.started_at),
      lastCheckedAt: row.last_checked_at === null ? null : Number(row.last_checked_at) } : null;
  }
  private markChecked(): void {
    this.fixtureDb.prepare('UPDATE purchase_timeline SET last_checked_at=? WHERE invoice_id=?').run(this.now(), INVOICE_ID);
  }
  private exclusively<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.serial.then(operation);
    this.serial = result.catch(() => undefined);
    return result;
  }
  fixtureState(): FixtureState {
    const row = this.fixtureDb.prepare('SELECT * FROM local_fixture_runtime WHERE id=1').get()!;
    return { scenario: String(row.scenario) as Scenario, phase: String(row.phase) as Phase,
      submissionCalls: Number(row.submission_calls), observationCalls: Number(row.observation_calls),
      lastCheck: row.last_check_json ? JSON.parse(String(row.last_check_json)) as Settlement : null };
  }
  private rpc(intent: Intent): FixtureRpc {
    const state = this.fixtureState();
    const rpc = new FixtureRpc(intent);
    if (state.phase === 'no_receipt') rpc.receipt = null;
    if (state.phase === 'pending') rpc.finalized = { number: '0x63', hash: OTHER_HASH };
    if (rpc.receipt) {
      const logs = (rpc.receipt as Record<string, unknown>).logs as Array<Record<string, unknown>>;
      // These deliberately bad RPC fixtures exercise refusals. They are not
      // signed transactions or a claim that inconsistent RPC data can be mined.
      if (state.scenario === 'insufficient-99') {
        logs[0]!.data = encodeAbiParameters([{ type: 'uint256' }], [99_000_000n]);
      } else if (state.scenario === 'wrong-recipient') {
        logs[0]!.topics = encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: {
          from: PAYER, to: '0x3333333333333333333333333333333333333333',
        } });
      } else if (state.scenario === 'wrong-contract') {
        logs[0]!.address = '0x3333333333333333333333333333333333333333';
      } else if (state.scenario === 'duplicate-observation') {
        logs.push(fixtureLog(intent));
      }
    }
    if (state.scenario === 'lost-submission-response') rpc.submissionMode = 'timeout-after-accept';
    return rpc;
  }

  checkout(): Promise<ReturnType<PaymentApplication['customerView']>> {
    return this.exclusively(async () => {
      if (this.paymentMethod() !== 'server-submitted-fixture') {
        throw new RefusedError('use_wallet_checkout', 'This exercise uses the browser wallet checkout.');
      }
      if (this.ledger.hasInvoice(INVOICE_ID)) {
        // A refresh, double-click or unknown submission result must never
        // create a fresh intent, new nonce or a second submission.
        return this.customerView();
      }
      const intent = authorizeFixtureIntent(FIXTURE_SESSIONS.shopper);
      const rpc = this.rpc(intent);
      await inspectBeforeSigning(rpc, intent, {
        maxFeePerGas: 20_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n,
      });
      this.ledger.createFixturePayment(intent, {
        accountId: FIXTURE_ACCOUNT, productId: PRODUCT.id, creditUsdCents: PRODUCT.priceUsdCents,
      });
      this.started();
      this.fixtureDb.prepare('UPDATE local_fixture_runtime SET submission_calls=submission_calls+1 WHERE id=1').run();
      await submitFixture(this.ledger, rpc, INVOICE_ID);
      // Persist the mock network phase separately from the submission result.
      // A lost response stays submission_unknown even when this test fixture
      // knows it accepted the mock bytes. Restart reads this saved phase.
      if (rpc.accepted) this.fixtureDb.prepare("UPDATE local_fixture_runtime SET phase='pending' WHERE id=1").run();
      return this.customerView();
    });
  }

  private async observeOnce(): Promise<Settlement | null> {
    if (!this.ledger.hasInvoice(INVOICE_ID)) return null;
    const result = await reconcile(this.ledger, this.rpc(this.ledger.intent(INVOICE_ID)), INVOICE_ID);
    this.markChecked();
    this.fixtureDb.prepare('UPDATE local_fixture_runtime SET observation_calls=observation_calls+1,last_check_json=? WHERE id=1')
      .run(json(result));
    return result;
  }
  check(): Promise<Settlement | null> {
    return this.exclusively(async () => {
      await this.observeWalletOnce();
      return this.observeOnce();
    });
  }
  monitor(): Promise<Settlement | null> {
    return this.exclusively(async () => {
      await this.observeWalletOnce();
      if (!this.ledger.hasInvoice(INVOICE_ID) || this.ledger.status(INVOICE_ID).state === 'paid') return null;
      return this.observeOnce();
    });
  }

  // ---- Browser wallet checkout (the wallet signs and broadcasts; the server gets a hash) ----
  private walletRpc() {
    return this.walletChain.rpc({ lowEth: this.fixtureState().scenario === 'wallet-low-eth' });
  }
  /** Bound attempt -> ledger invoice. Safe to repeat after a crash between the two steps. */
  private ensureLedgerInvoice(attempt: WalletAttempt): void {
    if (attempt.state !== 'bound') return;
    const intent = boundIntent(attempt);
    if (this.ledger.hasInvoice(INVOICE_ID)) {
      if (this.ledger.intent(INVOICE_ID).txHash !== intent.txHash) throw new Error('Invoice is bound to another transaction.');
      return;
    }
    this.ledger.createFixturePayment(intent, {
      accountId: FIXTURE_ACCOUNT, productId: PRODUCT.id, creditUsdCents: PRODUCT.priceUsdCents,
    });
    this.ledger.markSubmission(INVOICE_ID, 'accepted');
  }
  private async observeWalletOnce(): Promise<void> {
    const attempt = this.wallet.forInvoice(INVOICE_ID);
    if (!attempt) return;
    if (attempt.state === 'bound') { this.ensureLedgerInvoice(attempt); return; }
    if (attempt.state === 'needs_review') return;
    const rpc = this.walletRpc();
    this.wallet.checked(attempt.attemptId, this.now());
    this.markChecked();
    // 1. Hashes the wallet returned. 2. If none binds, the payer's transfers since the attempt.
    const candidates = this.wallet.reports(attempt.attemptId).filter(report => report.verdict !== 'rejected');
    let found: Array<{ txHash: Hex; nonce: bigint; source: 'wallet_response' | 'log_scan' }> = [];
    for (const report of candidates) {
      const decision = await inspectWalletCandidate(rpc, attempt, report.txHash);
      if (decision.kind === 'bindable') found.push({ txHash: report.txHash, nonce: decision.nonce, source: report.source });
      else if (decision.kind === 'reject') this.wallet.verdict(report.txHash, 'rejected');
    }
    if (!found.length) {
      let scanned: Hex[];
      try { scanned = await findWalletTransfers(rpc, attempt); } catch { return; }
      for (const txHash of scanned) {
        const decision = await inspectWalletCandidate(rpc, attempt, txHash);
        if (decision.kind !== 'bindable') continue;
        if (this.wallet.report(attempt.attemptId, txHash, 'log_scan', this.now()) === 'other_attempt') continue;
        found.push({ txHash, nonce: decision.nonce, source: 'log_scan' });
      }
    }
    found = found.filter((item, index) => found.findIndex(other => other.txHash === item.txHash) === index);
    if (found.length > 1) {
      // Two matching transfers for one purchase: never pick one silently.
      this.wallet.setState(attempt.attemptId, 'needs_review', 'multiple_wallet_transfers', this.now());
      return;
    }
    if (found.length === 1) {
      this.wallet.bind(attempt.attemptId, found[0]!.txHash, found[0]!.nonce, found[0]!.source, this.now());
      this.ensureLedgerInvoice(this.wallet.forInvoice(INVOICE_ID)!);
      return;
    }
    const reports = this.wallet.reports(attempt.attemptId);
    if (reports.length && reports.every(report => report.verdict === 'rejected')) {
      this.wallet.setState(attempt.attemptId, 'needs_review', 'wallet_transaction_mismatch', this.now());
    }
  }
  /**
   * Start or resume the one wallet attempt for this invoice. Returns the exact
   * request for eth_sendTransaction only when it is safe to prompt again.
   */
  startWalletPayment(account: unknown): Promise<{ request: WalletTransactionRequest | null; refusal: Refusal | null;
    view: ReturnType<PaymentApplication['customerView']> }> {
    return this.exclusively(async () => {
      if (this.paymentMethod() !== 'browser-wallet-mock') {
        throw new RefusedError('use_server_checkout', 'This exercise uses the server-submitted checkout.');
      }
      const terms = exampleTerms();
      const { nonce: _reservedByServerMode, ...walletTerms } = terms;
      if (typeof account !== 'string' || !sameAddress(account, walletTerms.payer)) {
        return { request: null, view: this.customerView(), refusal: { code: 'wallet_account_not_registered',
          detail: 'Connect the wallet account registered for this workspace.' } };
      }
      if (this.ledger.hasInvoice(INVOICE_ID)) return { request: null, refusal: null, view: this.customerView() };
      const rpc = this.walletRpc();
      const existing = this.wallet.forInvoice(INVOICE_ID);
      if (existing) {
        if (!['awaiting_wallet', 'wallet_rejected', 'wallet_result_unknown'].includes(existing.state)) {
          return { request: null, refusal: null, view: this.customerView() };
        }
        // Prompt again only if nothing has left the payer account since the attempt
        // began and no matching transfer exists. Otherwise keep checking instead.
        await this.observeWalletOnce();
        const current = this.wallet.forInvoice(INVOICE_ID)!;
        let pending: bigint | null = null;
        try { pending = BigInt(String(await rpc.request('eth_getTransactionCount', [walletTerms.payer, 'pending']))); } catch { /* unknown */ }
        if (current.state !== existing.state || current.state === 'transaction_reported' || pending !== current.minNonce) {
          if (['awaiting_wallet', 'wallet_rejected'].includes(current.state)) {
            this.wallet.setState(current.attemptId, 'wallet_result_unknown', 'payer_nonce_advanced', this.now());
          }
          return { request: null, refusal: null, view: this.customerView() };
        }
        this.wallet.prompt(current.attemptId, this.now());
        return { request: walletTransactionRequest(current.terms), refusal: null, view: this.customerView() };
      }
      const checks = await inspectWalletPreconditions(rpc, walletTerms, WALLET_FEE_QUOTE);
      if (!checks.ok) return { request: null, refusal: checks.refusal, view: this.customerView() };
      const attempt = this.wallet.create(walletTerms, checks.minNonce, checks.fromBlock, this.now());
      this.started();
      return { request: walletTransactionRequest(attempt.terms), refusal: null, view: this.customerView() };
    });
  }
  /** What the browser learned from the wallet. A hash is only a candidate. */
  recordWalletResult(input: Record<string, unknown>): Promise<ReturnType<PaymentApplication['customerView']>> {
    return this.exclusively(async () => {
      const attempt = this.wallet.forInvoice(INVOICE_ID);
      if (!attempt) throw new RefusedError('no_wallet_attempt', 'Start the wallet checkout first.');
      if (input.outcome === 'rejected' && input.code === 4001) {
        if (attempt.state === 'awaiting_wallet') this.wallet.setState(attempt.attemptId, 'wallet_rejected', 'user_rejected_request', this.now());
      } else if (input.outcome === 'unknown') {
        if (['awaiting_wallet', 'wallet_rejected'].includes(attempt.state)) {
          this.wallet.setState(attempt.attemptId, 'wallet_result_unknown',
            typeof input.code === 'number' ? `wallet_error_${input.code}` : 'wallet_no_response', this.now());
        }
      } else if (input.outcome === 'sent' && isTransactionHash(input.txHash)) {
        const saved = this.wallet.report(attempt.attemptId, input.txHash, 'wallet_response', this.now());
        if (saved === 'other_attempt') throw new RefusedError('transaction_already_reported', 'This transaction belongs to another payment.');
        await this.observeWalletOnce();
      } else {
        throw new RefusedError('invalid_wallet_result', 'Report rejected, unknown or sent with a transaction hash.');
      }
      return this.customerView();
    });
  }
  /** Training only: the mock wallet's own network accepts what the customer approved. */
  mockWalletBroadcast(request: MockBroadcast): Promise<{ hash: Hex }> {
    return this.exclusively(async () => {
      if (this.paymentMethod() !== 'browser-wallet-mock') throw new RefusedError('not_wallet_exercise', 'Choose a browser wallet exercise first.');
      const hash = this.walletChain.broadcast(request);
      this.fixtureDb.prepare("UPDATE local_fixture_runtime SET submission_calls=submission_calls+1,phase=CASE WHEN phase='no_receipt' THEN 'pending' ELSE phase END WHERE id=1").run();
      return { hash };
    });
  }
  finalizeFixture(): Promise<FixtureState> {
    return this.exclusively(async () => {
      if (!this.ledger.hasInvoice(INVOICE_ID) || this.fixtureState().phase === 'no_receipt') {
        throw new Error('Start a local checkout before advancing the fixture.');
      }
      this.fixtureDb.prepare("UPDATE local_fixture_runtime SET phase='finalized' WHERE id=1").run();
      return this.fixtureState();
    });
  }
  resetExercise(scenario: Scenario): Promise<FixtureState> {
    return this.exclusively(async () => {
      this.ledger.resetLocalFixture(INVOICE_ID);
      this.wallet.reset(INVOICE_ID);
      this.walletChain.reset();
      this.fixtureDb.prepare('DELETE FROM purchase_timeline WHERE invoice_id=?').run(INVOICE_ID);
      this.fixtureDb.prepare(`UPDATE local_fixture_runtime SET scenario=?,phase='no_receipt',
        submission_calls=0,observation_calls=0,last_check_json=NULL WHERE id=1`).run(scenario);
      return this.fixtureState();
    });
  }

  private invoiceView() {
    if (!this.ledger.hasInvoice(INVOICE_ID)) return null;
    const intent = this.ledger.intent(INVOICE_ID);
    const status = this.ledger.status(INVOICE_ID);
    return {
      id: intent.invoiceId, intentId: intent.intentId, state: status.state, reason: status.reason,
      submission: status.submission, chainId: Number(intent.chainId), network: 'Ethereum mainnet',
      token: intent.token, tokenSymbol: 'USDC', units: intent.units.toString(), decimals: 6,
      payer: intent.payer, recipient: intent.recipient, nonce: intent.nonce.toString(),
      txHash: intent.txHash, termsVersion: intent.termsVersion,
      gasPaidIn: 'ETH', requiredPayment: '100 USDC',
    };
  }
  private walletView() {
    const attempt = this.wallet.forInvoice(INVOICE_ID);
    if (!attempt) return null;
    return { attemptId: attempt.attemptId, state: attempt.state, reason: attempt.reason,
      canPromptAgain: ['awaiting_wallet', 'wallet_rejected', 'wallet_result_unknown'].includes(attempt.state),
      registeredAccount: attempt.terms.payer, minNonce: attempt.minNonce.toString(), fromBlock: attempt.fromBlock.toString(),
      boundTransaction: attempt.boundTxHash, boundBy: attempt.boundSource, walletPrompts: attempt.promptCount,
      reports: this.wallet.reports(attempt.attemptId) };
  }
  customerView() {
    const invoice = this.invoiceView();
    const entitlement = this.ledger.entitlement(INVOICE_ID);
    const wallet = this.walletView();
    let payment: { state: string; title: string; message: string };
    if (!invoice && wallet && wallet.state === 'awaiting_wallet') {
      payment = { state: 'not_started', title: 'Approve the payment in your wallet',
        message: 'Your order is saved. Check the amount and network in your wallet, then approve. If you already approved it, we will find the payment; do not pay again.' };
    } else if (!invoice && wallet && wallet.state === 'wallet_rejected') {
      payment = { state: 'not_started', title: 'Payment not approved',
        message: 'You declined the request in your wallet, so no payment was sent. Your order is still saved. You can try again.' };
    } else if (!invoice && wallet && ['wallet_result_unknown', 'transaction_reported'].includes(wallet.state)) {
      payment = { state: 'pending', title: 'Confirming your payment',
        message: wallet.state === 'wallet_result_unknown'
          ? 'We did not receive an answer from your wallet. We are checking whether this payment was sent. Do not pay again. You can close this page and return later.'
          : 'Your wallet sent the payment. We are checking it. You can close this page and return later.' };
    } else if (!invoice && wallet && wallet.state === 'needs_review') {
      payment = { state: 'needs_review', title: 'Your payment needs review',
        message: 'We could not match a payment to this order. Your usage pack has not been enabled. Do not send another payment. Keep the invoice ID below and contact your usual support or billing contact.' };
    } else if (!invoice) {
      payment = { state: 'not_started', title: 'Add a usage pack',
        message: 'A one-time purchase. Pay 100 USDC to enable your 100 USD API usage pack.' };
    } else if (invoice.state === 'paid') {
      payment = { state: 'paid', title: 'Your usage pack is ready',
        message: 'Payment confirmed. Your 100 USD API usage pack is enabled.' };
    } else if (['prepared', 'receipt_unknown', 'awaiting_finality', 'rpc_timeout',
      'transaction_unknown', 'finality_unavailable'].includes(invoice.reason)) {
      payment = { state: 'pending', title: 'Confirming your payment',
        message: invoice.submission === 'submission_unknown'
          ? 'The payment response was interrupted. We are checking the same payment. You can close this page and return later.'
          : 'We are checking your payment. You can close this page and return later.' };
    } else {
      payment = { state: 'needs_review', title: 'Your payment needs review',
        message: (invoice.reason === 'amount_mismatch'
          ? 'The observed transfer amount does not match the required 100 USDC. '
          : 'We could not confirm that this payment matches your order. ') +
          'Your usage pack has not been enabled. Do not send another payment. Keep the invoice ID below and contact your usual support or billing contact.' };
    }
    const timeline = this.timeline();
    const now = this.now();
    const longWait = payment.state === 'pending' && this.longWaitAfterMs !== null && timeline !== null &&
      now - timeline.startedAt >= this.longWaitAfterMs;
    return {
      mode: 'local-fixture-only', session: { accountId: FIXTURE_ACCOUNT, label: 'Local test account' },
      paymentMethod: this.paymentMethod(),
      product: PRODUCT, invoice, payment, wallet,
      // Saved timestamps, not predictions. The long-wait threshold is a business
      // setting taken from your own measurements; it is unset by default.
      timing: { now, startedAt: timeline?.startedAt ?? null, lastCheckedAt: timeline?.lastCheckedAt ?? null,
        longWaitAfterMs: this.longWaitAfterMs, longWait },
      service: { enabled: !!entitlement, creditUsdCents: entitlement?.creditUsdCents ?? 0,
        activationEventId: entitlement?.activationEventId ?? null, entitlementInvoiceId: entitlement?.invoiceId ?? null },
    };
  }
  adminView() {
    return { ...this.customerView(), evidence: this.ledger.evidence(INVOICE_ID),
      latestObservation: this.ledger.latestObservation(INVOICE_ID),
      counts: { ...this.ledger.counts(), entitlements: this.ledger.entitlementCount() },
      fixture: this.fixtureState(), purchase: this.ledger.purchase(INVOICE_ID),
      authorization: 'Local fixture-session headers only. No production authentication or real wallet authorization.',
    };
  }
  runService() {
    const entitlement = this.ledger.entitlement(INVOICE_ID);
    if (!entitlement || entitlement.accountId !== FIXTURE_ACCOUNT || entitlement.productId !== PRODUCT.id) return null;
    return {
      mode: 'local-fixture-only', service: PRODUCT.serviceName, invoiceId: INVOICE_ID,
      result: { status: 'ok', message: 'Your purchased API usage pack authorized this local sample response.',
        sample: { project: 'demo-project', activeResources: 3 } },
      entitlement,
      scope: 'Deterministic local API result. Usage metering and depletion are not implemented.',
    };
  }
}
