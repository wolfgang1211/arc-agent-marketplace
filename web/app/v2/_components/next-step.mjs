import React from 'react';
import { formatRelativeDate, formatUtcDate } from '../../../lib/v2/ui-actions.mjs';

const h = React.createElement;
const uint = (value) => typeof value === 'string' && /^(?:0|[1-9][0-9]*)$/.test(value);

// What the contract allows if nobody acts, before and after each deadline.
const COPY = Object.freeze({
  apply: ['Applications close', 'If no operator is selected by then, the reward can be returned to the client.', 'The application window has closed. The reward can now be returned to the client.'],
  delivery: ['Delivery is due', 'If nothing is delivered by then, the reward can be returned to the client and the operator’s collateral goes under review.', 'The delivery deadline passed without a delivery. The reward can now be returned to the client.'],
  review: ['Review ends', 'If the client does not respond by then, the full payment can be released to the operator.', 'The review period has ended. The payment can now be released to the operator.'],
  revision: ['The revision is due', 'If it is not delivered, either party can open a dispute.', 'The revision deadline has passed. The client can still approve, or either party can open a dispute.'],
  dispute: ['The resolver must decide by', 'Without a decision, the reward can be returned to the client.', 'The resolver did not decide in time. The reward can now be returned to the client.'],
  fault: ['The operator’s collateral is under review until', 'Without a decision, it can be released back to the operator.', 'The collateral review ended without a decision. The collateral can now be released to the operator.'],
});

export function nextStepText(next, now = Date.now()) {
  const copy = COPY[next?.kind];
  if (!copy || !uint(next.at)) return null;
  if (next.passed === true) return copy[2];
  return `${copy[0]} ${formatUtcDate(next.at)} UTC (${formatRelativeDate(next.at, now)}). ${copy[1]}`;
}

export function NextStepNotice({ job }) {
  const text = nextStepText(job?.timeout?.next);
  if (!text) return null;
  return h('section', { className: 'v2-panel', 'aria-label': 'What happens next', 'data-testid': 'next-step' }, h('h2', null, 'What happens next'), h('p', { className: 'v2-muted' }, text));
}
