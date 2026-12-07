import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpRpc } from '../src/rpc.ts';

test('the RPC URL, which may carry a key, never appears in an error', async () => {
  assert.throws(() => new HttpRpc('http://user:secret-key@127.0.0.1:9/'), (error: unknown) =>
    error instanceof Error && /must not contain user:password@/.test(error.message) && !error.message.includes('secret-key'));
  const rpc = new HttpRpc('http://127.0.0.1:9/?apikey=secret-key');
  await assert.rejects(rpc.request('eth_chainId', []), (error: unknown) =>
    error instanceof Error && /RPC request failed/.test(error.message) && !error.message.includes('secret-key'));
});
