import assert from 'node:assert/strict';
import test from 'node:test';
import { createV2ReadApi, MARKETPLACE } from '../lib/v2/server/api-read.mjs';

const client = '0x0000000000000000000000000000000000000011';
const operator = '0x0000000000000000000000000000000000000012';
const resolver = '0x0000000000000000000000000000000000000013';
const blockTimestamp = 1_800_000_000n;
const hash = `0x${'aa'.repeat(32)}`;

function row(status = 'inprogress') {
  return { chain_id: '5042002', marketplace: MARKETPLACE, job_id: '1', reward: '1000', status, state_version: '7', terms_hash: hash, client, operator, resolver, source_block: '100', source_hash: hash, data: { applyBy: '1799999900', deliveryDeadline: '1800000000' } };
}
function dbFor(jobRow, document = null) {
  return { query: async (sql) => {
    if (sql.includes('FROM v2_jobs')) return { rows: [jobRow] };
    if (sql.includes('FROM v2_job_documents')) return { rows: document ? [{ content: document, visibility: 'public' }] : [] };
    throw new Error(`unexpected query: ${sql}`);
  } };
}
const IDLE = { openJobClaimable: false, deliveryClaimable: false, reviewClaimable: false, disputeClaimable: false, faultReleasable: false };
function readerFor(job, mutual) {
  return () => ({ read: async () => ({ blockTimestamp, readJob: async () => job, readMutual: async () => mutual }) });
}
async function get(api, path) {
  const response = await api(new Request(`https://local.test${path}`));
  return { response, body: await response.json() };
}

test('actual numeric reader enum statuses produce canonical action context', async () => {
  for (const status of [0, 1, 2, 3, 4, 5]) {
    const canonical = { status, stateVersion: 7n, client, operator, resolver, applyBy: blockTimestamp + 100n, deliveryDeadline: blockTimestamp + 100n, reviewDeadline: blockTimestamp + 100n, repairDeadline: blockTimestamp + 100n, episodeStart: blockTimestamp - 1n, lastAdminActionAt: blockTimestamp - 1n, disputeTimeUsed: 0n };
    const api = createV2ReadApi({ db: dbFor(row()), readerFactory: readerFor(canonical, { active: false, version: 0n }) });
    const { body } = await get(api, '/api/v2/jobs/1');
    assert.equal(body.data.mutual?.proposable, true, `numeric status ${status}`);
    const { next, ...flags } = body.data.timeout;
    assert.deepEqual(flags, IDLE);
    const at = String(status === 5 ? blockTimestamp - 1n + 7n * 86400n : blockTimestamp + 100n);
    assert.deepEqual(next, { 0: { kind: 'apply', at, passed: false }, 1: { kind: 'delivery', at, passed: false }, 2: { kind: 'review', at, passed: false }, 5: { kind: 'dispute', at, passed: false } }[status]);
  }
});

test('invalid numeric enum evidence cannot advertise action context', async () => {
  for (const status of [-1, 1.5, NaN, Infinity, 9, Number.MAX_SAFE_INTEGER]) {
    const api = createV2ReadApi({ db: dbFor(row()), readerFactory: readerFor({ status, stateVersion: 7n }, { active: false, version: 0n }) });
    const { body } = await get(api, '/api/v2/jobs/1');
    assert.equal(Object.hasOwn(body.data, 'mutual'), false);
    assert.equal(Object.hasOwn(body.data, 'timeout'), false);
  }
});

test('detail exposes only a canonical, current mutual request and timeout context', async () => {
  const canonical = { status: 1n, stateVersion: 7n, client, operator, resolver, deliveryDeadline: blockTimestamp + 100n, deadlineFailureClaimed: false };
  const mutual = { active: true, version: 4n, jobStateVersion: 7n, proposer: client, expiry: blockTimestamp + 100n };
  const api = createV2ReadApi({ db: dbFor(row(), { title: 'Public title', category: 'games', tags: ['web3'] }), readerFactory: readerFor(canonical, mutual) });
  const { response, body } = await get(api, '/api/v2/jobs/1');
  assert.equal(response.status, 200);
  assert.deepEqual(body.data.document, { title: 'Public title', category: 'games', tags: ['web3'] });
  assert.deepEqual(body.data.mutual, { proposable: true, active: true, version: '4', jobStateVersion: '7', proposer: client, expiry: (blockTimestamp + 100n).toString() });
  assert.deepEqual(body.data.timeout, { ...IDLE, next: { kind: 'delivery', at: (blockTimestamp + 100n).toString(), passed: false } });
});

