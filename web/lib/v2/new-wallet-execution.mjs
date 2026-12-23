import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  createPublicClient,
  createWalletClient,
  custom,
  decodeErrorResult,
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  keccak256,
} from 'viem';
import actionManifest from './action-manifest.json' with { type: 'json' };
import runtimeProof from './runtime-abi-proof.json' with { type: 'json' };
const ERROR_ABI = [...runtimeProof.contracts.marketplace.abi, ...runtimeProof.contracts.vault.abi].filter((item) => item.type === 'error');

const HASH = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ERC20_ABI = [{ type: 'function', name: 'allowance', stateMutability: 'view', inputs: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }], outputs: [{ type: 'uint256' }] }, { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ name: 'spender', type: 'address' }, { name: 'amount', type: 'uint256' }], outputs: [{ type: 'bool' }] }];
const PHASES = Object.freeze(['prepared', 'checking-wallet', 'simulating', 'awaiting-wallet', 'awaiting-receipt', 'awaiting-readback', 'success', 'error']);
const SAFE_ERRORS = new Set(['wallet-rejected', 'simulation-reverted', 'receipt-reverted', 'timeout', 'stale-reader', 'readback-mismatch', 'wrong-chain', 'wrong-account', 'profile-unavailable', 'expired', 'busy', 'wallet-unavailable', 'reconciliation-required', 'broadcast-uncertain', 'verification-pending', 'verification-session', 'confirmed-sync-pending', 'wallet-rpc']);
// Arc blocks are final in under a second; an hour is far beyond any real delay.
const UNOBSERVABLE_AFTER_MS = 60 * 60 * 1000;

const TARGET_BY_ACTION = Object.freeze({ postJob: 'marketplace', awardJob: 'marketplace', approve: 'marketplace', submitDelivery: 'marketplace', submitRevision: 'marketplace', requestRevision: 'marketplace', openDispute: 'marketplace', resolveDispute: 'marketplace', registerOperator: 'marketplace', withdrawCredit: 'marketplace', proposeMutual: 'marketplace', acceptMutual: 'marketplace', rejectMutual: 'marketplace', revokeMutual: 'marketplace', timeoutClaim: 'marketplace', claimOpenJobTimeout: 'marketplace', claimDeliveryTimeout: 'marketplace', claimReviewTimeout: 'marketplace', claimDisputeTimeout: 'marketplace', releaseFaultReview: 'marketplace', cancelOpenJob: 'marketplace', depositStake: 'vault', withdrawStake: 'vault' });

