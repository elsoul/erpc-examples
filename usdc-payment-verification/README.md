# Add a 100 USDC checkout to your application

Runnable local TypeScript teaching example for two ERPC articles: [Integrating Stablecoins into Your App: From USDC Payment to Service Access](https://erpc.global/en/news/2026/12/01/erpc-stablecoin-rpc-payment-verification-20261201/) (2026-12-01) and [Accepting USDC Stablecoin from AI Agents Without Double Payment](https://erpc.global/en/news/2026/12/07/erpc-stablecoin-usdc-ai-agent-payments-20261207/) (2026-12-07).

**Example API** is a fictional application. Its customer buys a one-time **100 USD API usage pack** by choosing **Pay 100 USDC**. A local server saves `INV-20261201-001`, observes its bound payment intent, and enables the purchased service only after the existing verifier accepts a finalized transfer. The customer and administrator read the same saved invoice. The protected sample API actually refuses access before the entitlement exists.

This fictional purchase contract accepts exactly 100 USDC on Ethereum mainnet, with no deduction from the amount credited to the invoice. Gas is paid separately in ETH. The merchant's conversion to USD and bank settlement are outside this invoice's on-chain acceptance condition. No request-to-dollar exchange rate is invented: the entitlement represents one 100 USD pack, and consumption metering is outside this example.

Everything is local and simulated. The HTTP server binds only to `127.0.0.1`. It has **no outbound RPC transport**, no real wallet, no private keys, no signing and no real transfer. The fixture session labels are test inputs, **not production authentication**.

## Run

Runtime: Node.js **24** (see `engines` in `package.json`). TypeScript is the language toolchain; Node.js is the runtime. `node:sqlite` is part of this runtime. SDK: **viem**, pinned to an exact version in `package.json` together with its dependency lockfile.

```bash
npm ci --ignore-scripts
npm run check
npm test
npm run web
```

Open these local pages:

| Page | URL | Job |
|---|---|---|
| Customer application | `http://127.0.0.1:4173/` | Buy the usage pack and try the protected sample API |
| Admin application | `http://127.0.0.1:4173/admin` | Read the same invoice, accepted evidence, unaccepted observations, reason and entitlement count |
| Training controls | `http://127.0.0.1:4173/training` | Choose synthetic observations and advance the mock chain's finality |

### First purchase

1. In the training page, keep **Normal payment** and choose **Start new local exercise**. This resets only the saved local exercise.
2. In the customer application, choose **Pay 100 USDC**. The page shows **Confirming your payment**. The API usage pack is still disabled.
3. Open the admin page. It shows the same invoice, the saved intent and **Confirming**. The internal `hold` state and `awaiting_finality` reason remain in the details. The server runs this check on its own; the customer tab may be closed.
4. In the training page, choose **Advance fixture finality**. This changes only the saved mock network phase. The server monitor observes it and runs the verifier.
5. Both applications update automatically. The customer sees **Your usage pack is ready** and **100 USD usage pack enabled**. Choose **Try the sample API** to receive a deterministic local response authorized by the saved entitlement.

The monitor interval is 1 second and browser state polling is 1.2 seconds. These are demo configuration values, not measured RPC or Ethereum finality times. Training controls intentionally make the network state deterministic instead of simulating elapsed blockchain time.

### Repeat, fail and recover

Choose a new exercise in `/training` before starting checkout. **Insufficient evidence: 99 USDC**, **Wrong recipient** and **Wrong token contract** remain on hold and never enable the service. They are deliberately inconsistent synthetic RPC observations for refusal testing, not real signed or mined transactions.

For **Insufficient evidence: 99 USDC**, the admin page shows **Needs review** and compares the saved expected **100 USDC / 100000000 integer units** with the observed **99 USDC / 99000000 integer units**. The observation is explicitly **not accepted**, with finality and canonical block checks **not run**. This verifier stops at the amount mismatch before querying finality, even if the training page has already advanced its synthetic phase. It has not established confirmed receipt of 99 USDC. The accepted-evidence panel remains empty, and allocation, outbox and entitlement counts stay at zero. These diagnostic values survive a server restart in the existing observation record.

The customer sees that the payment needs review, should not send another payment, and should keep the invoice ID for their usual support or billing contact. This is a handoff to an existing operations process. The demo does not create a support ticket, notify support or process refunds. **Wrong token contract** has no decoded native-USDC candidate, so the admin page does not invent an observed USDC amount.

For **Lost submission response**, choose **Pay 100 USDC**, stop the server with Ctrl+C, and rerun `npm run web`. Reload the customer or admin page. The invoice, intent ID, hash, reserved nonce, `submission_unknown` status and pending mock chain phase survive. The monitor observes the saved hash; it does not submit again. Only **Advance fixture finality** changes the pending fixture to finalized.

For **Duplicate observation**, finish the purchase and choose **Observe saved intent again** in the training page. The result is `already_paid`. The payment allocation, notification outbox record and API entitlement each remain at one.

The default SQLite file is `data/example-api.sqlite`. To use another local exercise file or port:

```bash
DEMO_DB_PATH=data/my-exercise.sqlite DEMO_PORT=4174 npm run web
```

### Browser wallet exercise

Most browser wallets sign **and** submit the transaction themselves and return only its hash (EIP-1193 `eth_sendTransaction`). The main checkout above instead assumes a signer that returns signed bytes for the server to submit. To try the browser-wallet model:

1. In `/training`, choose **Browser wallet (local mock)** and **Start new local exercise**.
2. In the customer application, choose **Pay with wallet**. An in-page **local mock wallet** opens. It is not a wallet: it holds no keys, signs nothing and never looks for an installed wallet.
3. Connect the registered account. Connecting the other account is refused before any payment attempt is saved.
4. In the confirmation dialog choose **Approve**, **Reject**, **Approve, then lose the reply** or **Disconnect before sending**.
   - *Reject* (EIP-1193 `4001`): nothing was sent; **Try again in wallet** reopens the same attempt `INV-20261201-001/attempt-1`.
   - *Approve, then lose the reply*: the mock records the transfer but the page never receives the hash. The page says not to pay again. The server finds the transfer through `eth_getLogs` and binds it; it does not ask the wallet again.
   - *Disconnect before sending*: the result is unknown. Choosing the button again lets the server confirm that the payer's nonce has not moved and no matching transfer exists before it reopens the same attempt.
5. Choose **Advance fixture finality** in `/training`. The existing verifier and ledger finish the purchase exactly as in the main checkout.

**Browser wallet: not enough ETH for the fee** shows the refusal before any attempt or wallet prompt.

`public/wallet-adapter.js` is the production-shaped part: it receives an EIP-1193 provider object and classifies the result as `sent`, `rejected` or `unknown`. Your application chooses the provider, for example through EIP-6963 discovery. This package passes it only the mock in `public/mock-wallet.js`, and a test checks that no shipped browser file references `window.ethereum` or EIP-6963 discovery events. The fixture addresses are illustrative: **never connect a real wallet to this example or send funds.**

A returned hash is only a candidate. `src/wallet.ts` binds a transaction to the attempt only when its sender is the registered account, it calls `transfer(merchant, 100000000)` on native USDC with zero ETH on chain 1, its nonce is at least the payer's `pending` nonce recorded when the attempt was created, and it is included in a block. The nonce condition stops an earlier transfer with the same amount being reused. After binding, `inspectPayment` and the ledger run unchanged.

Limits: the app cannot see transactions waiting inside a wallet, so a submission that the app's RPC has not yet seen could still lead to a second payment. A real product keeps watching for matching transfers from the registered account after binding and routes a second one to operations; **this example does not detect a second payment after binding.** A wallet speed-up that replaces the reported hash is found by the log search (tested); a wallet `cancel` leaves the attempt waiting for review. Ownership proof for the registered account and refunds are outside this example.

### Long waits

Customer and admin views show the saved start time and last check. `DEMO_LONG_WAIT_MINUTES` sets when a pending purchase counts as a long wait. It has **no default**: set it from your own measured times (submission to inclusion, inclusion to `finalized`, and until the monitor confirms). When it passes, the customer is told there is no need to pay again and the admin view flags the purchase for investigation. It never marks a payment complete.

```bash
DEMO_LONG_WAIT_MINUTES=20 npm run web
```

The value above is only an example of the syntax, not a recommendation.

### Return visits

When a purchase exists, the checkout shows **Your purchase** with its state, next action and timestamps before the product description. On small screens the checkout card also moves above the product pitch.

Use the same file when restarting. `npm run demo` runs the command-line verifier/recovery demonstration. `npm run test:core` runs the core verifier and ledger tests, `npm run test:http` runs the HTTP integration tests, and `npm run test:wallet` runs the browser-wallet, long-wait and boundary tests. `npm test` runs all of them.

Dependency installation needs access to npm. `check`, `test`, `demo` and `web` do not contact any blockchain, RPC service, wallet, signing service, customer system or bank. HTTP tests use loopback only. The package has no RPC URL. It never uses, creates or exports a private key, and never signs a transaction. The web UI loads its bundled Geist font locally.

`MOCK_PAYLOAD = 0x02deadbeef01` is intentionally invalid opaque mock data. It is not a signed Ethereum transaction. The mock sender only accepts this exact fixture and records it in memory. Hashing these bytes demonstrates keeping the same identity across retries; it does not demonstrate signing or node acceptance. Fixture addresses are illustrative, unowned by this example and must not be used as payment destinations.

## The application contract

The browser chooses a product by invoking this one-product checkout. It sends an empty JSON object. The server owns the price, currency, chain, token, payer fixture, recipient, amount, nonce, invoice ID and expected hash. Unknown request fields are rejected; there is no public "mark paid" or arbitrary claim-by-hash endpoint.

All API routes require an explicit `x-fixture-session` header. The customer page uses `shopper-fixture`, the admin page `operator-fixture` and the training page `training-fixture`. These fixed values are visible in source and deliberately **do not authenticate a real person or wallet**. They demonstrate which application context a route expects. Host and origin checks limit the local demo's browser request surface; they do not turn these headers into production authorization.

| Method and route | Fixture context | Input | Result |
|---|---|---|---|
| `GET /api/checkout` | shopper | None | Product and saved customer state; invoice is `null` before purchase |
| `POST /api/checkout` | shopper | `{}` | Create or reuse the one saved invoice and intent; submit the opaque fixture at most once through this endpoint |
| `GET /api/invoices/INV-20261201-001` | shopper | None | The same saved customer state and invoice |
| `GET /api/admin/invoices/INV-20261201-001` | operator | None | Invoice, purchase, accepted evidence, latest saved observation, reason, counts and monitor state |
| `POST /api/service/run` | shopper | `{}` | `403` while disabled; `200` with a local sample response only when the server finds the purchased entitlement |
| `GET /api/training` | training | None | Saved scenario, phase, counters and diagnostic state |
| `POST /api/training/reset` | training | `{"scenario":"normal"}` or another enumerated scenario | Clear this local fixture exercise and select the next one |
| `POST /api/training/finalize` | training | `{}` | Advance the saved mock chain phase; the monitor performs settlement separately |
| `POST /api/invoices/INV-20261201-001/check` | training | `{}` | Run a diagnostic observation against the server's saved intent and fixture |
| `POST /api/wallet/start` | shopper | `{"account":"0x…"}` | Browser-wallet exercise: check the registered account, USDC and ETH, save or resume the attempt, and return the exact `eth_sendTransaction` request only when it is safe to prompt |
| `POST /api/wallet/result` | shopper | `{"outcome":"sent","txHash":"0x…"}`, `{"outcome":"rejected","code":4001}` or `{"outcome":"unknown"}` | Record what the wallet returned. A hash is only a candidate |
| `POST /api/training/mock-wallet/send` | training | `{"from","to","data","value"}` | Training only: stands in for the wallet's own network connection |

The checkout and admin browsers poll only GET routes. The `/check` route is for local diagnostics; it is not the mechanism that keeps a purchase alive. `startDemoServer` runs its own monitor over the persisted intent even when all browser tabs are closed. There is one product, one test account and one invoice per local exercise; this is intentionally not a general commerce catalog or multi-tenant authentication system.

| Customer state | Saved invoice | API entitlement | Meaning |
|---|---|---|---|
| `not_started` | No invoice | Disabled | Customer has not started checkout |
| `pending` | `unpaid/prepared` or `hold/awaiting_finality` | Disabled | Submission or preliminary observation is not payment completion |
| `needs_review` | `hold/amount_mismatch` or another verification failure | Disabled | Observations do not satisfy the server's immutable terms |
| `paid` | `paid/verified_finalized_transfer` | Enabled | Evidence, allocation, invoice update, outbox and local entitlement committed together |

`invoice.state` and `service.enabled` are separate response fields. The application service checks the database entitlement for the fixed account and product on every sample request, not the browser's displayed status.

The admin summary derives **Confirming / Needs review / Paid** from the same existing `payment.state` as the customer application. Raw `invoice.state` and `reason` are shown in the saved-intent details. **No evidence accepted for this invoice** means only that the server has not applied a transfer to this invoice; it does not establish that no assets moved.

The additive admin field `latestObservation` contains the latest saved observation ID and its serialized decision. For `wrong_payer`, `wrong_recipient` and `amount_mismatch`, a single decoded native-USDC Transfer may add `decision.diagnostic` with `kind: unaccepted_transfer`, `finality: not_checked`, `canonicality: not_checked`, the observed parties and integer units, transaction/log identity and reported block. This information is saved in `observations.decision_json`; it is not `evidence` and does not enter allocations, notifications or service entitlements. Observations saved by older versions have no optional diagnostic and still display normally. No schema migration or new RPC read is needed. A later observation without a diagnostic clears this investigation panel; the panel does not reuse an old amount as the latest result.

## The model

| Object | Example |
|---|---|
| Invoice | `INV-20261201-001` |
| Payment intent | `INV-20261201-001/attempt-1` |
| Network | Ethereum mainnet, `chainId = 1` |
| Token | Circle native USDC, `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48` |
| Payer | `0x1111111111111111111111111111111111111111` (fixture) |
| Merchant | `0x2222222222222222222222222222222222222222` (fixture) |
| Required token units | `100_000_000n`, six decimals |
| Nonce | `7n` (fixture reservation) |
| Settlement policy | Exactly one expected transfer, from the bound payer to the merchant, in a canonical block at or below the RPC's finalized block |
| Event identity | `(chainId, transactionHash, logIndex)` |

`receipt.to` is the USDC contract in this direct ERC-20 transfer. `Transfer.args.to` is the merchant. The recipient of the Ethereum transaction and the recipient of the token transfer are different fields.

The payer is a single Ethereum externally owned account (EOA). The sender directly calls `USDC.transfer`. A smart account, router, exchange withdrawal, multi-transfer batch, partial payment, overpayment, gas sponsorship, token forwarding contract or token sweep needs a separate explicit acceptance and allocation policy. The code holds those cases rather than guessing.

## Source map

| File | Responsibility |
|---|---|
| `src/preflight.ts` | Validate decimal input; query chain, token decimals, USDC balance, ETH balance, pending nonce and gas estimate; return unsigned transaction data |
| `src/payment.ts` | Verify bound transaction, receipt, Transfer event, finality and canonical consistency |
| `src/ledger.ts` | Persist intent before submission; reserve `(chain, payer, nonce)`; atomically allocate evidence, mark the invoice paid and enqueue a notification |
| `src/fixture.ts` | Deterministic raw JSON-RPC responses and a deliberately invalid mock submission |
| `src/wallet.ts` | Browser-wallet attempts: preconditions, saved attempt, candidate binding by nonce and transfer content, `Transfer` log search |
| `src/wallet-mock.ts` | Local mock of the wallet's own network connection and read-only RPC answers for the wallet exercise |
| `public/wallet-adapter.js` | Production-shaped EIP-1193 adapter: connect, ensure Ethereum mainnet, send and classify the result |
| `public/mock-wallet.js` | In-page local mock wallet for the exercise; never an installed wallet |
| `src/application.ts` | Server-owned product and fixture authorization boundary; saved scenarios; checkout, background observation and service access |
| `src/server.ts` | Loopback HTTP contract, role fixture checks, strict request bodies, static pages and independent monitor loop |
| `src/web.ts` | Runnable local HTTP entry point with a persistent SQLite file |
| `public/` | Customer, admin and training applications; local Geist font and its OFL license |
| `src/demo.ts` | Lost submission reply → hold before finality → close/reopen database → observe payment → ignore duplicate notification |
| `test/payment.test.ts` | Independent expected outcomes for successful and failing scenarios |
| `test/http.test.ts` | Server authority, same invoice in both apps, protected API, background monitor, duplicates, refusals, restart and atomic entitlement rollback |
| `test/wallet.test.ts` | Adapter classification and chain switch, no installed-wallet lookup, approve/decline/lost reply/speed-up replacement/disconnect, refusals, old-transfer reuse, restart, route boundaries and long-wait timing |
| `snippets.md` | Short article excerpts and signer-boundary pseudocode |

## Verification and trust boundary

`inspectPayment` first checks the RPC's chain ID. It requests the receipt for the hash already bound to this invoice, then checks the corresponding transaction's sender, token contract, chain, nonce, calldata, zero ETH value and inclusion block. This prevents a caller from supplying any historical transfer with the same amount and recipient.

It accepts a successful receipt only when it contains exactly one distinct native-USDC `Transfer` with the expected payer, recipient and integer quantity. Every log must identify the same transaction and block as the receipt and must not be removed. Repeated copies of an identical log are deduplicated; conflicting contents under one log index are held. Extra token transfers are held because this example has no allocation policy for them.

It reads `eth_getBlockByNumber("finalized", false)`, requires the transfer's block number to be at or below that finalized number, and compares `eth_getBlockByNumber(receipt.blockNumber).hash` with `receipt.blockHash`. It also checks the finalized anchor by its number, refetches the receipt, and rechecks the transfer's canonical block before applying the decision. Missing finality support, null responses, disagreements and timeouts all produce a hold.

This is a check against a **trusted, synchronized RPC with a consistent chain view**. It is not an independent Ethereum light client or a cryptographic proof of receipt inclusion. Multiple JSON-RPC calls are not an atomic snapshot. A production integration must choose its provider trust model, chain-view consistency, finality policy and incident procedure. A contradiction observed after a paid entry returns `review_required`; it does not silently reverse the business entry. Explicit corrections or compensating entries belong to the production ledger.

The preflight balance reads and gas estimate describe available data before signing. They do not reserve funds, guarantee execution, or make an old fee quote valid indefinitely. The fixture gas quantity and fee quote are illustrative inputs, not measured fees or performance. Pending nonce observations do not replace a durable nonce coordinator for a signer shared by multiple requests.

## Durability and duplicate prevention

The internal authorized checkout operation writes invoice terms, payer, nonce, expected hash, mock payload and the product purchase before the mock submit call. `authorizeFixtureIntent` is a named **test authorization boundary**, not an implemented wallet. It receives the fixed server-owned fixture context and builds the intent from server constants. A real application must authenticate the checkout, establish wallet/account authority and bind its payment intent before accepting the on-chain evidence.

The SQLite file uses WAL, foreign keys and synchronous FULL. The schema reserves `(chainId, payer, nonce)` and each transaction hash. `BEGIN IMMEDIATE` serializes writers. The evidence's unique event identity, invoice status update and downstream notification insert share one database transaction. For a server-created application purchase, that same transaction also inserts one row into `service_entitlements`, keyed by `invoice_id`, with an `activation_event_id` referencing the stable outbox event. This enables the sample API within the same local database. A test deliberately fails the notification insert and checks rollback; an HTTP test fails the entitlement insert and checks that allocation, paid status, outbox and entitlement all roll back. Another core test starts two reconcilers with separate connections and checks that only one allocation and notification are committed.

These are local logical-durability and restart tests. There is no power-loss, storage corruption, multi-host failover or distributed load test. SQLite is the teaching ledger, not a recommendation to use one local database file for every payment business.

The notification outbox records the stable event ID `invoice-paid:INV-20261201-001`. Delivery is not implemented. The local service entitlement does **not** pretend to be delivery to another service: it lives in the same SQLite transaction. A production consumer in another system must use that event ID idempotently; sending a message and then crashing before recording delivery can cause the same message to be delivered again. The example promises one committed outbox record and one local entitlement, not exactly-once delivery to an external system. Metering, depletion, refunds, expiry and compensating entitlement entries are outside this purchase example.

## Timeouts and replacements

A submission timeout is persisted as `submission_unknown` whether the mock received the payload or not. The caller cannot distinguish those two cases from the timeout. Recovery reopens the existing intent and queries its existing hash. It never signs, chooses a new nonce, or broadcasts automatically.

The web exercise separately persists its synthetic chain phase in `local_fixture_runtime`. Restarting cannot make a pending observation become finalized by accident. This runtime table is fixture control state, not trusted real-chain data. A crash before it records the simulated acceptance may leave the exercise unresolved; the app holds and does not invent a successful payment. The dedicated restart test covers the saved accepted-fixture/lost-response path, not every process-crash instruction boundary.

`submitFixture` can be called again only as an explicit offline exercise; it reuses the saved exact bytes. In Ethereum, resubmitting the same valid signed bytes retains the same transaction hash. Signing a new transaction can create a different hash or a second transfer. A same-account, same-nonce fee replacement needs a controlled replacement record and revalidation of the actual executed transaction; the example does not automatically adopt a replacement or create one. The nonce uniqueness constraint rejects silently creating another intent for the reserved nonce. A different hash returned as the expected receipt is held. When the old hash has no receipt, its status stays unresolved until the replacement or other outcome is independently established.

## What was and was not tested

Local deterministic fixtures cover the ten requested classes: valid USDC receipt, wrong contract, wrong recipient, insufficient amount, duplicates, failed receipt, pre-finality status, canonical/reorg mismatch, RPC timeout and restart recovery. Additional cases cover wrong payer and chain, overpayment, malformed RPC data, mismatched transaction intent, removed logs, conflicting duplicates, unavailable finality, a changed receipt during verification, cross-invoice reuse, competing reconcilers and transaction rollback.

The HTTP cases cover loopback pages, authoritative product terms, the same saved invoice in customer/admin views, background completion without browser checks, access refusal before finality, wrong or insufficient evidence, client override rejection, explicit fixture roles/origin checks, duplicate clicks and observations, lost-response restart, persisted service access and atomic entitlement failure.

Diagnostic checks cover the following: a 99-USDC diagnostic stops before finality reads and does not become accepted evidence; wrong-payer and wrong-recipient observations preserve their actual parties; missing/ambiguous/malformed candidates have no fabricated amount; mismatch details survive a server restart with no entitlement; and customer review guidance retains the invoice and existing contact path. The eight before/after verifier fixtures preserve the original decision and RPC call sequence, including nine reads for the normal accepted fixture, four for awaiting-finality, and three for the decoded mismatch paths. Only optional investigation information is added to those hold decisions.

Real Chromium checks exercise the local purchase, protected sample API and duplicate diagnostics, plus the admin and needs-review screens at desktop/mobile sizes. These observations concern the local application only; they are not a full accessibility conformance audit.

**No live-chain test or real transfer was performed.** No RPC latency, detection time, availability, gas cost or success-rate benchmark was performed. Node's test runner may print local test durations; those are not blockchain or RPC performance measurements. Deno, Rust, Go and Python were not benchmarked or tested here. TypeScript was selected to make the browser/backend learning path accessible; it is not asserted to be faster than those alternatives.

## SDK and official sources

viem is an MIT-licensed maintained Ethereum TypeScript library. Its documentation requires TypeScript 5.0.4 or newer and recommends pinning a specific patch because type-level changes can occur in patches. This example pins an exact version in `package.json`, uses TypeScript strict mode and a checked lockfile, and Dependabot proposes updates. CI runs the type check and all tests on Node.js 24; no broader runtime compatibility claim is made.

- Ethereum JSON-RPC: https://ethereum.org/developers/docs/apis/json-rpc/
- ERC-20: https://eips.ethereum.org/EIPS/eip-20
- Circle USDC contract addresses: https://developers.circle.com/stablecoins/usdc-contract-addresses
- viem releases: https://github.com/wevm/viem/releases
- viem license: https://github.com/wevm/viem/blob/main/LICENSE
- viem TypeScript compatibility: https://viem.sh/docs/typescript
- viem event decoding: https://viem.sh/docs/contract/decodeEventLog
- Node.js SQLite API: https://nodejs.org/docs/latest-v24.x/api/sqlite.html

Read the articles and the tests together before adapting this example. Production work additionally needs the real signer authorization boundary, immutable approved payment terms, receipt-monitoring backfill, replacement tracking, alerting, operational reconciliation and an explicit bank-settlement workflow where required.
