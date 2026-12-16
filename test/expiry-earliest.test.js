import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { expiryRoutingSetting } from '../src/config-ops.js';

const FABLE = 'claude-fable-5';
const OPUS = 'claude-opus-5';
const H = 3600_000;

function fleet(distributeSessions = true) {
  const accounts = ['later', 'sooner'].map(name => ({
    name, type: 'oauth', accessToken: 'test', expiresAt: Date.now() + H,
  }));
  // An existing config can still contain the old default tolerance.
  const am = new AccountManager(accounts, 0.98, {
    distributeSessions, expiryRouting: expiryRoutingSetting({ expiryRouting: { enabled: true, tolerance: 1.5 } }),
  });
  const now = Date.now();
  for (const a of am.accounts) {
    a.probing = false;
    const early = a.index === 1;
    Object.assign(a.quota, {
      unified7d: early ? 0.51 : 0.26, unified7dReset: now + (early ? 59 : 149) * H,
      unified7dFable: early ? 0.90 : 0.52, unified7dFableReset: now + (early ? 59 : 149) * H,
    });
  }
  return am;
}

for (const mode of [true, 'adaptive']) {
  test(`Fable spends the earliest week up to the switch threshold (distribution ${mode})`, () => {
    const am = fleet(mode);
    const [, early] = am.accounts;
    const request = id => am.getActiveAccount(null, FABLE, null, id);
    assert.equal(request('first'), early);
    am.recordSession('first', 1, FABLE);
    early.quota.unified7dFable = 0.979;
    assert.equal(request('second'), early);
    assert.equal(request(null), early);
    assert.equal(request(null), early);
    assert.equal(am.previewRouteIndex(FABLE), 1);
    early.quota.unified7dFable = 0.98;
    assert.equal(request('first'), am.accounts[0]);
    assert.equal(request('new'), am.accounts[0]);
    assert.equal(am.previewRouteIndex(FABLE), 0);
    assert.equal(am.getActiveAccount(null, OPUS, null, 'opus'), early);
    early.quota.unified7d = 0.98;
    assert.equal(am.getActiveAccount(null, OPUS, null, 'opus'), am.accounts[0]);
  });
}

test('earliest reset follows the requested family and keeps existing conversations', () => {
  const am = fleet();
  am.accounts[0].quota.unified7dReset = Date.now() + H;
  am.recordSession('existing', 0, FABLE);
  assert.equal(am.getActiveAccount(null, FABLE, null, 'existing').index, 0);
  assert.equal(am.getActiveAccount(null, FABLE, null, 'new').index, 1);
  assert.equal(am.getActiveAccount(null, OPUS, null, 'other').index, 0);
  assert.equal(am.getActiveAccount(new Set([1]), FABLE, null, 'retry').index, 0);
});

test('rotation and a recovered five-hour window follow the earliest reset', () => {
  const am = fleet(false);
  assert.equal(am.selectActiveAccount().index, 1);
  am.accounts[1].quota.unified5h = 0.99;
  am.accounts[1].quota.unified5hReset = Date.now() + H;
  assert.equal(am.getActiveAccount(null, FABLE).index, 0);
  am.accounts[1].quota.unified5hReset = Date.now() - 1;
  assert.equal(am.getActiveAccount(null, FABLE).index, 1);
});

test('earliest reset respects priority, manual preference and ended plans', () => {
  const am = fleet();
  const choose = () => am.getActiveAccount(null, FABLE, null, 'new').index;
  am.accounts[1].priority = 1;
  assert.equal(choose(), 0);
  am.accounts[1].priority = 0;
  am.accounts[0].preferred = true;
  assert.equal(choose(), 0);
  am.accounts[0].preferred = false;
  am.applyProfileData(1, { subscriptionStatus: 'canceled' });
  assert.equal(choose(), 0);
  am.applyProfileData(1, { subscriptionStatus: 'active' });
  assert.equal(choose(), 1);
});

test('a missing reset cannot displace a known date, and equal dates still share sessions', () => {
  const am = fleet();
  const [later, sooner] = am.accounts;
  later.quota.unified7dFableReset = null;
  am.recordSession('running', 1, FABLE);
  assert.equal(am.getActiveAccount(null, FABLE, null, 'new'), sooner);
  later.quota.unified7dFableReset = sooner.quota.unified7dFableReset;
  assert.equal(am.getActiveAccount(null, FABLE, null, 'new'), later);
});

test('changing strategy updates the Fable preview and new placements together', () => {
  const am = fleet();
  for (const [strategy, name] of [['pressure', 'later'], ['earliest', 'sooner']]) {
    am.setExpiryRouting({ enabled: true, strategy, tolerance: 1.5 });
    assert.equal(am.getStatus().routes.find(r => r.name === 'fable').target, name);
    assert.equal(am.getActiveAccount(null, FABLE, null, 'new').name, name);
  }
});
