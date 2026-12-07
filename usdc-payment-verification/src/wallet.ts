import { DatabaseSync } from 'node:sqlite';
import { decodeFunctionResult, encodeAbiParameters, encodeEventTopics, encodeFunctionData, erc20Abi } from 'viem';
import type { Address, Hex } from 'viem';
import { CHAIN_ID, TRANSFER_TOPIC, USDC, json, quantity, sameAddress, transferData } from './payment.ts';
import type { Intent, InvoiceTerms, ReadMethod } from './payment.ts';

/*
 * Wallet-sent payments: the customer's browser wallet signs AND broadcasts the
 * transfer, then returns only a transaction hash (EIP-1193 eth_sendTransaction).
 * The server never receives signed bytes in this mode, so it cannot pre-compute
 * the hash or reserve the nonce. It saves the attempt before the wallet prompt
 * and later binds exactly one transaction to it:
 *   - the registered payer, USDC contract, recipient, amount and chain must match;
 *   - the transaction nonce must be at or above the payer's pending nonce that
 *     was observed when the attempt was created, so an older transfer with the
 *     same amount cannot be reused for this purchase;
 *   - a hash reported by the browser is only a candidate until the RPC shows a
 *     matching transaction included in a block;
 *   - if the wallet's reply is lost, the server searches USDC Transfer logs
 *     from the payer to the recipient instead of asking the wallet again.
 * After binding, the existing verifier (inspectPayment) and ledger perform the
 * same receipt, Transfer, finality, canonical and one-time allocation checks.
 */

export type WalletReadMethod = ReadMethod | 'eth_getLogs' | 'eth_blockNumber';
export interface WalletRpcReader {
  request(method: WalletReadMethod, params: readonly unknown[]): Promise<unknown>;
}
export type AttemptState = 'awaiting_wallet' | 'wallet_rejected' | 'wallet_result_unknown' |
  'transaction_reported' | 'bound' | 'needs_review';
export interface WalletAttempt {
  attemptId: string;
  invoiceId: string;
  terms: Omit<InvoiceTerms, 'nonce'>;
  minNonce: bigint;
  fromBlock: bigint;
  state: AttemptState;
  reason: string;
  boundTxHash: Hex | null;
  boundNonce: bigint | null;
  boundSource: 'wallet_response' | 'log_scan' | null;
  promptCount: number;
  createdAt: number;
  updatedAt: number;
  lastCheckedAt: number | null;
}
export interface WalletReport { txHash: Hex; source: 'wallet_response' | 'log_scan'; verdict: string; reportedAt: number }
/** Exactly what the browser passes to eth_sendTransaction. The server owns every field. */
export interface WalletTransactionRequest { from: Address; to: Address; data: Hex; value: '0x0' }
export type Refusal = { code: 'wallet_account_not_registered' | 'wrong_chain' | 'insufficient_usdc' |
  'insufficient_eth' | 'wallet_preflight_unavailable'; detail: string };

const hashPattern = /^0x[0-9a-fA-F]{64}$/;
const hex = (n: bigint): Hex => `0x${n.toString(16)}`;
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Malformed RPC object');
  return value as Record<string, unknown>;
}
export function isTransactionHash(value: unknown): value is Hex {
  return typeof value === 'string' && hashPattern.test(value);
}
export function walletTransactionRequest(terms: Omit<InvoiceTerms, 'nonce'>): WalletTransactionRequest {
  return { from: terms.payer, to: terms.token, data: transferData({ ...terms, nonce: 0n }), value: '0x0' };
}

/**
 * Checks that must pass before the wallet prompt opens. Failures are returned,
 * not thrown, so the customer screen can explain them. Nothing is saved.
 */
