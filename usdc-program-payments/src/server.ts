import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';
import { addressFromEnv, formatUsdc, networkFromEnv, positiveInteger, requiredEnv, usdcUnits } from './config.ts';
import { Ledger } from './ledger.ts';
import { HttpRpc, RpcError } from './rpc.ts';
import type { Rpc } from './rpc.ts';
import { Receiver, RefusedError, signRequest } from './receiver.ts';
import type { ReceiverConfig } from './receiver.ts';
import { json } from './verify.ts';

export const ACCOUNT_HEADER = 'x-account';
export const DEMO_ACCOUNT = 'demo-account';

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(json(body));
}
async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let text = '';
  for await (const chunk of req) {
    text += String(chunk);
    if (text.length > 16_384) throw new RefusedError('body_too_large', 413, 'Request body too large.');
  }
  if (!text) return {};
  const value: unknown = JSON.parse(text);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new RefusedError('bad_json', 400, 'Expected a JSON object.');
  return value as Record<string, unknown>;
}

/**
 * The receiving API. `x-account` is a label for the one demo account, NOT
 * authentication: in your application, the authenticated customer decides
 * which account and which registered payer a purchase belongs to.
 */
export function createApp(receiver: Receiver, log: (line: string) => void = () => {}): Server {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const account = req.headers[ACCOUNT_HEADER];
      if (typeof account !== 'string') return send(res, 401, { error: 'missing_account', message: `Send the ${ACCOUNT_HEADER} header.` });
      const signedRoute = /^\/purchases\/(INV-[0-9]{8}-[0-9a-f]{6})\/signed$/.exec(url.pathname);
      const statusRoute = /^\/purchases\/(INV-[0-9]{8}-[0-9a-f]{6})$/.exec(url.pathname);
      if (req.method === 'POST' && url.pathname === '/purchases') {
        const body = await readJson(req);
        if (Object.keys(body).length) return send(res, 400, { error: 'unexpected_fields', message: 'The server decides price, token and recipient.' });
        const { created, terms } = await receiver.createPurchase(account);
        return send(res, created ? 201 : 409, {
          ...(created ? {} : { error: 'purchase_already_open', message: 'Finish or resolve the open purchase first.' }),
          status: receiver.status(terms.invoiceId), signRequest: signRequest(terms),
        });
      }
      if (req.method === 'POST' && signedRoute) {
        const body = await readJson(req);
        return send(res, 202, await receiver.acceptSigned(signedRoute[1]!, body.signedTransaction));
      }
      if (req.method === 'GET' && statusRoute) return send(res, 200, receiver.status(statusRoute[1]!));
      if (req.method === 'POST' && url.pathname === '/service/run') {
        if (!receiver.hasEntitlement(account)) return send(res, 403, { error: 'no_entitlement', message: 'Buy the usage pack first.' });
        return send(res, 200, { ok: true, result: 'Sample API response, authorized by the paid usage pack.' });
      }
      return send(res, 404, { error: 'not_found' });
    } catch (error) {
      if (error instanceof RefusedError) return send(res, error.status, { error: error.code, message: error.message });
      if (error instanceof SyntaxError) return send(res, 400, { error: 'bad_json', message: 'Malformed JSON.' });
      // RPC errors never contain the RPC URL (see rpc.ts), so their message is safe to show and log.
      if (error instanceof RpcError) {
        log(`${req.method} ${req.url}: RPC failed: ${error.message}`);
        return send(res, 502, { error: 'rpc_unavailable', message: `The server could not reach its RPC: ${error.message}` });
      }
      log(`${req.method} ${req.url}: ${(error as Error).stack ?? String(error)}`);
      return send(res, 500, { error: 'internal_error', message: 'Internal error. See the server log.' });
    }
  });
}

export function receiverConfigFromEnv(env: Record<string, string | undefined>): Omit<ReceiverConfig, 'log'> {
  return {
    network: networkFromEnv(env),
    merchant: addressFromEnv(env, 'MERCHANT_ADDRESS'),
    registeredPayer: addressFromEnv(env, 'PAYER_ADDRESS'),
    accountId: DEMO_ACCOUNT,
    productId: 'api-usage-pack',
    priceUnits: usdcUnits(env.PACK_PRICE_USDC ?? '1'),
    rebroadcastAfterMs: positiveInteger(env, 'REBROADCAST_AFTER_SECONDS', 60) * 1000,
    dropSubmissionResponse: env.DROP_SUBMISSION_RESPONSE === '1',
  };
}

async function main(): Promise<void> {
  const env = process.env;
  const config = receiverConfigFromEnv(env);
  const rpc: Rpc = new HttpRpc(requiredEnv(env, 'RPC_URL'));
  const dbPath = env.DB_PATH ?? 'data/receiver.sqlite';
  mkdirSync('data', { recursive: true });
  const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
  const receiver = new Receiver(new Ledger(dbPath), rpc, { ...config, log });
  const port = positiveInteger(env, 'PORT', 4180);
  const intervalMs = positiveInteger(env, 'MONITOR_INTERVAL_SECONDS', 15) * 1000;
  const app = createApp(receiver, log);
  app.listen(port, '127.0.0.1', () => {
    log(`Receiving server on http://127.0.0.1:${port} (${config.network.name}, ${formatUsdc(config.priceUnits)} USDC pack, ledger ${dbPath}).`);
    log(`Monitor every ${intervalMs / 1000}s. Saved purchases are tracked again after a restart.`);
  });
  const loop = async () => {
    try {
      await receiver.tick();
    } catch (error) {
      log(`monitor: ${(error as Error).message}`);
    }
    setTimeout(loop, intervalMs);
  };
  void loop();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(error => { console.error((error as Error).message); process.exit(1); });
}
