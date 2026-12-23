import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createPublicClient, createWalletClient, decodeEventLog, http, keccak256, stringToHex, verifyMessage } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { hardhat } from 'viem/chains';
import proof from '../lib/v2/runtime-abi-proof.json' with { type: 'json' };
import { APPLICATION_TYPES, applicationDomain } from '../lib/v2/applications.mjs';
import { resolveV2ChainProfile } from '../lib/v2/chain-profile.mjs';
import { executeWalletAction } from '../lib/v2/new-wallet-execution.mjs';
import { createV2Api } from '../lib/v2/server/api-runtime.mjs';
import { createV2ChainReader } from '../lib/v2/server/chain-reader.mjs';
import { createPgliteDb, migrate } from '../lib/v2/server/db.mjs';
import { scratchDir } from './scratch-dir.mjs';
import { deployFixture, localRpc, startIsolatedNode, stopIsolatedNode } from './v2-local-node.mjs';

// Every way out of a stalled job, through the real API, wallet executor and the
// deployed V2 bytecode on an isolated local chain. Public Hardhat dev keys only.
const ORIGIN = 'http://127.0.0.1:3104';
const KEYS = ['0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d', '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a', '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6', '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a'];
const [resolver, client, operator, , outsider] = KEYS.map((key) => privateKeyToAccount(key));
const U = 1_000_000n; const DAY = 86400n; const ZERO = `0x${'0'.repeat(40)}`;
const ERC20 = [{ type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] }];
const MARKET = proof.contracts.marketplace.abi; const VAULT = proof.contracts.vault.abi;

function memoryStorage() {
  const map = new Map();
  return { get length() { return map.size; }, key: (index) => [...map.keys()][index] ?? null, getItem: (key) => map.get(key) ?? null, setItem: (key, value) => { map.set(key, String(value)); }, removeItem: (key) => { map.delete(key); }, clear: () => map.clear() };
}

