import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewProviderInvocation } from '../dist/provider-preview.js';

const invocation = (operation = 'start') => ({ operation, query: { keyword: 'pizza', country: 'GB' }, geometry: { seed: { latitude: 1, longitude: 2 }, spacing: 500, area: { type: 'radius', radius: 1000 } }, limits: { cells: 4, submissions: 3, activeTime: 1000 }, account: 'synthetic-account', dataset: 'gd_m8ebnr0q2qlklc02fz', zoom: 15, limitPerInput: 20 });
const preview = (value, counts = {}) => previewProviderInvocation({ invocation: value, ...counts });

test('start preview computes the indicative estimate from limits and snapshots the invocation', () => {
  const value = invocation(); const result = preview(value);
  assert.equal(result.kind, 'preview');
  assert.deepEqual(result.invocation, value);
  assert.equal(result.authorization, 'not-authorized');
  assert.equal(result.estimate.currency, 'USD');
  assert.equal(result.estimate.ratePerThousandRecords, 1.5);
  assert.equal(result.estimate.remainingNewSubmissions, 3);
  assert.equal(result.estimate.maxNewRecords, 60);
  assert.equal(result.estimate.estimatedMaxAmount, 0.09);
  assert.equal(result.estimate.inFlightObservations, 0);
  value.query.keyword = 'changed';
  assert.equal(result.invocation.query.keyword, 'pizza');
});

test('resume preview subtracts used submissions and reports in-flight observations without recounting their cost', () => {
  const result = preview(invocation('resume'), { submissionsUsed: 2, inFlightObservations: 1 });
  assert.equal(result.kind, 'preview');
  assert.equal(result.estimate.remainingNewSubmissions, 1);
  assert.equal(result.estimate.maxNewRecords, 20);
  assert.equal(result.estimate.estimatedMaxAmount, 0.03);
  assert.equal(result.estimate.inFlightObservations, 1);
});

test('estimate is zero when submissions are exhausted or exceeded', () => {
  for (const submissionsUsed of [3, 5]) {
    const result = preview(invocation('resume'), { submissionsUsed });
    assert.equal(result.kind, 'preview');
    assert.equal(result.estimate.remainingNewSubmissions, 0);
    assert.equal(result.estimate.maxNewRecords, 0);
    assert.equal(result.estimate.estimatedMaxAmount, 0);
  }
});

test('preview states assumptions, disclaimer and notice without implying authorization', () => {
  const result = preview(invocation()); assert.equal(result.kind, 'preview');
  const { estimate, notice } = result;
  assert.match(estimate.assumptions, /limit-per-input|limitPerInput|per input/i);
  assert.match(estimate.disclaimer, /indicative/i);
  assert.match(estimate.disclaimer, /not an account quote or cap/i);
  assert.match(notice, /direct API/i);
  assert.match(notice, /MCP is optional/i);
  assert.match(notice, /account, billing and data rights/i);
  assert.match(notice, /local abort does not cancel remote work/i);
  assert.match(notice, /not (?:automatically )?spaced/i);
  assert.match(notice, /no authorization/i);
});

test('preview rejects an invalid invocation before any estimate', () => {
  const blocked = { kind: 'blocked', reason: 'Invalid effective invocation' };
  const mutations = [
    i => { i.dataset = 'other'; }, i => { delete i.zoom; }, i => { delete i.limitPerInput; }, i => { i.operation = 'cancel'; },
    i => { i.limits.submissions = -1; }, i => { i.geometry.area.radius = -1; },
    i => { i.account = ''; }, i => { i.account = '   '; }, i => { i.query.keyword = ' \t'; }, i => { i.query.country = '  '; },
  ];
  for (const mutate of mutations) { const value = invocation(); mutate(value); assert.deepEqual(preview(value), blocked, mutate.toString()); }
  assert.deepEqual(previewProviderInvocation({}), blocked);
  assert.deepEqual(previewProviderInvocation(undefined), blocked);
});

test('preview rejects counts that are not nonnegative safe integers', () => {
  for (const counts of [{ submissionsUsed: -1 }, { submissionsUsed: 1.5 }, { submissionsUsed: NaN }, { submissionsUsed: Number.MAX_SAFE_INTEGER + 1 }, { submissionsUsed: '1' }, { inFlightObservations: -1 }, { inFlightObservations: 0.5 }, { inFlightObservations: Infinity }]) {
    const result = preview(invocation('resume'), counts);
    assert.equal(result.kind, 'blocked', JSON.stringify(counts));
    assert.match(result.reason, /count/i);
  }
});

test('evidence and estimate inputs are no longer accepted or required', () => {
  const result = previewProviderInvocation({ invocation: invocation(), evidence: { bogus: true }, estimate: { amount: 999 } });
  assert.equal(result.kind, 'preview');
  assert.ok(!('evidence' in result));
  assert.equal(result.estimate.estimatedMaxAmount, 0.09);
});