function fail(code, message = code) { const error = new Error(message); error.code = SAFE_ERRORS.has(code) ? code : 'wallet-execution-failed'; throw error; }
function providerOf(provider = globalThis.ethereum) { if (!provider || typeof provider.request !== 'function') fail('wallet-unavailable', 'No browser wallet provider is available.'); return provider; }
function normalize(value) { return String(value ?? '').toLowerCase(); }
function ensureAddress(value, label) { if (typeof value !== 'string' || !ADDRESS.test(value)) fail('profile-unavailable', `Invalid ${label}.`); return getAddress(value); }
function canonicalAbi() { return [...(actionManifest.contracts.marketplace?.abi || []), ...(actionManifest.contracts.vault?.abi || [])]; }
function safeCustomError(error) {
  const names = new Set(ERROR_ABI.map((item) => item.name));
  const seen = new Set();
  for (let current = error, depth = 0; current && depth < 16 && !seen.has(current); current = current.cause, depth += 1) {
    seen.add(current);
    if (names.has(current.data?.errorName)) return current.data.errorName;
    for (const data of [current.data, current.data?.data, current.details]) {
      if (typeof data !== 'string' || !/^0x[0-9a-fA-F]+$/.test(data)) continue;
      try { const decoded = decodeErrorResult({ abi: ERROR_ABI, data }); if (names.has(decoded.errorName)) return decoded.errorName; } catch {}
    }
  }
  return null;
}
function actionAbi(action) { const entries = [...(actionManifest.contracts.marketplace?.abi || []), ...(actionManifest.contracts.vault?.abi || [])]; const item = entries.find((candidate) => candidate.type === 'function' && candidate.name === action); if (!item) fail('simulation-reverted', 'Unsupported wallet action.'); return item; }
function chainDefinition(profile) { return { id: Number(profile.chainId), name: profile.name || profile.id || 'V2 chain', nativeCurrency: { name: 'Native', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [profile.rpcUrl] } } }; }
function storageKey(intent) { return `v2-wallet-intent:${intent.profileId}:${intent.chainId}:${normalize(intent.wallet)}:${intent.action}:${intent.intentId}`; }
function storageAvailable() { const store = globalThis.localStorage; return Boolean(store && typeof store.setItem === 'function' && typeof store.getItem === 'function' && typeof store.removeItem === 'function'); }
function persist(intent) { if (!storageAvailable()) fail('wallet-unavailable', 'Wallet intent storage is unavailable.'); const record = { status: intent.status || 'broadcast', hash: intent.hash ?? null, intentId: intent.intentId, profileId: intent.profileId, chainId: String(intent.chainId), wallet: intent.wallet, action: intent.action, kind: intent.kind || 'main', to: intent.to ?? null, calldataHash: intent.calldataHash ?? null, autoResume: intent.autoResume !== false, resumeAttempts: Number(intent.resumeAttempts || 0), ...(Number.isSafeInteger(intent.createdAt) ? { createdAt: intent.createdAt } : {}), ...(intent.spender ? { spender: intent.spender, requiredAmount: intent.requiredAmount } : {}), ...(intent.expected ? { expected: intent.expected } : {}) }; globalThis.localStorage.setItem(storageKey(intent), JSON.stringify(record)); return record; }
export function isDefiniteUserRejection(error) {
  const seen = new Set();
  const pending = [error];
  let inspected = 0;
  while (pending.length && inspected < 16) {
    const current = pending.shift();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    inspected += 1;
    if (current.name === 'UserRejectedRequestError' || current.code === 4001) return true;
    if (current.cause) pending.push(current.cause);
  }
  return false;
}
function clear(intent) { if (!storageAvailable()) return; globalThis.localStorage.removeItem(storageKey(intent)); }
function listIntents() { if (!storageAvailable()) return []; const found = []; for (let i = 0; i < globalThis.localStorage.length; i += 1) { const key = globalThis.localStorage.key(i); if (!key?.startsWith('v2-wallet-intent:')) continue; try { found.push(JSON.parse(globalThis.localStorage.getItem(key))); } catch { fail('reconciliation-required', 'A stored wallet intent is unreadable.'); } } return found; }
function unresolvedIntent(profile, wallet, action) { return listIntents().find((stored) => stored && stored.profileId === (profile.id || profile.name) && String(stored.chainId) === String(profile.chainId) && normalize(stored.wallet) === normalize(wallet) && stored.action === action && stored.status !== 'reconciled' && stored.status !== 'terminal' && stored.status !== 'mined'); }
// The public RPC drops old transactions, so a finished broadcast can become
// impossible to look up. Such a record may stop blocking only when the wallet has
// nothing in flight: every new action is prepared from fresh canonical state.
async function retireUnobservable(provider, stored, now = Date.now()) {
  if (Number.isSafeInteger(stored.createdAt) && now - stored.createdAt < UNOBSERVABLE_AFTER_MS) return false;
  try {
    if (stored.hash && await provider.request({ method: 'eth_getTransactionByHash', params: [stored.hash] }) !== null) return false;
    const [latest, pending] = await Promise.all(['latest', 'pending'].map((tag) => provider.request({ method: 'eth_getTransactionCount', params: [stored.wallet, tag] })));
    if (latest == null || pending == null || BigInt(latest) !== BigInt(pending)) return false;
  } catch { return false; }
  clear(stored);
  return true;
}
// Settle an older record right where it would block: from its own receipt when the
// chain still serves it, otherwise by the rule above. Never sends anything.
async function releaseSettled({ provider, publicClient, stored, profile }) {
  if (stored.hash) {
    let receipt = null;
    try { await readAndValidateCanonicalTransaction({ publicClient, stored, hash: stored.hash, profile }); receipt = await publicClient.getTransactionReceipt({ hash: stored.hash }); } catch {}
    if (receipt) { persist(receipt.status === 'success' ? { ...stored, status: 'mined' } : { ...stored, status: 'terminal', autoResume: false }); return true; }
  }
  return retireUnobservable(provider, stored);
}
function txFrom(result, wallet, profile) { const tx = result?.transaction; if (!tx || typeof tx !== 'object') return null; if (!ADDRESS.test(String(tx.to)) || typeof tx.data !== 'string' || !/^0x[0-9a-fA-F]*$/.test(tx.data)) fail('simulation-reverted', 'Prepared transaction is invalid.'); const chainId = String(tx.chainId ?? profile.chainId); if (!/^\d+$/.test(chainId) || BigInt(chainId) !== BigInt(profile.chainId)) fail('wrong-chain', 'The prepared transaction targets the wrong network.'); if (!tx.from || normalize(tx.from) !== normalize(wallet)) fail('wrong-account', 'The prepared transaction targets a different wallet.'); const target = TARGET_BY_ACTION[result.action] && profile[TARGET_BY_ACTION[result.action]]; if (!target || normalize(tx.to) !== normalize(target)) fail('simulation-reverted', 'The prepared recipient is not the canonical action target.'); const value = BigInt(String(tx.value ?? '0')); if (value !== 0n) fail('simulation-reverted', 'Wallet actions must not transfer native value.'); return { to: getAddress(tx.to), data: tx.data, value, chainId }; }
function decodedAction(result, tx) { let decoded; try { decoded = decodeFunctionData({ abi: [actionAbi(result.action)], data: tx.data }); } catch { fail('simulation-reverted', 'The prepared calldata does not match the canonical action.'); } if (decoded.functionName !== result.action) fail('simulation-reverted', 'The prepared calldata targets a different action.'); return decoded; }
function sameExpected(actual, expected) { if (!expected || typeof expected !== 'object' || !actual || typeof actual !== 'object') return false; for (const [key, value] of Object.entries(expected)) { if (value && typeof value === 'object' ? !sameExpected(actual[key], value) : normalize(actual[key]) !== normalize(value)) return false; } return true; }
function readExpiry(value) { const n = typeof value === 'number' ? value : /^\d+$/.test(String(value ?? '')) ? Number(value) : Date.parse(String(value ?? '')); if (!Number.isFinite(n) || n <= Date.now()) fail('expired', 'This prepared wallet action has expired.'); return n; }

