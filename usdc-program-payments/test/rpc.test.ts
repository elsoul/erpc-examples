import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { HttpRpc, RpcError } from '../src/rpc.ts';

test('the RPC URL, which may carry a key, never appears in an error', async () => {
  assert.throws(() => new HttpRpc('http://user:secret-key@127.0.0.1:9/'), (error: unknown) =>
    error instanceof Error && /must not contain user:password@/.test(error.message) && !error.message.includes('secret-key'));
  const rpc = new HttpRpc('http://127.0.0.1:9/?apikey=secret-key');
  await assert.rejects(rpc.request('eth_chainId', []), (error: unknown) =>
    error instanceof Error && /RPC request failed/.test(error.message) && !error.message.includes('secret-key'));
});

test('an RPC answer that is not JSON is an RPC failure, not a client error', async t => {
  const server = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>maintenance</html>'); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  await assert.rejects(new HttpRpc(`http://127.0.0.1:${port}/`).request('eth_chainId', []), (error: unknown) =>
    error instanceof RpcError && error.message === 'RPC answered with something that is not JSON');
});
