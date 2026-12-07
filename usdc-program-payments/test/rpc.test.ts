import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpRpc } from '../src/rpc.ts';

test('an RPC failure never repeats the RPC URL, which may carry credentials', async () => {
  const rpc = new HttpRpc('http://user:secret-key@127.0.0.1:9/');
  await assert.rejects(rpc.request('eth_chainId', []), (error: unknown) =>
    error instanceof Error && !error.message.includes('secret-key') && /RPC request failed/.test(error.message));
});
