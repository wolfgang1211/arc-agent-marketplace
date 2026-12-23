import assert from 'node:assert/strict';
import test from 'node:test';
import { ARC_TESTNET_PROFILE } from '../lib/v2/chain-profile.mjs';
import { createReadOnlyV2Transport } from '../lib/v2/server/api-runtime.mjs';
import { createSharedSnapshotTransport } from '../lib/v2/server/shared-snapshot-transport.mjs';

const A = `0x${'11'.repeat(20)}`;
function counting(respond = (method, params, n) => `${method}:${n}`) {
  const calls = []; const transport = async (method, params) => { calls.push([method, params]); return respond(method, params, calls.length); };
  return { calls, transport };
}

test('identical reads at an explicit block are asked once, also while the first is still running', async () => {
  const { calls, transport } = counting(); const shared = createSharedSnapshotTransport(transport);
  const reads = await Promise.all([1, 2, 3].map(() => shared('eth_getStorageAt', [A, '0x1', '0x64'])));
  assert.deepEqual(new Set(reads).size, 1); assert.equal(calls.length, 1);
  await shared('eth_getStorageAt', [A, '0x2', '0x64']); await shared('eth_getStorageAt', [A, '0x1', '0x65']); await shared('eth_call', [{ to: A, data: '0x01' }, '0x64']); await shared('eth_call', [{ to: A, data: '0x02' }, '0x64']);
  assert.equal(calls.length, 5, 'slot, block and calldata each keep their own answer');
});

test('moving targets are never served from the pinned store', async () => {
  let clock = 0; const { calls, transport } = counting(); const shared = createSharedSnapshotTransport(transport, { now: () => clock });
  await shared('eth_blockNumber'); await shared('eth_blockNumber'); assert.equal(calls.length, 1);
  clock = 1_000; await shared('eth_blockNumber'); assert.equal(calls.length, 2, 'the head expires after one second');
  for (const [method, params] of [['eth_call', [{ to: A }, 'latest']], ['eth_getStorageAt', [A, '0x1', 'latest']], ['eth_getBlockByNumber', ['latest', false]], ['eth_getTransactionReceipt', [`0x${'22'.repeat(32)}`]], ['eth_chainId', []]]) { const before = calls.length; await shared(method, params); await shared(method, params); assert.equal(calls.length - before, 2, method); }
  const before = calls.length; await shared('eth_getBlockByNumber', ['0x64', false]); clock += 1_000; await shared('eth_getBlockByNumber', ['0x64', false]); assert.equal(calls.length - before, 2, 'headers stay a live change detector');
});

test('failures are not remembered and the store stays bounded', async () => {
  let fail = true; const { calls, transport } = counting(() => { if (fail) throw new Error('V2_RPC_UNAVAILABLE'); return 'ok'; }); const shared = createSharedSnapshotTransport(transport, { maxEntries: 2 });
  await assert.rejects(shared('eth_getCode', [A, '0x64'])); fail = false;
  assert.equal(await shared('eth_getCode', [A, '0x64']), 'ok'); assert.equal(calls.length, 2);
  await shared('eth_getCode', [A, '0x65']); await shared('eth_getCode', [A, '0x66']); await shared('eth_getCode', [A, '0x64']);
  assert.equal(calls.length, 5, 'the oldest entry was dropped');
});

test('one chain proof covers a short burst, and a wrong chain is still refused', async (t) => {
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; }); const methods = []; let chain = '0x4cef52';
  globalThis.fetch = async (_url, init) => { const body = JSON.parse(init.body); methods.push(body.method); return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: body.method === 'eth_chainId' ? chain : '0x1' }), { status: 200 }); };
  const transport = createReadOnlyV2Transport({ profile: ARC_TESTNET_PROFILE, chainCheckTtlMs: 10_000 });
  await transport('eth_blockNumber'); await transport('eth_blockNumber');
  assert.deepEqual(methods, ['eth_chainId', 'eth_blockNumber', 'eth_blockNumber']);
  chain = '0x1'; await assert.rejects(createReadOnlyV2Transport({ chainCheckTtlMs: 10_000 })('eth_blockNumber'), /CHAIN_MISMATCH/);
});