export async function inspectWalletPreconditions(rpc: WalletRpcReader, terms: Omit<InvoiceTerms, 'nonce'>,
  feeQuote: { maxFeePerGas: bigint }): Promise<{ ok: true; minNonce: bigint; fromBlock: bigint } | { ok: false; refusal: Refusal }> {
  try {
    if (quantity(await rpc.request('eth_chainId', [])) !== CHAIN_ID || terms.chainId !== CHAIN_ID || !sameAddress(terms.token, USDC)) {
      return { ok: false, refusal: { code: 'wrong_chain', detail: 'The server is not connected to Ethereum mainnet USDC.' } };
    }
    const call = async (data: Hex): Promise<Hex> => {
      const result = await rpc.request('eth_call', [{ to: terms.token, data }, 'latest']);
      if (!isTransactionHash(result)) throw new Error('Malformed call result.');
      return result;
    };
    const decimals = decodeFunctionResult({ abi: erc20Abi, functionName: 'decimals', data:
      await call(encodeFunctionData({ abi: erc20Abi, functionName: 'decimals' })) });
    if (decimals !== 6) return { ok: false, refusal: { code: 'wrong_chain', detail: 'USDC decimals do not match the configured policy.' } };
    const tokenBalance = decodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', data:
      await call(encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [terms.payer] })) });
    if (tokenBalance < terms.units) {
      return { ok: false, refusal: { code: 'insufficient_usdc', detail: 'The registered account does not hold 100 USDC.' } };
    }
    const request = walletTransactionRequest(terms);
    const gas = quantity(await rpc.request('eth_estimateGas', [request]));
    const ethBalanceWei = quantity(await rpc.request('eth_getBalance', [terms.payer, 'latest']));
    if (gas <= 0n || ethBalanceWei < gas * feeQuote.maxFeePerGas) {
      return { ok: false, refusal: { code: 'insufficient_eth', detail: 'The registered account needs more ETH for the network fee.' } };
    }
    // Observations, not reservations: the wallet chooses the nonce. Any transaction
    // bound to this attempt must use a nonce at or above this value.
    const minNonce = quantity(await rpc.request('eth_getTransactionCount', [terms.payer, 'pending']));
    const fromBlock = quantity(await rpc.request('eth_blockNumber', []));
    return { ok: true, minNonce, fromBlock };
  } catch {
    return { ok: false, refusal: { code: 'wallet_preflight_unavailable', detail: 'The payment checks could not be completed. Try again shortly.' } };
  }
}

export type CandidateDecision = { kind: 'bindable'; nonce: bigint } |
  { kind: 'wait'; reason: string } | { kind: 'reject'; reason: string };
/** Can this hash belong to this attempt? Receipt, Transfer and finality come later. */
export async function inspectWalletCandidate(rpc: WalletRpcReader, attempt: WalletAttempt, txHash: Hex): Promise<CandidateDecision> {
  try {
    const raw = await rpc.request('eth_getTransactionByHash', [txHash]);
    if (raw === null) return { kind: 'wait', reason: 'wallet_transaction_not_visible' };
    const tx = record(raw);
    if (typeof tx.hash !== 'string' || tx.hash.toLowerCase() !== txHash.toLowerCase()) return { kind: 'reject', reason: 'wallet_transaction_mismatch' };
    if (quantity(tx.chainId) !== attempt.terms.chainId || !sameAddress(tx.from, attempt.terms.payer) ||
        !sameAddress(tx.to, attempt.terms.token) || quantity(tx.value) !== 0n ||
        typeof tx.input !== 'string' || tx.input.toLowerCase() !== walletTransactionRequest(attempt.terms).data.toLowerCase()) {
      return { kind: 'reject', reason: 'wallet_transaction_mismatch' };
    }
    const nonce = quantity(tx.nonce);
    if (nonce < attempt.minNonce) return { kind: 'reject', reason: 'transaction_before_attempt' };
    // Bind only an included transaction. A pending hash may still be replaced
    // by a wallet "speed up" or "cancel"; the log search finds a replacement.
    if (tx.blockHash === null || tx.blockNumber === null) return { kind: 'wait', reason: 'wallet_transaction_pending' };
    return { kind: 'bindable', nonce };
  } catch {
    return { kind: 'wait', reason: 'rpc_unavailable_or_malformed' };
  }
}

