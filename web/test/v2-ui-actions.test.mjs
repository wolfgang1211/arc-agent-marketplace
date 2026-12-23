import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { encodeFunctionData } from 'viem';
import manifest from '../lib/v2/action-manifest.json' with { type: 'json' };
import { AccountActionPanel, ApplicationPanel, DeliveryPanel, JobActionPanel, ResolverActionPanel, availableActions, documentHash, jobRole, uintString, hashString, stableIdempotencyKey } from '../app/v2/_components/action-panels.js';
import { categoryLabel, normalizeCriteria, normalizeTags, durationToSeconds, normalizeCategory, JOB_CATEGORIES, formatRelativeDate, formatUtcDate, usdcToUnits, unitsToUsdc, utcDateToSeconds } from '../lib/v2/ui-actions.mjs';
import { isDefiniteUserRejection } from '../lib/v2/new-wallet-execution.mjs';

const session = { authenticated: true, wallet: '0x1111111111111111111111111111111111111111', csrf: 'csrf' };
const health = { data: { status: 'healthy', stale: false, gap: null } };
globalThis.ethereum = { selectedAddress: session.wallet, request: async ({ method }) => method === 'eth_accounts' ? [session.wallet] : [session.wallet] };
const job = { jobId: '7', stateVersion: '3', reward: '1000000', status: '5', client: '0x2222222222222222222222222222222222222222', resolver: session.wallet, termsHash: `0x${'a'.repeat(64)}` };

function findButton(renderer, label) { return renderer.root.findAllByType('button').find((node) => String(node.children.join('')) === label); }

test('cancel prepares cancelOpenJob with the canonical version for the client of an open job', async () => {
  const originalFetch = globalThis.fetch;
  let submitted;
  globalThis.fetch = async (_url, init) => { submitted = JSON.parse(init.body); return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }); };
  let renderer;
  try {
    await act(async () => { renderer = TestRenderer.create(React.createElement(JobActionPanel, { job: { ...job, status: '0', client: session.wallet, operator: null }, session, health })); });
    const cancel = findButton(renderer, 'Cancel job and refund');
    assert.equal(cancel.props.disabled, false);
    await act(async () => cancel.props.onClick());
    assert.deepEqual(submitted, { action: 'cancelOpenJob', params: { expected: '3' } });
  } finally { renderer?.unmount(); globalThis.fetch = originalFetch; }
});

test('strict uint and hash serializers preserve canonical strings', () => {
  assert.equal(uintString('0'), '0');
  assert.throws(() => uintString('000'), /whole-number/);
  assert.throws(() => uintString('1.0'));
  assert.throws(() => uintString('0', { allowZero: false }));
  assert.equal(hashString(`0x${'A'.repeat(64)}`), `0x${'a'.repeat(64)}`);
  assert.throws(() => hashString('0x12'));
  assert.match(stableIdempotencyKey('test'), /^test-/);
});

test('unknown API errors and local validation use a fixed safe fallback', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: 'UNKNOWN_ERROR_CODE secret-token-url' }), { status: 500, headers: { 'content-type': 'application/json' } });
  try {
    const renderer = TestRenderer.create(React.createElement(DeliveryPanel, { job: { ...job, status: '1', operator: session.wallet }, session, health }));
    await act(async () => {});
    const rendered = JSON.stringify(renderer.toJSON());
    assert.match(rendered, /The action could not be prepared\./);
    assert.doesNotMatch(rendered, /secret-token-url|UNKNOWN_ERROR_CODE/);
    renderer.unmount();

    const invalid = TestRenderer.create(React.createElement(ResolverActionPanel, { job:{...job, status:'5',resolver:session.wallet,client:'0x4444444444444444444444444444444444444444',operator:'0x5555555555555555555555555555555555555555'}, session, health }));
    await act(async()=>{});
    await act(async () => invalid.root.findByType('form').props.onSubmit({ preventDefault() {} }));
    const invalidRendered = JSON.stringify(invalid.toJSON());
    assert.match(invalidRendered, /The action could not be prepared\./);
    assert.doesNotMatch(invalidRendered, /Enter a 32-byte hex hash|Error:/);
    invalid.unmount();
  } finally { globalThis.fetch = originalFetch; }
});

