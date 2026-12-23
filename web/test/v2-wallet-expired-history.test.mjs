import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeFunctionData, keccak256 } from 'viem';
import manifest from '../lib/v2/action-manifest.json' with { type: 'json' };
import { executeWalletAction, resumeWalletIntent, storageKey } from '../lib/v2/new-wallet-execution.mjs';

// Seen on Arc Testnet in December 2026: the public RPC no longer returned the
// November transactions, so finished actions blocked the same action forever.
const wallet = '0x1111111111111111111111111111111111111111';
const profile = { id: 'arc-testnet', chainId: '5042002', marketplace: '0xfa156b7a5205b123c8a22a807ba98405e36130f1', vault: '0xd5b271b7bf4696d662b2bcb1a94b408887c6c423', usdc: '0x2222222222222222222222222222222222222222', rpcUrl: 'https://rpc.invalid' };
const data = encodeFunctionData({ abi: manifest.contracts.marketplace.abi, functionName: 'withdrawCredit', args: [] });
const oldHash = `0x${'ab'.repeat(32)}`; const newHash = `0x${'cd'.repeat(32)}`;
const record = { intentId: 'old', profileId: profile.id, chainId: profile.chainId, wallet, action: 'withdrawCredit', kind: 'main', status: 'broadcast', hash: oldHash, to: profile.marketplace, calldataHash: keccak256(data), autoResume: true, resumeAttempts: 0, expected: { action: 'withdrawCredit', wallet, credits: '0' } };
const prepared = { action: 'withdrawCredit', intentId: 'new', expiry: Date.now() + 600000, expected: { action: 'withdrawCredit', wallet, credits: '0' }, transaction: { from: wallet, to: profile.marketplace, data, value: '0', chainId: profile.chainId } };
const readback = async (hash, intentId) => ({ ok: true, confirmed: true, intentId, profileId: profile.id, chainId: profile.chainId, wallet, action: 'withdrawCredit', hash, state: prepared.expected });

async function run(stored, { latest = '0x8', pending = latest, known = null, receipt = null, lookupFails = false, allowance } = {}, fn) {
  const previous = globalThis.localStorage; const map = new Map(); const sent = [];
  globalThis.localStorage = { get length() { return map.size; }, key: (i) => [...map.keys()][i] ?? null, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) };
  if (stored) map.set(storageKey(stored), JSON.stringify(stored));
  const provider = { request: async ({ method, params }) => {
    if (method === 'eth_accounts') return [wallet];
    if (method === 'eth_chainId') return '0x4cef52';
    if (method === 'eth_getTransactionCount') return params[1] === 'pending' ? pending : latest;
    if (method === 'eth_getTransactionByHash') { if (lookupFails) throw new Error('rpc down'); return params[0] === oldHash ? known : null; }
    if (method === 'eth_getTransactionReceipt') return params[0] === newHash ? { status: '0x1', transactionHash: newHash } : receipt;
    if (method === 'eth_call') { if (allowance) throw new Error('fetch failed'); return '0x'; }
    if (method === 'eth_getBlockByNumber') return { number: '0x10', baseFeePerGas: '0x1' };
    if (method === 'eth_estimateGas') return '0x5208'; if (method === 'eth_gasPrice' || method === 'eth_maxPriorityFeePerGas') return '0x1'; if (method === 'eth_blockNumber') return '0x10';
    if (method === 'eth_sendTransaction') { sent.push(params[0]); return newHash; }
    throw new Error(`unexpected ${method}`);
  } };
  try { return await fn({ map, provider, sent, records: () => [...map.values()].map((v) => JSON.parse(v)) }); } finally { if (previous === undefined) delete globalThis.localStorage; else globalThis.localStorage = previous; }
}
const execute = (provider, action = prepared) => executeWalletAction(action, { profile, provider, readback, receiptTimeoutMs: 0 });
const blocked = (error) => error.code === 'reconciliation-required';

test('a finished action whose transaction left the RPC history no longer blocks the same action', async () => {
  for (const stored of [record, { ...record, hash: null, status: 'broadcast-unknown', autoResume: false }, { ...record, createdAt: Date.now() - 2 * 3600000 }]) await run(stored, {}, async ({ map, provider, sent }) => {
    const done = await execute(provider);
    assert.equal(done.phase, 'success'); assert.equal(sent.length, 1); assert.equal(map.size, 0);
  });
});

test('it stays blocked while the wallet has a transaction in flight, the record is recent, or the lookup fails', async () => {
  for (const [stored, chain] of [[record, { pending: '0x9' }], [{ ...record, createdAt: Date.now() - 60000 }, {}], [record, { lookupFails: true }], [{ ...record, hash: null, status: 'broadcast-unknown', createdAt: Date.now() }, {}]]) await run(stored, chain, async ({ map, provider, sent }) => {
    await assert.rejects(execute(provider), blocked);
    assert.equal(sent.length, 0); assert.equal(map.size, 1);
  });
});

test('a record that is still visible is settled only by its own matching receipt', async () => {
  const known = { hash: oldHash, from: wallet, to: profile.marketplace, input: data, value: '0x0', chainId: '0x4cef52' };
  await run(record, { known, receipt: { status: '0x1', transactionHash: oldHash } }, async ({ provider, sent, records }) => { assert.equal((await execute(provider)).phase, 'success'); assert.equal(sent.length, 1); assert.deepEqual(records().map((r) => [r.intentId, r.status]), [['old', 'mined']]); });
  await run(record, { known, receipt: { status: '0x0', transactionHash: oldHash } }, async ({ provider, records }) => { assert.equal((await execute(provider)).phase, 'success'); assert.equal(records()[0].status, 'terminal'); });
  await run(record, { known: { ...known, to: profile.vault }, receipt: { status: '0x1', transactionHash: oldHash } }, async ({ provider, sent }) => { await assert.rejects(execute(provider), blocked); assert.equal(sent.length, 0); });
  await run(record, { known }, async ({ provider, sent }) => { await assert.rejects(execute(provider), blocked); assert.equal(sent.length, 0); });
});

test('background resume drops an expired record quietly and never sends', async () => {
  await run(record, {}, async ({ map, provider, sent }) => { assert.equal(await resumeWalletIntent({ stored: record, profile, provider, readback }), null); assert.equal(map.size, 0); assert.equal(sent.length, 0); });
  await run(record, { pending: '0x9' }, async ({ map, provider }) => { await assert.rejects(resumeWalletIntent({ stored: record, profile, provider, readback }), blocked); assert.equal(map.size, 1); });
});

test('an unreachable wallet RPC is named as such and leaves nothing behind', async () => {
  const deposit = encodeFunctionData({ abi: manifest.contracts.vault.abi, functionName: 'depositStake', args: [5n] });
  const action = { ...prepared, action: 'depositStake', transaction: { ...prepared.transaction, to: profile.vault, data: deposit }, allowance: { token: profile.usdc, spender: profile.vault, requiredAmount: '5' } };
  await run(null, { allowance: true }, async ({ map, provider, sent }) => { await assert.rejects(execute(provider, action), (error) => error.code === 'wallet-rpc'); assert.equal(map.size, 0); assert.equal(sent.length, 0); });
});
