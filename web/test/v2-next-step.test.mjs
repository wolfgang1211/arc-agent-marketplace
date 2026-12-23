import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { NextStepNotice, nextStepText } from '../app/v2/_components/next-step.mjs';
import { DeliveryPanel, JobActionPanel, JobCreationForm } from '../app/v2/_components/action-panels.js';

const at = '1800000000';
const now = (Number(at) - 2 * 86400) * 1000;
const operator = '0x1111111111111111111111111111111111111111';
const outsider = '0x4444444444444444444444444444444444444444';
const health = { data: { status: 'healthy', stale: false, gap: null } };
const session = (wallet) => ({ authenticated: true, wallet, csrf: 'csrf' });
const job = { jobId: '9', stateVersion: '3', reward: '1000000', client: '0x2222222222222222222222222222222222222222', operator, resolver: '0x3333333333333333333333333333333333333333' };

test('next step names the deadline and the outcome if nobody acts', () => {
  assert.equal(nextStepText({ kind: 'review', at, passed: false }, now), 'Review ends 15 Jan 2027, 08:00 UTC (in 2 days). If the client does not respond by then, the full payment can be released to the operator.');
  assert.match(nextStepText({ kind: 'review', at, passed: true }, now), /can now be released to the operator/);
  assert.match(nextStepText({ kind: 'dispute', at, passed: true }, now), /can now be returned to the client/);
  for (const kind of ['apply', 'delivery', 'review', 'revision', 'dispute', 'fault']) for (const passed of [true, false]) assert.ok(nextStepText({ kind, at, passed }, now));
  for (const bad of [null, {}, { kind: 'other', at }, { kind: 'review', at: 'soon' }, { kind: 'review' }]) assert.equal(nextStepText(bad, now), null);
});

test('notice is absent without canonical timing context', () => {
  const renderer = TestRenderer.create(React.createElement(NextStepNotice, { job }));
  assert.equal(renderer.toJSON(), null);
  renderer.unmount();
});

test('the operator can collect payment after a silent review and cannot see dead actions', async () => {
  const originalFetch = globalThis.fetch; const originalEthereum = globalThis.ethereum;
  let submitted; let renderer;
  globalThis.fetch = async (_url, init) => { submitted = JSON.parse(init.body); return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }); };
  globalThis.ethereum = { selectedAddress: operator, request: async () => [operator] };
  try {
    await act(async () => { renderer = TestRenderer.create(React.createElement(JobActionPanel, { job: { ...job, status: '2', timeout: { reviewClaimable: true } }, session: session(operator), health })); });
    const buttons = renderer.root.findAllByType('button');
    assert.deepEqual(buttons.map((node) => node.children.join('')), ['Release payment to operator']);
    await act(async () => buttons[0].props.onClick());
    assert.deepEqual(submitted, { action: 'claimReviewTimeout', params: { expected: '3' } });
    renderer.unmount();
    globalThis.ethereum = { selectedAddress: outsider, request: async () => [outsider] };
    await act(async () => { renderer = TestRenderer.create(React.createElement(JobActionPanel, { job: { ...job, status: '2', timeout: { reviewClaimable: true } }, session: session(outsider), health })); });
    assert.equal(renderer.root.findAllByType('button')[0].props.disabled, false);
    assert.match(JSON.stringify(renderer.toJSON()), /recipient is fixed by the contract/);
  } finally { renderer?.unmount(); globalThis.fetch = originalFetch; if (originalEthereum === undefined) delete globalThis.ethereum; else globalThis.ethereum = originalEthereum; }
});

test('delivery form disappears once the contract would reject the submission', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  const mount = async (value) => { let renderer; await act(async () => { renderer = TestRenderer.create(React.createElement(DeliveryPanel, { job: { ...job, ...value }, session: session(operator), health })); }); const visible = renderer.toJSON() !== null; renderer.unmount(); return visible; };
  try {
    assert.equal(await mount({ status: '1', timeout: { deliveryClaimable: false } }), true);
    assert.equal(await mount({ status: '1', timeout: { deliveryClaimable: true } }), false);
    assert.equal(await mount({ status: '3', timeout: { next: { kind: 'revision', at, passed: false } } }), true);
    assert.equal(await mount({ status: '3', timeout: { next: { kind: 'revision', at, passed: true } } }), false);
  } finally { globalThis.fetch = originalFetch; }
});

test('new jobs start with a future apply-by date', async () => {
  let renderer;
  await act(async () => { renderer = TestRenderer.create(React.createElement(JobCreationForm, { session: null, health: null })); });
  const value = renderer.root.findAllByType('input').find((node) => node.props.name === 'applyBy').props.value;
  const days = (Date.parse(`${value}Z`) - Date.now()) / 86400000;
  assert.ok(days > 6.9 && days <= 7, value);
  renderer.unmount();
});
