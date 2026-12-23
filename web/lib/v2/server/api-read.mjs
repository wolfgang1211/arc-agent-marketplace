import { getAddress, decodeEventLog } from 'viem';
import manifest from '../action-manifest.json' with { type: 'json' };
import { ARC_TESTNET_PROFILE, assertV2Profile, toPublicV2Profile } from '../chain-profile.mjs';
import { INDEXER_CHAIN_ID, INDEXER_EVENT_SOURCES } from '../indexer-events.mjs';

const CHAIN_ID = Number(INDEXER_CHAIN_ID);
const MARKETPLACE = getAddress(INDEXER_EVENT_SOURCES.marketplace);
const VERSION = 'v2';
const BASE_PATH = '/api/v2';
const UINT256_MAX = 115792089237316195423570985008687907853269984665640564039457584007913129639935n;
const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 20;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const DECIMAL = /^(?:0|[1-9][0-9]*)$/;
const QUERY_KEYS = new Set(['limit', 'cursor']);
const MAX_URL_LENGTH = 4096;
const MAX_TOKEN_LENGTH = 256;
const JOB_COLUMNS = Object.freeze(['chain_id', 'marketplace', 'job_id', 'reward', 'status', 'state_version', 'terms_hash', 'client', 'operator', 'resolver', 'source_block', 'source_hash', 'data']);
const HEALTH_CODES = new Set(['READER_UNAVAILABLE', 'STALE_READER', 'INDEXER_GAP', 'DATABASE_UNAVAILABLE']);
class ReadApiError extends Error { constructor(code) { super(); this.code = code; } }
const fail = (code) => { throw new ReadApiError(code); };

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}
function error(code, status) { return json({ error: code }, status); }
function envelope(data) { return { source: { chainId: CHAIN_ID, marketplace: MARKETPLACE, version: VERSION }, data }; }
function text(value, fallback = null) { return value == null ? fallback : String(value); }
function own(value, key) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return undefined;
  try { const descriptor = Object.getOwnPropertyDescriptor(value, key); return descriptor && 'value' in descriptor ? descriptor.value : undefined; } catch { return undefined; }
}
function boundedString(value, max = 512) { return typeof value === 'string' && value.length <= max ? value : undefined; }
function uintString(value) { return typeof value === 'string' && DECIMAL.test(value) && value.length <= 78 && BigInt(value) <= UINT256_MAX ? value : undefined; }
function hashString(value) { return typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value) ? value.toLowerCase() : undefined; }
function publicData(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out = {};
  for (const key of ['createdAt', 'applyBy', 'deliveryDuration', 'deliveryDeadline', 'reviewDeadline', 'correctionDeadline']) { const v = uintString(own(value, key)); if (v !== undefined) out[key] = v; }
  for (const key of ['criteriaHash', 'descriptionHash']) { const v = hashString(own(value, key)); if (v !== undefined) out[key] = v; }
  for (const key of ['testJob', 'house']) { const v = own(value, key); if (typeof v === 'boolean') out[key] = v; }
  return out;
}
function publicDocument(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  for (const key of ['title', 'summary', 'description', 'category']) { const v = boundedString(own(value, key)); if (v !== undefined) out[key] = v; }
  const tags = own(value, 'tags');
  if (tags !== undefined) {
    if (!Array.isArray(tags) || tags.length > 16) return null;
    const keys = Object.keys(tags);
    if (keys.length !== tags.length || keys.some((key, index) => key !== String(index))) return null;
    out.tags = [];
    for (let index = 0; index < tags.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(tags, String(index));
      if (!descriptor || !('value' in descriptor) || boundedString(descriptor.value, 48) === undefined) return null;
      out.tags.push(descriptor.value);
    }
  }
  const criteria = own(value, 'criteria');
  if (criteria !== undefined) {
    if (!Array.isArray(criteria) || criteria.length > 32 || criteria.some((v) => boundedString(v, 1024) === undefined)) return null;
    out.criteria = criteria.map((v) => v);
  }
  return Object.keys(out).length ? out : null;
}
function job(row, document = null, actions = null) {
  const out = {
    chainId: text(row.chain_id), marketplace: text(row.marketplace), jobId: text(row.job_id),
    reward: text(row.reward), status: text(row.status), stateVersion: text(row.state_version),
    termsHash: text(row.terms_hash), client: text(row.client), operator: text(row.operator), resolver: text(row.resolver),
    sourceBlock: text(row.source_block), sourceHash: text(row.source_hash), data: publicData(row.data),
  };
  if (document) out.document = document;
  if (actions) { out.mutual = actions.mutual; out.timeout = actions.timeout; }
  return out;
}
async function canonicalActionContext(readerFactory, jobId, indexedRow) {
  if (typeof readerFactory !== 'function') return null;
  try {
    const snap = await readerFactory().read();
    if (typeof snap?.readJob !== 'function' || typeof snap?.readMutual !== 'function' || typeof snap?.blockTimestamp !== 'bigint') return null;
    const canonical = await snap.readJob(BigInt(jobId));
    const mutual = await snap.readMutual(BigInt(jobId));
    return actionContext({ ...indexedRow, ...canonical }, mutual, snap.blockTimestamp);
  } catch { return null; }
}
async function canonicalAccount(readerFactory, getHealth, profile, address) {
  if (typeof readerFactory !== 'function' || typeof getHealth !== 'function') throw new Error('reader unavailable');
  const assertHealthy = async () => {
    const health = safeHealth(await getHealth());
    if (health.status !== 'healthy' || health.stale !== false || health.gap !== null) throw new Error('reader unavailable');
  };
  await assertHealthy();
  const snap = await readerFactory().read();
  if (BigInt(snap?.chainId) !== profile.canonicalChainId || typeof snap?.blockTag !== 'string' || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(snap.blockTag) || !hashString(snap.blockHash) || typeof snap.readAccount !== 'function') throw new Error('invalid account snapshot');
  // readAccount uses the existing runtime-attested, block-pinned snapshot guard.
  // Absence from an event projection is never evidence of a zero balance.
  const raw = await snap.readAccount(address);
  if (typeof raw?.registered !== 'boolean') throw new Error('unknown registration');
  const uint = (key) => {
    const value = uintValue(raw[key]);
    if (value === null || value > UINT256_MAX) throw new Error('invalid account value');
    return value.toString();
  };
  const value = {
    address,
    operator: { stateVersion: null, registered: raw.registered, maxActiveJobs: uint('maxActiveJobs'), activeJobs: uint('activeJobs') },
    credits: { balance: uint('credits'), free: uint('freeStake'), reserved: uint('reservedStake'), stateVersion: null },
    source: { block: BigInt(snap.blockTag).toString(), hash: hashString(snap.blockHash) },
  };
  await assertHealthy();
  return value;
}
function parseQuery(url) {
  const seen = new Set();
  for (const [key] of url.searchParams) {
    if (!QUERY_KEYS.has(key) || seen.has(key)) fail('BAD_QUERY');
    seen.add(key);
  }
  let limit = DEFAULT_LIMIT;
  if (seen.has('limit')) {
    const raw = url.searchParams.get('limit');
    if (typeof raw !== 'string' || raw.length > MAX_TOKEN_LENGTH || !/^(?:[1-9][0-9]*)$/.test(raw) || Number(raw) > MAX_LIMIT) fail('BAD_QUERY');
    limit = Number(raw);
  }
  let cursor = null;
  if (seen.has('cursor')) {
    const raw = url.searchParams.get('cursor');
    if (typeof raw !== 'string' || raw.length > 78 || !DECIMAL.test(raw)) fail('BAD_QUERY');
    cursor = BigInt(raw);
    if (cursor < 1n || cursor > UINT256_MAX) fail('BAD_QUERY');
  }
  return { limit, cursor };
}
function parseId(raw) {
  if (typeof raw !== 'string' || raw.length > 78 || !DECIMAL.test(raw)) fail('BAD_ID');
  const id = BigInt(raw);
  if (id < 1n || id > UINT256_MAX) fail('BAD_ID');
  return raw;
}
function fixedContext(db, profile = ARC_TESTNET_PROFILE) {
  return [Number(profile.canonicalChainId), profile.marketplace];
}
async function publicDocumentFor(db, jobId, profile = ARC_TESTNET_PROFILE) {
  const result = await db.query('SELECT content, visibility FROM v2_job_documents WHERE chain_id = $1 AND marketplace = $2 AND job_id = $3 AND visibility = $4 ORDER BY version DESC LIMIT 1', [...fixedContext(db, profile), jobId, 'public']);
  if (!result.rows.length) return null;
  return publicDocument(result.rows[0].content);
}
function safeHealth(input) {
  const value = input && typeof input === 'object' ? input : {};
  const statusValue = own(value, 'status');
  const status = statusValue === 'healthy' || statusValue === 'degraded' || statusValue === 'unavailable' ? statusValue : 'unavailable';
  const gapValue = own(value, 'gap');
  const gap = gapValue == null ? null : Number.isSafeInteger(gapValue) && gapValue >= 0 ? gapValue : typeof gapValue === 'object' && uintString(own(gapValue, 'from')) && (own(gapValue, 'to') === null || uintString(own(gapValue, 'to'))) ? { from: own(gapValue, 'from'), to: own(gapValue, 'to'), reason: 'pending_verified_range' } : 0;
  const staleValue = own(value, 'stale');
  const stale = typeof staleValue === 'boolean' ? staleValue : true;
  const readerValue = own(value, 'reader');
  const reader = readerValue === 'available' || readerValue === 'stale' || readerValue === 'unavailable' ? readerValue : 'unavailable';
  const codeValue = own(value, 'code');
  const code = typeof codeValue === 'string' && HEALTH_CODES.has(codeValue) ? codeValue : null;
  return { status, gap, stale, reader, code };
}
function same(a, b) { return String(a).toLowerCase() === String(b).toLowerCase(); }
function uintValue(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'bigint' && value >= 0n) return value;
  if (typeof value === 'string' && /^(?:0|[1-9][0-9]*)$/.test(value)) return BigInt(value);
  return null;
}
function signedValue(value) {
  const text = String(value ?? '');
  if (/^(?:0|[1-9][0-9]*)$/.test(text)) return BigInt(text);
  if (/^-(?:0|[1-9][0-9]*)$/.test(text)) return -BigInt(text.slice(1));
  return null;
}
function actionContext(job, mutual, blockTimestamp) {
  if (typeof blockTimestamp !== 'bigint' || !job || typeof job !== 'object') return null;
  const status = uintValue(job.status); const stateVersion = uintValue(job.stateVersion);
  if (status === null || status > 8n || stateVersion === null) return null;
  const now = blockTimestamp; const deadline = (key) => uintValue(job[key]);
  let financialWindowOpen = false; let disputeDeadline = null;
  if (status === 0n) financialWindowOpen = true;
  else if (status === 1n) { const value = deadline('deliveryDeadline'); financialWindowOpen = value !== null && now < value; }
  else if (status === 2n) { const value = deadline('reviewDeadline'); financialWindowOpen = value !== null && now < value; }
  else if (status === 3n) financialWindowOpen = true;
  else if (status === 4n) { const value = deadline('repairDeadline'); financialWindowOpen = value !== null && now < value; }
  else if (status === 5n) {
    const episodeStart = deadline('episodeStart'); const used = deadline('disputeTimeUsed'); const lastAction = deadline('lastAdminActionAt');
    if (episodeStart !== null && used !== null && lastAction !== null && episodeStart + 21n * 86400n >= used) {
      const hard = episodeStart + 21n * 86400n - used; const idle = lastAction + 7n * 86400n;
      disputeDeadline = hard < idle ? hard : idle;
      financialWindowOpen = now < disputeDeadline;
    }
  }
  const party = (value) => typeof value === 'string' && ADDRESS.test(value) && !/^0x0{40}$/i.test(value);
  const proposer = mutual && party(mutual.proposer) ? mutual.proposer.toLowerCase() : null;
  const version = mutual ? uintValue(mutual.version) : null; const requestStateVersion = mutual ? uintValue(mutual.jobStateVersion) : null; const expiry = mutual ? uintValue(mutual.expiry) : null;
  const currentMutual = mutual?.active === true && version !== null && version > 0n && requestStateVersion === stateVersion && expiry !== null && now < expiry && status < 6n && financialWindowOpen && proposer !== null && (same(proposer, job.client) || same(proposer, job.operator));
  const out = { mutual: { proposable: status < 6n && financialWindowOpen }, timeout: {
    openJobClaimable: status === 0n && deadline('applyBy') !== null && now >= deadline('applyBy'),
    deliveryClaimable: status === 1n && deadline('deliveryDeadline') !== null && now >= deadline('deliveryDeadline') && job.deadlineFailureClaimed === false,
    reviewClaimable: status === 2n && deadline('reviewDeadline') !== null && now >= deadline('reviewDeadline'),
    disputeClaimable: status === 5n && disputeDeadline !== null && now >= disputeDeadline,
    faultReleasable: job.faultReviewPending === true && deadline('faultReviewDeadline') !== null && now >= deadline('faultReviewDeadline'),
  } };
  // The one clock that decides what happens next if nobody acts.
  const clock = status === 0n ? ['apply', deadline('applyBy')] : status === 1n ? ['delivery', deadline('deliveryDeadline')] : status === 2n ? ['review', deadline('reviewDeadline')] : status === 3n ? ['revision', deadline('correctionDeadline')] : status === 5n ? ['dispute', disputeDeadline] : job.faultReviewPending === true ? ['fault', deadline('faultReviewDeadline')] : null;
  if (clock && clock[1] !== null) out.timeout.next = { kind: clock[0], at: clock[1].toString(), passed: now >= clock[1] };
  if (currentMutual) out.mutual = { proposable: out.mutual.proposable, active: true, version: version.toString(), jobStateVersion: requestStateVersion.toString(), proposer, expiry: expiry.toString() };
  return out;
}
function readBalance(actual, field) {
  if (!actual || typeof actual !== 'object' || !Object.prototype.hasOwnProperty.call(actual, field)) return null;
  return uintValue(actual[field]);
}
export function proveAccountReadback(intent, actual) {
  const expected = intent?.expected;
  const pre = intent?.snapshot?.balances;
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) return null;
  if (expected.action === 'registerOperator') {
    if (actual?.registered !== true || !expected.wallet) return null;
    return { action: 'registerOperator', wallet: String(expected.wallet).toLowerCase(), registered: true };
  }
  if (!pre || typeof pre !== 'object') return null;
  const fields = ['freeStake', 'reservedStake', 'credits', 'stakeLiability', 'tokenBalance', 'creditsLiability'];
  const before = {};
  const after = {};
  for (const field of fields) {
    before[field] = uintValue(pre[field]);
    after[field] = readBalance(actual, field);
    if (before[field] === null || after[field] === null) return null;
  }
  const wallet = expected.wallet ? String(expected.wallet).toLowerCase() : null;
  if (!wallet) return null;
  const base = { action: expected.action, wallet, freeStake: after.freeStake.toString(), reservedStake: after.reservedStake.toString(), credits: after.credits.toString(), stakeLiability: after.stakeLiability.toString(), tokenBalance: after.tokenBalance.toString(), creditsLiability: after.creditsLiability.toString() };
  if (expected.action === 'depositStake') {
    const amount = uintValue(expected.stakeLiabilityDelta);
    if (amount === null || amount === 0n) return null;
    if (after.freeStake !== before.freeStake + amount || after.reservedStake !== before.reservedStake || after.stakeLiability !== before.stakeLiability + amount || after.tokenBalance !== before.tokenBalance - amount || after.credits !== before.credits || after.creditsLiability !== before.creditsLiability) return null;
    if (String(expected.freeStake) !== after.freeStake.toString() || String(expected.reservedStake) !== after.reservedStake.toString()) return null;
    return { ...base, stakeLiabilityDelta: amount.toString() };
  }
  if (expected.action === 'withdrawStake') {
    const delta = signedValue(expected.stakeLiabilityDelta);
    if (delta === null || delta >= 0n) return null;
    const amount = -delta;
    if (before.freeStake < amount) return null;
    if (after.freeStake !== before.freeStake - amount || after.reservedStake !== before.reservedStake || after.stakeLiability !== before.stakeLiability - amount || after.tokenBalance !== before.tokenBalance + amount || after.credits !== before.credits || after.creditsLiability !== before.creditsLiability) return null;
    if (String(expected.freeStake) !== after.freeStake.toString() || String(expected.walletTokenIncrease) !== amount.toString()) return null;
    return { ...base, stakeLiabilityDelta: delta.toString(), walletTokenIncrease: amount.toString() };
  }
  if (expected.action === 'withdrawCredit') {
    const amount = before.credits;
    if (amount === 0n || after.credits !== 0n || after.tokenBalance !== before.tokenBalance + amount || after.creditsLiability !== before.creditsLiability - amount || after.freeStake !== before.freeStake || after.reservedStake !== before.reservedStake || after.stakeLiability !== before.stakeLiability) return null;
    if (String(expected.walletTokenIncrease) !== amount.toString() || String(expected.liabilityDecrease) !== amount.toString() || String(expected.credits) !== '0') return null;
    return { ...base, walletTokenIncrease: amount.toString(), liabilityDecrease: amount.toString() };
  }
  return null;
}
function expectedState(intent, actual, context = {}) {
  const expected = intent.expected;
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) return null;
  if (expected.action === 'postJob') {
    if (!actual || !actual.jobId || !same(actual.client, expected.client) || !same(actual.criteriaHash, expected.criteriaHash) || !same(actual.descriptionHash, expected.descriptionHash) || !same(actual.canonicalTermsHash, expected.termsHash)) return null;
    return { action: 'postJob', jobId: String(actual.jobId), client: String(actual.client).toLowerCase(), criteriaHash: String(actual.criteriaHash).toLowerCase(), descriptionHash: String(actual.descriptionHash).toLowerCase(), termsHash: String(actual.canonicalTermsHash).toLowerCase() };
  }
  if (expected.jobId !== undefined) {
    if (!actual || String(actual.jobId) !== String(expected.jobId) || String(actual.stateVersion) !== String(expected.stateVersion) || Number(actual.status) !== Number(expected.status)) return null;
    const party = value => value == null || String(value).toLowerCase() === '0x0000000000000000000000000000000000000000' ? null : String(value).toLowerCase();
    for (const role of ['client', 'operator', 'resolver']) if (Object.hasOwn(expected, role) && party(actual[role]) !== party(expected[role])) return null;
    const state = { action: expected.action, jobId: String(actual.jobId), stateVersion: String(actual.stateVersion), status: Number(actual.status) };
    for (const role of ['client', 'operator', 'resolver']) if (Object.hasOwn(expected, role) || actual[role] != null) state[role] = party(actual[role]);
    if (expected.action === 'releaseFaultReview') {
      if (actual.faultReviewPending !== false || uintValue(actual.stakeReserved) !== 0n) return null;
      state.faultReviewPending = false; state.stakeReserved = '0';
      return state;
    }
    if (expected.deadlineFailureClaimed !== undefined || expected.faultReviewPending !== undefined) {
      if (actual.deadlineFailureClaimed !== true || actual.faultReviewPending !== true || typeof context.blockTimestamp !== 'bigint') return null;
      if (BigInt(actual.faultReviewDeadline) !== context.blockTimestamp + 7n * 86400n) return null;
      state.deadlineFailureClaimed = true; state.faultReviewPending = true; state.faultReviewDeadline = String(actual.faultReviewDeadline);
    }
    return state;
  }
  return proveAccountReadback(intent, actual);
}

