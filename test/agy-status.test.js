import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatAgyStatus, agyObserved, agyRemaining } from '../src/agy-status.js';

test('formats observed quotas and marks old observations', () => {
  const data = { email: 'user@example.com', observedAt: 1000, quota: {
    'gemini-weekly': { remaining_fraction: 0.42 },
    unknown: { remaining_fraction: null },
  } };
  assert.equal(formatAgyStatus(data, 1000), 'Antigravity: user@example.com · gemini-weekly 42% left');
  assert.match(formatAgyStatus(data, 700_000), /last observed/);
});

test('a reading is current for ten minutes, then says when it was taken', () => {
  const at = (ms) => agyObserved({ observedAt: 0 }, ms);
  assert.equal(at(0), 'observed');
  assert.equal(at(600_000), 'observed');
  assert.equal(at(11 * 60_000), 'last observed 11m ago');
  assert.equal(at(59 * 60_000 + 59_000), 'last observed 59m ago');
  assert.equal(at(5 * 3600_000 + 1), 'last observed 5h ago');
  assert.equal(at(28 * 86400_000 + 3600_000), 'last observed 28d ago');
});

test('a figure holds until its window resets', () => {
  const bucket = { remaining_fraction: 0.4, reset_time: '2026-11-16T05:46:09Z' };
  const reset = Date.parse(bucket.reset_time);
  assert.equal(agyRemaining(bucket, reset - 1), 0.4);
  assert.equal(agyRemaining(bucket, reset), null, 'the window it described is over');
  // No reset on record: nothing says the window has ended.
  assert.equal(agyRemaining({ remaining_fraction: 0.4 }, reset), 0.4);
  assert.equal(agyRemaining({ remaining_fraction: 0.4, reset_time: 'soon' }, reset), 0.4);
  // Not a share of a window at all.
  for (const bad of [null, undefined, {}, { remaining_fraction: '0.4' }, { remaining_fraction: 1.2 }, { remaining_fraction: -0.1 }]) {
    assert.equal(agyRemaining(bad, 0), null);
  }
});
