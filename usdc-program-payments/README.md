# Accept USDC from a paying program, without double payment

Runnable TypeScript example for the ERPC article [Accepting USDC Stablecoin from AI Agents Without Double Payment](https://erpc.global/en/news/2026/12/07/erpc-stablecoin-usdc-ai-agent-payments-20261207/) (2026-12-07).

Your backend sells a **1 USDC API usage pack** to a program that pays by itself: an AI agent, a batch job, or any client that holds a signer. It runs on **Ethereum Sepolia** with real test USDC from Circle's faucet, through any Sepolia JSON-RPC endpoint.

```text
paying program                    your receiving server                      Sepolia
--------------                    ---------------------                      -------
POST /purchases  ───────────────► saves the invoice and the payment terms
signs exactly those terms
records hash + bytes
POST .../signed  ───────────────► checks every field of the signed bytes
                                  saves hash + bytes with the invoice (1 commit)
                                  eth_sendRawTransaction ──────────────────► USDC transfer
GET  .../{id}    ◄─── pending ─── the reply may be lost: it tracks the saved hash
                                  finalized? one Transfer, right amount and recipient?
GET  .../{id}    ◄──── paid ───── allocation + paid + entitlement (1 commit)
POST /service/run ──────────────► 200 only for a paid account
```

The receiving server never holds a private key. The paying program signs only inside the limits its owner set, and never signs a second payment for an invoice whose result it does not know.

## Before you start

- Node.js **24** (see `engines` in `package.json`). `node:sqlite` is part of this runtime. SDK: **viem**, pinned with its lockfile.
- An Ethereum Sepolia JSON-RPC URL: your provider's, or a public one. If it contains an API key in its path or query, the example never prints it. A `user:password@` URL is refused.
- A receiving address you control, from any wallet. The server only needs the address.
- About 10 minutes of setup, then 13 to 20 minutes for Ethereum finality.

## Run it on Sepolia

```bash
git clone https://github.com/elsoul/erpc-examples.git
cd erpc-examples/usdc-program-payments
npm ci --ignore-scripts
npm run check
npm test
```

`npm test` runs every rule below against an in-memory chain (`test/fake-chain.ts`), including lost replies, restarts and faulty RPC answers. Then use the real network.

**1. Create the test payer.**

```bash
npm run wallet:new
```

This writes `.env.payer` (file mode 600, ignored by git) with a new key for Sepolia only, and prints its address.

**2. Fund the payer.** Send it test USDC and a little test ETH for the fee:

- Test USDC: [faucet.circle.com](https://faucet.circle.com/), network **Ethereum Sepolia**, the printed address. Circle gives 20 test USDC per address and network every 2 hours.
- Sepolia ETH: any Sepolia faucet, for example [Google Cloud Web3 faucet](https://cloud.google.com/application/web3/faucet/ethereum/sepolia). 0.01 ETH covers many payments.

**3. Configure both sides.**

```bash
cp .env.example .env
```

In `.env`, set `RPC_URL`, `MERCHANT_ADDRESS` (your receiving address) and `PAYER_ADDRESS` (the printed address). In `.env.payer`, set the same `MERCHANT_ADDRESS`: it is the only recipient the paying program will sign for.

**4. Start the receiving server** (terminal 1):

```bash
npm run server
```

**5. Run the paying program** (terminal 2):

```bash
npm run pay
```

What you should see, with your own invoice and hash:

```text
payer   Signed 1 USDC for INV-20261207-b57650; recorded hash 0x8adf…4a4d.
server  INV-20261207-b57650: saved hash 0x8adf…4a4d before sending.
server  INV-20261207-b57650: the node accepted 0x8adf…4a4d. Not paid yet: waiting for a finalized transfer.
payer   INV-20261207-b57650: pending (accepted_by_node)
payer   INV-20261207-b57650: pending (receipt_unknown)      # until the transaction is in a block, if you look early
payer   INV-20261207-b57650: pending (awaiting_finality)
server  INV-20261207-b57650: paid. Finalized transfer 0x8adf…4a4d in block 12290668.
payer   INV-20261207-b57650: paid (verified_finalized_transfer)
payer   Sample API: 200 Sample API response, authorized by the paid usage pack.
```

Open the hash on [sepolia.etherscan.io](https://sepolia.etherscan.io/) to see one USDC transfer from the payer to your address. "Accepted by the node" is not "paid": the server grants the usage pack only after the transfer is in a finalized block.

## Exercises

Each one uses the real network. The local state lives in `data/`. To start over, stop both programs and delete that folder, but only when no payment is `pending`: the server would forget a transaction that may still land. If a payment never leaves `pending`, see [A payment that stays pending](#a-payment-that-stays-pending).

| Try | How | What should happen |
|---|---|---|
| The reply from the node is lost | Stop the server, then run `DROP_SUBMISSION_RESPONSE=1 npm run server` and `npm run pay`. The server sends, then throws the reply away. | Status shows `submission_result_unknown`, then `receipt_unknown` or `awaiting_finality`, then `paid`. One transfer on the explorer. Nothing is signed again. |
| The server stops mid-payment | While the payer shows `pending`, stop the server with Ctrl+C and start it again. | The new process reads the saved hash from `data/receiver.sqlite` and finishes the same invoice. |
| The paying program stops mid-payment | While `pending`, stop `npm run pay` and run it again. | `Resuming INV-…`. It creates no new purchase and sends no new payment. |
| The price is above the owner's limit | Set `MAX_USDC_PER_PAYMENT=0.5` in `.env.payer` and run `npm run pay` with no open purchase. | `Not signing INV-…: over_per_payment_limit.` Nothing is sent. Set it back to 1 and run again soon: the server returns the same open invoice, with the fee terms it saved, and the payment continues. |
| Check any transfer by hand | `npm run inspect -- <txHash> <recipient> <amountUsdc>` | `verified` for the real values. Change the amount by `0.000001` or the recipient: `hold` with the reason. Read-only. |

A payment ends in `needs_review` only when two reads agree and finalized history shows something waiting will not fix: the transfer reverted, it does not match the invoice, or the payer's nonce was used by another transaction. A one-off odd answer from the RPC is looked at again instead. After `needs_review`, the paying program stops and keeps the amount in its budget, and neither it nor the server starts a new payment for that account until a person has resolved it. In this example, that person checks the transaction with `npm run inspect`, then starts over by deleting `data/`.

### A payment that stays pending

The server re-sends the same signed bytes, at least 60 seconds apart by default (`REBROADCAST_AFTER_SECONDS`), and nothing is signed again. If the Sepolia base fee rises above the fee cap saved with the invoice, nodes hold or drop the transaction without including it, and the invoice stays `pending (receipt_unknown)` until the base fee falls back. Deleting `data/` is not a way out: the signed bytes can still land later, and the next purchase would then be a second payment.

Look at the nonce instead. `data/payer-record.json` holds the invoice's `nonce`, `maxFeePerGas` and `maxPriorityFeePerGas` under `request`, and the hash under `txHash`; the server also printed the nonce in its `purchase saved` line. Open the payer address on [sepolia.etherscan.io](https://sepolia.etherscan.io/) and check whether a transaction from it with that nonce is in a block:

| On the explorer | What it means | What to do |
|---|---|---|
| A transaction with that nonce is in a block | The nonce is used, by this payment or by another transaction | Keep the server running. Once the block is finalized, the server marks the invoice `paid` if that transaction is the saved hash, or `needs_review` if it is another one. |
| No transaction with that nonce yet | The USDC transfer has not executed, and it still can | Wait with the server running: the same bytes land once the base fee falls back. To end the payment instead, use the nonce for something else: in a wallet that lets you set the nonce, with the payer's Sepolia key from `.env.payer`, send 0 ETH from the payer to itself with that nonce, a fee cap above the current base fee (or it waits like the payment), and both fees at least 10% above the saved ones (a node that still holds the payment replaces it only then). Once that transaction is finalized, the USDC transfer can never execute, and the server sets `needs_review` (`nonce_used_by_another_transaction`). Then resolve it as above. |

`npm run inspect -- <txHash> <recipient> 1` on the saved hash shows `receipt_unknown` while your RPC still holds the transaction, and `This RPC does not know the transaction.` once that node has dropped it. Neither proves that it will not land: only a used nonce does.

## Where each part goes in your application

| File | What it does | In your application |
|---|---|---|
| `src/check-signed.ts` | Decodes the signed bytes and refuses anything that differs from the saved terms: chain, USDC contract, exact `transfer` call, nonce, fee and gas caps, ETH value, signer. | Your purchase API, before saving. |
| `src/ledger.ts` | Saves hash and bytes with the invoice in one commit before sending. Writes allocation, paid state and entitlement in one commit. One open purchase per account. | Your database. Keep the same unique keys and the same commits. |
| `src/receiver.ts` | Sends the saved bytes, treats errors and timeouts as "unknown", tracks the saved hash, re-sends only the same bytes, sends to review what waiting will not fix. | Your API and a background worker. |
| `src/verify.ts` | Reads receipt, transaction and blocks over JSON-RPC and accepts only one finalized USDC transfer that matches the invoice. | Your payment worker. |
| `src/payer.ts` | The paying side: signs inside the owner's policy, records hash and bytes before they leave, sends the same bytes again, stops on `needs_review`. | Give it to whoever builds the paying program or agent. |
| `src/server.ts` | The HTTP routes. `x-account` is a label for the one demo account, **not authentication**. | Your authenticated routes. |

## After Sepolia: a small mainnet payment

When the Sepolia run behaves as above, try one small real payment on Ethereum mainnet:

1. Use a new payer account that holds only what you are willing to test with: 1 USDC and a little ETH for the fee. Put its key in `PAYER_PRIVATE_KEY` in `.env.payer` yourself; the key from `npm run wallet:new` is for Sepolia only.
2. In `.env`, set `NETWORK=ethereum`, `ALLOW_MAINNET=yes`, a mainnet `RPC_URL`, the new account's address in `PAYER_ADDRESS`, and `DB_PATH=data/mainnet-receiver.sqlite` so the Sepolia ledger stays apart.
3. In `.env.payer`, set `NETWORK=ethereum`, `ALLOW_MAINNET=yes` and `PAYER_RECORD_PATH=data/mainnet-payer-record.json`.
4. Keep `PACK_PRICE_USDC=1`. Run the server and the payer as before.

Mainnet USDC is real money. The example refuses `NETWORK=ethereum` unless `ALLOW_MAINNET=yes` is set.

## Production notes

- **Authentication.** Decide the account, its registered payer and its price from your authenticated session, never from the request body. This server already refuses a purchase request that carries any field, such as a price, token or recipient, with `400 unexpected_fields`.
- **Nonces.** The example reads the payer's next nonce from the network. If the payer account also signs other transactions, the signer side must assign nonces, or a used nonce ends in `needs_review`.
- **Finality.** The example waits for `finalized`. Accepting earlier is a business decision about reorg risk; write it down and keep the same verifier.
- **Keys.** The paying program's key belongs in a wallet service or hardware-backed signer with its own spending policy, not in a file.
- **Operations.** `needs_review` is a handoff to your support or billing process, which also decides when the account may pay again. The example does not refund, notify or open tickets.
- **Expiry.** An open purchase keeps the nonce and fee terms saved when it was created. In production, expire purchases that were never signed and create new terms. A signed purchase cannot simply expire: it ends only when a transaction uses its nonce. Give your signer side a procedure for that, and let the invoice go to review as above.
- **Scale.** One process and SQLite keep the example readable. In production, keep the same unique keys and transactions in your database, and run one tracker per invoice at a time.

## Scripts

| Script | What it runs |
|---|---|
| `npm run check` | TypeScript type check |
| `npm test` | All tests, against the in-memory chain |
| `npm run wallet:new` | Creates `.env.payer` with a new Sepolia test key |
| `npm run server` | Receiving server on `http://127.0.0.1:4180` with the monitor |
| `npm run pay` | The paying program, one purchase |
| `npm run inspect -- <txHash> <recipient> <amountUsdc>` | Read-only verification of one USDC transfer |
