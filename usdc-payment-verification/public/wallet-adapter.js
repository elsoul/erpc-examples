// EIP-1193 adapter for a checkout where the wallet signs AND sends the transfer.
// Production-shaped: it works with any provider object that implements
// provider.request({ method, params }). Pass the provider your app obtained
// itself, for example through EIP-6963 wallet discovery. This file never looks
// one up on its own. In this teaching package it is only exercised with the
// local mock wallet and unit tests, never with an installed wallet.

export const ETHEREUM_MAINNET = '0x1';
// EIP-1193 provider error codes used below.
export const USER_REJECTED = 4001;

export class WalletStepError extends Error {
  constructor(step, code, message) { super(message); this.step = step; this.code = code; }
}
const codeOf = error => (error && typeof error === 'object' && typeof error.code === 'number') ? error.code : null;

/** Ask the customer to connect. Returns the selected account; the server checks it. */
export async function connectAccount(provider) {
  let accounts;
  try { accounts = await provider.request({ method: 'eth_requestAccounts' }); }
  catch (error) {
    throw new WalletStepError('connect', codeOf(error),
      codeOf(error) === USER_REJECTED ? 'The wallet connection was declined.' : 'The wallet could not connect.');
  }
  if (!Array.isArray(accounts) || typeof accounts[0] !== 'string') throw new WalletStepError('connect', null, 'The wallet returned no account.');
  return accounts[0];
}

/** Make sure the wallet is on the invoice's chain before it shows the payment. */
export async function ensureChain(provider, chainId = ETHEREUM_MAINNET) {
  const current = async () => {
    try { return String(await provider.request({ method: 'eth_chainId' })).toLowerCase(); }
    catch (error) { throw new WalletStepError('chain', codeOf(error), 'The wallet did not report its network.'); }
  };
  if (await current() === chainId) return;
  try { await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] }); }
  catch (error) {
    throw new WalletStepError('chain', codeOf(error),
      codeOf(error) === USER_REJECTED ? 'Switching to Ethereum was declined.' : 'Switch your wallet to Ethereum mainnet.');
  }
  if (await current() !== chainId) throw new WalletStepError('chain', null, 'Switch your wallet to Ethereum mainnet.');
}

/**
 * Pass the server-prepared request to the wallet unchanged. The wallet shows
 * it, the customer approves, and the wallet signs and broadcasts it.
 * Returns what to report to the server:
 *   sent     - the wallet returned a transaction hash (still only a candidate)
 *   rejected - EIP-1193 4001: the customer declined, so nothing was sent
 *   unknown  - any other error or a malformed reply: a payment may have been sent
 */
export async function sendPayment(provider, request) {
  try {
    const hash = await provider.request({ method: 'eth_sendTransaction', params: [request] });
    if (typeof hash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(hash)) return { outcome: 'sent', txHash: hash.toLowerCase() };
    return { outcome: 'unknown' };
  } catch (error) {
    const code = codeOf(error);
    if (code === USER_REJECTED) return { outcome: 'rejected', code };
    return code === null ? { outcome: 'unknown' } : { outcome: 'unknown', code };
  }
}
