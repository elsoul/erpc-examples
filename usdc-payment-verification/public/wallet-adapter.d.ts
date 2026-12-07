// Types for wallet-adapter.js (used by the TypeScript tests).
export interface Eip1193Provider { request(args: { method: string; params?: readonly unknown[] }): Promise<unknown> }
export type WalletResult = { outcome: 'sent'; txHash: string } | { outcome: 'rejected'; code: 4001 } |
  { outcome: 'unknown'; code?: number };
export declare const ETHEREUM_MAINNET: '0x1';
export declare const USER_REJECTED: 4001;
export declare class WalletStepError extends Error { step: 'connect' | 'chain'; code: number | null }
export declare function connectAccount(provider: Eip1193Provider): Promise<string>;
export declare function ensureChain(provider: Eip1193Provider, chainId?: string): Promise<void>;
export declare function sendPayment(provider: Eip1193Provider, request: Record<string, unknown>): Promise<WalletResult>;