test('openDispute derives the canonical expected version without a user field', async () => {
  const originalFetch = globalThis.fetch;
  let submitted;
  globalThis.fetch = async (_url, init) => { submitted = JSON.parse(init.body); return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }); };
  let renderer;
  try {
    renderer = TestRenderer.create(React.createElement(JobActionPanel, { job: { ...job, status: '1', operator: session.wallet }, session, health }));
    await act(async () => findButton(renderer, 'Open dispute').props.onClick());
    assert.equal(submitted.action, 'openDispute');
    assert.equal(submitted.params.expected, '3');
    assert.equal(renderer.root.findAllByType('input').some(node => /expected|stateVersion/i.test(node.props.name || '')), false);
  } finally { renderer?.unmount(); globalThis.fetch = originalFetch; }
});

test('role/status matrix exposes only canonical actions', () => {
  const client = '0x2222222222222222222222222222222222222222';
  const operator = session.wallet;
  const resolver = '0x3333333333333333333333333333333333333333';
  const cases = [
    ['client open', { client, operator: null, resolver, status: 0 }, client, ['awardJob', 'cancelOpenJob'] ],
    ['operator delivery', { client, operator, resolver, status: 1 }, operator, ['submitDelivery', 'openDispute']],
    ['client submitted', { client, operator, resolver, status: 2 }, client, ['approve', 'requestRevision', 'openDispute']],
    ['operator revision', { client, operator, resolver, status: 3 }, operator, ['submitRevision', 'openDispute']],
    ['resolver dispute', { client, operator, resolver, status: 5 }, resolver, ['resolveDispute']],
    ['wrong wallet', { client, operator, resolver, status: 1 }, '0x4444444444444444444444444444444444444444', []],
    ['outsider delivery timeout', { client, operator, resolver, status: 1, timeout: { deliveryClaimable: true } }, '0x4444444444444444444444444444444444444444', ['claimDeliveryTimeout']],
    ['operator delivery timeout', { client, operator, resolver, status: 1, timeout: { deliveryClaimable: true } }, operator, ['claimDeliveryTimeout']],
    ['client open expired', { client, operator: null, resolver, status: 0, timeout: { openJobClaimable: true } }, client, ['claimOpenJobTimeout']],
    ['operator review over', { client, operator, resolver, status: 2, timeout: { reviewClaimable: true } }, operator, ['claimReviewTimeout']],
    ['client review over', { client, operator, resolver, status: 2, timeout: { reviewClaimable: true } }, client, ['claimReviewTimeout']],
    ['client undecided dispute', { client, operator, resolver, status: 5, timeout: { disputeClaimable: true } }, client, ['claimDisputeTimeout']],
    ['resolver too late', { client, operator, resolver, status: 5, timeout: { disputeClaimable: true } }, resolver, ['claimDisputeTimeout']],
    ['operator collateral review over', { client, operator, resolver, status: 7, timeout: { faultReleasable: true } }, operator, ['releaseFaultReview']],
    ['operator collateral review running', { client, operator, resolver, status: 7, timeout: { faultReleasable: false } }, operator, []],
    ['proposer can only withdraw', { client, operator, resolver, status: 1, mutual: { proposable: true, active: true, version: '1', proposer: operator } }, operator, ['submitDelivery', 'openDispute', 'proposeMutual', 'revokeMutual']],
    ['counterparty can only answer', { client, operator, resolver, status: 1, mutual: { proposable: true, active: true, version: '1', proposer: operator } }, client, ['openDispute', 'proposeMutual', 'acceptMutual', 'rejectMutual']],
  ];
  for (const [label, value, wallet, expected] of cases) { assert.deepEqual(availableActions(value, wallet), expected, label); }
  assert.equal(jobRole({ client, operator, resolver }, client), 'client');
  assert.equal(jobRole({ client, operator, resolver }, operator), 'operator');
});

test('draft helpers preserve canonical document terms and human inputs', () => {
  assert.deepEqual(normalizeCriteria('  first  \n\n second\n'), ['first', 'second']);
  assert.deepEqual(normalizeTags('game, frontend, game'), ['game', 'frontend', 'game']);
  assert.equal(durationToSeconds('2', 'hours'), '7200');
  assert.equal(durationToSeconds('1.5', 'days'), '129600');
  assert.throws(() => durationToSeconds('1.1', 'minutes'));
  assert.equal(usdcToUnits('1.25'), '1250000');
  assert.equal(utcDateToSeconds('2026-01-01T00:00'), '1767225600');
  assert.equal(documentHash(['first', 'second']), documentHash(['first', 'second']));
  assert.throws(() => usdcToUnits('1.0000001'));
});

