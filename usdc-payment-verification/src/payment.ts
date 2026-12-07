import { decodeEventLog, encodeFunctionData, erc20Abi, keccak256, parseUnits } from 'viem';
import type { Address, Hex } from 'viem';

export const INVOICE_ID = 'INV-20261201-001';
export const CHAIN_ID = 1n;
export const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' as Address;
export const PAYER = '0x1111111111111111111111111111111111111111' as Address;
export const MERCHANT = '0x2222222222222222222222222222222222222222' as Address;
export const UNITS = parseUnits('100', 6);
export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

// Opaque mock bytes. This is NOT a valid transaction and cannot be broadcast.
// No private key, wallet or signing operation exists in this package.
export const MOCK_PAYLOAD = '0x02deadbeef01' as Hex;

export interface InvoiceTerms {
  invoiceId: string;
  intentId: string;
  chainId: bigint;
  token: Address;
  payer: Address;
  recipient: Address;
  units: bigint;
  nonce: bigint;
  termsVersion: string;
}
export interface Intent extends InvoiceTerms {
  txHash: Hex;
  payload: Hex;
  payloadKind: 'fixture-only-not-a-transaction';
}
export function exampleTerms(): InvoiceTerms {
  return {
    invoiceId: INVOICE_ID,
    intentId: `${INVOICE_ID}/attempt-1`,
    chainId: CHAIN_ID,
    token: USDC,
    payer: PAYER,
    recipient: MERCHANT,
    units: UNITS,
    nonce: 7n,
    termsVersion: 'USD-100_USDC-100_no-deduction_v1',
  };
}
export function transferData(terms: InvoiceTerms): Hex {
  return encodeFunctionData({
    abi: erc20Abi,
    functionName: 'transfer',
    args: [terms.recipient, terms.units],
  });
}
export function makeFixtureIntent(terms = exampleTerms(), payload = MOCK_PAYLOAD): Intent {
  if (terms.chainId !== CHAIN_ID || !sameAddress(terms.token, USDC)) {
    throw new Error('This example only accepts native USDC on Ethereum mainnet.');
  }
  if (terms.units <= 0n || terms.nonce < 0n) throw new Error('Invalid amount or nonce.');
  if (!isAddress(terms.payer) || !isAddress(terms.recipient)) throw new Error('Invalid address.');
  return { ...terms, txHash: keccak256(payload), payload, payloadKind: 'fixture-only-not-a-transaction' };
}

export type ReadMethod = 'eth_chainId' | 'eth_call' | 'eth_getBalance' |
  'eth_getTransactionByHash' | 'eth_getTransactionReceipt' | 'eth_getBlockByNumber' |
  'eth_getTransactionCount' | 'eth_estimateGas';
export interface RpcReader {
  request(method: ReadMethod, params: readonly unknown[]): Promise<unknown>;
}
export interface Evidence {
  invoiceId: string;
  intentId: string;
  chainId: bigint;
  token: Address;
  from: Address;
  to: Address;
  units: bigint;
  txHash: Hex;
  logIndex: number;
  blockNumber: bigint;
  blockHash: Hex;
  finalizedNumber: bigint;
  finalizedHash: Hex;
}
/** Investigation information only: a decoded log rejected before finality checks. */
export interface TransferDiagnostic {
  kind: 'unaccepted_transfer';
  finality: 'not_checked';
  canonicality: 'not_checked';
  chainId: bigint;
  token: Address;
  from: Address;
  to: Address;
  units: bigint;
  txHash: Hex;
  logIndex: number;
  blockNumber: bigint;
  blockHash: Hex;
}
export type Decision = { kind: 'verified'; evidence: Evidence } |
  { kind: 'hold'; reason: string; diagnostic?: TransferDiagnostic };
