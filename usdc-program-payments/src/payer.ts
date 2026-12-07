import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { encodeFunctionData, erc20Abi, isAddressEqual, keccak256 } from 'viem';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { addressFromEnv, formatUsdc, networkFromEnv, positiveInteger, requiredEnv, usdcUnits } from './config.ts';
import type { Network } from './config.ts';
import type { PublicStatus, SignRequest } from './receiver.ts';

/** What the owner allows this program to pay. The signer refuses anything outside it. */
export interface PayerPolicy {
  network: Network;
  allowedRecipient: Address;
  maxUnitsPerPayment: bigint;
  budgetUnits: bigint;
  maxFeePerGas: bigint;
}
/** The program's own record, written before each step that could be lost. */
export interface PaymentRecord {
  invoiceId: string;
  units: string;
  state: 'signing' | 'signed' | 'pending' | 'needs_review' | 'paid';
  /** Kept so an interrupted signing step can be repeated with the same terms. */
  request: SignRequest;
  txHash?: Hex;
  signedTransaction?: Hex;
}

export class PaymentRecords {
  private readonly path: string;
  constructor(path: string) { this.path = path; }
  all(): PaymentRecord[] {
    return existsSync(this.path) ? JSON.parse(readFileSync(this.path, 'utf8')) as PaymentRecord[] : [];
  }
  save(records: PaymentRecord[]): void {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(records, null, 2));
    renameSync(tmp, this.path);
  }
  upsert(record: PaymentRecord): void {
    const records = this.all().filter(item => item.invoiceId !== record.invoiceId);
    this.save([...records, record]);
  }
  unfinished(): PaymentRecord | undefined {
    return this.all().find(item => item.state !== 'paid' && item.state !== 'needs_review');
  }
  /** A payment a person has not resolved yet. While one exists, the program pays nothing new. */
  underReview(): PaymentRecord | undefined {
    return this.all().find(item => item.state === 'needs_review');
  }
  /** Every signed payment on this network counts against the budget until a person releases it. */
  committedUnits(chainId: bigint): bigint {
    return this.all().filter(item => BigInt(item.request.chainId) === chainId)
      .reduce((sum, item) => sum + BigInt(item.units), 0n);
  }
}

async function signAndRecord(account: ReturnType<typeof privateKeyToAccount>, request: SignRequest,
  records: PaymentRecords): Promise<PaymentRecord> {
  const signedTransaction = await account.signTransaction({
    type: 'eip1559', chainId: Number(request.chainId), nonce: Number(request.nonce),
    to: request.token, value: 0n,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [request.recipient, BigInt(request.units)] }),
    gas: BigInt(request.gasLimit), maxFeePerGas: BigInt(request.maxFeePerGas),
    maxPriorityFeePerGas: BigInt(request.maxPriorityFeePerGas),
  });
  const record: PaymentRecord = { invoiceId: request.invoiceId, units: request.units, state: 'signed', request,
    txHash: keccak256(signedTransaction), signedTransaction };
  // Recorded before the bytes leave this program.
  records.upsert(record);
  return record;
}

export function checkPolicy(request: SignRequest, policy: PayerPolicy, committedUnits: bigint): string | null {
  const units = BigInt(request.units);
  if (BigInt(request.chainId) !== policy.network.chainId) return 'wrong_chain';
  if (!isAddressEqual(request.token, policy.network.usdc)) return 'not_usdc';
  if (!isAddressEqual(request.recipient, policy.allowedRecipient)) return 'recipient_not_allowed';
  if (units <= 0n || units > policy.maxUnitsPerPayment) return 'over_per_payment_limit';
  if (committedUnits + units > policy.budgetUnits) return 'over_budget';
  if (BigInt(request.maxFeePerGas) > policy.maxFeePerGas) return 'fee_above_policy';
  return null;
}

export interface PayerDeps {
  serverUrl: string;
  accountId: string;
  privateKey: Hex;
  policy: PayerPolicy;
  records: PaymentRecords;
  pollMs: number;
  fetch?: typeof fetch;
  log?: (line: string) => void;
}

/**
 * The paying program. It signs only inside the policy, records the hash before
 * sending, and decides what to do from the invoice state, never by paying again.
 */