test('USDC display and wire conversions preserve exact fractional and large amounts', () => {
  for (const amount of ['0', '0.000001', '1', '25.123456', '1000000000000000000000000.123456']) assert.equal(unitsToUsdc(usdcToUnits(amount)), amount);
  assert.equal(unitsToUsdc('100000000'), '100');
  assert.throws(() => unitsToUsdc('-1'));
});

test('mutual proposal converts human USDC amounts and UTC expiry to canonical params', async () => {
  const originalFetch = globalThis.fetch;
  let submitted;
  globalThis.fetch = async (_url, init) => { submitted = JSON.parse(init.body); return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }); };
  let renderer;
  try {
    renderer = TestRenderer.create(React.createElement(JobActionPanel, { job: { ...job, status: '1', client: session.wallet, operator: '0x3333333333333333333333333333333333333333', resolver: '0x4444444444444444444444444444444444444444', mutual: { proposable: true } }, session, health }));

    for (const [name, value] of [['mutualRefund', '0.25'], ['grossPayout', '0.75'], ['mutualExpiry', '2026-12-15T17:00']]) await act(async () => renderer.root.findAllByType('input').find(input => input.props.name === name).props.onChange({ target: { value } }));
    await act(async () => findButton(renderer, 'Propose settlement').props.onClick());
    assert.deepEqual({ ...submitted.params, expiry: 'DATE' }, { refund: '250000', grossPayout: '750000', expiry: 'DATE', expected: '3' });
    assert.equal(new Date(Number(submitted.params.expiry) * 1000).toISOString(), '2026-12-15T17:00:00.000Z');
  } finally { renderer?.unmount(); globalThis.fetch = originalFetch; }
});

test('account actions are disabled fail-closed without session or healthy reader', () => {
  const renderer = TestRenderer.create(React.createElement(AccountActionPanel, { account: null, session: null, health: null }));
  assert.equal(renderer.root.findAllByType('button').every((node) => node.props.disabled), true);
  renderer.unmount();
  const stale = TestRenderer.create(React.createElement(AccountActionPanel, { account: null, session, health: { data: { status: 'healthy', stale: true, gap: null } } }));
  assert.equal(stale.root.findAllByType('button').every((node) => node.props.disabled), true);
});

test('resolver serializes explicit false operatorFault only after read-only preview and explicit confirmation', async () => {
 const calls=[],old=globalThis.fetch,ctx={jobId:'7',stateVersion:'3',block:'100',blockHash:'0x'+'ab'.repeat(32)};
 globalThis.fetch=async(path,opt)=>{if(!opt||opt.method==='GET')return new Response(JSON.stringify({context:ctx}),{status:200});const body=JSON.parse(opt.body);calls.push(body);return new Response(JSON.stringify(path.endsWith('decision-review')?{context:ctx,previewBinding:ctx,preview:{refund:'0',grossPayout:'1000000',fee:'50000',operatorNet:'950000',clientCredit:'0',treasuryCredit:'50000',stakeReleased:'5000000',stakeSlashed:'0',releaseRecipient:job.operator,slashRecipient:null,conservation:{totalBefore:'6000000',totalAfter:'6000000'}}}:{action:'resolveDispute',transaction:null,onchainStatus:'not_submitted'}),{status:200});};let renderer;
 try{await act(async()=>{renderer=TestRenderer.create(React.createElement(ResolverActionPanel,{job:{...job,jobId:'7',client:'0x4444444444444444444444444444444444444444',operator:'0x5555555555555555555555555555555555555555',resolver:session.wallet,status:'5'},session,health}));});
 for(const input of renderer.root.findAllByType('input').filter(i=>i.props.type!=='checkbox'))await act(async()=>input.props.onChange({target:{value:input.props.name==='grossPayout'?'1':'Evidence URL'}}));
 await act(async()=>renderer.root.findByType('textarea').props.onChange({target:{value:'Accepted the work'}}));
 await act(async()=>renderer.root.findByType('form').props.onSubmit({preventDefault(){}}));assert.equal(calls.length,1);assert.equal(calls[0].operatorFault,false);assert.equal(calls[0].grossPayout,'1000000');assert(!calls[0].action);
 await act(async()=>findButton(renderer,'Confirm resolution').props.onClick());assert.equal(calls.length,2);assert.equal(calls[1].action,'resolveDispute');assert.equal(calls[1].params.operatorFault,false);assert.equal(calls[1].params.grossPayout,'1000000');assert.equal(calls[1].params.expected,'3');assert.equal(calls[1].params.reasonHash.length,66);assert.equal(calls[1].params.evidenceHash.length,66);
 }finally{if(renderer)await act(async()=>renderer.unmount());globalThis.fetch=old;}
});