export async function loadV2Profile() { const response = await fetch('/api/v2/profile', { credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } }); if (!response.ok) fail('profile-unavailable', 'The selected chain profile is unavailable.'); const body = await response.json(); const profile = body?.profile; if (!profile || (!profile.id && !profile.name) || !/^\d+$/.test(String(profile.chainId ?? profile.canonicalChainId)) || !profile.rpcUrl || !ADDRESS.test(profile.marketplace) || !ADDRESS.test(profile.vault) || !ADDRESS.test(profile.usdc)) fail('profile-unavailable', 'The selected chain profile is invalid.'); return { ...profile, id: profile.id || profile.name, chainId: String(profile.chainId ?? profile.canonicalChainId) }; }

async function readWallet(provider) { const [accounts, chainId] = await Promise.all([provider.request({ method: 'eth_accounts' }), provider.request({ method: 'eth_chainId' })]); return { account: accounts?.[0], chainId: BigInt(chainId) }; }
async function assertWalletContext(provider, profile, account) { const current = await readWallet(provider); if (current.chainId !== BigInt(profile.chainId)) fail('wrong-chain', 'The wallet network changed while the action was pending.'); if (!current.account || normalize(current.account) !== normalize(account)) fail('wrong-account', 'The connected wallet changed while the action was pending.'); return current; }
async function pollReceipt(publicClient, hash, timeout = 120000) { const started = Date.now(); for (;;) { try { return await publicClient.getTransactionReceipt({ hash }); } catch { if (Date.now() - started >= timeout) fail('timeout', 'Timed out waiting for the wallet receipt.'); } await new Promise((resolve) => setTimeout(resolve, 250)); } }
function clientsFor(profile, provider, account) { const chain = chainDefinition(profile); const transport = custom(provider, { retryCount: 0 }); return { publicClient: createPublicClient({ chain, transport }), walletClient: createWalletClient({ account, chain, transport }) }; }
async function finishBroadcast({ publicClient, stored, hash, profile, readback, receiptTimeoutMs, onPhase }) {
  persist({ ...stored, status: 'broadcast', hash, autoResume: true });
  onPhase?.('awaiting-receipt');
  const receipt = await pollReceipt(publicClient, hash, receiptTimeoutMs);
  if (receipt.status !== 'success') { persist({ ...stored, status: 'terminal', hash, autoResume: false }); fail('receipt-reverted', 'The wallet transaction reverted.'); }
  // The receipt proves this exact broadcast succeeded; a mined record no longer
  // blocks new actions. It is kept only until canonical readback catches up.
  persist({ ...stored, status: 'mined', hash, autoResume: true });
  if (stored.kind === 'approval') {
    const allowance = await publicClient.readContract({ address: ensureAddress(profile.usdc, 'USDC'), abi: ERC20_ABI, functionName: 'allowance', args: [getAddress(stored.wallet), getAddress(stored.spender)] });
    if (BigInt(allowance) < BigInt(stored.requiredAmount)) fail('readback-mismatch', 'The allowance approval was not confirmed.');
    clear(stored);
    return { phase: 'approval-confirmed', hash, receipt };
  }
  onPhase?.('awaiting-readback');
  let verified;
  try { verified = await waitReadback({ hash, intent: { ...stored, hash }, readback }); }
  catch (cause) {
    if (cause?.code === 'verification-session') throw cause;
    // The receipt already proved success; only the indexed view is behind.
    const error = new Error('The transaction is confirmed on chain. The page data is still updating.'); error.code = 'confirmed-sync-pending'; error.cause = cause; error.transaction = { action: stored.action, hash }; throw error;
  }
  clear(stored);
  onPhase?.('success');
  return { phase: 'success', action: stored.action, hash, receipt, readback: verified };
}
function assertReadbackIdentity(response, intent, hash) { if (!response || response.ok !== true || response.confirmed !== true || response.intentId !== intent.intentId || response.profileId == null || String(response.profileId) !== String(intent.profileId) || response.chainId == null || String(response.chainId) !== String(intent.chainId) || !response.wallet || normalize(response.wallet) !== normalize(intent.wallet) || response.action !== intent.action || !response.hash || normalize(response.hash) !== normalize(hash)) fail('readback-mismatch', 'The canonical reader did not confirm this wallet intent.'); if (!response.state || typeof response.state !== 'object' || Array.isArray(response.state)) fail('readback-mismatch', 'The canonical reader did not return chain state.'); if (intent.expected && !sameExpected(response.state, intent.expected)) fail('readback-mismatch', 'The canonical reader did not confirm the expected state.'); return response; }
async function waitReadback({ hash, intent, readback }) { try { const response = await readback(hash, intent.intentId); return assertReadbackIdentity(response, intent, hash); } catch (error) { if (error && typeof error === 'object') error.transaction = { phase: 'awaiting-readback', action: intent.action, hash }; throw error; } }