const hold = (reason: string, diagnostic?: TransferDiagnostic): Decision =>
  ({ kind: 'hold', reason, ...(diagnostic ? { diagnostic } : {}) });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('Malformed RPC object');
  return value;
}
export function quantity(value: unknown): bigint {
  if (typeof value !== 'string' || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(value)) {
    throw new Error('Malformed RPC quantity');
  }
  return BigInt(value);
}
function hash(value: unknown): Hex {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error('Malformed RPC hash');
  }
  return value.toLowerCase() as Hex;
}
function isAddress(value: unknown): value is Address {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value);
}
export function sameAddress(a: unknown, b: unknown): boolean {
  return isAddress(a) && isAddress(b) && a.toLowerCase() === b.toLowerCase();
}
export function json(value: unknown): string {
  return JSON.stringify(value, (_, item: unknown) => typeof item === 'bigint' ? item.toString() : item);
}
const addressHex = /^0x[0-9a-fA-F]{40}$/;
const wordHex = /^0x[0-9a-fA-F]{64}$/;
const dataHex = /^0x(?:[0-9a-fA-F]{2})*$/;
const quantityHex = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/;
function comparableHex(value: unknown, format: RegExp): unknown {
  // Normalize letter case only after the field's hex format matches. Preserve
  // missing/malformed values and leading zeros so they cannot match valid data.
  return typeof value === 'string' && format.test(value) ? value.toLowerCase() : value;
}
function comparableLogContent(log: Record<string, unknown>) {
  return {
    address: comparableHex(log.address, addressHex),
    topics: Array.isArray(log.topics) ? log.topics.map(topic => comparableHex(topic, wordHex)) : log.topics,
    data: comparableHex(log.data, dataHex),
  };
}
function evidenceFingerprint(value: Record<string, unknown>): string {
  // Select consensus-relevant fields; JSON property order is not meaningful.
  const logs = Array.isArray(value.logs) ? value.logs.map(raw => {
    const log = record(raw);
    return {
      ...comparableLogContent(log),
      tx: comparableHex(log.transactionHash, wordHex), block: comparableHex(log.blockHash, wordHex),
      number: comparableHex(log.blockNumber, quantityHex),
      index: comparableHex(log.logIndex, quantityHex), removed: log.removed,
    };
  }) : value.logs;
  return json({
    tx: comparableHex(value.transactionHash, wordHex), block: comparableHex(value.blockHash, wordHex),
    number: comparableHex(value.blockNumber, quantityHex), status: value.status,
    from: comparableHex(value.from, addressHex), to: comparableHex(value.to, addressHex), logs,
  });
}