export async function runPayer(deps: PayerDeps): Promise<'paid' | 'needs_review' | 'refused'> {
  const http = deps.fetch ?? fetch;
  const log = deps.log ?? (() => {});
  const account = privateKeyToAccount(deps.privateKey);
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await http(`${deps.serverUrl}${path}`, {
      method, headers: { 'content-type': 'application/json', 'x-account': deps.accountId },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };

  const review = deps.records.underReview();
  if (review) {
    log(`Invoice ${review.invoiceId} needs review. Not paying again until the owner has resolved it.`);
    return 'needs_review';
  }
  let record = deps.records.unfinished();
  if (record) {
    log(`Resuming ${record.invoiceId} (${record.state}). No new payment is created while it is unfinished.`);
    // Signing is deterministic (RFC 6979): repeating it for the same terms gives the same bytes and hash.
    if (record.state === 'signing') record = await signAndRecord(account, record.request, deps.records);
  } else {
    const created = await call('POST', '/purchases', {});
    if (created.body.error === 'purchase_needs_review') {
      log(`${String(created.body.message)} Not paying again.`);
      return 'needs_review';
    }
    const reused = created.status === 409 && created.body.error === 'purchase_already_open';
    if ((created.status !== 201 && !reused) || !created.body.signRequest) {
      log(`Purchase refused: ${String(created.body.message ?? created.body.error)}`);
      return 'refused';
    }
    const request = created.body.signRequest as SignRequest;
    if (reused) log(`The server already has an open purchase ${request.invoiceId}; continuing it.`);
    const known = deps.records.all().find(item => item.invoiceId === request.invoiceId);
    if (known) {
      record = known;
    } else {
      const refusal = checkPolicy(request, deps.policy, deps.records.committedUnits(deps.policy.network.chainId));
      if (refusal) {
        log(`Not signing ${request.invoiceId}: ${refusal}.`);
        return 'refused';
      }
      deps.records.upsert({ invoiceId: request.invoiceId, units: request.units, state: 'signing', request });
      record = await signAndRecord(account, request, deps.records);
      log(`Signed ${formatUsdc(BigInt(request.units))} USDC for ${request.invoiceId}; recorded hash ${record.txHash}.`);
    }
  }

  let lastLine = '';
  for (;;) {
    let status: PublicStatus | null = null;
    try {
      const current = await call('GET', `/purchases/${record.invoiceId}`);
      if (current.status === 200) status = current.body as unknown as PublicStatus;
      if (status?.state === 'awaiting_signature' && record.signedTransaction) {
        // Our earlier upload may not have arrived. Send the same bytes again; never sign anew.
        const sent = await call('POST', `/purchases/${record.invoiceId}/signed`, { signedTransaction: record.signedTransaction });
        status = sent.status === 202 ? sent.body as unknown as PublicStatus : status;
        if (sent.status !== 202) log(`Upload refused: ${String(sent.body.message ?? sent.body.error)}`);
      }
    } catch (error) {
      log(`Could not read the invoice (${(error as Error).message}). Asking again; not paying again.`);
    }
    if (status) {
      const line = `${status.invoiceId}: ${status.state} (${status.reason})`;
      if (line !== lastLine) { log(line); lastLine = line; }
      if (status.state === 'paid') {
        deps.records.upsert({ ...record, state: 'paid' });
        const service = await call('POST', '/service/run', {});
        log(`Sample API: ${service.status} ${String(service.body.result ?? service.body.error)}`);
        return 'paid';
      }
      if (status.state === 'needs_review') {
        deps.records.upsert({ ...record, state: 'needs_review' });
        log(`Stopped. Hand invoice ${status.invoiceId} and reason ${status.reason} to the owner or operator. The amount stays counted in the budget.`);
        return 'needs_review';
      }
      if (status.state === 'pending' && record.state !== 'pending') {
        record = { ...record, state: 'pending' };
        deps.records.upsert(record);
      }
    }
    await sleep(deps.pollMs);
  }
}

async function main(): Promise<void> {
  const env = process.env;
  const network = networkFromEnv(env);
  const privateKey = requiredEnv(env, 'PAYER_PRIVATE_KEY');
  if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) throw new Error('PAYER_PRIVATE_KEY must be 0x followed by 64 hex characters.');
  mkdirSync('data', { recursive: true });
  const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
  const result = await runPayer({
    serverUrl: env.SERVER_URL ?? 'http://127.0.0.1:4180',
    accountId: env.ACCOUNT_ID ?? 'demo-account',
    privateKey: privateKey as Hex,
    policy: {
      network, allowedRecipient: addressFromEnv(env, 'MERCHANT_ADDRESS'),
      maxUnitsPerPayment: usdcUnits(env.MAX_USDC_PER_PAYMENT ?? '1'),
      budgetUnits: usdcUnits(env.BUDGET_USDC ?? '5'),
      maxFeePerGas: BigInt(positiveInteger(env, 'MAX_FEE_GWEI', 50)) * 1_000_000_000n,
    },
    records: new PaymentRecords(env.PAYER_RECORD_PATH ?? 'data/payer-record.json'),
    pollMs: positiveInteger(env, 'POLL_SECONDS', 10) * 1000,
    log,
  });
  process.exitCode = result === 'paid' ? 0 : 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(error => { console.error((error as Error).message); process.exit(1); });
}
