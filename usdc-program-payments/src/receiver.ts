import { randomBytes } from 'node:crypto';
import { decodeFunctionResult, encodeFunctionData, erc20Abi } from 'viem';
import type { Address, Hex } from 'viem';
import { checkSigned } from './check-signed.ts';
import { formatUsdc } from './config.ts';
import type { Network } from './config.ts';
import { Ledger } from './ledger.ts';
import type { PurchaseStatus, PurchaseTerms, Settlement } from './ledger.ts';
import { RpcError } from './rpc.ts';
import type { ReadMethod, Rpc } from './rpc.ts';
import { inspectPayment, quantity } from './verify.ts';

export interface ReceiverConfig {
  network: Network;
  /** Your receiving address. The server never needs its key. */
  merchant: Address;
  /** The payer account registered for this customer account. */
  registeredPayer: Address;
  accountId: string;
  productId: string;
  priceUnits: bigint;
  gasLimit?: bigint;
  /** Re-send the same signed bytes when no receipt appears for this long. */
  rebroadcastAfterMs?: number;
  /** Teaching switch: send, then discard the node's reply as if the connection dropped. */
  dropSubmissionResponse?: boolean;
  now?: () => number;
  log?: (line: string) => void;
}

/** The answer a paying program reads. It never has to guess from an error message. */
export type PublicState = 'awaiting_signature' | 'pending' | 'needs_review' | 'paid';
export interface PublicStatus {
  invoiceId: string;
  state: PublicState;
  reason: string;
  txHash: Hex | null;
}
export function publicStatus(status: PurchaseStatus): PublicStatus {
  const state: PublicState = status.state === 'paid' ? 'paid' : status.state === 'needs_review' ? 'needs_review'
    : status.txHash === null ? 'awaiting_signature' : 'pending';
  return { invoiceId: status.invoiceId, state, reason: status.reason, txHash: status.txHash };
}

/** Terms the payer's signer needs. Everything is decided and saved by the server. */
export interface SignRequest {
  invoiceId: string;
  chainId: string;
  token: Address;
  recipient: Address;
  units: string;
  amountUsdc: string;
  nonce: string;
  gasLimit: string;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
}
export function signRequest(terms: PurchaseTerms): SignRequest {
  return {
    invoiceId: terms.invoiceId, chainId: terms.chainId.toString(), token: terms.token, recipient: terms.recipient,
    units: terms.units.toString(), amountUsdc: formatUsdc(terms.units), nonce: terms.nonce.toString(),
    gasLimit: terms.gasLimit.toString(), maxFeePerGas: terms.maxFeePerGas.toString(),
    maxPriorityFeePerGas: terms.maxPriorityFeePerGas.toString(),
  };
}

export class RefusedError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number, message: string) { super(message); this.code = code; this.status = status; }
}

// Reasons that will not fix themselves by waiting, once the receipt is in a finalized block.
// Before that, a lagging or faulty RPC view could show them, so the server waits and looks again.
const REVIEW_REASONS = new Set(['execution_failed', 'invalid_receipt_status', 'receipt_intent_mismatch',
  'transaction_intent_mismatch', 'wrong_transaction', 'no_usdc_transfer', 'ambiguous_transfers', 'wrong_payer',
  'wrong_recipient', 'amount_mismatch', 'malformed_transfer', 'malformed_logs', 'log_provenance_mismatch',
  'conflicting_duplicate_log', 'invalid_log_index']);

