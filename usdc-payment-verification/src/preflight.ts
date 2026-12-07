import { decodeFunctionResult, encodeFunctionData, erc20Abi, parseUnits } from 'viem';
import type { Hex } from 'viem';
import { CHAIN_ID, USDC, quantity, sameAddress, transferData } from './payment.ts';
import type { InvoiceTerms, RpcReader } from './payment.ts';

/** Refuse excess decimal places instead of accepting rounding of user input. */
export function usdcUnits(decimal: string): bigint {
  if (!/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,6})?$/.test(decimal)) throw new Error('Use an unsigned decimal with at most six fractional digits.');
  const units = parseUnits(decimal, 6);
  if (units <= 0n) throw new Error('A payment must be positive.');
  return units;
}

export async function inspectBeforeSigning(rpc: RpcReader, terms: InvoiceTerms, feeQuote: {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}) {
  if (quantity(await rpc.request('eth_chainId', [])) !== CHAIN_ID || terms.chainId !== CHAIN_ID || !sameAddress(terms.token, USDC)) {
    throw new Error('Wrong chain or token.');
  }
  if (feeQuote.maxPriorityFeePerGas < 0n || feeQuote.maxFeePerGas < feeQuote.maxPriorityFeePerGas) throw new Error('Invalid fee quote.');
  const call = async (data: Hex): Promise<Hex> => {
    const result = await rpc.request('eth_call', [{ to: terms.token, data }, 'latest']);
    if (typeof result !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(result)) throw new Error('Malformed call result.');
    return result as Hex;
  };
  const decimals = decodeFunctionResult({ abi: erc20Abi, functionName: 'decimals', data:
    await call(encodeFunctionData({ abi: erc20Abi, functionName: 'decimals' })) });
  if (decimals !== 6) throw new Error('USDC decimals do not match the configured policy.');
  const tokenBalance = decodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', data:
    await call(encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [terms.payer] })) });
  const ethBalanceWei = quantity(await rpc.request('eth_getBalance', [terms.payer, 'latest']));
  const pendingNonce = quantity(await rpc.request('eth_getTransactionCount', [terms.payer, 'pending']));
  // Pending nonce is an observation. A real shared signer must allocate it under
  // one durable coordinator; this example already has a reserved intent nonce.
  if (pendingNonce !== terms.nonce) throw new Error('Nonce changed: reconcile existing intents before signing.');
  if (pendingNonce > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Nonce exceeds the SDK numeric range.');
  const tx = { from: terms.payer, to: terms.token, data: transferData(terms), value: '0x0' };
  const gas = quantity(await rpc.request('eth_estimateGas', [tx]));
  if (gas <= 0n || tokenBalance < terms.units || ethBalanceWei < gas * feeQuote.maxFeePerGas) {
    throw new Error('Insufficient token balance or ETH gas budget.');
  }
  return {
    tokenBalance, ethBalanceWei,
    unsignedTransaction: {
      chainId: 1, type: 'eip1559' as const, to: terms.token, data: transferData(terms), value: 0n,
      nonce: Number(terms.nonce), gas, ...feeQuote,
    },
  };
}
