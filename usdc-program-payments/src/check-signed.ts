import { isAddressEqual, keccak256, parseTransaction, recoverTransactionAddress } from 'viem';
import type { Address, Hex, TransactionSerializedEIP1559 } from 'viem';
import { transferData } from './verify.ts';

/** The conditions the server saved before asking for a signature. */
export interface SignTerms {
  chainId: bigint;
  token: Address;
  payer: Address;
  recipient: Address;
  units: bigint;
  nonce: bigint;
  maxFeePerGas: bigint;
  gasLimit: bigint;
}
export type SignedCheck = { ok: true; txHash: Hex } | { ok: false; reason: string };
const refuse = (reason: string): SignedCheck => ({ ok: false, reason });

/**
 * Check signed bytes from the payer before saving or sending them.
 * parseTransaction only decodes; the sender is recovered from the signature.
 * The calldata is compared byte for byte with transfer(recipient, units), so
 * trailing data cannot slip through a decoded-value comparison.
 */
export async function checkSigned(signed: unknown, terms: SignTerms): Promise<SignedCheck> {
  if (typeof signed !== 'string' || !/^0x02(?:[0-9a-fA-F]{2})+$/.test(signed)) return refuse('not_an_eip1559_transaction');
  const bytes = signed.toLowerCase() as TransactionSerializedEIP1559;
  let tx;
  try {
    tx = parseTransaction(bytes);
  } catch {
    return refuse('malformed_transaction');
  }
  if (tx.type !== 'eip1559') return refuse('not_an_eip1559_transaction');
  if (BigInt(tx.chainId ?? -1) !== terms.chainId) return refuse('wrong_chain');
  if (!tx.to || !isAddressEqual(tx.to, terms.token)) return refuse('wrong_token_contract');
  if ((tx.value ?? 0n) !== 0n) return refuse('sends_eth');
  if (BigInt(tx.nonce ?? -1) !== terms.nonce) return refuse('wrong_nonce');
  if (tx.maxFeePerGas === undefined || tx.maxFeePerGas > terms.maxFeePerGas) return refuse('fee_above_terms');
  if (tx.maxPriorityFeePerGas === undefined || tx.maxPriorityFeePerGas > tx.maxFeePerGas) return refuse('invalid_priority_fee');
  if (tx.gas === undefined || tx.gas > terms.gasLimit) return refuse('gas_above_terms');
  if (tx.accessList && tx.accessList.length > 0) return refuse('access_list_not_expected');
  if ((tx.data ?? '0x').toLowerCase() !== transferData(terms).toLowerCase()) return refuse('wrong_transfer_call');
  let from: Address;
  try {
    from = await recoverTransactionAddress({ serializedTransaction: bytes });
  } catch {
    return refuse('unsigned_or_invalid_signature');
  }
  if (!isAddressEqual(from, terms.payer)) return refuse('signed_by_another_account');
  // Known before submission: save it with the invoice, then send.
  return { ok: true, txHash: keccak256(bytes) };
}
