import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, encodeFunctionResult, erc20Abi, keccak256 } from 'viem';
import type { Hex } from 'viem';
import { MOCK_PAYLOAD, USDC, transferData } from './payment.ts';
import type { Intent, ReadMethod, RpcReader } from './payment.ts';
import type { Ledger } from './ledger.ts';

export const RECEIPT_BLOCK = 100n;
export const BLOCK_HASH = `0x${'aa'.repeat(32)}` as Hex;
export const FINALIZED_HASH = `0x${'bb'.repeat(32)}` as Hex;
export const OTHER_HASH = `0x${'cc'.repeat(32)}` as Hex;
const hex = (n: bigint): Hex => `0x${n.toString(16)}`;

export function fixtureLog(intent: Intent, logIndex = 0): Record<string, unknown> {
  return {
    address: USDC,
    topics: encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: { from: intent.payer, to: intent.recipient } }),
    data: encodeAbiParameters([{ type: 'uint256' }], [intent.units]),
    transactionHash: intent.txHash,
    blockHash: BLOCK_HASH,
    blockNumber: hex(RECEIPT_BLOCK),
    logIndex: hex(BigInt(logIndex)),
    removed: false,
  };
}
export function fixtureReceipt(intent: Intent): Record<string, unknown> {
  return {
    transactionHash: intent.txHash, from: intent.payer, to: intent.token,
    status: '0x1', blockHash: BLOCK_HASH, blockNumber: hex(RECEIPT_BLOCK),
    logs: [fixtureLog(intent)],
  };
}
export function fixtureTransaction(intent: Intent): Record<string, unknown> {
  return {
    hash: intent.txHash, chainId: hex(intent.chainId), nonce: hex(intent.nonce),
    from: intent.payer, to: intent.token, value: '0x0', input: transferData(intent),
    type: '0x2', blockHash: BLOCK_HASH, blockNumber: hex(RECEIPT_BLOCK),
  };
}
export class FixtureRpc implements RpcReader {
  readonly offlineFixtureOnly = true;
  readonly calls: Array<{ method: string; params: readonly unknown[] }> = [];
  readonly submittedPayloads: Hex[] = [];
  receipt: unknown;
  transaction: unknown;
  chainId: unknown = '0x1';
  finalized: unknown = { number: '0x65', hash: FINALIZED_HASH };
  canonical: unknown = { number: '0x64', hash: BLOCK_HASH };
  finalizedAnchor: unknown = { number: '0x65', hash: FINALIZED_HASH };
  timeoutOn: ReadMethod | undefined;
  receiptOnSecondRead: unknown | undefined;
  submissionMode: 'accepted' | 'timeout-after-accept' | 'timeout-before-accept' = 'accepted';
  accepted = false;
  private receiptReads = 0;
  private readonly intent: Intent;
  constructor(intent: Intent) {
    this.intent = intent;
    this.receipt = fixtureReceipt(intent);
    this.transaction = fixtureTransaction(intent);
  }
  async request(method: ReadMethod, params: readonly unknown[]): Promise<unknown> {
    this.calls.push({ method, params });
    if (method === this.timeoutOn) throw new DOMException('Simulated RPC timeout', 'TimeoutError');
    switch (method) {
      case 'eth_chainId': return structuredClone(this.chainId);
      case 'eth_getTransactionReceipt': {
        const value = ++this.receiptReads >= 2 && this.receiptOnSecondRead !== undefined ? this.receiptOnSecondRead : this.receipt;
        return structuredClone(value);
      }
      case 'eth_getTransactionByHash': return structuredClone(this.transaction);
      case 'eth_getBlockByNumber': {
        if (params[0] === 'finalized') return structuredClone(this.finalized);
        if (params[0] === '0x64') return structuredClone(this.canonical);
        if (params[0] === '0x65') return structuredClone(this.finalizedAnchor);
        return null;
      }
      case 'eth_call': {
        const request = params[0] as { to: string; data: string };
        if (request.to.toLowerCase() !== USDC.toLowerCase()) throw new Error('No fixture for token.');
        if (request.data === encodeFunctionData({ abi: erc20Abi, functionName: 'decimals' })) {
          return encodeFunctionResult({ abi: erc20Abi, functionName: 'decimals', result: 6 });
        }
        if (request.data === encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [this.intent.payer] })) {
          return encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 150_000_000n });
        }
        throw new Error('No fixture for calldata.');
      }
      case 'eth_getBalance': return '0x2386f26fc10000'; // Illustrative 0.01 ETH.
      case 'eth_getTransactionCount': return hex(this.intent.nonce);
      case 'eth_estimateGas': return '0x11170'; // Illustrative 70,000 gas, not measured.
    }
  }
  async submitOpaqueMock(payload: Hex): Promise<Hex> {
    if (payload !== MOCK_PAYLOAD) throw new Error('Only this explicitly invalid mock payload is accepted.');
    this.submittedPayloads.push(payload);
    this.calls.push({ method: 'eth_sendRawTransaction', params: [payload] });
    if (this.submissionMode === 'timeout-before-accept') throw new DOMException('Simulated timeout', 'TimeoutError');
    this.accepted = true;
    if (this.submissionMode === 'timeout-after-accept') throw new DOMException('Simulated lost response', 'TimeoutError');
    return keccak256(payload);
  }
}

/** Simulation only: there is no HTTP transport, signer or RPC URL. */
export async function submitFixture(ledger: Ledger, rpc: FixtureRpc, invoiceId: string): Promise<'accepted' | 'unknown'> {
  const intent = ledger.intent(invoiceId);
  if (intent.payloadKind !== 'fixture-only-not-a-transaction') throw new Error('Fixture only.');
  // This durable mark precedes the side effect, including a possible lost reply.
  ledger.markSubmission(invoiceId, 'submission_unknown');
  try {
    const returnedHash = await rpc.submitOpaqueMock(intent.payload);
    if (returnedHash !== intent.txHash) return 'unknown';
    ledger.markSubmission(invoiceId, 'accepted');
    return 'accepted';
  } catch {
    return 'unknown';
  }
}