export async function resumeWalletIntent({ stored, profile, provider = globalThis.ethereum, readback = defaultReadback, receiptTimeoutMs = 120000 } = {}) { if (!stored?.intentId || !profile || stored.autoResume === false || stored.status === 'terminal' || stored.status === 'reconciled') return null; const exhausted = (stored.resumeAttempts || 0) >= 3; if (exhausted && !stored.hash) return null; const nextAttempts = Number(stored.resumeAttempts || 0) + 1; persist({ ...stored, resumeAttempts: nextAttempts, autoResume: stored.status === 'broadcast-unknown' ? false : stored.autoResume }); if (!stored.hash || stored.status === 'broadcast-unknown') fail('reconciliation-required', 'A previous wallet broadcast is unconfirmed. Reconcile it before sending another transaction.'); const walletProvider = providerOf(provider); const wallet = await readWallet(walletProvider); const chainId = BigInt(profile.chainId); if (String(stored.profileId) !== String(profile.id || profile.name) || String(stored.chainId) !== String(chainId) || normalize(wallet.account) !== normalize(stored.wallet) || wallet.chainId !== chainId) return null; const { publicClient } = clientsFor(profile, walletProvider, wallet.account); try { await readAndValidateCanonicalTransaction({ publicClient, stored, hash: stored.hash, profile }); } catch (error) { if (await retireUnobservable(walletProvider, stored)) return null; throw error; } let receipt; try { receipt = await pollReceipt(publicClient, stored.hash, receiptTimeoutMs); } catch (error) { persist({ ...stored, status: 'awaiting-receipt', hash: stored.hash, resumeAttempts: nextAttempts }); throw error; } if (receipt.status !== 'success') { persist({ ...stored, status: 'terminal', hash: stored.hash, autoResume: false, resumeAttempts: nextAttempts }); fail('receipt-reverted', 'The pending wallet transaction reverted.'); } persist({ ...stored, status: 'mined', hash: stored.hash, resumeAttempts: nextAttempts }); if (stored.kind === 'approval') { const allowance = await publicClient.readContract({ address: ensureAddress(profile.usdc, 'USDC'), abi: ERC20_ABI, functionName: 'allowance', args: [getAddress(wallet.account), getAddress(stored.spender)] }); if (BigInt(allowance) < BigInt(stored.requiredAmount)) fail('readback-mismatch', 'The allowance approval was not confirmed.'); clear(stored); return { phase: 'approval-confirmed', hash: stored.hash }; } let read; try { read = await waitReadback({ hash: stored.hash, intent: stored, readback }); } catch (error) { if (!exhausted) throw error; clear(stored); return { phase: 'confirmed-onchain', action: stored.action, hash: stored.hash }; } clear(stored); return { phase: 'success', action: stored.action, hash: stored.hash, readback: read }; }

