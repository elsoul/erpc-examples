import { existsSync, writeFileSync } from 'node:fs';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

// Creates a NEW key for testnet practice and writes it to .env.payer (mode 600).
// Use this account only on Sepolia. Never put mainnet funds on a key made here.
const path = '.env.payer';
if (existsSync(path)) {
  console.error(`${path} already exists. Delete it first if you really want a new test account.`);
  process.exit(1);
}
const privateKey = generatePrivateKey();
const address = privateKeyToAccount(privateKey).address;
writeFileSync(path, [
  '# Test payer for Ethereum Sepolia. Do not reuse this key on mainnet.',
  `PAYER_PRIVATE_KEY=${privateKey}`,
  'NETWORK=sepolia',
  'SERVER_URL=http://127.0.0.1:4180',
  '# The only recipient this program may pay (your receiving address):',
  'MERCHANT_ADDRESS=',
  'MAX_USDC_PER_PAYMENT=1',
  'BUDGET_USDC=5',
  'MAX_FEE_GWEI=50',
  '',
].join('\n'), { mode: 0o600 });
console.log(`Created ${path} for a new test payer: ${address}`);
console.log('Next: put this address in PAYER_ADDRESS in .env, then fund it on Sepolia with test USDC and a little test ETH for the fee.');
