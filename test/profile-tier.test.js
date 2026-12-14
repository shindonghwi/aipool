import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as oauth from '../src/oauth.js';

test('OAuth module exposes profile normalization for persisted tier metadata', () => {
  assert.equal(typeof oauth.normalizeProfile, 'function');
});

test('profile normalization retains the fields needed for quota weighting', () => {
  assert.deepEqual(oauth.normalizeProfile({
    account: {
      uuid: 'account-1', email: 'team@example.com', display_name: 'Team User',
      has_claude_max: true, has_claude_pro: false,
    },
    organization: {
      uuid: 'org-1', name: 'Acme', organization_type: 'claude_team',
      rate_limit_tier: 'default_raven', seat_tier: 'team_standard',
    },
  }), {
    accountUuid: 'account-1',
    email: 'team@example.com',
    name: 'Team User',
    orgUuid: 'org-1',
    orgName: 'Acme',
    organizationType: 'claude_team',
    rateLimitTier: 'default_raven',
    seatTier: 'team_standard',
    hasClaudeMax: true,
    hasClaudePro: false,
  });
});

// The profile states when the subscription began and nothing about when it
// renews. Kept as a time, and left out entirely when the profile has none, so
// an account without a plan carries no empty key.
test('profile normalization keeps the subscription start as a time', () => {
  const profile = oauth.normalizeProfile({
    account: { uuid: 'a' },
    organization: { uuid: 'o', subscription_created_at: '2026-09-14T12:15:11.893048Z' },
  });
  assert.equal(profile.subscriptionCreatedAt, Date.parse('2026-09-14T12:15:11.893Z'));

  for (const value of [undefined, null, '', 'yesterday', 1757851200]) {
    const none = oauth.normalizeProfile({ account: {}, organization: { subscription_created_at: value } });
    assert.equal('subscriptionCreatedAt' in none, false, JSON.stringify(value));
  }
});

test('profile normalization keeps the plan\'s standing, when the profile gives one', () => {
  const of = organization => oauth.normalizeProfile({ account: {}, organization });
  assert.equal(of({ subscription_status: 'canceled' }).subscriptionStatus, 'canceled');
  assert.equal(of({ subscription_status: 'active' }).subscriptionStatus, 'active');
  for (const value of [undefined, null, '', 0, {}]) {
    assert.equal('subscriptionStatus' in of({ subscription_status: value }), false, JSON.stringify(value));
  }
});