async function readAndValidateCanonicalTransaction({ publicClient, stored, hash, profile }) {
  const canonicalTarget = TARGET_BY_ACTION[stored.action] && profile[TARGET_BY_ACTION[stored.action]];
  const expectedTarget = stored.kind === 'approval' ? profile.usdc : canonicalTarget;
  if (!canonicalTarget || !ADDRESS.test(String(expectedTarget)) || (stored.kind != null && !['main', 'approval'].includes(stored.kind)) || !ADDRESS.test(String(stored.to)) || normalize(stored.to) !== normalize(expectedTarget) || !HASH.test(String(stored.calldataHash))) fail('reconciliation-required', 'The stored transaction binding is incomplete or does not match the canonical action target.');
  if (stored.kind === 'approval') {
    try {
      const required = BigInt(stored.requiredAmount);
      if (!ADDRESS.test(String(stored.spender)) || normalize(stored.spender) !== normalize(canonicalTarget) || required <= 0n || required >= (1n << 256n) - 1n) throw new Error();
      const approvalData = encodeFunctionData({ abi: ERC20_ABI, functionName: 'approve', args: [getAddress(canonicalTarget), required] });
      if (keccak256(approvalData) !== normalize(stored.calldataHash)) throw new Error();
    } catch { fail('reconciliation-required', 'The stored approval does not match its canonical spender and amount.'); }
  }
  let transaction;
  try { transaction = await publicClient.getTransaction({ hash }); } catch { fail('reconciliation-required', 'The observed transaction could not be read. The stored intent was left unchanged.'); }
  const input = transaction?.input ?? transaction?.data;
  let valid = false;
  try {
    valid = String(stored.profileId) === String(profile.id || profile.name) && String(stored.chainId) === String(profile.chainId) && ADDRESS.test(String(stored.wallet)) && Boolean(transaction?.from) && normalize(transaction.from) === normalize(stored.wallet) && Boolean(transaction?.to) && normalize(transaction.to) === normalize(expectedTarget) && typeof input === 'string' && /^0x[0-9a-fA-F]*$/.test(input) && Boolean(stored.calldataHash) && keccak256(input) === stored.calldataHash.toLowerCase() && transaction.value != null && BigInt(transaction.value) === 0n && transaction.chainId != null && BigInt(transaction.chainId) === BigInt(profile.chainId);
  } catch {}
  if (!valid) fail('reconciliation-required', 'The observed transaction does not match the stored wallet intent.');
  return transaction;
}