/** Verify one direct EOA transfer, using a trusted RPC with a consistent chain view. */
export async function inspectPayment(rpc: RpcReader, intent: Intent): Promise<Decision> {
  try {
    if (quantity(await rpc.request('eth_chainId', [])) !== intent.chainId) return hold('wrong_chain');
    const raw = await rpc.request('eth_getTransactionReceipt', [intent.txHash]);
    if (raw === null) return hold('receipt_unknown');
    const receipt = record(raw);
    if (hash(receipt.transactionHash) !== intent.txHash) return hold('wrong_transaction');
    if (receipt.status === '0x0') return hold('execution_failed');
    if (receipt.status !== '0x1') return hold('invalid_receipt_status');
    if (!sameAddress(receipt.from, intent.payer) || !sameAddress(receipt.to, intent.token)) {
      return hold('receipt_intent_mismatch');
    }
    const blockHash = hash(receipt.blockHash);
    const blockNumber = quantity(receipt.blockNumber);

    // The intent was bound to this invoice before submission. A matching amount
    // alone must not let a caller claim an unrelated historical transaction.
    const rawTx = await rpc.request('eth_getTransactionByHash', [intent.txHash]);
    if (rawTx === null) return hold('transaction_unknown');
    const tx = record(rawTx);
    if (hash(tx.hash) !== intent.txHash || quantity(tx.chainId) !== intent.chainId ||
        !sameAddress(tx.from, intent.payer) || !sameAddress(tx.to, intent.token) ||
        quantity(tx.nonce) !== intent.nonce || quantity(tx.value) !== 0n ||
        comparableHex(tx.input, dataHex) !== transferData(intent) || hash(tx.blockHash) !== blockHash ||
        quantity(tx.blockNumber) !== blockNumber) {
      return hold('transaction_intent_mismatch');
    }

    if (!Array.isArray(receipt.logs)) return hold('malformed_logs');
    const seen = new Map<number, string>();
    const transfers: Array<{ index: number; from: Address; to: Address; value: bigint }> = [];
    for (const rawLog of receipt.logs) {
      const log = record(rawLog);
      const indexValue = quantity(log.logIndex);
      if (indexValue > BigInt(Number.MAX_SAFE_INTEGER)) return hold('invalid_log_index');
      const index = Number(indexValue);
      if (log.removed !== false || hash(log.transactionHash) !== intent.txHash ||
          hash(log.blockHash) !== blockHash || quantity(log.blockNumber) !== blockNumber) {
        return hold('log_provenance_mismatch');
      }
      const fingerprint = json(comparableLogContent(log));
      const prior = seen.get(index);
      if (prior !== undefined) {
        if (prior !== fingerprint) return hold('conflicting_duplicate_log');
        continue;
      }
      seen.set(index, fingerprint);
      if (!sameAddress(log.address, intent.token)) continue;
      if (!Array.isArray(log.topics) || comparableHex(log.topics[0], wordHex) !== TRANSFER_TOPIC) continue;
      if (log.topics.length !== 3 || !log.topics.every(item => typeof item === 'string' && /^0x[0-9a-fA-F]{64}$/.test(item)) ||
          typeof log.data !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(log.data)) {
        return hold('malformed_transfer');
      }
      // Indexed addresses are uint160 values left-padded to 32 bytes by the ABI.
      // A decoder may discard nonzero padding; reject it before decoding.
      if (!/^0x0{24}[0-9a-fA-F]{40}$/.test(log.topics[1]) ||
          !/^0x0{24}[0-9a-fA-F]{40}$/.test(log.topics[2])) {
        return hold('malformed_transfer');
      }
      const decoded = decodeEventLog({
        abi: erc20Abi,
        eventName: 'Transfer',
        topics: log.topics.map(topic => topic.toLowerCase()) as [Hex, Hex, Hex],
        data: log.data.toLowerCase() as Hex,
        strict: true,
      });
      transfers.push({ index, from: decoded.args.from, to: decoded.args.to, value: decoded.args.value });
    }
    // This lesson accepts exactly one complete, direct transfer. Split payments,
    // overpayments, routers and token sweeping need their own explicit policies.
    if (transfers.length !== 1) return hold(transfers.length ? 'ambiguous_transfers' : 'no_usdc_transfer');
    const transfer = transfers[0]!;
    // Keep what was decoded for investigation without adopting it as Evidence.
    // These refusal paths still stop before any finality/canonical-block reads.
    const diagnostic: TransferDiagnostic = {
      kind: 'unaccepted_transfer', finality: 'not_checked', canonicality: 'not_checked',
      chainId: intent.chainId, token: intent.token, from: transfer.from, to: transfer.to,
      units: transfer.value, txHash: intent.txHash, logIndex: transfer.index, blockNumber, blockHash,
    };
    if (!sameAddress(transfer.from, intent.payer)) return hold('wrong_payer', diagnostic);
    if (!sameAddress(transfer.to, intent.recipient)) return hold('wrong_recipient', diagnostic);
    if (transfer.value !== intent.units) return hold('amount_mismatch', diagnostic);

    const rawFinalized = await rpc.request('eth_getBlockByNumber', ['finalized', false]);
    if (rawFinalized === null) return hold('finality_unavailable');
    const finalized = record(rawFinalized);
    const finalizedNumber = quantity(finalized.number);
    const finalizedHash = hash(finalized.hash);
    if (finalizedNumber < blockNumber) return hold('awaiting_finality');

    const canonical = record(await rpc.request('eth_getBlockByNumber', [`0x${blockNumber.toString(16)}`, false]));
    if (quantity(canonical.number) !== blockNumber || hash(canonical.hash) !== blockHash) {
      return hold('canonical_mismatch');
    }
    const anchor = record(await rpc.request('eth_getBlockByNumber', [`0x${finalizedNumber.toString(16)}`, false]));
    if (quantity(anchor.number) !== finalizedNumber || hash(anchor.hash) !== finalizedHash) {
      return hold('finalized_anchor_mismatch');
    }
    const receiptAgain = await rpc.request('eth_getTransactionReceipt', [intent.txHash]);
    if (receiptAgain === null || evidenceFingerprint(record(receiptAgain)) !== evidenceFingerprint(receipt)) {
      return hold('receipt_changed_during_check');
    }
    const canonicalAgain = record(await rpc.request('eth_getBlockByNumber', [`0x${blockNumber.toString(16)}`, false]));
    if (hash(canonicalAgain.hash) !== blockHash || quantity(canonicalAgain.number) !== blockNumber ||
        quantity(await rpc.request('eth_chainId', [])) !== intent.chainId) {
      return hold('rpc_view_changed');
    }
    return { kind: 'verified', evidence: {
      invoiceId: intent.invoiceId, intentId: intent.intentId, chainId: intent.chainId,
      token: intent.token, from: transfer.from, to: transfer.to, units: transfer.value,
      txHash: intent.txHash, logIndex: transfer.index, blockNumber, blockHash,
      finalizedNumber, finalizedHash,
    } };
  } catch (error) {
    return hold(error instanceof Error && error.name === 'TimeoutError' ? 'rpc_timeout' : 'rpc_unavailable_or_malformed');
  }
}