export class Receiver {
  readonly ledger: Ledger;
  private readonly rpc: Rpc;
  private readonly config: Required<Omit<ReceiverConfig, 'dropSubmissionResponse'>> & { dropSubmissionResponse: boolean };
  private serial: Promise<unknown> = Promise.resolve();
  constructor(ledger: Ledger, rpc: Rpc, config: ReceiverConfig) {
    this.ledger = ledger;
    this.rpc = rpc;
    this.config = {
      gasLimit: 100_000n, rebroadcastAfterMs: 60_000, now: Date.now, log: () => {}, ...config,
      dropSubmissionResponse: config.dropSubmissionResponse ?? false,
    };
  }
  /** One operation at a time, so the monitor and HTTP requests never interleave. */
  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.serial.then(operation, operation);
    this.serial = next.catch(() => undefined);
    return next;
  }
  /** Read one value from the RPC. An answer that does not parse is an RPC fault, never the client's. */
  private async read<T>(method: ReadMethod, params: readonly unknown[], parse: (value: unknown) => T): Promise<T> {
    const value = await this.rpc.request(method, params);
    try {
      return parse(value);
    } catch {
      throw new RpcError(`Malformed answer to ${method}`);
    }
  }

  /** Create the invoice and save its payment terms before any signature exists. */
  createPurchase(accountId: string): Promise<{ created: boolean; terms: PurchaseTerms }> {
    return this.exclusive(async () => {
      const { network, registeredPayer: payer } = this.config;
      if (accountId !== this.config.accountId) throw new RefusedError('unknown_account', 403, 'Unknown account.');
      const unfinished = this.ledger.unfinishedPurchase(accountId);
      if (unfinished?.state === 'needs_review') {
        throw new RefusedError('purchase_needs_review', 409,
          `Invoice ${unfinished.invoiceId} needs review. A person resolves it before any new payment.`);
      }
      if (unfinished) return { created: false, terms: this.ledger.terms(unfinished.invoiceId) };
      if (await this.read('eth_chainId', [], quantity) !== network.chainId) {
        throw new RefusedError('rpc_wrong_chain', 503, `RPC_URL is not ${network.name}.`);
      }
      const units = this.config.priceUnits;
      const balance = await this.read('eth_call', [{ to: network.usdc,
        data: encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [payer] }) }, 'latest'],
      data => decodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', data: data as Hex }));
      // A check for a clearer message only; the chain decides at execution time.
      if (balance < units) {
        throw new RefusedError('payer_needs_usdc', 422, `The payer holds ${formatUsdc(balance)} USDC; the pack costs ${formatUsdc(units)}.`);
      }
      const baseFee = await this.read('eth_getBlockByNumber', ['latest', false],
        block => quantity((block as { baseFeePerGas?: unknown }).baseFeePerGas));
      const tip = await this.read('eth_maxPriorityFeePerGas', [], quantity);
      const maxFeePerGas = baseFee * 2n + tip;
      const gasLimit = this.config.gasLimit;
      const eth = await this.read('eth_getBalance', [payer, 'latest'], quantity);
      if (eth < gasLimit * maxFeePerGas) {
        throw new RefusedError('payer_needs_eth', 422, 'The payer needs ETH on this network for the fee.');
      }
      // The example reads the payer's next nonce. In production the signer side
      // assigns nonces when the account also signs other payments.
      const nonce = await this.read('eth_getTransactionCount', [payer, 'pending'], quantity);
      const day = new Date(this.config.now()).toISOString().slice(0, 10).replaceAll('-', '');
      const invoiceId = `INV-${day}-${randomBytes(3).toString('hex')}`;
      const terms: PurchaseTerms = {
        invoiceId, intentId: `${invoiceId}/attempt-1`, accountId, productId: this.config.productId,
        chainId: network.chainId, token: network.usdc, payer, recipient: this.config.merchant, units, nonce,
        maxFeePerGas, maxPriorityFeePerGas: tip, gasLimit, createdAt: new Date(this.config.now()).toISOString(),
      };
      const result = this.ledger.createPurchase(terms);
      if (!result.created) return { created: false, terms: this.ledger.terms(result.open) };
      this.config.log(`${invoiceId}: purchase saved (${formatUsdc(units)} USDC, nonce ${nonce}). Waiting for the signed payment.`);
      return { created: true, terms };
    });
  }

  /** Check the signed bytes, save their hash with the invoice, then send. */
  acceptSigned(invoiceId: string, signed: unknown): Promise<PublicStatus> {
    return this.exclusive(async () => {
      if (!this.ledger.hasPurchase(invoiceId)) throw new RefusedError('unknown_invoice', 404, 'Unknown invoice.');
      const terms = this.ledger.terms(invoiceId);
      const check = await checkSigned(signed, terms);
      if (!check.ok) throw new RefusedError(check.reason, 422, `Signed payment refused: ${check.reason}.`);
      let saved: 'saved' | 'already_saved';
      try {
        saved = this.ledger.saveSigned(invoiceId, check.txHash, String(signed).toLowerCase() as Hex);
      } catch (error) {
        throw new RefusedError('different_payment_already_saved', 409, (error as Error).message);
      }
      if (saved === 'already_saved') {
        // The payer lost our reply and sent the same bytes again. Nothing new to do.
        return publicStatus(this.ledger.status(invoiceId));
      }
      this.config.log(`${invoiceId}: saved hash ${check.txHash} before sending.`);
      await this.send(invoiceId, check.txHash);
      return publicStatus(this.ledger.status(invoiceId));
    });
  }

  private async send(invoiceId: string, txHash: Hex): Promise<void> {
    const saved = this.ledger.signed(invoiceId)!;
    // Durable mark before the side effect: from here a crash or lost reply means "unknown".
    this.ledger.markSubmission(invoiceId, 'submission_unknown', this.config.now());
    try {
      const returned = await this.rpc.sendRawTransaction(saved.signedTx);
      if (this.config.dropSubmissionResponse) {
        this.config.log(`${invoiceId}: sent, but the reply was discarded (DROP_SUBMISSION_RESPONSE). Result unknown; tracking the saved hash.`);
        return;
      }
      if (returned.toLowerCase() === txHash) {
        this.ledger.markSubmission(invoiceId, 'accepted', this.config.now());
        this.config.log(`${invoiceId}: the node accepted ${txHash}. Not paid yet: waiting for a finalized transfer.`);
      } else {
        this.config.log(`${invoiceId}: the node returned a different hash. Result unknown; tracking the saved hash.`);
      }
    } catch (error) {
      // An error, timeout, 429 or 502 does not prove the transaction did not reach a node.
      this.config.log(`${invoiceId}: submission result unknown (${(error as Error).message}). Tracking the saved hash.`);
    }
  }

  /** One monitor pass. It only reads saved hashes and re-sends the same bytes; it never re-signs. */
  tick(): Promise<Array<{ invoiceId: string; result: Settlement }>> {
    return this.exclusive(async () => {
      const results = [];
      for (const invoiceId of this.ledger.trackedInvoiceIds()) results.push({ invoiceId, result: await this.track(invoiceId) });
      return results;
    });
  }

  private async track(invoiceId: string): Promise<Settlement> {
    const intent = this.ledger.intent(invoiceId);
    const decision = await inspectPayment(this.rpc, intent);
    if (decision.kind === 'verified') {
      const result = this.ledger.applyVerified(invoiceId, decision);
      if (result.state === 'paid') this.config.log(`${invoiceId}: paid. Finalized transfer ${intent.txHash} in block ${decision.evidence.blockNumber}.`);
      return result;
    }
    this.ledger.observe(invoiceId, decision);
    if (decision.reason === 'wrong_chain') {
      // The RPC answered for another network: a connection fault, not a fact about the payment.
      this.ledger.setOpenReason(invoiceId, 'rpc_wrong_chain');
      return { state: 'open', reason: 'rpc_wrong_chain' };
    }
    if (REVIEW_REASONS.has(decision.reason)) {
      // Read the whole payment again: one stale or faulty answer must not decide a review.
      const again = await inspectPayment(this.rpc, intent);
      if (again.kind === 'verified') {
        const result = this.ledger.applyVerified(invoiceId, again);
        if (result.state === 'paid') this.config.log(`${invoiceId}: paid. Finalized transfer ${intent.txHash} in block ${again.evidence.blockNumber}.`);
        return result;
      }
      if (again.reason !== decision.reason || !(await this.receiptIsFinalized(intent.txHash))) {
        const reason = `${decision.reason}_before_finality`;
        this.ledger.setOpenReason(invoiceId, reason);
        return { state: 'open', reason };
      }
      this.ledger.needsReview(invoiceId, decision.reason);
      this.config.log(`${invoiceId}: needs review (${decision.reason}). The invoice stays unpaid.`);
      return { state: 'needs_review', reason: decision.reason };
    }
    if (decision.reason === 'receipt_unknown') return this.noReceipt(invoiceId, intent.payer, intent.nonce, intent.txHash);
    this.ledger.nonceGapSince(invoiceId, null);
    this.ledger.setOpenReason(invoiceId, decision.reason);
    return { state: 'open', reason: decision.reason };
  }

  /** A second, independent read: is this transaction's receipt in a finalized, canonical block? */
  private async receiptIsFinalized(txHash: Hex): Promise<boolean> {
    try {
      const receipt = await this.rpc.request('eth_getTransactionReceipt', [txHash]) as { blockNumber?: unknown; blockHash?: unknown } | null;
      if (!receipt) return false;
      const finalized = await this.rpc.request('eth_getBlockByNumber', ['finalized', false]) as { number?: unknown } | null;
      if (!finalized || quantity(receipt.blockNumber) > quantity(finalized.number)) return false;
      const block = await this.rpc.request('eth_getBlockByNumber', [receipt.blockNumber, false]) as { hash?: unknown } | null;
      return !!block && String(block.hash).toLowerCase() === String(receipt.blockHash).toLowerCase();
    } catch {
      return false;
    }
  }

  private async noReceipt(invoiceId: string, payer: Address, nonce: bigint, txHash: Hex): Promise<Settlement> {
    let finalizedCount: bigint;
    let known: unknown;
    try {
      finalizedCount = quantity(await this.rpc.request('eth_getTransactionCount', [payer, 'finalized']));
      known = finalizedCount > nonce ? await this.rpc.request('eth_getTransactionByHash', [txHash]) : null;
    } catch {
      this.ledger.setOpenReason(invoiceId, 'rpc_unavailable');
      return { state: 'open', reason: 'rpc_unavailable' };
    }
    if (finalizedCount > nonce && known) {
      // The node knows our transaction but has no receipt for it: an inconsistent view. Look again.
      this.ledger.nonceGapSince(invoiceId, null);
      this.ledger.setOpenReason(invoiceId, 'rpc_view_changed');
      return { state: 'open', reason: 'rpc_view_changed' };
    }
    if (finalizedCount > nonce) {
      // The nonce looks used in finalized history, but not by our saved hash. One RPC view is not
      // enough: decide only when the same view persists, and never sign again automatically.
      const now = this.config.now();
      const since = this.ledger.nonceGapSince(invoiceId, now)!;
      if (now - since < this.config.rebroadcastAfterMs) {
        this.ledger.setOpenReason(invoiceId, 'nonce_used_unconfirmed');
        return { state: 'open', reason: 'nonce_used_unconfirmed' };
      }
      this.ledger.needsReview(invoiceId, 'nonce_used_by_another_transaction');
      this.config.log(`${invoiceId}: needs review (nonce ${nonce} was used by another transaction).`);
      return { state: 'needs_review', reason: 'nonce_used_by_another_transaction' };
    }
    this.ledger.nonceGapSince(invoiceId, null);
    const saved = this.ledger.signed(invoiceId)!;
    const now = this.config.now();
    if (saved.lastBroadcastAt === null || now - saved.lastBroadcastAt >= this.config.rebroadcastAfterMs) {
      this.ledger.markBroadcast(invoiceId, now);
      try {
        await this.rpc.sendRawTransaction(saved.signedTx);
        this.config.log(`${invoiceId}: no receipt yet; re-sent the same signed bytes (same hash).`);
      } catch (error) {
        this.config.log(`${invoiceId}: no receipt yet; re-send of the same bytes returned: ${(error as Error).message}`);
      }
    }
    this.ledger.setOpenReason(invoiceId, 'receipt_unknown');
    return { state: 'open', reason: 'receipt_unknown' };
  }

  status(invoiceId: string): PublicStatus {
    if (!this.ledger.hasPurchase(invoiceId)) throw new RefusedError('unknown_invoice', 404, 'Unknown invoice.');
    return publicStatus(this.ledger.status(invoiceId));
  }
  hasEntitlement(accountId: string): boolean { return this.ledger.hasEntitlement(accountId); }
}