export async function reconcileWalletBroadcast({ stored, observedHash, profile, provider = globalThis.ethereum, readback = defaultReadback, receiptTimeoutMs = 120000 } = {}) {
  if (!stored?.intentId || !profile || stored.status === 'terminal' || stored.status === 'reconciled') fail('reconciliation-required', 'This wallet intent cannot be reconciled.');
  if (typeof observedHash !== 'string' || !HASH.test(observedHash)) fail('reconciliation-required', 'The broadcast hash is unknown. Provide the observed transaction hash to reconcile it. It will not be deleted or resent automatically.');
  const walletProvider = providerOf(provider);
  const { publicClient } = clientsFor(profile, walletProvider, stored.wallet);
  await readAndValidateCanonicalTransaction({ publicClient, stored, hash: observedHash, profile });
  return finishBroadcast({ publicClient, stored, hash: observedHash, profile, readback, receiptTimeoutMs });
}

const EXECUTION_IN_FLIGHT = new Set();

function executionKey(result, profile, wallet = '') {
  return `${profile.id || profile.name}:${profile.chainId}:${normalize(wallet || result?.transaction?.from || '')}`;
}

export async function executeWalletAction(result, options = {}) {
  const profile = options.profile;
  const key = executionKey(result, profile || {}, result?.transaction?.from);
  if (EXECUTION_IN_FLIGHT.has(key)) fail('busy', 'A wallet action is already pending.');
  EXECUTION_IN_FLIGHT.add(key);
  try { return await executeWalletActionUnlocked(result, options); }
  finally { EXECUTION_IN_FLIGHT.delete(key); }
}

