# ERPC examples

Runnable teaching examples for the technical articles published on [erpc.global](https://erpc.global).
Each example is a self-contained project in its own folder, with its own README, tests and pinned dependencies.

| Folder | What it shows | Articles |
|---|---|---|
| [`usdc-payment-verification`](./usdc-payment-verification) | A local checkout, server and admin application that accepts 100 USDC on Ethereum mainnet. The server saves the payment intent before submission, keeps tracking it when the submission response is lost, verifies the finalized transfer with RPC reads, and enables the purchase once. Everything runs locally with synthetic fixtures: no private keys, no signing, no outbound RPC. | [Integrating Stablecoins into Your App: From USDC Payment to Service Access](https://erpc.global/en/news/2026/12/01/erpc-stablecoin-rpc-payment-verification-20261201/) |
| [`usdc-program-payments`](./usdc-program-payments) | A receiving server that sells a 1 USDC API usage pack to a paying program, such as an AI agent, on Ethereum Sepolia with real test USDC. The server checks the signed transfer, saves its hash with the invoice before sending, keeps tracking it when the node's reply is lost or the process restarts, and grants the pack once after a finalized transfer. The paying program signs only inside its owner's limits and never signs a second payment for an unknown result. | [Accepting USDC Stablecoin from AI Agents Without Double Payment](https://erpc.global/en/news/2026/12/07/erpc-stablecoin-usdc-ai-agent-payments-20261207/) |

## Run an example

```bash
cd usdc-program-payments   # or usdc-payment-verification
npm ci --ignore-scripts
npm run check
npm test
```

Each folder's README lists its runtime, scripts and trust boundary. `usdc-program-payments` then runs on Ethereum Sepolia with test USDC; its README walks through the faucet, the two programs and the exercises.

## Maintenance

CI runs the type check, the tests and `npm audit` for every example on each pull request and push to `main`.
Dependabot proposes dependency and GitHub Actions updates every week.
These are teaching examples: read each README's production notes before adapting the code.

## Security

Report suspected vulnerabilities through [GitHub private vulnerability reporting](https://github.com/elsoul/erpc-examples/security/advisories/new), not a public issue. See [SECURITY.md](./SECURITY.md).

## License

[MIT](./LICENSE). The bundled Geist font is under the SIL Open Font License; see `usdc-payment-verification/public/Geist-LICENSE.txt`.