test('every stalled job has a working exit that pays the party the contract names', { timeout: 180000 }, async (t) => {
  const dir = await mkdtemp(path.join(scratchDir(), 'v2-safe-exits-'));
  const node = await startIsolatedNode();
  const rpc = (method, params = []) => localRpc(node.rpcUrl, method, params);
  globalThis.localStorage = memoryStorage();
  let db;
  try {
    const manifestPath = path.join(dir, 'manifest.json');
    await deployFixture(node.rpcUrl, manifestPath);
    const profile = resolveV2ChainProfile({ env: { V2_CHAIN_PROFILE: 'local-hardhat' }, localManifest: JSON.parse(await readFile(manifestPath, 'utf8')) });
    db = await createPgliteDb({ dataDir: path.join(dir, 'pg') });
    await migrate(db);
    const readerFactory = ({ toBlockTag } = {}) => createV2ChainReader({ transport: (method, params) => method === 'eth_blockNumber' && toBlockTag ? Promise.resolve(toBlockTag) : rpc(method, params), profile });
    const api = createV2Api({ db, origin: ORIGIN, profile, readerFactory, getHealth: async () => ({ status: 'healthy', stale: false, gap: null }), verifyWalletSignature: ({ wallet, message, signature }) => verifyMessage({ address: wallet, message, signature }) });
    const pub = createPublicClient({ chain: hardhat, transport: http(node.rpcUrl) });

    const write = async (account, address, abi, functionName, args) => {
      const hash = await createWalletClient({ account, chain: hardhat, transport: http(node.rpcUrl) }).writeContract({ address, abi, functionName, args });
      assert.equal((await pub.waitForTransactionReceipt({ hash })).status, 'success', functionName);
    };
    const market = (account, name, args) => write(account, profile.marketplace, MARKET, name, args);
    const credit = (account) => pub.readContract({ address: profile.marketplace, abi: MARKET, functionName: 'credits', args: [account.address] });
    const freeStake = () => pub.readContract({ address: profile.vault, abi: VAULT, functionName: 'freeStake', args: [operator.address] });
    const readJob = async (id) => (await readerFactory().read()).readJob(BigInt(id));
    const travelTo = async (timestamp) => { await rpc('evm_setNextBlockTimestamp', [Number(timestamp)]); await rpc('evm_mine'); };

    async function call(route, init = {}, cookie = null) {
      const response = await api.handle(new Request(`${ORIGIN}${route}`, { ...init, headers: { origin: ORIGIN, ...(init.headers ?? {}), ...(cookie ? { cookie } : {}) } }));
      return { status: response.status, headers: response.headers, body: await response.json() };
    }
    const post = (route, body, session = null) => call(route, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID(), ...(session ? { 'x-v2-csrf': session.csrf } : {}) }, body: JSON.stringify(body) }, session?.cookie);
    async function login(account) {
      const challenge = (await post('/api/v2/auth/challenge', { wallet: account.address, chainId: '31337' })).body;
      const verified = await post('/api/v2/auth/verify', { challengeId: challenge.challengeId, wallet: account.address, chainId: '31337', signature: await account.signMessage({ message: challenge.message }) });
      assert.equal(verified.status, 200, JSON.stringify(verified.body));
      return { cookie: verified.headers.get('set-cookie').split(';', 1)[0], csrf: verified.body.csrf };
    }
    const sessions = { [client.address]: await login(client), [operator.address]: await login(operator), [outsider.address]: await login(outsider) };

    // Stand-in for the indexer: store the canonical job row at the current head.
    async function index(id) {
      const snap = await readerFactory().read(); const job = await snap.readJob(BigInt(id));
      await db.query(`INSERT INTO v2_jobs (chain_id, marketplace, job_id, reward, status, state_version, terms_hash, client, operator, resolver, source_block, source_hash, data) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'{}')
        ON CONFLICT (chain_id, marketplace, job_id) DO UPDATE SET status=EXCLUDED.status, state_version=EXCLUDED.state_version, operator=EXCLUDED.operator, source_block=EXCLUDED.source_block, source_hash=EXCLUDED.source_hash`,
      [profile.canonicalChainId.toString(), profile.marketplace, String(id), job.reward.toString(), String(job.status), job.stateVersion.toString(), job.canonicalTermsHash, job.client, job.operator === ZERO ? null : job.operator, job.resolver, BigInt(snap.blockTag).toString(), snap.blockHash]);
      return job;
    }
    const prepare = async (account, id, action, params) => { const job = await index(id); return post(`/api/v2/jobs/${id}/preflight`, { action, params: params ?? { expected: job.stateVersion.toString() } }, sessions[account.address]); };
    async function run(account, id, action, params) {
      const prepared = await prepare(account, id, action, params);
      assert.equal(prepared.status, 200, `${action}: ${JSON.stringify(prepared.body)}`);
      const provider = { request: async ({ method, params: args }) => method === 'eth_accounts' ? [account.address] : method === 'eth_chainId' ? '0x7a69' : method === 'eth_sendTransaction' ? createWalletClient({ account, chain: hardhat, transport: http(node.rpcUrl) }).sendTransaction({ to: args[0].to, data: args[0].data }) : rpc(method, args) };
      const outcome = await executeWalletAction(prepared.body, { profile, provider, readback: async (hash, intentId) => {
        const receipt = await rpc('eth_getTransactionReceipt', [hash]); const block = await rpc('eth_getBlockByNumber', [receipt.blockNumber, false]);
        await db.query("INSERT INTO v2_indexer_blocks_fork (chain_id, stream, block_number, block_hash, parent_hash, transaction_count, canonical) VALUES ($1,'marketplace',$2,$3,$4,$5,TRUE) ON CONFLICT DO NOTHING", [profile.canonicalChainId.toString(), BigInt(block.number).toString(), block.hash.toLowerCase(), block.parentHash.toLowerCase(), block.transactions.length]);
        await db.query('INSERT INTO v2_indexer_cursors (chain_id, marketplace, cursor) VALUES ($1,$2,$3) ON CONFLICT (chain_id, marketplace) DO UPDATE SET cursor = EXCLUDED.cursor', [profile.canonicalChainId.toString(), profile.marketplace, JSON.stringify({ blockNumber: BigInt(block.number).toString(), blockHash: block.hash.toLowerCase() })]);
        return (await call(`/api/v2/transactions/${hash}?intent=${intentId}`, {}, sessions[account.address].cookie)).body;
      } });
      assert.equal(outcome.phase, 'success', action);
      assert.equal(outcome.readback.action, action);
      return outcome.readback.state;
    }
    const context = async (id) => { await index(id); return (await call(`/api/v2/jobs/${id}`)).body.data; };

    // Setup writes go straight to the contract; the exits below go through the app.
    await write(client, profile.usdc, ERC20, 'approve', [profile.marketplace, 1000n * U]);
    await write(operator, profile.usdc, ERC20, 'approve', [profile.vault, 1000n * U]);
    await write(operator, profile.vault, VAULT, 'depositStake', [40n * U]);
    await market(operator, 'registerOperator', []);
    const start = (await pub.getBlock()).timestamp;
    const criteria = keccak256(stringToHex('criteria')); const work = keccak256(stringToHex('work'));
    let next = 1;
    async function open() { await market(client, 'postJob', [10n * U, start + 5n * DAY, DAY, DAY, DAY / 2n, 1, false, criteria, criteria, false]); return next++; }
    async function assigned() {
      const jobId = await open(); const job = await readJob(jobId);
      const message = { jobId: BigInt(jobId), operator: operator.address, termsHash: job.canonicalTermsHash, validAfter: 0n, validBefore: job.applyBy, nonceEpoch: 0n, operatorNonce: 0n };
      const signature = await operator.signTypedData({ domain: applicationDomain(31337n, profile.marketplace), types: APPLICATION_TYPES, primaryType: 'Application', message });
      await market(client, 'awardJob', [BigInt(jobId), message, signature]);
      return jobId;
    }
    const version = async (id) => (await readJob(id)).stateVersion;

    await t.test('the client cancels an open job and gets the full reward back', async () => {
      const id = await open(); const before = await credit(client);
      assert.equal((await prepare(operator, id, 'cancelOpenJob')).status, 403);
      const state = await run(client, id, 'cancelOpenJob');
      assert.equal(state.status, 7);
      assert.equal(await credit(client) - before, 10n * U);
      assert.equal((await prepare(client, id, 'cancelOpenJob')).body.error, 'INVALID_STATUS');
    });

    await t.test('a settlement proposal can be withdrawn by its proposer and rejected by the other party', async () => {
      const id = await assigned(); const expiry = String((await pub.getBlock()).timestamp + DAY);
      const propose = async (account) => run(account, id, 'proposeMutual', { refund: String(4n * U), grossPayout: String(6n * U), expiry, expected: String(await version(id)) });
      await propose(operator);
      assert.equal((await context(id)).mutual.proposer, operator.address.toLowerCase());
      assert.equal((await prepare(client, id, 'revokeMutual')).status, 403);
      assert.equal((await prepare(operator, id, 'rejectMutual')).status, 403);
      await run(operator, id, 'revokeMutual');
      assert.equal((await context(id)).mutual.active, undefined);
      assert.equal((await prepare(operator, id, 'revokeMutual')).body.error, 'INVALID_STATUS');
      await propose(operator);
      await run(client, id, 'rejectMutual');
      assert.equal((await context(id)).mutual.active, undefined);
      // The M7 split: 6 of 10 USDC to the operator less the 5% fee, 4 back to the client.
      await propose(operator);
      const [clientBefore, operatorBefore] = [await credit(client), await credit(operator)];
      const mutual = (await context(id)).mutual;
      await run(client, id, 'acceptMutual', { expected: String(await version(id)), expectedRequestVersion: mutual.version });
      assert.equal(await credit(client) - clientBefore, 4n * U);
      assert.equal(await credit(operator) - operatorBefore, 5_700_000n);
    });

    const review = await assigned(); await market(operator, 'submitDelivery', [BigInt(review), work, await version(review)]);
    const dispute = await assigned(); await market(operator, 'submitDelivery', [BigInt(dispute), work, await version(dispute)]); await market(operator, 'openDispute', [BigInt(dispute), await version(dispute)]);
    const late = await assigned();

    await t.test('no exit opens before its deadline', async () => {
      for (const [id, action] of [[review, 'claimReviewTimeout'], [dispute, 'claimDisputeTimeout'], [late, 'releaseFaultReview'], [late, 'claimDeliveryTimeout']]) assert.equal((await prepare(outsider, id, action)).body.error, 'INVALID_STATUS', action);
      assert.deepEqual(['review', 'dispute', 'delivery'], [(await context(review)).timeout.next.kind, (await context(dispute)).timeout.next.kind, (await context(late)).timeout.next.kind]);
    });

    await t.test('every resolver decision is shown to the parties with its real economics', async () => {
      const wide = (value) => JSON.parse(JSON.stringify(value, (_, x) => typeof x === 'bigint' ? x.toString() : typeof x === 'number' ? String(x) : x));
      for (const [gross, fault, expected] of [[0n, true, { outcome: '1', clientCredit: '15000000', operatorNet: '0', stakeSlashed: '5000000' }], [10n * U, false, { outcome: '2', clientCredit: '0', operatorNet: '9500000', stakeSlashed: '0' }], [6n * U, false, { outcome: '3', clientCredit: '4000000', operatorNet: '5700000', stakeSlashed: '0' }]]) {
        const id = await assigned(); await market(client, 'openDispute', [BigInt(id), await version(id)]);
        const hash = await createWalletClient({ account: resolver, chain: hardhat, transport: http(node.rpcUrl) }).writeContract({ address: profile.marketplace, abi: MARKET, functionName: 'resolveDispute', args: [BigInt(id), gross, fault, criteria, work, await version(id)] });
        const receipt = await pub.waitForTransactionReceipt({ hash }); assert.equal(receipt.status, 'success');
        for (const log of receipt.logs) {
          const vault = log.address.toLowerCase() === profile.vault.toLowerCase(); if (!vault && log.address.toLowerCase() !== profile.marketplace.toLowerCase()) continue;
          const event = decodeEventLog({ abi: vault ? VAULT : MARKET, data: log.data, topics: log.topics });
          await db.query("INSERT INTO v2_indexer_events_fork(chain_id,stream,emitter,block_number,block_hash,transaction_hash,transaction_index,log_index,topics,data,decoded,event_name,canonical) VALUES($1,'canonical-range',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,true)", [profile.canonicalChainId.toString(), log.address, log.blockNumber.toString(), log.blockHash, hash, log.transactionIndex, log.logIndex, JSON.stringify(log.topics), log.data, { args: wide(event.args) }, event.eventName]);
        }
        await index(id);
        const view = await call(`/api/v2/jobs/${id}/decision-review`, {}, sessions[client.address].cookie);
        assert.equal(view.status, 200, JSON.stringify(view.body)); assert.ok(view.body.resolved, `decision ${gross} must be visible`);
        const { outcome, operatorFault, economics } = view.body.resolved;
        assert.deepEqual({ outcome, clientCredit: economics.clientCredit, operatorNet: economics.operatorNet, stakeSlashed: economics.stakeSlashed }, expected);
        assert.equal(operatorFault, fault);
      }
    });

    await t.test('a silent client cannot withhold payment for delivered work', async () => {
      await travelTo((await readJob(review)).reviewDeadline);
      assert.equal((await context(review)).timeout.reviewClaimable, true);
      const [before, stake] = [await credit(operator), await freeStake()];
      const state = await run(operator, review, 'claimReviewTimeout');
      assert.equal(state.status, 6);
      assert.equal(await credit(operator) - before, 9_500_000n);
      assert.equal(await freeStake() - stake, 5n * U);
    });

    await t.test('a missed delivery refunds the client and collateral returns after an undecided review', async () => {
      const job = await readJob(late); if ((await pub.getBlock()).timestamp < job.deliveryDeadline) await travelTo(job.deliveryDeadline);
      const before = await credit(client);
      const claimed = await run(outsider, late, 'claimDeliveryTimeout');
      assert.equal(claimed.faultReviewPending, true);
      assert.equal(await credit(client) - before, 10n * U);
      const held = (await context(late)).timeout;
      assert.deepEqual([held.next.kind, held.next.passed, held.faultReleasable], ['fault', false, false]);
      assert.equal((await prepare(operator, late, 'releaseFaultReview')).body.error, 'INVALID_STATUS');
      await travelTo((await readJob(late)).faultReviewDeadline);
      assert.equal((await context(late)).timeout.faultReleasable, true);
      const stake = await freeStake();
      const released = await run(operator, late, 'releaseFaultReview');
      assert.deepEqual([released.status, released.faultReviewPending, released.stakeReserved], [7, false, '0']);
      assert.equal(await freeStake() - stake, 5n * U);
      assert.equal((await context(late)).timeout.faultReleasable, false);
    });

    await t.test('an undecided dispute returns the reward to the client and the collateral to the operator', async () => {
      assert.equal((await context(dispute)).timeout.disputeClaimable, true);
      const [before, stake] = [await credit(client), await freeStake()];
      const state = await run(client, dispute, 'claimDisputeTimeout');
      assert.equal(state.status, 7);
      assert.equal(await credit(client) - before, 10n * U);
      assert.equal(await freeStake() - stake, 5n * U);
    });

    await t.test('the contract holds exactly the outstanding credits once every job is closed', async () => {
      const read = (name) => pub.readContract({ address: profile.marketplace, abi: MARKET, functionName: name });
      assert.equal(await read('escrowed'), 0n);
      assert.equal(await pub.readContract({ address: profile.usdc, abi: [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] }], functionName: 'balanceOf', args: [profile.marketplace] }), await read('creditsLiability'));
      assert.equal(await freeStake(), 35n * U); // 40 deposited, 5 slashed by the one fault decision
    });
  } finally {
    if (db) await db.close();
    stopIsolatedNode(node.node);
    await rm(dir, { recursive: true, force: true });
    delete globalThis.localStorage;
  }
});