async function executeWalletActionUnlocked(result, { profile, provider = globalThis.ethereum, readback = defaultReadback, onPhase, receiptTimeoutMs = 120000 } = {}) {
  if (!result?.transaction) return result;
  if (!profile) fail('profile-unavailable', 'The chain profile is unavailable; wallet actions are disabled.');
  const intentId = result.intentId; if (typeof intentId !== 'string' || !intentId) fail('profile-unavailable', 'The prepared intent is missing its identifier.'); readExpiry(result.expiry);
  const walletProvider = providerOf(provider); onPhase?.('checking-wallet');
  const wallet = await readWallet(walletProvider); const profileChain = BigInt(profile.chainId); if (wallet.chainId !== profileChain) fail('wrong-chain', 'Switch to the selected V2 network before continuing.'); if (!wallet.account) fail('wrong-account', 'Connect the wallet before continuing.');
  const tx = txFrom(result, wallet.account, profile); const { publicClient, walletClient } = clientsFor(profile, walletProvider, wallet.account); const decoded = decodedAction(result, tx);
  for (let blocking = unresolvedIntent(profile, wallet.account, result.action); blocking; blocking = unresolvedIntent(profile, wallet.account, result.action)) {
    if (!await releaseSettled({ provider: walletProvider, publicClient, stored: blocking, profile })) fail('reconciliation-required', 'Reconcile the pending wallet transaction before sending another one.');
  }
    if (['depositStake', 'postJob'].includes(result.action) && !result.allowance) fail('simulation-reverted', `${result.action} requires exact allowance metadata.`);
  const rejectOrUncertain = (error, intent, message) => { if (isDefiniteUserRejection(error)) { clear(intent); fail('wallet-rejected', message); } persist({ ...intent, status: 'broadcast-unknown', hash: null, autoResume: false }); fail('broadcast-uncertain', 'The wallet broadcast result is unknown. Reconcile it before retrying.'); };
  if (result.allowance) {
    const allowance = result.allowance; const token = ensureAddress(allowance.token, 'USDC'); const spender = ensureAddress(allowance.spender, 'spender'); let required; try { required = BigInt(String(allowance.requiredAmount)); } catch { fail('simulation-reverted', 'The allowance request is invalid.'); } if (normalize(token) !== normalize(profile.usdc) || normalize(spender) !== normalize(tx.to) || required <= 0n || required === (1n << 256n) - 1n) fail('simulation-reverted', 'The allowance request is invalid.'); if (['depositStake', 'postJob'].includes(result.action) && BigInt(decoded.args?.[0]) !== required) fail('simulation-reverted', 'The allowance amount does not match calldata.');
    let current; try { current = await publicClient.readContract({ address: token, abi: ERC20_ABI, functionName: 'allowance', args: [getAddress(wallet.account), spender] }); } catch { fail('wallet-rpc', 'The wallet could not read the network.'); }
    if (BigInt(current) < required) { onPhase?.('simulating'); try { await publicClient.simulateContract({ address: token, abi: ERC20_ABI, functionName: 'approve', args: [spender, required], account: wallet.account }); } catch (error) { fail(/revert/i.test(String(error?.message)) ? 'simulation-reverted' : 'wallet-rpc', 'The allowance approval could not be simulated.'); } const approvalData = encodeFunctionData({ abi: ERC20_ABI, functionName: 'approve', args: [spender, required] }); const approvalIntent = { status: 'broadcast-unknown', hash: null, intentId: `${intentId}:approval`, profileId: profile.id || profile.name, chainId: String(profileChain), wallet: wallet.account, action: result.action, kind: 'approval', to: token, calldataHash: keccak256(approvalData), spender, requiredAmount: required.toString(), autoResume: true, resumeAttempts: 0, createdAt: Date.now() }; persist(approvalIntent); onPhase?.('awaiting-wallet'); let approvalHash; try { approvalHash = await walletClient.writeContract({ address: token, abi: ERC20_ABI, functionName: 'approve', args: [spender, required], account: wallet.account }); } catch (error) { rejectOrUncertain(error, approvalIntent, 'The wallet rejected the allowance approval.'); } const approvalDone = await finishBroadcast({ publicClient, stored: approvalIntent, hash: approvalHash, profile, readback, receiptTimeoutMs, onPhase }); if (approvalDone.phase !== 'approval-confirmed') fail('readback-mismatch', 'The allowance approval was not confirmed.'); await assertWalletContext(walletProvider, profile, wallet.account); readExpiry(result.expiry); }
  }
  const abiItem = actionAbi(result.action);
  onPhase?.('simulating');
  try { await publicClient.simulateContract({ address: tx.to, abi: [abiItem, ...ERROR_ABI], functionName: decoded.functionName, args: decoded.args, account: wallet.account, value: tx.value }); }
  catch (error) { const name = safeCustomError(error); const e = new Error(name || 'Simulation reverted.'); e.code = 'simulation-reverted'; e.customErrorName = name; throw e; }
  const intent = { status: 'broadcast-unknown', hash: null, intentId, profileId: profile.id || profile.name, chainId: String(profile.chainId), wallet: wallet.account, action: result.action, expected: result.expected, to: tx.to, calldataHash: keccak256(tx.data), autoResume: true, resumeAttempts: 0, createdAt: Date.now() };
  persist(intent);
  await assertWalletContext(walletProvider, profile, wallet.account); readExpiry(result.expiry);
  onPhase?.('awaiting-wallet'); let hash; try { hash = await walletClient.writeContract({ address: tx.to, abi: [abiItem], functionName: decoded.functionName, args: decoded.args, account: wallet.account, value: tx.value }); } catch (error) { rejectOrUncertain(error, intent, 'The wallet rejected this transaction.'); }
  const verified = await finishBroadcast({ publicClient, stored: intent, hash, profile, readback, receiptTimeoutMs, onPhase });
  return { ...result, ...verified };
}

