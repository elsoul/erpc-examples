import { DatabaseSync } from 'node:sqlite';
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionData, encodeFunctionResult, erc20Abi, keccak256, stringToHex } from 'viem';
import type { Address, Hex } from 'viem';
import { BLOCK_HASH, RECEIPT_BLOCK } from './fixture.ts';
import { PAYER, USDC, sameAddress } from './payment.ts';
import type { WalletRpcReader, WalletReadMethod } from './wallet.ts';

/*
 * LOCAL MOCK ONLY. This stands in for "the wallet's own network connection"
 * in the browser-wallet exercise. It records the request the mock wallet
 * approved and answers read-only RPC questions about it. Nothing here is a
 * signed transaction, a private key or a network call. Hashes are keccak256 of
 * a labelled mock record so they look like hashes without being transactions.
 */

const FIRST_NONCE = 7n; // Same illustrative starting nonce as the server-submitted fixture.
const hex = (n: bigint): Hex => `0x${n.toString(16)}`;
export interface MockBroadcast { from: Address; to: Address; data: Hex; value: string }

export class LocalWalletChain {
  private readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS local_mock_wallet_transactions (
        tx_hash TEXT PRIMARY KEY,
        from_address TEXT NOT NULL,
        to_address TEXT NOT NULL,
        input TEXT NOT NULL,
        nonce TEXT NOT NULL,
        UNIQUE(from_address, nonce)
      );
    `);
  }
  close(): void { this.db.close(); }
  reset(): void { this.db.exec('DELETE FROM local_mock_wallet_transactions'); }
  count(): number {
    return Number(this.db.prepare('SELECT count(*) AS n FROM local_mock_wallet_transactions').get()!.n);
  }
  private nextNonce(address: string): bigint {
    const row = this.db.prepare('SELECT count(*) AS n FROM local_mock_wallet_transactions WHERE from_address=?').get(address.toLowerCase());
    return FIRST_NONCE + BigInt(Number(row!.n));
  }
  /** The mock wallet "sends" what the customer approved and gets a mock hash back. */
  broadcast(request: MockBroadcast): Hex {
    if (!/^0x[0-9a-fA-F]{40}$/.test(request.from) || !/^0x[0-9a-fA-F]{40}$/.test(request.to) ||
        !/^0x(?:[0-9a-fA-F]{2})*$/.test(request.data) || request.value !== '0x0') {
      throw new Error('The local mock wallet accepts only a zero-ETH contract call.');
    }
    const nonce = this.nextNonce(request.from);
    const hash = keccak256(stringToHex(`local-mock-wallet-not-a-transaction:${request.from.toLowerCase()}:${nonce}:${request.to.toLowerCase()}:${request.data.toLowerCase()}`));
    this.db.prepare('INSERT INTO local_mock_wallet_transactions VALUES (?,?,?,?,?)')
      .run(hash, request.from.toLowerCase(), request.to.toLowerCase(), request.data.toLowerCase(), nonce.toString());
    return hash;
  }
  private rows() {
    return this.db.prepare('SELECT * FROM local_mock_wallet_transactions ORDER BY nonce').all().map(row => ({
      hash: String(row.tx_hash) as Hex, from: String(row.from_address) as Address, to: String(row.to_address) as Address,
      input: String(row.input) as Hex, nonce: BigInt(String(row.nonce)),
    }));
  }
  /** Read-only answers for the server. `lowEth` reproduces a missing network fee. */
  rpc(options: { lowEth: boolean }): WalletRpcReader {
    return { request: async (method: WalletReadMethod, params: readonly unknown[]): Promise<unknown> => {
      const rows = this.rows();
      switch (method) {
        case 'eth_chainId': return '0x1';
        case 'eth_blockNumber': return rows.length ? hex(RECEIPT_BLOCK + 1n) : hex(RECEIPT_BLOCK - 1n);
        case 'eth_getTransactionCount': return hex(this.nextNonce(String(params[0])));
        case 'eth_getBalance': return options.lowEth ? '0x5af3107a4000' : '0x2386f26fc10000'; // 0.0001 / 0.01 ETH, illustrative.
        case 'eth_estimateGas': return '0x11170'; // Illustrative 70,000 gas, not measured.
        case 'eth_call': {
          const request = params[0] as { to: string; data: string };
          if (!sameAddress(request.to, USDC)) throw new Error('No fixture for token.');
          if (request.data === encodeFunctionData({ abi: erc20Abi, functionName: 'decimals' })) {
            return encodeFunctionResult({ abi: erc20Abi, functionName: 'decimals', result: 6 });
          }
          if (request.data === encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [PAYER] })) {
            return encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 150_000_000n });
          }
          throw new Error('No fixture for calldata.');
        }
        case 'eth_getTransactionByHash': {
          const row = rows.find(item => item.hash === String(params[0]).toLowerCase());
          // Every mock broadcast is shown as included in the receipt block used by FixtureRpc.
          return row ? { hash: row.hash, chainId: '0x1', nonce: hex(row.nonce), from: row.from, to: row.to,
            value: '0x0', input: row.input, type: '0x2', blockHash: BLOCK_HASH, blockNumber: hex(RECEIPT_BLOCK) } : null;
        }
        case 'eth_getLogs': {
          const filter = params[0] as { address: string; topics: Array<string | null> };
          const logs = [];
          for (const row of rows) {
            if (!sameAddress(row.to, filter.address)) continue;
            let decoded;
            try { decoded = decodeFunctionData({ abi: erc20Abi, data: row.input }); } catch { continue; }
            if (decoded.functionName !== 'transfer') continue;
            const [recipient, amount] = decoded.args as readonly [Address, bigint];
            const topics = encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: { from: row.from, to: recipient } });
            if (filter.topics.some((topic, index) => topic !== null && topic.toLowerCase() !== String(topics[index]).toLowerCase())) continue;
            logs.push({ address: USDC, topics, data: encodeAbiParameters([{ type: 'uint256' }], [amount]),
              transactionHash: row.hash, blockHash: BLOCK_HASH, blockNumber: hex(RECEIPT_BLOCK), logIndex: '0x0', removed: false });
          }
          return logs;
        }
        default: throw new Error(`The local wallet mock does not answer ${method}.`);
      }
    } };
  }
}
