import assert from 'node:assert/strict';
import test from 'node:test';
import { listen, OTHER, setup, signTerms } from './helpers.ts';

test('the API takes no price from the client, refuses tampered bytes before saving, and serves only paid accounts', async t => {
  const { key, chain, receiver } = setup(t);
  const base = await listen(t, receiver);
  const call = async (method: string, path: string, body?: unknown, account: string | null = 'demo-account') => {
    const response = await fetch(`${base}${path}`, { method,
      headers: { 'content-type': 'application/json', ...(account === null ? {} : { 'x-account': account }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };

  assert.equal((await call('POST', '/purchases', {}, null)).status, 401);
  const priced = await call('POST', '/purchases', { amount: '0.01', recipient: OTHER });
  assert.deepEqual([priced.status, priced.body.error], [400, 'unexpected_fields']);

  const created = await call('POST', '/purchases', {});
  assert.equal(created.status, 201);
  const { invoiceId } = created.body.signRequest;
  const again = await call('POST', '/purchases', {});
  assert.deepEqual([again.status, again.body.signRequest.invoiceId], [409, invoiceId]);

  const terms = receiver.ledger.terms(invoiceId);
  const tampered = await call('POST', `/purchases/${invoiceId}/signed`, { signedTransaction: await signTerms(key, terms, { recipient: OTHER }) });
  assert.deepEqual([tampered.status, tampered.body.error], [422, 'wrong_transfer_call']);
  assert.equal((await call('GET', `/purchases/${invoiceId}`)).body.state, 'awaiting_signature');
  assert.equal(chain.sentCount(), 0, 'nothing was sent');

  assert.equal((await call('POST', '/service/run', {})).status, 403);
  const accepted = await call('POST', `/purchases/${invoiceId}/signed`, { signedTransaction: await signTerms(key, terms) });
  assert.deepEqual([accepted.status, accepted.body.state], [202, 'pending']);
  assert.equal((await call('POST', '/service/run', {})).status, 403, 'accepted by a node is not paid');
  chain.mine(); chain.finalize();
  await receiver.tick();
  assert.equal((await call('POST', '/service/run', {})).status, 200);
});

test('an RPC failure or a malformed RPC answer reaches the client as 502 and the server log with its cause', async t => {
  const { chain, receiver } = setup(t);
  const lines: string[] = [];
  const base = await listen(t, receiver, line => lines.push(line));
  const purchase = () => fetch(`${base}/purchases`, { method: 'POST', headers: { 'x-account': 'demo-account' }, body: '{}' });
  chain.failRpc = 'HTTP 401 from RPC';
  const response = await purchase();
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: 'rpc_unavailable', message: 'The server could not reach its RPC: HTTP 401 from RPC' });
  assert.match(lines.join('\n'), /RPC failed: HTTP 401 from RPC/);

  // A node that answers balanceOf with empty data is at fault, not the client's request body.
  chain.failRpc = null;
  chain.rawAnswers = { eth_call: '0x' };
  const malformed = await purchase();
  assert.equal(malformed.status, 502);
  assert.deepEqual(await malformed.json(), { error: 'rpc_unavailable', message: 'The server could not reach its RPC: Malformed answer to eth_call' });
  assert.match(lines.join('\n'), /RPC failed: Malformed answer to eth_call/);
  assert.equal(receiver.ledger.unfinishedPurchase('demo-account'), null, 'no purchase was saved');
});
