# Article excerpts

These excerpts correspond to the runnable sources. `Signer boundary` is deliberately pseudocode, not a runnable send path. The abbreviated verifier and SQL excerpts are explanatory; the complete runnable code carries input validation and error handling.

## Run

```bash
npm ci --ignore-scripts
npm run check
npm test
npm run web
npm run demo
```

## Customer application → server-owned checkout

```js
// Runnable browser integration, with an explicit LOCAL TEST session only.
// Price, invoice ID, payer, recipient, token, chain and amount are server-owned.
const response = await fetch('/api/checkout', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-fixture-session': 'shopper-fixture',
  },
  body: JSON.stringify({}),
});
const state = await response.json();
// state.invoice.id === 'INV-20261201-001'
// state.payment.state === 'pending'; state.service.enabled === false
```

These visible fixture headers are not production authentication. A real application needs an authenticated account and an authorized wallet/signing boundary. The local example has no real signer.

The browser subsequently reads `GET /api/invoices/INV-20261201-001`. The server monitor independently reconciles the saved intent; closing the tab does not stop it. The admin reads `GET /api/admin/invoices/INV-20261201-001`. Neither UI supplies a paid flag or arbitrary evidence.

## Enabled application service

```js
const response = await fetch('/api/service/run', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-fixture-session': 'shopper-fixture',
  },
  body: JSON.stringify({}),
});
// 403 before a committed entitlement; 200 after verified payment.
// The server checks its database. Disabling a button is not access control.
```

## Local demonstration

```ts
import { makeFixtureIntent } from './src/payment.ts';
import { FixtureRpc, submitFixture } from './src/fixture.ts';
import { Ledger, reconcile } from './src/ledger.ts';

const intent = makeFixtureIntent(); // INV-20261201-001
const ledger = new Ledger(':memory:');
ledger.createFixturePayment(intent); // Persist before the mock submission.
const rpc = new FixtureRpc(intent);

await submitFixture(ledger, rpc, intent.invoiceId);
console.log(await reconcile(ledger, rpc, intent.invoiceId));
// { state: 'paid', reason: 'verified_finalized_transfer' }
ledger.close();
```

For durable recovery, `src/demo.ts` uses a temporary SQLite file, closes it and opens it again. The fixture-only sender cannot submit a valid Ethereum transaction.

## Token amount and unsigned calldata

```ts
import { encodeFunctionData, erc20Abi, parseUnits } from 'viem';

const tokenUnits = parseUnits('100', 6); // 100_000_000n
const data = encodeFunctionData({
  abi: erc20Abi,
  functionName: 'transfer',
  args: ['0x2222222222222222222222222222222222222222', tokenUnits],
});
// Unsigned Ethereum transaction: to = USDC contract, value = 0 ETH, data = above.
// Transfer.args.to will be the token recipient, not the transaction's to field.
```

The complete `inspectBeforeSigning` queries `eth_chainId`, then `eth_call` for `decimals` and `balanceOf`, `eth_getBalance` for ETH, `eth_getTransactionCount(payer, "pending")` and `eth_estimateGas`. It returns unsigned data only. Generic user amounts pass `usdcUnits`, which rejects excess decimal places before `parseUnits`.

## Signer boundary — pseudocode, never executed

```text
authorize payment intent and reserve nonce
build and review unsigned transaction
authorized wallet / custody signer signs outside the RPC provider
persist invoice ID + intent + nonce + signed bytes + locally computed hash
submit those same signed bytes with eth_sendRawTransaction
observe receipt and reconcile; a hash response alone does not mark paid
```

The payer's wallet or its authorized custody signer keeps the private key. The merchant's RPC reader and invoice ledger do not acquire it. Many browser wallets combine signing and submission; that UI boundary does not change the receiver's verification obligations. No real signing operation is supplied or performed in the runnable package.

## Decisive verification — conceptual excerpt

```ts
// receipt and the corresponding transaction were fetched for the hash that was
// already bound to this invoice. This excerpt omits validation; see inspectPayment.
if (receipt.status !== '0x1') return hold('execution_failed');
// Decode only logs from the configured native USDC contract, then require
// one distinct Transfer with the expected payer, recipient and exact bigint amount.
if (transfer.value !== intent.units) return hold('amount_mismatch');
if (finalizedNumber < blockNumber) return hold('awaiting_finality');
if (canonical.hash !== receipt.blockHash) return hold('canonical_mismatch');
// The full implementation refetches the receipt and canonical block before
// returning evidence for the atomic business-ledger operation.
```

Raw JSON-RPC uses `status: "0x1"`. A viem public-client receipt uses `status: "success"`; do not combine the two representations in one comparison. This code deliberately consumes raw JSON-RPC fixtures and uses viem for ABI encoding/decoding and hashing.

## Atomic allocation — conceptual SQL excerpt

```sql
BEGIN IMMEDIATE;
-- Verify the current invoice and intent while holding the write transaction.
INSERT INTO allocations (...);  -- UNIQUE(chain_id, tx_hash, log_index)
UPDATE invoices SET state='paid', evidence_json=? WHERE id=?;
INSERT INTO notification_outbox (...); -- UNIQUE(invoice_id)
INSERT INTO service_entitlements (...); -- PRIMARY KEY(invoice_id), local app only
COMMIT;
```

The full `Ledger.applyDecision` also checks the evidence against the persisted intent, handles an already-paid invoice without inserting again, and rolls back every write on failure. The local API entitlement is inserted only for a server-created product purchase. The notification table is an outbox; delivery to an external service is deliberately outside this example.

## Observed demonstration output

```json
{"phase":"preflight_fixture","invoiceId":"INV-20261201-001","units":"100000000","tokenBalance":"150000000"}
{"phase":"submission_fixture","result":"unknown","stored":{"state":"unpaid","reason":"prepared","submission":"submission_unknown"}}
{"phase":"observation_fixture","result":{"state":"hold","reason":"awaiting_finality"}}
{"phase":"restart_recovery_fixture","result":[{"invoiceId":"INV-20261201-001","result":{"state":"paid","reason":"verified_finalized_transfer"}}],"broadcastCount":0}
{"phase":"duplicate_notification_fixture","result":{"state":"already_paid","reason":"same_evidence"},"entries":{"allocations":1,"notifications":1}}
```
