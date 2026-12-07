import type { Hex } from 'viem';

export type ReadMethod = 'eth_chainId' | 'eth_call' | 'eth_getBalance' | 'eth_getTransactionByHash' |
  'eth_getTransactionReceipt' | 'eth_getBlockByNumber' | 'eth_getTransactionCount' | 'eth_maxPriorityFeePerGas';

export interface RpcReader {
  request(method: ReadMethod, params: readonly unknown[]): Promise<unknown>;
}
export interface RpcSender {
  /** Returns the hash the node reports. Throws on any error or timeout. */
  sendRawTransaction(signed: Hex): Promise<Hex>;
}
export type Rpc = RpcReader & RpcSender;

export class RpcError extends Error {
  constructor(message: string, name = 'RpcError') { super(message); this.name = name; }
}

/**
 * Plain JSON-RPC over HTTP. Any Ethereum RPC endpoint works; the URL may hold an
 * API key, so it is never printed. Every call has a timeout: a timeout means
 * "result unknown", never "not sent".
 */
export class HttpRpc implements Rpc {
  private id = 0;
  private readonly url: string;
  private readonly timeoutMs: number;
  constructor(url: string, timeoutMs = 10_000) {
    if (!/^https?:\/\//.test(url)) throw new Error('RPC_URL must start with https:// or http://');
    const parsed = new URL(url);
    if (parsed.username || parsed.password) {
      throw new Error('RPC_URL must not contain user:password@. Put the API key where your provider documents it (path or query).');
    }
    this.url = url;
    this.timeoutMs = timeoutMs;
  }
  private async call(method: string, params: readonly unknown[]): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      // fetch errors can quote the URL, which may carry credentials. Keep only the kind of failure.
      const name = error instanceof Error ? error.name : 'Error';
      throw name === 'TimeoutError' ? new RpcError('RPC request timed out', 'TimeoutError') : new RpcError(`RPC request failed (${name})`);
    }
    if (!response.ok) throw new RpcError(`HTTP ${response.status} from RPC`);
    let body: { result?: unknown; error?: { message?: unknown } };
    try {
      body = await response.json() as typeof body;
    } catch (error) {
      // The body can time out too, or be an HTML error page. Either way the RPC failed, not the client.
      if (error instanceof Error && error.name === 'TimeoutError') throw new RpcError('RPC request timed out', 'TimeoutError');
      throw new RpcError('RPC answered with something that is not JSON');
    }
    if (body.error) throw new RpcError(String(body.error.message ?? 'RPC error'));
    if (!('result' in body)) throw new RpcError('RPC response has no result');
    return body.result;
  }
  request(method: ReadMethod, params: readonly unknown[]): Promise<unknown> {
    return this.call(method, params);
  }
  async sendRawTransaction(signed: Hex): Promise<Hex> {
    const result = await this.call('eth_sendRawTransaction', [signed]);
    if (typeof result !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(result)) throw new RpcError('Malformed hash from RPC');
    return result.toLowerCase() as Hex;
  }
}