async function defaultReadback(hash, intentId, { timeoutMs = 60000, intervalMs = 1000, fetcher = globalThis.fetch, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  const deadline = now() + timeoutMs;
  for (;;) {
    let response;
    let body;
    try {
      response = await fetcher(`/api/v2/transactions/${hash}?intent=${encodeURIComponent(intentId)}`, { credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(Math.max(1, Math.min(10000, deadline - now()))) });
    } catch {
      fail('verification-pending', 'Canonical verification is unavailable. The transaction may already be confirmed. Do not submit again.');
    }
    if (response?.status === 401 || response?.status === 403) fail('verification-session', 'Sign in with the original wallet to verify the submitted transaction.');
    if (response) {
      try { body = await response.json(); }
      catch { fail('readback-mismatch', 'The canonical reader returned an invalid verification response.'); }
    }
    if (response?.ok && body?.status !== 'pending') return body;
    const retryable = (response.ok && body?.status === 'pending') || (response.status === 503 && ['INDEXER_UNAVAILABLE', 'READER_UNAVAILABLE'].includes(body?.error));
    if (!retryable) fail('readback-mismatch', 'The canonical reader did not confirm this wallet intent.');
    const remaining = deadline - now();
    if (remaining <= 0) fail('verification-pending', 'The transaction is submitted but canonical verification is still pending. Do not submit again.');
    await sleep(Math.min(intervalMs, remaining));
    if (now() >= deadline) fail('verification-pending', 'The transaction is submitted but canonical verification is still pending. Do not submit again.');
  }
}

const RESUME_IN_FLIGHT = new Map();

export function useWalletExecution({ profile, readback = defaultReadback, onRefresh } = {}) {
  const [phase, setPhase] = useState('prepared');
  const [error, setError] = useState(null);
  const [value, setValue] = useState(null);
  const busy = useRef(false);
  const refreshRef = useRef(onRefresh);
  refreshRef.current = onRefresh;
  const run = useCallback(async (result) => {
    if (busy.current) { const e = new Error('Wallet action is already pending.'); e.code = 'busy'; throw e; }
    busy.current = true; setError(null); setValue(null); setPhase('prepared');
    try { const effectiveProfile = profile || await loadV2Profile(); const next = await executeWalletAction(result, { profile: effectiveProfile, readback, onPhase: setPhase }); setValue(next); onRefresh?.(); return next; }
    catch (cause) { setPhase(cause?.code || 'error'); setError(cause); if (cause?.transaction) setValue(cause.transaction); throw cause; }
    finally { busy.current = false; }
  }, [onRefresh, profile, readback]);
  useEffect(() => {
    let cancelled = false;
    if (typeof globalThis.localStorage === 'undefined' || globalThis.localStorage.length === 0) return undefined;
    const start = async () => { const effectiveProfile = profile || await loadV2Profile(); const pending = []; try { for (let i = 0; i < localStorage.length; i += 1) { const key = localStorage.key(i); if (!key?.startsWith('v2-wallet-intent:')) continue; try { const stored = JSON.parse(localStorage.getItem(key)); if (stored?.profileId === (effectiveProfile.id || effectiveProfile.name) && stored?.chainId === String(effectiveProfile.chainId) && stored?.status !== 'terminal' && stored?.status !== 'reconciled' && stored?.autoResume !== false) pending.push(stored); } catch {} } } catch {} if (pending[0]) { const resumeKey = storageKey(pending[0]); let operation = RESUME_IN_FLIGHT.get(resumeKey); if (!operation) { operation = resumeWalletIntent({ stored: pending[0], profile: effectiveProfile, readback }); RESUME_IN_FLIGHT.set(resumeKey, operation); void operation.finally(() => { if (RESUME_IN_FLIGHT.get(resumeKey) === operation) RESUME_IN_FLIGHT.delete(resumeKey); }).catch(() => {}); } const next = await operation; if (!cancelled && next) { setValue(next); setPhase(next.phase); refreshRef.current?.(); } } };
    // A background check that cannot settle an old record stays silent; it is raised
    // only if that record actually blocks the action the person asks for.
    start().catch((cause) => { if (!cancelled && cause?.code !== 'reconciliation-required') { setPhase(cause?.code || 'error'); setError(cause); if (cause?.transaction) setValue(cause.transaction); } });
    return () => { cancelled = true; };
  }, [profile, readback]);
  return { phase, pending: ['checking-wallet', 'simulating', 'awaiting-wallet', 'awaiting-receipt', 'awaiting-readback'].includes(phase), error, value, run };
}

export { PHASES, sameExpected, storageKey, defaultReadback, assertReadbackIdentity };
