// TEST ONLY helpers.
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { encodeFunctionData, erc20Abi } from 'viem';
import type { Address, Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger } from '../src/ledger.ts';
import type { PurchaseTerms } from '../src/ledger.ts';
import { Receiver } from '../src/receiver.ts';
import { createApp } from '../src/server.ts';
import { FakeChain } from './fake-chain.ts';

export const MERCHANT = '0x2222222222222222222222222222222222222222' as Address;
export const OTHER = '0x3333333333333333333333333333333333333333' as Address;

export function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'usdc-program-payments-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function setup(t: { after: (fn: () => void) => void }, options: { dbPath?: string; chain?: FakeChain; key?: Hex } = {}) {
  const key = options.key ?? generatePrivateKey();
  const payer = privateKeyToAccount(key);
  const chain = options.chain ?? new FakeChain();
  const dbPath = options.dbPath ?? join(tempDir(t), 'receiver.sqlite');
  const ledger = new Ledger(dbPath);
  t.after(() => ledger.close());
  let clock = Date.parse('2026-12-07T12:00:00Z');
  const receiver = new Receiver(ledger, chain, {
    network: chain.network, merchant: MERCHANT, registeredPayer: payer.address, accountId: 'demo-account',
    productId: 'api-usage-pack', priceUnits: 1_000_000n, rebroadcastAfterMs: 60_000, now: () => clock,
  });
  return { key, payer, chain, dbPath, ledger, receiver, advance: (ms: number) => { clock += ms; } };
}

/** Sign exactly what the terms say, optionally changed, with the given key. */
export function signTerms(key: Hex, terms: PurchaseTerms, change: Partial<{
  recipient: Address; units: bigint; to: Address; chainId: number; nonce: number; maxFeePerGas: bigint;
  gas: bigint; value: bigint; data: Hex; accessList: Array<{ address: Address; storageKeys: Hex[] }>;
}> = {}): Promise<Hex> {
  return privateKeyToAccount(key).signTransaction({
    type: 'eip1559', chainId: change.chainId ?? Number(terms.chainId), nonce: change.nonce ?? Number(terms.nonce),
    to: change.to ?? terms.token, value: change.value ?? 0n,
    data: change.data ?? encodeFunctionData({ abi: erc20Abi, functionName: 'transfer',
      args: [change.recipient ?? terms.recipient, change.units ?? terms.units] }),
    gas: change.gas ?? terms.gasLimit, maxFeePerGas: change.maxFeePerGas ?? terms.maxFeePerGas,
    maxPriorityFeePerGas: terms.maxPriorityFeePerGas,
    ...(change.accessList ? { accessList: change.accessList } : {}),
  });
}

/** Start the receiving API on a free local port for one test. */
export async function listen(t: { after: (fn: () => Promise<void>) => void }, receiver: Receiver,
  log?: (line: string) => void): Promise<string> {
  const app = createApp(receiver, log);
  await new Promise<void>(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { app.closeAllConnections(); app.close(() => resolve()); }));
  return `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
}

/** Stand in for block production while a test runs: include, finalize, then run a monitor pass. */
export function produceBlocks(chain: FakeChain, receiver: Receiver): () => Promise<void> {
  let running = true;
  const done = (async () => {
    while (running) {
      if (chain.sentCount() > 0) { chain.mine(); chain.finalize(); }
      await receiver.tick();
      await sleep(5);
    }
  })();
  return async () => { running = false; await done; };
}