test('job action panel renders no wallet signing or transaction submission path', () => {
  const renderer = TestRenderer.create(React.createElement(JobActionPanel, { job, session, health }));
  const text = renderer.toJSON();
  const serialized = JSON.stringify(text);
  assert.match(serialized, /Available to the|No action is available/);
  assert.doesNotMatch(serialized, /eth_sendTransaction|eth_signTransaction|sendRawTransaction/);
});

test('zero-address operator is unassigned and award uses the private application API shape', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (path, options) => {
    calls.push({ path, body: options?.body ? JSON.parse(options.body) : null });
    if (options?.method === 'POST') return new Response(JSON.stringify({ action: 'awardJob', onchainStatus: 'not_submitted' }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ items: [{ id: 'app-1', jobId: '7', payload: { jobId: '7', operator: session.wallet }, signature: `0x${'11'.repeat(65)}` }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const openJob = { ...job, status: '0', operator: '0x0000000000000000000000000000000000000000', client: session.wallet };
  try {
    assert.deepEqual(availableActions(openJob, session.wallet), ['awardJob', 'cancelOpenJob']);
    assert.equal(jobRole(openJob, session.wallet), 'client');
    const renderer = TestRenderer.create(React.createElement(ApplicationPanel, { job: openJob, session, health }));
    await act(async () => findButton(renderer, 'Load applications').props.onClick());
    await act(async () => renderer.root.findAllByType('button').find((node) => node.props.className === 'v2-list-item' && String(node.children.join('')).includes('No pitch provided')).props.onClick());
    await act(async () => findButton(renderer, 'Award job').props.onClick());
    assert.equal(calls[0].path, '/api/v2/jobs/7/applications');
    assert.equal(calls[1].path, '/api/v2/jobs/7/preflight');
    assert.deepEqual(calls[1].body, { action: 'awardJob', params: { expected: '3' }, application: { jobId: '7', operator: session.wallet }, signature: `0x${'11'.repeat(65)}` });
  } finally { globalThis.fetch = originalFetch; }
});

test('open applications are visible to an authenticated prospective operator', () => {
  const openJob = { ...job, status: '0', operator: '0x0000000000000000000000000000000000000000', client: '0x2222222222222222222222222222222222222222', resolver: '0x3333333333333333333333333333333333333333' };
  const renderer = TestRenderer.create(React.createElement(ApplicationPanel, { job: openJob, session, health }));
  assert.equal(findButton(renderer, 'Apply').props.disabled, false);
  assert.equal(renderer.root.findByProps({ 'data-testid': 'application-form' }).props['data-action'], 'application');
  renderer.unmount();
});

test('approve action supplies the canonical job version without an input', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_path, options) => { calls.push(JSON.parse(options.body)); return new Response(JSON.stringify({ action: 'approve', onchainStatus: 'not_submitted' }), { status: 200, headers: { 'content-type': 'application/json' } }); };
  try {
    const clientSession = { ...session, wallet: '0x2222222222222222222222222222222222222222' };
    const renderer = TestRenderer.create(React.createElement(JobActionPanel, { job: { ...job, status: '2', client: clientSession.wallet, operator: session.wallet }, session: clientSession, health }));
    await act(async () => findButton(renderer, 'Approve').props.onClick());
    assert.deepEqual(calls[0].params, { expected: '3' });
    assert.equal(renderer.root.findAllByType('input').some((node) => String(node.props.name || '').includes('expected')), false);
  } finally { globalThis.fetch = originalFetch; }
});

test('account registration reads nested operator.registered and posts an account action', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_path, options) => { calls.push(JSON.parse(options.body)); return new Response(JSON.stringify({ action: 'registerOperator', onchainStatus: 'not_submitted' }), { status: 200, headers: { 'content-type': 'application/json' } }); };
  try {
    const renderer = TestRenderer.create(React.createElement(AccountActionPanel, { account: { operator: { registered: false } }, session, health }));
    await act(async () => findButton(renderer, 'Register operator').props.onClick());
    assert.deepEqual(calls, [{ action: 'registerOperator', params: {} }]);
    renderer.unmount();
    const registered = TestRenderer.create(React.createElement(AccountActionPanel, { account: { operator: { registered: true } }, session, health }));
    assert.equal(findButton(registered, 'Register operator').props.disabled, true);
    registered.unmount();
    const malformed = TestRenderer.create(React.createElement(AccountActionPanel, { account: { operator: {} }, session, health }));
    assert.equal(findButton(malformed, 'Register operator').props.disabled, true);
  } finally { globalThis.fetch = originalFetch; }
});