/** When the wallet's reply is lost, look for the transfer itself. */
export async function findWalletTransfers(rpc: WalletRpcReader, attempt: WalletAttempt): Promise<Hex[]> {
  const topics = encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer',
    args: { from: attempt.terms.payer, to: attempt.terms.recipient } });
  const amount = encodeAbiParameters([{ type: 'uint256' }], [attempt.terms.units]).toLowerCase();
  const raw = await rpc.request('eth_getLogs', [{ address: attempt.terms.token, topics,
    fromBlock: hex(attempt.fromBlock), toBlock: 'latest' }]);
  if (!Array.isArray(raw)) throw new Error('Malformed log list');
  const hashes = new Set<Hex>();
  for (const item of raw) {
    const log = record(item);
    if (log.removed !== false || !sameAddress(log.address, attempt.terms.token) || !Array.isArray(log.topics) ||
        String(log.topics[0]).toLowerCase() !== TRANSFER_TOPIC || String(log.data).toLowerCase() !== amount ||
        !isTransactionHash(log.transactionHash)) continue;
    hashes.add(log.transactionHash.toLowerCase() as Hex);
  }
  return [...hashes].sort();
}

export class WalletAttempts {
  private readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS wallet_attempts (
        attempt_id TEXT PRIMARY KEY,
        invoice_id TEXT NOT NULL UNIQUE,
        terms_json TEXT NOT NULL,
        min_nonce TEXT NOT NULL,
        from_block TEXT NOT NULL,
        state TEXT NOT NULL,
        reason TEXT NOT NULL,
        bound_tx_hash TEXT UNIQUE,
        bound_nonce TEXT,
        bound_source TEXT,
        prompt_count INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_checked_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS wallet_reports (
        tx_hash TEXT PRIMARY KEY,
        attempt_id TEXT NOT NULL REFERENCES wallet_attempts(attempt_id),
        source TEXT NOT NULL,
        verdict TEXT NOT NULL,
        reported_at INTEGER NOT NULL
      );
    `);
  }
  close(): void { this.db.close(); }
  private atomic<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = operation(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private row(row: Record<string, unknown> | undefined): WalletAttempt | null {
    if (!row) return null;
    const terms = JSON.parse(String(row.terms_json)) as Record<string, string>;
    return {
      attemptId: String(row.attempt_id), invoiceId: String(row.invoice_id),
      terms: { invoiceId: terms.invoiceId!, intentId: terms.intentId!, chainId: BigInt(terms.chainId!),
        token: terms.token as Address, payer: terms.payer as Address, recipient: terms.recipient as Address,
        units: BigInt(terms.units!), termsVersion: terms.termsVersion! },
      minNonce: BigInt(String(row.min_nonce)), fromBlock: BigInt(String(row.from_block)),
      state: String(row.state) as AttemptState, reason: String(row.reason),
      boundTxHash: row.bound_tx_hash ? String(row.bound_tx_hash) as Hex : null,
      boundNonce: row.bound_nonce ? BigInt(String(row.bound_nonce)) : null,
      boundSource: row.bound_source ? String(row.bound_source) as 'wallet_response' | 'log_scan' : null,
      promptCount: Number(row.prompt_count), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
      lastCheckedAt: row.last_checked_at === null ? null : Number(row.last_checked_at),
    };
  }
  forInvoice(invoiceId: string): WalletAttempt | null {
    return this.row(this.db.prepare('SELECT * FROM wallet_attempts WHERE invoice_id=?').get(invoiceId));
  }
  reports(attemptId: string): WalletReport[] {
    return this.db.prepare('SELECT * FROM wallet_reports WHERE attempt_id=? ORDER BY reported_at, tx_hash').all(attemptId)
      .map(row => ({ txHash: String(row.tx_hash) as Hex, source: String(row.source) as WalletReport['source'],
        verdict: String(row.verdict), reportedAt: Number(row.reported_at) }));
  }
  /** The attempt and its terms are durable before the wallet prompt opens. */
  create(terms: Omit<InvoiceTerms, 'nonce'>, minNonce: bigint, fromBlock: bigint, now: number): WalletAttempt {
    this.db.prepare(`INSERT INTO wallet_attempts VALUES (?,?,?,?,?,'awaiting_wallet','wallet_prompt_issued',NULL,NULL,NULL,1,?,?,NULL)`)
      .run(terms.intentId, terms.invoiceId, json(terms), minNonce.toString(), fromBlock.toString(), now, now);
    return this.forInvoice(terms.invoiceId)!;
  }
  /** Re-open the same wallet prompt for the same attempt. Never a new attempt ID. */
  prompt(attemptId: string, now: number): void {
    this.db.prepare(`UPDATE wallet_attempts SET state='awaiting_wallet',reason='wallet_prompt_issued',
      prompt_count=prompt_count+1,updated_at=? WHERE attempt_id=? AND state IN ('awaiting_wallet','wallet_rejected','wallet_result_unknown')`)
      .run(now, attemptId);
  }
  setState(attemptId: string, state: AttemptState, reason: string, now: number): void {
    this.db.prepare(`UPDATE wallet_attempts SET state=?,reason=?,updated_at=? WHERE attempt_id=? AND state NOT IN ('bound')`)
      .run(state, reason, now, attemptId);
  }
  checked(attemptId: string, now: number): void {
    this.db.prepare('UPDATE wallet_attempts SET last_checked_at=? WHERE attempt_id=?').run(now, attemptId);
  }
  /** A hash belongs to at most one attempt. Repeating the same report is harmless. */
  report(attemptId: string, txHash: Hex, source: WalletReport['source'], now: number): 'recorded' | 'repeat' | 'other_attempt' {
    return this.atomic(() => {
      const prior = this.db.prepare('SELECT attempt_id FROM wallet_reports WHERE tx_hash=?').get(txHash.toLowerCase());
      if (prior) return String(prior.attempt_id) === attemptId ? 'repeat' : 'other_attempt';
      this.db.prepare(`INSERT INTO wallet_reports VALUES (?,?,?,'candidate',?)`).run(txHash.toLowerCase(), attemptId, source, now);
      this.db.prepare(`UPDATE wallet_attempts SET state='transaction_reported',reason='candidate_saved',updated_at=?
        WHERE attempt_id=? AND state IN ('awaiting_wallet','wallet_rejected','wallet_result_unknown')`).run(now, attemptId);
      return 'recorded';
    });
  }
  verdict(txHash: Hex, verdict: string): void {
    this.db.prepare('UPDATE wallet_reports SET verdict=? WHERE tx_hash=?').run(verdict, txHash.toLowerCase());
  }
  /** Step 1 of binding. The ledger invoice is created next and is idempotent. */
  bind(attemptId: string, txHash: Hex, nonce: bigint, source: 'wallet_response' | 'log_scan', now: number): void {
    this.atomic(() => {
      const result = this.db.prepare(`UPDATE wallet_attempts SET state='bound',reason='transaction_bound',bound_tx_hash=?,
        bound_nonce=?,bound_source=?,updated_at=? WHERE attempt_id=? AND bound_tx_hash IS NULL`)
        .run(txHash.toLowerCase(), nonce.toString(), source, now, attemptId);
      if (result.changes !== 1) throw new Error('Attempt is already bound.');
      this.db.prepare('UPDATE wallet_reports SET verdict=? WHERE tx_hash=?').run('bound', txHash.toLowerCase());
    });
  }
  reset(invoiceId: string): void {
    this.atomic(() => {
      const attempt = this.forInvoice(invoiceId);
      if (!attempt) return;
      this.db.prepare('DELETE FROM wallet_reports WHERE attempt_id=?').run(attempt.attemptId);
      this.db.prepare('DELETE FROM wallet_attempts WHERE attempt_id=?').run(attempt.attemptId);
    });
  }
}

/** The ledger intent for a bound wallet transaction. The server holds no signed bytes. */
export function boundIntent(attempt: WalletAttempt): Intent {
  if (!attempt.boundTxHash || attempt.boundNonce === null) throw new Error('Attempt is not bound.');
  return { ...attempt.terms, nonce: attempt.boundNonce, txHash: attempt.boundTxHash,
    payload: '0x', payloadKind: 'fixture-only-not-a-transaction' };
}