export function createV2ReadApi({ db, getHealth, profile = ARC_TESTNET_PROFILE, transport, auth, readerFactory } = {}) {
  assertV2Profile(profile);
  const envelope = (data) => ({ source: { chainId: Number(profile.canonicalChainId), marketplace: profile.marketplace, version: VERSION }, data });
  if (!db || typeof db.query !== 'function') throw new TypeError('db with query() is required');
  if (getHealth !== undefined && typeof getHealth !== 'function') throw new TypeError('getHealth must be a function');
  return async function handle(request) {
    try {
      if (typeof request?.url !== 'string' || request.url.length > MAX_URL_LENGTH) return error('INVALID_QUERY', 400);
      const url = new URL(request.url);
      const parts = url.pathname.split('/').slice(1);
      if (request.method !== 'GET') return error('METHOD_NOT_ALLOWED', 405);
      if (url.pathname.endsWith('/') || url.pathname.includes('//') || url.pathname.includes('%') || parts.some((part) => part === '') || parts[0] !== 'api' || parts[1] !== 'v2') return error('NOT_FOUND', 404);
      if (parts.length === 3 && parts[2] === 'profile') return url.search ? error('INVALID_QUERY', 400) : json({ profile: toPublicV2Profile(profile) });
      if (parts.length === 4 && parts[2] === 'transactions') {
        if ([...url.searchParams.keys()].some((key) => key !== 'intent') || url.searchParams.getAll('intent').length !== 1) return error('INVALID_QUERY', 400);
        const txHash = parts[3]; const intentId = url.searchParams.get('intent');
        if (!/^0x[0-9a-fA-F]{64}$/.test(txHash) || !intentId || !/^[0-9a-f-]{36}$/i.test(intentId)) return error('INVALID_QUERY', 400);
        let found = await db.query('SELECT payload,actor_wallet FROM v2_audit_events WHERE entity_type=$1 AND entity_id=$2 ORDER BY created_at DESC LIMIT 1', ['transaction-intent', intentId]);
        let intent = found.rows[0]?.payload;
        let draftPayload = null;
        if (!intent) { found = await db.query("SELECT payload,actor_wallet FROM v2_audit_events WHERE entity_type='job-draft' AND payload->'intent'->>'intentId'=$1 ORDER BY created_at DESC LIMIT 1", [intentId]); draftPayload = found.rows[0]?.payload ?? null; intent = draftPayload?.intent; }
        if (!intent || (intent.intentId ?? intent.id) !== intentId || intent.profile !== profile.name || String(intent.chainId) !== profile.canonicalChainId.toString()) return error('NOT_FOUND', 404);
        if (!auth || typeof auth.authenticateRequest !== 'function') return error('INVALID_SESSION', 401);
        let session; try { session = await auth.authenticateRequest(request); } catch { return error('INVALID_SESSION', 401); }
        const owner = session?.session?.wallet ?? session?.wallet;
        if (!owner || !same(owner, intent.wallet)) return error('FORBIDDEN', 403);
        if (typeof transport !== 'function' || typeof readerFactory !== 'function') return error('READER_UNAVAILABLE', 503);
        let receipt; let transaction;
        try { [receipt, transaction] = await Promise.all([transport('eth_getTransactionReceipt', [txHash]), transport('eth_getTransactionByHash', [txHash])]); } catch { return error('READER_UNAVAILABLE', 503); }
        if (!receipt || !transaction) return json({ status: 'pending', intentId, profile: profile.name }, 200);
        const bound = intent.transaction ?? intent;
        if (String(transaction.from).toLowerCase() !== String(bound.from ?? intent.wallet).toLowerCase() || String(transaction.to).toLowerCase() !== String(bound.to ?? intent.to).toLowerCase() || BigInt(transaction.value ?? '0x0') !== BigInt(bound.value ?? '0') || String(transaction.input ?? transaction.data).toLowerCase() !== String(bound.data ?? intent.data).toLowerCase()) return error('INTENT_MISMATCH', 409);
        if (transaction.chainId == null || (String(transaction.chainId).toLowerCase() !== `0x${profile.canonicalChainId.toString(16)}` && BigInt(transaction.chainId) !== profile.canonicalChainId)) return error('INTENT_MISMATCH', 409);
        if (String(receipt.to).toLowerCase() !== String(bound.to ?? intent.to).toLowerCase() || String(receipt.from).toLowerCase() !== String(bound.from ?? intent.wallet).toLowerCase() || String(receipt.transactionHash).toLowerCase() !== txHash.toLowerCase() || String(receipt.blockHash).length !== 66) return error('INTENT_MISMATCH', 409);
        if (String(receipt.status).toLowerCase() !== '0x1' && String(receipt.status).toLowerCase() !== 'success') return json({ status: 'reverted', intentId }, 200);
        const h = safeHealth(await (getHealth ? getHealth() : {}));
        if (h.status !== 'healthy' || h.stale !== false || h.gap !== null) return error('INDEXER_UNAVAILABLE', 503);
        const canonical = await db.query("SELECT block_hash FROM v2_indexer_blocks_fork WHERE chain_id=$1 AND stream='marketplace' AND block_number=$2 AND block_hash=$3 AND canonical=TRUE", [profile.canonicalChainId.toString(), BigInt(receipt.blockNumber), String(receipt.blockHash).toLowerCase()]);
        const cursor = await db.query('SELECT cursor FROM v2_indexer_cursors WHERE chain_id=$1 AND marketplace=$2', [profile.canonicalChainId.toString(), profile.marketplace]);
        let indexedCursor = cursor.rows[0]?.cursor;
        if (typeof indexedCursor === 'string') { try { indexedCursor = JSON.parse(indexedCursor); } catch { return error('INDEXER_UNAVAILABLE', 503); } }
        const cursorBlock = indexedCursor?.blockNumber ?? indexedCursor?.block_number;
        if (!canonical.rows.length || cursorBlock == null || BigInt(cursorBlock) < BigInt(receipt.blockNumber)) return error('INDEXER_UNAVAILABLE', 503);
        const snap = await readerFactory({ toBlockTag: `0x${BigInt(receipt.blockNumber).toString(16)}` }).read();
        if (BigInt(snap.chainId) !== profile.canonicalChainId || String(snap.blockHash).toLowerCase() !== String(receipt.blockHash).toLowerCase()) return error('READER_MISMATCH', 503);
        let actual;
        if (intent.action === 'postJob') {
          const item = (receipt.logs ?? []).find((log) => String(log.address).toLowerCase() === profile.marketplace.toLowerCase());
          if (!item) return error('READBACK_MISMATCH', 409);
          try { const decoded = decodeEventLog({ abi: [...manifest.contracts.marketplace.abi, ...(manifest.contracts.marketplace.events ?? [])], data: item.data, topics: item.topics }); if (decoded.eventName !== 'JobPosted') return error('READBACK_MISMATCH', 409); const a = decoded.args ?? {}; actual = { jobId: a.id ?? a.jobId, client: a.client ?? a.owner ?? intent.wallet, criteriaHash: a.criteriaHash, descriptionHash: a.descriptionHash }; } catch { return error('READBACK_MISMATCH', 409); }
          if (!actual.jobId || typeof snap.readJob !== 'function') return error('READBACK_MISMATCH', 409);
          const job = await snap.readJob(BigInt(actual.jobId)); actual = { ...actual, ...job, jobId: String(actual.jobId) };
        } else if (intent.expected?.jobId !== undefined) { if (typeof snap.readJob !== 'function') return error('READER_UNAVAILABLE', 503); actual = { ...(await snap.readJob(BigInt(intent.expected.jobId))), jobId: String(intent.expected.jobId) }; }
        else if (typeof snap.readAccount === 'function') actual = await snap.readAccount(intent.wallet);
        else return error('READER_UNAVAILABLE', 503);
        const state = expectedState(intent, actual, { blockTimestamp: snap.blockTimestamp });
        if (!state) return error('READBACK_MISMATCH', 409);
        if (intent.action === 'postJob') {
          const document = draftPayload?.document;
          const visibility = draftPayload?.public === true ? 'public' : 'private';
          if (!document || typeof document !== 'object' || Array.isArray(document)) return error('READBACK_MISMATCH', 409);
          const jobId = String(state.jobId);
          await db.transaction(async (tx) => {
            const existing = await tx.query('SELECT id, content_hash, content, visibility FROM v2_job_documents WHERE chain_id=$1 AND marketplace=$2 AND job_id=$3 ORDER BY version DESC LIMIT 1 FOR UPDATE', [profile.canonicalChainId.toString(), profile.marketplace, jobId]);
            if (existing.rows.length) {
              const row = existing.rows[0];
              if (String(row.content_hash).toLowerCase() !== String(intent.draftHash ?? '').toLowerCase() && JSON.stringify(row.content) !== JSON.stringify(document)) throw new ReadApiError('READBACK_MISMATCH');
              return;
            }
            await tx.query('INSERT INTO v2_job_documents(id,chain_id,marketplace,job_id,version,content_hash,content,visibility) VALUES($1,$2,$3,$4,1,$5,$6,$7)', [`${intent.draftHash ?? intentId}:${jobId}`, profile.canonicalChainId.toString(), profile.marketplace, jobId, intent.draftHash ?? intentId, document, visibility]);
          });
        }
        return json({ ok: true, intentId, confirmed: true, hash: txHash.toLowerCase(), profileId: profile.name, chainId: profile.canonicalChainId.toString(), wallet: intent.wallet, action: intent.action, expected: intent.expected, state });
      }
      const query = parseQuery(url);
      const ctx = fixedContext(db, profile);
      if (parts.length === 3 && parts[2] === 'health') {
        let health = {};
        try { health = getHealth ? await getHealth() : {}; } catch { health = {}; }
        return json(envelope(safeHealth(health)));
      }
      if (parts.length === 3 && parts[2] === 'jobs') {
        const { limit, cursor } = query;
        const params = [...ctx];
        let where = 'chain_id = $1 AND marketplace = $2';
        if (cursor !== null) { params.push(cursor.toString()); where += ` AND job_id > $${params.length}`; }
        params.push(limit + 1);
        const result = await db.query(`SELECT ${JOB_COLUMNS.join(', ')} FROM v2_jobs WHERE ${where} ORDER BY job_id ASC LIMIT $${params.length}`, params);
        const hasMore = result.rows.length > limit;
        const rows = hasMore ? result.rows.slice(0, limit) : result.rows;
        const items = [];
        // Lists use the indexed read model only. Fresh canonical checks remain on
        // detail/action preflight paths; never multiply RPC snapshots by list length.
        for (const row of rows) items.push(job(row, await publicDocumentFor(db, text(row.job_id), profile)));
        return json(envelope({ items, nextCursor: hasMore ? text(rows.at(-1)?.job_id) : null, count: items.length }));
      }
      if (parts.length === 4 && parts[2] === 'jobs') {
        const id = parseId(parts[3]);
        const result = await db.query(`SELECT ${JOB_COLUMNS.join(', ')} FROM v2_jobs WHERE chain_id = $1 AND marketplace = $2 AND job_id = $3`, [...ctx, id]);
        if (!result.rows.length) return error('NOT_FOUND', 404);
        const row = result.rows[0];
        return json(envelope(job(row, await publicDocumentFor(db, id, profile), await canonicalActionContext(readerFactory, id, row))));
      }
      if ((parts.length === 4 || (parts.length === 5 && parts[4] === 'canonical')) && parts[2] === 'accounts') {
        if (typeof parts[3] !== 'string' || parts[3].length !== 42 || !ADDRESS.test(parts[3])) fail('BAD_ADDRESS');
        let address;
        try { address = getAddress(parts[3]); } catch { fail('BAD_ADDRESS'); }
        if (parts.length === 5) {
          if (url.search) return error('INVALID_QUERY', 400);
          try { return json(envelope(await canonicalAccount(readerFactory, getHealth, profile, address))); }
          catch { return error('READER_UNAVAILABLE', 503); }
        }
        const [operator, credit] = await Promise.all([
          db.query('SELECT data, state_version FROM v2_operator_projection WHERE chain_id = $1 AND marketplace = $2 AND operator = $3', [...ctx, address]),
          db.query('SELECT balance, data, state_version FROM v2_credit_projection WHERE chain_id = $1 AND marketplace = $2 AND wallet = $3', [...ctx, address]),
        ]);
        const op = operator.rows[0] ?? null;
        const cr = credit.rows[0] ?? null;
        const od = op?.data && typeof op.data === 'object' && !Array.isArray(op.data) ? op.data : {};
        const cd = cr?.data && typeof cr.data === 'object' && !Array.isArray(cr.data) ? cr.data : {};
        const value = {
          address, operator: op ? { stateVersion: text(op.state_version), registered: typeof od.registered === 'boolean' ? od.registered : null, maxActiveJobs: text(od.maxActiveJobs), activeJobs: text(od.activeJobs) } : null,
          credits: cr ? { balance: text(cr.balance), free: text(cd.freeStake), reserved: text(cd.reservedStake), stateVersion: text(cr.state_version) } : null,
          source: cr || op ? { block: null, hash: null } : null,
        };
        return json(envelope(value));
      }
      return error('NOT_FOUND', 404);
    } catch (e) {
      const code = own(e, 'code');
      if (code === 'BAD_QUERY') return error('INVALID_QUERY', 400);
      if (code === 'BAD_ID') return error('INVALID_JOB_ID', 400);
      if (code === 'BAD_ADDRESS') return error('INVALID_ADDRESS', 400);
      return error('INTERNAL_ERROR', 500);
    }
  };
}

export { CHAIN_ID, MARKETPLACE, UINT256_MAX, expectedState };
