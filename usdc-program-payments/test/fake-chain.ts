// TEST ONLY. An in-memory stand-in for an Ethereum node, so the tests can force
// lost replies, restarts and reorg-free finality on demand. The runnable example
// talks to a real network through src/rpc.ts instead.
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, erc20Abi, keccak256,
  parseTransaction, recoverTransactionAddress } from 'viem';
import type { Address, Hex, TransactionSerializedEIP1559 } from 'viem';
import { NETWORKS } from '../src/config.ts';
import { RpcError } from '../src/rpc.ts';
import type { ReadMethod, Rpc } from '../src/rpc.ts';

const hex = (n: bigint | number): Hex => `0x${BigInt(n).toString(16)}`;
const blockHash = (n: bigint): Hex => keccak256(`0x${n.toString(16).padStart(64, '0')}`);

interface KnownTx {
  hash: Hex;
  from: Address;
  to: Address;
  nonce: bigint;
  input: Hex;
  chainId: bigint;
  block: bigint | null;
}

export class FakeChain implements Rpc {
  readonly network = NETWORKS.sepolia;
  readonly sent: Hex[] = [];
  submission: 'ok' | 'timeout-before-accept' | 'timeout-after-accept' = 'ok';
  failExecution = false;
  /** A faulty view: the node answers for another network. */
  reportedChainId: bigint | null = null;
  /** A lagging view: the node does not show our transactions or receipts. */
  hideTransactions = false;
  /** One stale answer: the next receipt read shows a failed execution. */
  staleFailedReceiptOnce = false;
  /** The RPC refuses every call, as with a wrong API key. */
  failRpc: string | null = null;
  /** A faulty node: these methods answer with this raw value instead of a real one. */
  rawAnswers: Partial<Record<ReadMethod, unknown>> = {};
  usdcBalance = 20_000_000n;
  ethBalance = 10n ** 17n;
  private latest = 1_000n;
  private finalized = 1_000n;
  private readonly txs = new Map<Hex, KnownTx>();
  private readonly failed = new Set<Hex>();
  private readonly extraNonces = new Map<string, bigint>();

  async request(method: ReadMethod, params: readonly unknown[]): Promise<unknown> {
    if (this.failRpc) throw new RpcError(this.failRpc);
    if (method in this.rawAnswers) return this.rawAnswers[method];
    switch (method) {
      case 'eth_chainId': return hex(this.reportedChainId ?? this.network.chainId);
      case 'eth_maxPriorityFeePerGas': return hex(1_000_000_000n);
      case 'eth_getBalance': return hex(this.ethBalance);
      case 'eth_call': return encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: this.usdcBalance });
      case 'eth_getBlockByNumber': {
        const tag = params[0];
        const n = tag === 'latest' ? this.latest : tag === 'finalized' ? this.finalized : BigInt(String(tag));
        if (n > this.latest) return null;
        return { number: hex(n), hash: blockHash(n), baseFeePerGas: hex(2_000_000_000n) };
      }
      case 'eth_getTransactionCount': {
        const [address, tag] = params as [string, string];
        const limit = tag === 'finalized' ? this.finalized : tag === 'pending' ? null : this.latest;
        let count = this.extraNonces.get(address.toLowerCase()) ?? 0n;
        for (const tx of this.txs.values()) {
          if (tx.from.toLowerCase() !== address.toLowerCase()) continue;
          if (limit === null || (tx.block !== null && tx.block <= limit)) count++;
        }
        return hex(count);
      }
      case 'eth_getTransactionByHash': {
        const tx = this.txs.get(String(params[0]).toLowerCase() as Hex);
        if (!tx || this.hideTransactions) return null;
        return { hash: tx.hash, chainId: hex(tx.chainId), nonce: hex(tx.nonce), from: tx.from, to: tx.to, value: '0x0',
          input: tx.input, type: '0x2', blockHash: tx.block === null ? null : blockHash(tx.block),
          blockNumber: tx.block === null ? null : hex(tx.block) };
      }
      case 'eth_getTransactionReceipt': {
        const tx = this.txs.get(String(params[0]).toLowerCase() as Hex);
        if (!tx || tx.block === null || this.hideTransactions) return null;
        const failed = this.failed.has(tx.hash) || this.staleFailedReceiptOnce;
        this.staleFailedReceiptOnce = false;
        const { args } = decodeFunctionData({ abi: erc20Abi, data: tx.input });
        const [to, value] = args as [Address, bigint];
        return { transactionHash: tx.hash, from: tx.from, to: tx.to, status: failed ? '0x0' : '0x1',
          blockHash: blockHash(tx.block), blockNumber: hex(tx.block),
          logs: failed ? [] : [{ address: this.network.usdc,
            topics: encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: { from: tx.from, to } }),
            data: encodeAbiParameters([{ type: 'uint256' }], [value]), transactionHash: tx.hash,
            blockHash: blockHash(tx.block), blockNumber: hex(tx.block), logIndex: '0x0', removed: false }] };
      }
    }
  }

  async sendRawTransaction(signed: Hex): Promise<Hex> {
    this.sent.push(signed);
    if (this.submission === 'timeout-before-accept') throw new DOMException('Simulated timeout', 'TimeoutError');
    const hash = keccak256(signed);
    if (!this.txs.has(hash)) {
      const tx = parseTransaction(signed as TransactionSerializedEIP1559);
      const from = await recoverTransactionAddress({ serializedTransaction: signed as TransactionSerializedEIP1559 });
      // One transaction per account and nonce, as on a real chain.
      const same = (other: KnownTx) => other.from.toLowerCase() === from.toLowerCase();
      const used = (this.extraNonces.get(from.toLowerCase()) ?? 0n) + BigInt([...this.txs.values()].filter(same).length);
      if (BigInt(tx.nonce!) < used) throw new Error('nonce too low');
      this.txs.set(hash, { hash, from, to: tx.to!, nonce: BigInt(tx.nonce!), input: tx.data!, chainId: BigInt(tx.chainId!), block: null });
      if (this.failExecution) this.failed.add(hash);
    } else if (this.submission === 'ok') {
      throw new Error('already known');
    }
    if (this.submission === 'timeout-after-accept') throw new DOMException('Simulated lost reply', 'TimeoutError');
    return hash;
  }

  /** Include every waiting transaction in a new block. */
  mine(): void {
    this.latest++;
    for (const tx of this.txs.values()) if (tx.block === null) tx.block = this.latest;
  }
  finalize(): void { this.finalized = this.latest; }
  /** Another transaction from the same account used the next nonce, and it is finalized. */
  useNonceElsewhere(address: Address): void {
    this.extraNonces.set(address.toLowerCase(), (this.extraNonces.get(address.toLowerCase()) ?? 0n) + 1n);
  }
  sentCount(): number { return this.sent.length; }
}
