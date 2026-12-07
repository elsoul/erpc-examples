import { pathToFileURL } from 'node:url';
import { getAddress } from 'viem';
import type { Hex } from 'viem';
import { networkFromEnv, requiredEnv, usdcUnits } from './config.ts';
import { HttpRpc } from './rpc.ts';
import { inspectPayment, json, quantity } from './verify.ts';

/**
 * Check one existing USDC transfer with the same verifier the server uses:
 *   npm run inspect -- <txHash> <recipient> <amountUsdc>
 * Read-only. It needs no wallet and sends nothing.
 */
async function main(): Promise<void> {
  const [txHash, recipient, amount] = process.argv.slice(2);
  if (!txHash || !/^0x[0-9a-fA-F]{64}$/.test(txHash) || !recipient || !amount) {
    throw new Error('Usage: npm run inspect -- <txHash> <recipient> <amountUsdc>');
  }
  const network = networkFromEnv(process.env);
  const rpc = new HttpRpc(requiredEnv(process.env, 'RPC_URL'));
  const tx = await rpc.request('eth_getTransactionByHash', [txHash]) as Record<string, unknown> | null;
  if (!tx) throw new Error('This RPC does not know the transaction.');
  // Here the sender and nonce come from the transaction itself. Your server instead
  // compares them with what it saved for the invoice before submission.
  const decision = await inspectPayment(rpc, {
    invoiceId: 'inspect', intentId: 'inspect/1', chainId: network.chainId, token: network.usdc,
    payer: getAddress(String(tx.from)), recipient: getAddress(recipient), units: usdcUnits(amount),
    nonce: quantity(tx.nonce), txHash: txHash.toLowerCase() as Hex,
  });
  console.log(json(decision));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(error => { console.error((error as Error).message); process.exit(1); });
}