test('every timeout exit opens exactly at its on-chain deadline and not one second earlier', async () => {
  const base = { stateVersion: 7n, client, operator, resolver, applyBy: blockTimestamp, deliveryDeadline: blockTimestamp, reviewDeadline: blockTimestamp, correctionDeadline: blockTimestamp, episodeStart: blockTimestamp - 7n * 86400n, lastAdminActionAt: blockTimestamp - 7n * 86400n, disputeTimeUsed: 0n, deadlineFailureClaimed: false, faultReviewPending: false, faultReviewDeadline: 0n };
  const timeoutOf = async (job) => (await get(createV2ReadApi({ db: dbFor(row()), readerFactory: readerFor(job, { active: false, version: 0n }) }), '/api/v2/jobs/1')).body.data.timeout;
  for (const [status, flag, kind, early] of [[0, 'openJobClaimable', 'apply', { applyBy: blockTimestamp + 1n }], [1, 'deliveryClaimable', 'delivery', { deliveryDeadline: blockTimestamp + 1n }], [2, 'reviewClaimable', 'review', { reviewDeadline: blockTimestamp + 1n }], [5, 'disputeClaimable', 'dispute', { lastAdminActionAt: blockTimestamp - 7n * 86400n + 1n }]]) {
    assert.deepEqual(await timeoutOf({ ...base, status }), { ...IDLE, [flag]: true, next: { kind, at: blockTimestamp.toString(), passed: true } }, `status ${status} at deadline`);
    assert.deepEqual(await timeoutOf({ ...base, ...early, status }), { ...IDLE, next: { kind, at: (blockTimestamp + 1n).toString(), passed: false } }, `status ${status} before deadline`);
  }
  // A 21 day arbitration budget ends earlier than the idle window once it is used up.
  assert.equal((await timeoutOf({ ...base, status: 5, lastAdminActionAt: blockTimestamp, disputeTimeUsed: 14n * 86400n })).disputeClaimable, true);
  const held = { ...base, status: 7, deadlineFailureClaimed: true, faultReviewPending: true };
  assert.deepEqual(await timeoutOf({ ...held, faultReviewDeadline: blockTimestamp }), { ...IDLE, faultReleasable: true, next: { kind: 'fault', at: blockTimestamp.toString(), passed: true } });
  assert.equal((await timeoutOf({ ...held, faultReviewDeadline: blockTimestamp + 1n })).faultReleasable, false);
  assert.deepEqual(await timeoutOf({ ...held, faultReviewPending: false, faultReviewDeadline: blockTimestamp }), IDLE);
});

test('expired, stale, or malformed mutual evidence is not exposed as an actionable request', async () => {
  const canonical = { status: 2n, stateVersion: 8n, client, operator, reviewDeadline: blockTimestamp + 100n };
  const mutual = { active: true, version: 4n, jobStateVersion: 7n, proposer: client, expiry: blockTimestamp - 1n };
  const api = createV2ReadApi({ db: dbFor(row('submitted')), readerFactory: readerFor(canonical, mutual) });
  const { body } = await get(api, '/api/v2/jobs/1');
  assert.deepEqual(body.data.mutual, { proposable: true });
  assert.deepEqual(body.data.timeout, { ...IDLE, next: { kind: 'review', at: (blockTimestamp + 100n).toString(), passed: false } });
});

test('list maps bounded public document metadata without private document leakage', async () => {
  const document = { title: 'Card title', summary: 'Short', category: 'automation', tags: ['a', 'b'], description: 'bounded' };
  let readerCalls = 0;
  const api = createV2ReadApi({ db: dbFor(row('open'), document), readerFactory: () => { readerCalls++; throw new Error('List must not fetch live action context'); } });
  const { body } = await get(api, '/api/v2/jobs');
  assert.deepEqual(body.data.items[0].document, document);
  assert.equal(JSON.stringify(body).includes('private'), false);
  assert.equal(readerCalls, 0);
  assert.equal(Object.hasOwn(body.data.items[0], 'timeout'), false);
  assert.equal(Object.hasOwn(body.data.items[0], 'mutual'), false);
});
