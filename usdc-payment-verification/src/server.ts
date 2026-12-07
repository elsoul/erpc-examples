import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { FIXTURE_SESSIONS, PaymentApplication, RefusedError, SCENARIOS } from './application.ts';
import type { Scenario } from './application.ts';
import { INVOICE_ID, json } from './payment.ts';

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
const staticFiles: Record<string, { file: string; type: string }> = {
  '/': { file: 'checkout.html', type: 'text/html; charset=utf-8' },
  '/admin': { file: 'admin.html', type: 'text/html; charset=utf-8' },
  '/training': { file: 'training.html', type: 'text/html; charset=utf-8' },
  '/assets/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/assets/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/assets/wallet-adapter.js': { file: 'wallet-adapter.js', type: 'text/javascript; charset=utf-8' },
  '/assets/mock-wallet.js': { file: 'mock-wallet.js', type: 'text/javascript; charset=utf-8' },
  '/assets/Geist.woff2': { file: 'Geist.woff2', type: 'font/woff2' },
};
const publicRoot = new URL('../public/', import.meta.url);
function send(response: ServerResponse, status: number, data: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(json(data));
}
function session(request: IncomingMessage, role: keyof typeof FIXTURE_SESSIONS): void {
  if (request.headers['x-fixture-session'] !== FIXTURE_SESSIONS[role].header) {
    throw new HttpError(403, `This route requires the ${role} local fixture session.`);
  }
}
async function body(request: IncomingMessage, allowedKeys: readonly string[] = []): Promise<Record<string, unknown>> {
  let text = '';
  for await (const chunk of request) {
    text += String(chunk);
    if (text.length > 4096) throw new HttpError(413, 'Request body is too large.');
  }
  if (text && !request.headers['content-type']?.startsWith('application/json')) {
    throw new HttpError(415, 'Use application/json.');
  }
  let value: unknown;
  try { value = text ? JSON.parse(text) : {}; } catch { throw new HttpError(400, 'Invalid JSON.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Use a JSON object.');
  if (Object.keys(value).some(key => !allowedKeys.includes(key))) {
    throw new HttpError(400, 'This endpoint does not accept client-supplied invoice terms, evidence or payment status.');
  }
  return value as Record<string, unknown>;
}

export async function startDemoServer(options: { dbPath: string; port?: number; monitorIntervalMs?: number;
  longWaitAfterMs?: number | null; now?: () => number }) {
  const application = new PaymentApplication(options.dbPath, {
    longWaitAfterMs: options.longWaitAfterMs ?? null, ...(options.now ? { now: options.now } : {}),
  });
  const monitorIntervalMs = options.monitorIntervalMs ?? 1000;
  let origin = '';
  let shuttingDown = false;
  let monitorRunning = false;
  let monitorError: string | null = null;
  const server = createServer((request, response) => {
    void (async () => {
      response.setHeader('cache-control', 'no-store');
      response.setHeader('x-content-type-options', 'nosniff');
      response.setHeader('referrer-policy', 'no-referrer');
      response.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
      if (request.headers.host !== new URL(origin).host) throw new HttpError(403, 'Use the displayed loopback address.');
      if (request.headers.origin && request.headers.origin !== origin) throw new HttpError(403, 'Cross-origin requests are not accepted.');
      if (request.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, 'Cross-site requests are not accepted.');
      if (shuttingDown) throw new HttpError(503, 'Local server is stopping.');
      const url = new URL(request.url ?? '/', origin);
      if (url.search) throw new HttpError(400, 'This local demo has no query parameters.');
      const path = url.pathname;
      if (request.method === 'GET' && staticFiles[path]) {
        const file = staticFiles[path]!;
        response.writeHead(200, { 'content-type': file.type });
        response.end(await readFile(fileURLToPath(new URL(file.file, publicRoot))));
        return;
      }
      if (request.method === 'GET' && path === '/api/checkout') {
        session(request, 'shopper'); send(response, 200, application.customerView()); return;
      }
      if (request.method === 'POST' && path === '/api/checkout') {
        session(request, 'shopper'); await body(request);
        send(response, 200, await application.checkout()); return;
      }
      if (request.method === 'GET' && path === `/api/invoices/${INVOICE_ID}`) {
        session(request, 'shopper'); send(response, 200, application.customerView()); return;
      }
      if (request.method === 'GET' && path === `/api/admin/invoices/${INVOICE_ID}`) {
        session(request, 'operator'); send(response, 200, { ...application.adminView(),
          monitor: { active: monitorIntervalMs > 0, intervalMs: monitorIntervalMs, error: monitorError } }); return;
      }
      // Diagnostic observation only. The checkout UI does not call this route.
      if (request.method === 'POST' && path === `/api/invoices/${INVOICE_ID}/check`) {
        session(request, 'training'); await body(request);
        send(response, 200, { result: await application.check(), view: application.adminView() }); return;
      }
      // Browser wallet checkout. The server owns the request; a returned hash is only a candidate.
      if (request.method === 'POST' && path === '/api/wallet/start') {
        session(request, 'shopper');
        const input = await body(request, ['account']);
        send(response, 200, await application.startWalletPayment(input.account)); return;
      }
      if (request.method === 'POST' && path === '/api/wallet/result') {
        session(request, 'shopper');
        send(response, 200, await application.recordWalletResult(await body(request, ['outcome', 'txHash', 'code']))); return;
      }
      // Training only: stands in for the wallet's own network connection.
      if (request.method === 'POST' && path === '/api/training/mock-wallet/send') {
        session(request, 'training');
        const input = await body(request, ['from', 'to', 'data', 'value']);
        if ([input.from, input.to, input.data, input.value].some(value => typeof value !== 'string')) {
          throw new HttpError(400, 'Send from, to, data and value as strings.');
        }
        send(response, 200, await application.mockWalletBroadcast(input as never)); return;
      }
      if (request.method === 'POST' && path === '/api/service/run') {
        session(request, 'shopper'); await body(request);
        const result = application.runService();
        send(response, result ? 200 : 403, result ?? { error: 'Your API usage pack is not enabled.', code: 'service_not_enabled' }); return;
      }
      if (request.method === 'GET' && path === '/api/training') {
        session(request, 'training'); send(response, 200, { ...application.adminView(), scenarios: SCENARIOS,
          monitor: { active: monitorIntervalMs > 0, intervalMs: monitorIntervalMs, error: monitorError } }); return;
      }
      if (request.method === 'POST' && path === '/api/training/reset') {
        session(request, 'training');
        const input = await body(request, ['scenario']);
        if (typeof input.scenario !== 'string' || !SCENARIOS.includes(input.scenario as Scenario)) {
          throw new HttpError(400, 'Choose a supported local fixture scenario.');
        }
        send(response, 200, await application.resetExercise(input.scenario as Scenario)); return;
      }
      if (request.method === 'POST' && path === '/api/training/finalize') {
        session(request, 'training'); await body(request);
        try { send(response, 200, await application.finalizeFixture()); }
        catch (error) { throw new HttpError(409, error instanceof Error ? error.message : 'Start checkout first.'); }
        return;
      }
      throw new HttpError(404, 'Route not found.');
    })().catch(error => {
      if (error instanceof RefusedError) { send(response, 409, { error: error.message, code: error.code }); return; }
      const status = error instanceof HttpError ? error.status : 500;
      send(response, status, { error: status === 500 ? 'Local operation failed; inspect the server console.' : error.message });
      if (status === 500) console.error(error);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No loopback HTTP address.');
  origin = `http://127.0.0.1:${address.port}`;
  const timer = monitorIntervalMs > 0 ? setInterval(() => {
    if (monitorRunning || shuttingDown) return;
    monitorRunning = true;
    void application.monitor().then(() => { monitorError = null; }).catch(error => {
      monitorError = error instanceof Error ? error.message : 'Monitor error';
      console.error('Local fixture monitor:', error);
    }).finally(() => { monitorRunning = false; });
  }, monitorIntervalMs) : undefined;
  timer?.unref();
  return {
    origin, server, application,
    async close(): Promise<void> {
      shuttingDown = true;
      if (timer) clearInterval(timer);
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await application.close();
    },
  };
}
