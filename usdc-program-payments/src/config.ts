import { getAddress, isAddress } from 'viem';
import type { Address } from 'viem';

export interface Network {
  key: 'sepolia' | 'ethereum';
  name: string;
  chainId: bigint;
  /** Circle's USDC contract on this network. */
  usdc: Address;
  testnet: boolean;
}

// Source: https://developers.circle.com/stablecoins/usdc-contract-addresses
export const NETWORKS: Record<Network['key'], Network> = {
  sepolia: {
    key: 'sepolia', name: 'Ethereum Sepolia', chainId: 11155111n,
    usdc: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', testnet: true,
  },
  ethereum: {
    key: 'ethereum', name: 'Ethereum mainnet', chainId: 1n,
    usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', testnet: false,
  },
};

type Env = Record<string, string | undefined>;

/** Sepolia by default. Mainnet needs an explicit second switch. */
export function networkFromEnv(env: Env): Network {
  const key = env.NETWORK ?? 'sepolia';
  if (key !== 'sepolia' && key !== 'ethereum') throw new Error(`NETWORK must be sepolia or ethereum, not "${key}".`);
  const network = NETWORKS[key];
  if (!network.testnet && env.ALLOW_MAINNET !== 'yes') {
    throw new Error('NETWORK=ethereum moves real funds. Set ALLOW_MAINNET=yes only after the Sepolia run works.');
  }
  return network;
}

export function requiredEnv(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Set ${name}. See .env.example and README.md.`);
  return value;
}

export function addressFromEnv(env: Env, name: string): Address {
  const value = requiredEnv(env, name);
  if (!isAddress(value, { strict: false })) throw new Error(`${name} is not an Ethereum address.`);
  return getAddress(value);
}

/** Decimal USDC text such as "1" or "0.5" to integer units (6 decimals). */
export function usdcUnits(text: string): bigint {
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,6}))?$/.exec(text);
  if (!match) throw new Error(`"${text}" is not a USDC amount with at most 6 decimals.`);
  const units = BigInt(match[1]!) * 1_000_000n + BigInt((match[2] ?? '').padEnd(6, '0'));
  if (units <= 0n) throw new Error('The amount must be greater than zero.');
  return units;
}

export function formatUsdc(units: bigint): string {
  const whole = units / 1_000_000n;
  const fraction = (units % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

export function positiveInteger(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer.`);
  return value;
}