test('repeated account action with unchanged params requests a fresh preflight', async () => {
  const originalFetch = globalThis.fetch;
  let preflights = 0;
  globalThis.fetch = async () => { preflights += 1; return new Response(JSON.stringify({ action: 'withdrawCredit', transaction: null, onchainStatus: 'not_submitted' }), { status: 200, headers: { 'content-type': 'application/json' } }); };
  try {
    const renderer = TestRenderer.create(React.createElement(AccountActionPanel, { account: { operator: { registered: true } }, session, health }));
    const button = findButton(renderer, 'Withdraw payment');
    await act(async () => button.props.onClick());
    await act(async () => findButton(renderer, 'Withdraw payment').props.onClick());
    assert.equal(preflights, 2);
    renderer.unmount();
  } finally { globalThis.fetch = originalFetch; }
});

test('delivery version is derived from private reader data and revision increments monotonically', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (path, options) => {
    calls.push({ path, body: options?.body ? JSON.parse(options.body) : null });
    if (options?.method === 'POST') return new Response(JSON.stringify({ delivery: { version: '2' } }), { status: 201, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ items: [{ id: 'd1', jobId: '7', version: '1', content: { result: 'one' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const operatorJob = { ...job, status: '3', operator: session.wallet };
  try {
    const renderer = TestRenderer.create(React.createElement(DeliveryPanel, { job: operatorJob, session, health }));
    await act(async () => {});
    const inputs = renderer.root.findAllByType('input');
    assert.equal(inputs.find((node) => node.props.name === 'version').props.value, '2');
    const select = renderer.root.findByType('select');
    assert.equal(select.props.value, 'revision');
    const textarea = renderer.root.findByType('textarea');
    await act(async () => textarea.props.onChange({ target: { value: '{"result":"two"}' } }));
    await act(async () => renderer.root.findByType('form').props.onSubmit({ preventDefault() {} }));
    assert.deepEqual(calls[0], { path: '/api/v2/jobs/7/deliveries', body: null });
    assert.equal(calls[1].path, '/api/v2/jobs/7/deliveries');
    assert.deepEqual(calls[1].body, { kind: 'revision', revision: true, version: '2', content: { result: 'two' } });
  } finally { globalThis.fetch = originalFetch; }
});



test('chip inputs serialize category and tags and keep keyboard edits out of form submit', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ policy: { minReward: '1', feeBps: '100' }, source: {}, client: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
  const { JobCreationForm } = await import('../app/v2/_components/action-panels.js');
  let renderer;
  try {
    renderer = TestRenderer.create(React.createElement(JobCreationForm, { session, health }));
    await act(async () => {});
    const tags = renderer.root.findByProps({ 'data-testid': 'tags' });
    await act(async () => tags.props.onChange({ target: { value: 'mobile,' } }));
    await act(async () => tags.props.onKeyDown({ key: 'Enter', preventDefault() {} }));
    const category = renderer.root.findByProps({ 'data-testid': 'category' });
    assert.equal(category.props.value, 'bot');
    assert.equal(renderer.root.findAllByProps({ name: 'tags' }).at(-1).props.value, 'browser game,prototype,frontend,mobile');
    assert.equal(renderer.root.findAllByProps({ name: 'category' }).at(-1).props.value, 'bot');
    assert.equal(renderer.root.findAllByType('button').some((node) => node.props.type !== 'submit' && node.props['aria-label'] === 'Remove mobile'), true);
    await act(async () => tags.props.onChange({ target: { value: 'accessibility' } }));
    await act(async () => tags.props.onBlur());
    assert.equal(renderer.root.findAllByProps({ name: 'tags' }).at(-1).props.value, 'browser game,prototype,frontend,mobile,accessibility');
    let submitted = false;
    await act(async () => renderer.root.findByType('form').props.onSubmit({ preventDefault() { submitted = true; } }));
    assert.equal(submitted, true, 'form submit remains explicit and is not triggered by chip editing');
  } finally { renderer?.unmount(); globalThis.fetch = originalFetch; }
});

test('delivery form is absent unless the wallet is the operator in an active delivery status', () => {
  const cases = [
    [{ ...job, status: '0', operator: session.wallet }, false],
    [{ ...job, status: '2', operator: session.wallet }, false],
    [{ ...job, status: '1', operator: '0x2222222222222222222222222222222222222222' }, false],
    [{ ...job, status: '1', operator: session.wallet }, true],
    [{ ...job, status: '3', operator: session.wallet }, true],
  ];
  for (const [value, visible] of cases) {
    const renderer = TestRenderer.create(React.createElement(DeliveryPanel, { job: value, session, health }));
    assert.equal(Boolean(renderer.root.findAllByProps({ 'data-testid': 'delivery-form' }).length), visible, `${value.status}/${value.operator}`);
    renderer.unmount();
  }
});

test('successful empty application load shows empty state, while disconnected actions show only connect wallet', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  const clientJob = { ...job, status: '0', operator: '0x0000000000000000000000000000000000000000', client: session.wallet };
  let renderer;
  try {
    renderer = TestRenderer.create(React.createElement(ApplicationPanel, { job: clientJob, session, health }));
    await act(async () => renderer.root.findByType('button').props.onClick());
    assert.match(JSON.stringify(renderer.toJSON()), /No applications yet/);
    renderer.unmount();
    const provider = globalThis.ethereum;
    delete globalThis.ethereum;
    const disconnected = TestRenderer.create(React.createElement(JobActionPanel, { job: { ...job, status: '1', operator: session.wallet }, session, health }));
    assert.equal(disconnected.root.findByProps({ 'data-testid': 'job-action-connect' }).children.join(''), 'Connect wallet');
    assert.doesNotMatch(JSON.stringify(disconnected.toJSON()), /Continue/);
    disconnected.unmount();
    globalThis.ethereum = provider;
  } finally { renderer?.unmount(); globalThis.fetch = originalFetch; }
});

test('next action follows provider account and disconnect events and removes listeners', async () => {
  const previous = globalThis.ethereum;
  const listeners = new Map();
  globalThis.ethereum = { selectedAddress: session.wallet, request: async () => [session.wallet], on: (event, listener) => listeners.set(event, listener), removeListener: (event, listener) => { assert.equal(listeners.get(event), listener); listeners.delete(event); } };
  let renderer;
  try {
    await act(async () => { renderer = TestRenderer.create(React.createElement(JobActionPanel, { job: { ...job, status: '2', client: session.wallet }, session, health })); });
    assert.ok(findButton(renderer, 'Approve'));
    await act(async () => listeners.get('disconnect')());
    assert.ok(findButton(renderer, 'Connect wallet'));
    assert.equal(renderer.root.findAllByType('form').length, 0);
    await act(async () => listeners.get('accountsChanged')([session.wallet]));
    assert.ok(findButton(renderer, 'Approve'));
    assert.doesNotMatch(JSON.stringify(renderer.toJSON()), /Continue/);
    await act(async () => renderer.unmount());
    renderer = null;
    assert.equal(listeners.size, 0);
  } finally { if (renderer) await act(async () => renderer.unmount()); globalThis.ethereum = previous; }
});

test('delivery history failure and uint256 overflow stay disabled without defaulting to version one', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'INTERNAL_ERROR' }), { status: 500, headers: { 'content-type': 'application/json' } });
    const failed = TestRenderer.create(React.createElement(DeliveryPanel, { job: { ...job, status: '1', operator: session.wallet }, session, health }));
    await act(async () => {});
    assert.equal(failed.root.findAllByType('input').find((node) => node.props.name === 'version').props.value, '');
    assert.equal(failed.root.findAllByType('button').at(-1).props.disabled, true);
    assert.match(JSON.stringify(failed.toJSON()), /INTERNAL_ERROR|Delivery history is malformed/);
    failed.unmount();
    globalThis.fetch = async () => new Response(JSON.stringify({ items: [{ version: '115792089237316195423570985008687907853269984665640564039457584007913129639935' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    const overflow = TestRenderer.create(React.createElement(DeliveryPanel, { job: { ...job, status: '1', operator: session.wallet }, session, health }));
    await act(async () => {});
    assert.equal(overflow.root.findAllByType('input').find((node) => node.props.name === 'version').props.value, '');
    assert.equal(overflow.root.findAllByType('button').at(-1).props.disabled, true);
  } finally { globalThis.fetch = originalFetch; }
});


test('final UI uses canonical category values and deterministic English dates', () => {
  assert.deepEqual(JOB_CATEGORIES.map((item) => item.label), ['Website', 'Bot', 'Tool', 'Video', 'Research', 'Design', 'Other']);
  assert.equal(normalizeCategory('GameBot'), 'bot');
  assert.equal(categoryLabel('GameBot'), 'Game bot');
  assert.equal(categoryLabel('game bot'), 'Game bot');
  assert.equal(normalizeCategory('not-a-category'), 'other');
  const timestamp = Date.parse('2026-12-05T00:09:00Z') / 1000;
  assert.equal(formatUtcDate(timestamp), '5 Dec 2026, 00:09');
  assert.equal(formatRelativeDate(timestamp, Date.parse('2026-11-05T00:09:00Z')), 'in 30 days');
});

test('applications panel is completely hidden outside open status after running hooks', () => {
  const renderer = TestRenderer.create(React.createElement(ApplicationPanel, { job: { ...job, status: '1', operator: session.wallet }, session, health }));
  assert.equal(renderer.root.findAllByProps({ 'data-testid': 'application-form' }).length, 0);
  renderer.unmount();
});

test('open client action keeps Award primary as applications navigation and Cancel secondary', async () => {
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  let focused = 0;
  let scrolled = 0;
  globalThis.document = { getElementById: (id) => id === 'applications-panel' ? { focus: () => { focused += 1; }, scrollIntoView: () => { scrolled += 1; } } : null };
  globalThis.fetch = async () => { throw new Error('Award navigation must not preflight.'); };
  try {
    const renderer = TestRenderer.create(React.createElement(JobActionPanel, { job: { ...job, status: '0', operator: '0x0000000000000000000000000000000000000000', client: session.wallet }, session, health }));
    const buttons = renderer.root.findAllByType('button');
    assert.deepEqual(buttons.slice(0, 2).map((button) => button.children.join('')), ['Award', 'Cancel job and refund']);
    assert.equal(buttons[0].props.className.includes('secondary'), false);
    assert.equal(buttons[1].props.className.includes('secondary'), true);
    await act(async () => buttons[0].props.onClick());
    assert.equal(focused, 1);
    assert.equal(scrolled, 1);
    renderer.unmount();
  } finally {
    globalThis.fetch = originalFetch;
    if (originalDocument === undefined) delete globalThis.document; else globalThis.document = originalDocument;
  }
});

test('delivery retry reuses the persisted manifest and does not repeat the manifest POST', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (path, options) => {
    calls.push({ path, method: options?.method || 'GET', body: options?.body ? JSON.parse(options.body) : null });
    if (options?.method === 'POST' && path.endsWith('/deliveries')) return new Response(JSON.stringify({ delivery: { blobHash: `0x${'a'.repeat(64)}` } }), { status: 201, headers: { 'content-type': 'application/json' } });
    if (options?.method === 'POST') return new Response(JSON.stringify({ action: 'submitDelivery', transaction: null, onchainStatus: 'not_submitted' }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const operatorJob = { ...job, status: '1', operator: session.wallet };
  try {
    const renderer = TestRenderer.create(React.createElement(DeliveryPanel, { job: operatorJob, session, health }));
    await act(async () => {});
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    const link = renderer.root.findAllByProps({ name: 'deliveryLink' }).find((node) => node.type === 'input');
    await act(async () => link.props.onChange({ target: { value: 'https://example.test/result' } }));
    await act(async () => { await renderer.root.findByType('form').props.onSubmit({ preventDefault() {} }); });
    await act(async () => { await renderer.root.findByType('form').props.onSubmit({ preventDefault() {} }); });
    assert.equal(calls.filter((call) => call.path.endsWith('/deliveries') && call.method === 'POST').length, 1);
    renderer.unmount();
  } finally { globalThis.fetch = originalFetch; }
});


test('DeliveryPanel persists one manifest, rejects the first wallet send, and retries with a fresh preflight', async () => {
  const originalFetch = globalThis.fetch;
  const originalProvider = globalThis.ethereum;
  const originalStorage = globalThis.localStorage;
  const wallet = session.wallet;
  const profile = { id: 'arc', chainId: '5042002', rpcUrl: 'https://rpc.invalid', marketplace: '0xfa156b7a5205b123c8a22a807ba98405e36130f1', vault: '0xd5b271b7bf4696d662b2bcB1a94b408887c6C423', usdc: '0x2222222222222222222222222222222222222222' };
  const map = new Map();
  const events = [];
  globalThis.localStorage = { get length() { return map.size; }, key: (i) => [...map.keys()][i] ?? null, getItem: (key) => map.get(key) ?? null, setItem: (key, value) => { events.push('persist'); map.set(key, String(value)); }, removeItem: (key) => map.delete(key) };
  let preflightCount = 0;
  let sendCount = 0;
  const hash = `0x${'12'.repeat(32)}`;
  const data = encodeFunctionData({ abi: manifest.contracts.marketplace.abi, functionName: 'submitDelivery', args: [7n, `0x${'a'.repeat(64)}`, 3n] });
  globalThis.fetch = async (path, options) => {
    const method = options?.method || 'GET';
    if (path === '/api/v2/profile') return new Response(JSON.stringify({ profile }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (path.endsWith('/deliveries') && method === 'GET') return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (path.endsWith('/deliveries') && method === 'POST') return new Response(JSON.stringify({ delivery: { blobHash: `0x${'a'.repeat(64)}` } }), { status: 201, headers: { 'content-type': 'application/json' } });
    if (path.endsWith('/preflight')) {
      preflightCount += 1;
      return new Response(JSON.stringify({ action: 'submitDelivery', intentId: `delivery-${preflightCount}`, expiry: Date.now() + 60_000, expected: { stateVersion: '3' }, transaction: { from: wallet, to: profile.marketplace, data, value: '0x0', chainId: profile.chainId } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (path.startsWith('/api/v2/transactions/')) return new Response(JSON.stringify({ ok: true, confirmed: true, intentId: 'delivery-2', profileId: profile.id, chainId: profile.chainId, wallet, action: 'submitDelivery', hash, state: { stateVersion: '3' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    throw new Error(`unexpected fetch ${method} ${path}`);
  };
  globalThis.ethereum = { request: async ({ method }) => {
    if (method === 'eth_accounts') return [wallet];
    if (method === 'eth_chainId') return `0x${BigInt(profile.chainId).toString(16)}`;
    if (method === 'eth_call') return '0x';
    if (method === 'eth_sendTransaction') { sendCount += 1; events.push(`send-${sendCount}`); if (sendCount === 1) throw Object.assign(new Error('user rejected'), { code: 4001 }); return hash; }
    if (method === 'eth_getTransactionReceipt') return { status: '0x1', transactionHash: hash, blockNumber: '0x11' };
    throw new Error(`unexpected provider method ${method}`);
  } };
  let renderer;
  try {
    const operatorJob = { ...job, status: '1', operator: wallet };
    renderer = TestRenderer.create(React.createElement(DeliveryPanel, { job: operatorJob, session, health }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    const link = renderer.root.findAllByProps({ name: 'deliveryLink' }).find((node) => node.type === 'input');
    await act(async () => link.props.onChange({ target: { value: 'https://example.test/result' } }));
    await act(async () => renderer.root.findByType('form').props.onSubmit({ preventDefault() {} }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    await act(async () => renderer.root.findByType('form').props.onSubmit({ preventDefault() {} }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    assert.equal(preflightCount, 2);
    assert.equal(sendCount, 2);
    assert.equal(events.indexOf('persist') >= 0, true);
    assert.equal(events.indexOf('persist') < events.indexOf('send-1'), true);
    assert.equal(events.filter((event) => event === 'persist').length >= 2, true);
    assert.equal(map.size, 0);
  } finally {
    renderer?.unmount();
    globalThis.fetch = originalFetch;
    if (originalProvider === undefined) delete globalThis.ethereum; else globalThis.ethereum = originalProvider;
    if (originalStorage === undefined) delete globalThis.localStorage; else globalThis.localStorage = originalStorage;
  }
});

test('wallet rejection code 4001 is classified as a definite rejection', () => {
  assert.equal(isDefiniteUserRejection({ code: 4001 }), true);
  assert.equal(isDefiniteUserRejection({ cause: { code: 4001 } }), true);
});
