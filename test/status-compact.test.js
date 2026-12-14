import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderStatusCompact, renderStatus, nextMonthlyRenewal } from '../src/status-renderer.js';

// The default `aipool status`, for the person using the fleet: can I keep
// working, what is each account doing, how much is LEFT, anything to act on.
// The full breakdown (renderStatus) stays behind -v and has its own tests.

const NOW = Date.parse('2026-09-30T00:00:00Z');
const inMs = ms => new Date(NOW + ms).toISOString();
const H = 3600_000;

function status(overrides = {}) {
  return {
    currentAccount: 'b@example.com',
    switchThreshold: 0.98,
    server: { uptimeSeconds: 300 },
    sessions: { active: 2, known: 3, mode: 'adaptive' },
    probe: { enabled: false },
    routes: [{ match: ['*fable*'], autocreated: true, accounts: [] }],
    accounts: [
      { name: 'off@example.com', type: 'oauth', disabled: true, unavailable: 'disabled', quota: { unified7d: 0.96, unified7dReset: inMs(5 * 24 * H) } },
      { name: 'a@example.com', type: 'oauth', unavailable: 'quota', quota: { unified5h: 0, unified7d: 1, unified7dReset: inMs(52 * H), unified7dFable: 0.85 } },
      { name: 'b@example.com', type: 'oauth', sessions: 2, quota: { unified5h: 0.22, unified5hReset: inMs(3 * H), unified7d: 0.34, unified7dFable: 0 } },
      { name: 'c@example.com', type: 'oauth', quota: { unified5h: 0.1, unified7d: 0.8 } },
    ],
    ...overrides,
  };
}

const render = s => renderStatusCompact(s, { color: false, now: NOW });
// An account's card: its header line and the bar lines under it.
const cardOf = (out, name) => {
  const all = out.split('\n');
  const start = all.findIndex(l => l.slice(2).startsWith(`${name}@`));
  if (start < 0) return '';
  const end = all.findIndex((l, i) => i > start && l === '');
  return all.slice(start, end < 0 ? undefined : end).join('\n');
};
const rowOf = (out, name) => cardOf(out, name).split('\n')[0];

test('the header answers whether work can go on', () => {
  assert.match(render(status()), /● 2 of 4 accounts available · 2 sessions active · up 5m/);
});

test('with nothing available the header says so and when the first account is back', () => {
  const s = status();
  s.accounts = [s.accounts[0], s.accounts[1]];
  assert.match(render(s), /● no account available — next back in 2d4h/);
});

test('each window is a bar with how full it is and when it resets', () => {
  const b = cardOf(render(status()), 'b');
  assert.match(b, /5h {6}\[█{7}░{23}\]  22%  resets in 3h/);
  assert.match(b, /Weekly {2}\[█{10}░{20}\]  34%$/m);
  assert.match(b, /Fable {3}\[░{30}\]   0%/);
  assert.match(cardOf(render(status()), 'a'), /Weekly {2}\[█{30}\] 100%  resets in 2d4h/);
});

test('a window with no reading yet says so instead of drawing zero', () => {
  assert.match(cardOf(render(status()), 'off'), /5h {6}\[·{30}\] {4}–  no reading yet/);
});

test('the fleet line averages the weekly window over enabled accounts', () => {
  // a 100%, b 34%, c 80% — the disabled account's 96% is left out.
  assert.match(render(status()), /Fleet weekly \[█+░+\] 71% used · average of 3 enabled accounts/);
});

test('each account states what it is doing, and a blocked one when it is back', () => {
  const out = render(status());
  assert.match(rowOf(out, 'b'), /in use · 2 active/);
  assert.match(rowOf(out, 'c'), /ready/);
  assert.match(rowOf(out, 'a'), /limit reached · back in 2d4h/);
  assert.match(rowOf(out, 'off'), /disabled/);
});

test('accounts are listed most useful first: in use, ready, out, disabled', () => {
  const out = render(status());
  const at = ['b', 'c', 'a', 'off'].map(n => out.indexOf(`${n}@example.com`));
  assert.ok(at.every(i => i > 0), out);
  assert.deepEqual([...at].sort((x, y) => x - y), at);
});

test('the state dot is filled for in use and out, hollow for ready and disabled', () => {
  const out = render(status());
  assert.match(rowOf(out, 'b'), /^● /);
  assert.match(rowOf(out, 'a'), /^● /);
  assert.match(rowOf(out, 'c'), /^○ /);
  assert.match(rowOf(out, 'off'), /^○ /);
});

test('rotation settings and learner internals are left to -v', () => {
  const out = render(status());
  for (const noise of ['Adaptive', 'adaptive', 'Probe', 'Usage', 'Models', 'oauth', 'prio', 'Routing', 'switch at', '98%']) {
    assert.ok(!out.includes(noise), `unexpected "${noise}" in:\n${out}`);
  }
  assert.match(out, /aipool status -v/);
  assert.doesNotMatch(out, /Needs attention/, 'nothing here needs a person');
});

test('a rate-limited account is back when its hold ends', () => {
  const s = status();
  s.accounts[3].unavailable = 'throttled';
  s.accounts[3].rateLimitedUntil = inMs(3 * 60_000);
  assert.match(rowOf(render(s), 'c'), /rate limited · back in 3m/);
});

test('money, a broken account and a stale probe land under Needs attention', () => {
  const s = status({ probe: { enabled: true, accounts: [{ name: 'c@example.com', status: 'failed', error: 'HTTP 500' }] } });
  s.accounts[2].quota.spend = { enabled: true, usedMinor: 1234, currency: 'USD' };
  s.accounts.push({ name: 'err@example.com', type: 'oauth', status: 'error', unavailable: 'error', quota: {} });
  const out = render(s);
  const section = out.slice(out.indexOf('Needs attention'));
  assert.match(section, /b@example\.com: ⚠ billing real money/);
  assert.match(section, /err@example\.com: account error/);
  assert.match(section, /c@example\.com: quota figures are not refreshing \(HTTP 500\)/);
  assert.match(rowOf(out, 'err'), /error/);
});

test('an OAuth usage denial shows an access check instead of idle readiness or fresh zero usage', () => {
  const s = status({ probe: { accounts: [{ name: 'c@example.com', status: 'error', error: 'HTTP 403: OAuth authentication is currently not allowed for this organization.' }] } });
  s.accounts[3].quota.unified7d = 0;
  const before = JSON.stringify(s);
  const out = render(s);
  assert.match(rowOf(out, 'c'), /subscription\/access check needed/);
  assert.doesNotMatch(rowOf(out, 'c'), /ready|expired|ended/);
  assert.match(cardOf(out, 'c'), /Usage refresh failed · figures below are last known/);
  assert.match(out, /● 1 of 4 accounts available/);
  // Only a and b contribute: c's unrefreshable 0% must not lower the average.
  assert.match(out, /Fleet weekly \[█+░+\] 67% used · average of 2 enabled accounts/);
  assert.match(out, /check Claude subscription and organization OAuth settings/);
  assert.equal(JSON.stringify(s), before, 'display must not alter account routing state');

  s.probe.accounts[0].status = 'running';
  assert.match(rowOf(render(s), 'c'), /subscription\/access check needed/, 'keep the warning until the refresh finishes');
  s.probe.accounts[0] = { name: 'c@example.com', status: 'ok', error: null };
  assert.match(rowOf(render(s), 'c'), /ready/);
  assert.match(render(s), /● 2 of 4 accounts available/);
});

test('a usage denial keeps active sessions visible without diagnosing a subscription expiry', () => {
  const s = status({ probe: { accounts: [{ name: 'b@example.com', status: 'error', error: 'HTTP 403: Forbidden' }] } });
  assert.match(rowOf(render(s), 'b'), /in use · 2 active · subscription\/access check needed/);
  s.probe.accounts[0].error = 'HTTP 500: temporary server error';
  assert.doesNotMatch(render(s), /subscription\/access check needed/);
  s.probe.accounts[0].error = 'HTTP 403: Forbidden';
  s.accounts[2].disabled = true;
  assert.match(rowOf(render(s), 'b'), /disabled/);
});

test('configured routes and blocked models are still shown', () => {
  const out = render(status({
    blockedModels: ['*fable*'],
    routes: [{ match: ['*opus*'], accounts: [{ name: 'b@example.com', eligible: true }] }],
  }));
  assert.match(out, /blocked models \*fable\*/);
  assert.match(out, /Routes\n {2}\*opus\* → b@example\.com/);
});

test('a window no account reports is not drawn', () => {
  assert.doesNotMatch(render(status()), /Sonnet/);
});

test('an account without the unified windows carries its own figure in its state', () => {
  const s = status();
  s.accounts.push({ name: 'key@example.com', type: 'apikey', quota: { tokensLimit: 100, tokensRemaining: 60 } });
  const card = cardOf(render(s), 'key');
  assert.match(card, /ready · tokens 60% left/);
  assert.equal(card.split('\n').length, 1, 'no empty bars for windows it does not have');
});

test('an empty fleet points at login', () => {
  assert.match(render({ accounts: [] }), /no accounts — add one with: aipool login/);
});

test('expiry routing, when on, is named in the header', () => {
  assert.doesNotMatch(render(status()), /soonest-expiring/);
  assert.match(render(status({ expiryRouting: { enabled: true, tolerance: 1.5 } })), /spending soonest-expiring quota first/);
});

// `aipool prefer`: the operator's pick outranks the routing mode for new
// sessions, so it is what the header names, and its card carries the mark.
test('a picked account is named in the header in place of the routing mode', () => {
  const s = status({ expiryRouting: { enabled: true, tolerance: 1.5 } });
  s.accounts[3].preferred = true;
  const out = render(s);
  assert.match(out, /2 sessions active · new sessions to c@example\.com first · up 5m/);
  assert.doesNotMatch(out, /soonest-expiring/);
  assert.match(rowOf(out, 'c'), /ready · preferred$/);
  assert.doesNotMatch(rowOf(out, 'b'), /preferred/);
});

// The plan's own line is the first under the account's name and state,
// labelled like the rows below it. ChatGPT's login states when the paid period
// ends. Claude's profile states only when the subscription began and whether it
// is active: no renewal day and no billing interval. For an active plan the
// next monthly charge is worked out from the start and labelled an estimate,
// and the start follows it. The line is written in the reader's language, so
// these tests name one.
const DAY_MS = 24 * H;
const NOON = Date.parse('2026-09-30T12:00:00Z');
const HAS_KO = Intl.DateTimeFormat.supportedLocalesOf(['ko-KR']).length === 1;
const NO_KO = !HAS_KO && 'this runtime has no Korean locale data';
const renderIn = (s, locale) => renderStatusCompact(s, { color: false, now: NOW, locale });
const planLine = (out, name, label = 'Plan') => cardOf(out, name).split('\n').find(l => l.startsWith(`    ${label} `)) ?? null;
const claude = (s, fields) => { Object.assign(s.accounts[2], fields); return s; };

test('a Codex account shows when its paid period ends, an active Claude one its estimated renewal', () => {
  const s = claude(status(), { subscriptionStatus: 'active', subscriptionCreatedAt: Date.parse('2026-06-14T12:00:00Z') });
  s.accounts[3] = { ...s.accounts[3], provider: 'codex', subscriptionActiveUntil: NOON + 14 * DAY_MS }; // Oct 14
  const out = renderIn(s, 'en-US');
  assert.equal(planLine(out, 'b'), '    Plan    active · est. renewal Oct 14');
  assert.equal(planLine(out, 'c'), '    Plan    paid until Oct 14');
  // Right under the header, which ends where it always did.
  assert.deepEqual(cardOf(out, 'b').split('\n').slice(0, 2), [rowOf(out, 'b'), planLine(out, 'b')]);
  assert.match(rowOf(out, 'b'), /in use · 2 active$/);
  // Nothing on record: no line.
  assert.equal(planLine(out, 'a'), null);
});

test('the estimate is the first monthly anniversary of the start still ahead', () => {
  const at = iso => Date.parse(iso);
  const next = (start, now) => new Date(nextMonthlyRenewal(at(start), at(now))).toISOString();
  // Later the same day it began on: today.
  assert.equal(next('2026-09-14T12:15:11Z', '2026-12-14T06:58:00Z'), '2026-12-14T12:15:11.000Z');
  // An hour after that charge: a month on.
  assert.equal(next('2026-09-14T12:15:11Z', '2026-12-14T13:15:11Z'), '2027-01-14T12:15:11.000Z');
  // Over a year in, and across the turn of the year.
  assert.equal(next('2025-12-10T11:34:50Z', '2026-12-14T06:58:00Z'), '2027-01-10T11:34:50.000Z');
  // The first charge is a month after the start, never the start itself.
  assert.equal(next('2026-09-14T12:00:00Z', '2026-09-14T12:00:01Z'), '2026-10-14T12:00:00.000Z');
  // A day the month does not have falls on its last day, and comes back after.
  assert.equal(next('2026-01-31T00:00:00Z', '2026-02-01T00:00:00Z'), '2026-02-28T00:00:00.000Z');
  assert.equal(next('2026-01-31T00:00:00Z', '2026-03-01T00:00:00Z'), '2026-03-31T00:00:00.000Z');
  assert.equal(next('2024-01-31T00:00:00Z', '2024-02-01T00:00:00Z'), '2024-02-29T00:00:00.000Z');
});

// The estimate is for a plan known to be running. A cancelled one is not
// charged again, and one whose standing is unknown may have ended.
test('only a plan upstream calls active gets a renewal estimate', () => {
  const START = Date.parse('2026-09-14T12:00:00Z');
  const line = fields => planLine(renderIn(claude(status(), fields), 'en-US'), 'b');
  assert.equal(line({ subscriptionStatus: 'active', subscriptionCreatedAt: START }), '    Plan    active · est. renewal Oct 14');
  assert.equal(line({ subscriptionStatus: 'canceled', subscriptionCreatedAt: START }), '    Plan    canceled');
  assert.equal(line({ subscriptionStatus: 'past_due', subscriptionCreatedAt: START }), '    Plan    past_due');
  assert.equal(line({ subscriptionCreatedAt: START }), null, 'a start alone says nothing about whether the plan still runs');
  assert.equal(line({ subscriptionStatus: 'active' }), '    Plan    active', 'no start to work a day out from');
});

test('a paid period already over is not shown, and one a year out carries its year', () => {
  const s = status();
  s.accounts[3].subscriptionActiveUntil = NOON - DAY_MS; // the login that stated it is older than the period
  assert.equal(planLine(renderIn(s, 'en-US'), 'c'), null);
  s.accounts[3].subscriptionActiveUntil = NOON + 300 * DAY_MS;
  assert.equal(planLine(renderIn(s, 'en-US'), 'c'), '    Plan    paid until Jul 27, 2027');
});

// A Korean reader gets the whole line in Korean: label, standing, phrases and
// days. The label is two characters and four columns wide, and the row under
// it has to start where the English ones do.
test('the plan line is written in Korean for a Korean reader', { skip: NO_KO }, () => {
  const s = claude(status(), { subscriptionStatus: 'active', subscriptionCreatedAt: Date.parse('2025-03-02T12:00:00Z') });
  s.accounts[3] = { ...s.accounts[3], provider: 'codex', subscriptionActiveUntil: NOON + 14 * DAY_MS };
  const out = renderIn(s, 'ko-KR');
  assert.equal(planLine(out, 'b', '구독'), '    구독    활성 · 10월 2일 갱신 예상');
  assert.equal(planLine(out, 'c', '구독'), '    구독    1월 14일까지 결제됨'.replace('1월', '10월'));
  assert.equal(planLine(renderIn(claude(s, { subscriptionStatus: 'canceled' }), 'ko-KR'), 'b', '구독'), '    구독    해지됨');
  // A standing there is no Korean word for is passed through as upstream said it.
  assert.equal(planLine(renderIn(claude(s, { subscriptionStatus: 'on_hold' }), 'ko-KR'), 'b', '구독'), '    구독    on_hold');
  // Nothing else in the output depends on the locale.
  const withoutPlan = text => text.split('\n').filter(l => !/^ {4}(Plan|구독) /.test(l)).join('\n');
  assert.equal(withoutPlan(out), withoutPlan(renderIn(claude(s, { subscriptionStatus: 'active' }), 'en-US')));
});

// One flat colour made `active` and `canceled` look alike, and the day to act
// on no easier to find than the day the plan began.
test('the plan line is coloured by what each piece means', () => {
  const G = '\x1b[32m', R = '\x1b[31m', Y = '\x1b[33m', DIM = '\x1b[2m', GRAY = '\x1b[90m', END = '\x1b[0m';
  const START = Date.parse('2026-06-14T12:00:00Z'); // next charge Oct 14, two weeks out
  const coloured = (fields, account = 2) => {
    const s = status();
    Object.assign(s.accounts[account], fields);
    const out = renderStatusCompact(s, { color: true, now: NOW, locale: 'en-US' });
    return out.split('\n').find(l => l.includes('Plan')) ?? null;
  };
  const sep = `${DIM} · ${END}`;

  // Running: green. The day ahead plain, the start dimmed.
  assert.equal(coloured({ subscriptionStatus: 'active', subscriptionCreatedAt: START }),
    `    ${DIM}Plan   ${END} ${G}active${END}${sep}est. renewal Oct 14`);
  // Ended: red, and no day ahead.
  assert.equal(coloured({ subscriptionStatus: 'canceled', subscriptionCreatedAt: START }),
    `    ${DIM}Plan   ${END} ${R}canceled${END}`);
  // Still a plan, wanting attention: yellow.
  assert.match(coloured({ subscriptionStatus: 'past_due' }), new RegExp(`${Y.replace('[', '\\[')}past_due`));
  // A charge within three days is yellow, and plain again past that.
  const twoDaysOut = NOW + 2 * DAY_MS - 30 * DAY_MS; // began a month before a day two days ahead
  assert.match(coloured({ subscriptionStatus: 'active', subscriptionCreatedAt: twoDaysOut }), /\x1b\[33mest\. renewal /);
  assert.match(coloured({ provider: 'codex', subscriptionActiveUntil: NOW + 2 * DAY_MS }, 3), /\x1b\[33mpaid until /);
  assert.match(coloured({ provider: 'codex', subscriptionActiveUntil: NOW + 9 * DAY_MS }, 3), /\x1b\[0m paid until /);
  // An account that is off is grey throughout, like the rest of its card.
  assert.equal(coloured({ subscriptionStatus: 'active', subscriptionCreatedAt: START }, 0),
    `    ${DIM}Plan   ${END} ${GRAY}active${END}${sep}${GRAY}est. renewal Oct 14${END}`);
});

// Nothing but the profile says a plan is over: the account's own status stays
// `active` and its last quota figures have headroom, so it read `ready` on the
// line above a plan that said canceled.
test('an account whose plan has ended is not ready, and is not counted as available', () => {
  const s = status();
  s.accounts = [s.accounts[2], s.accounts[3]];            // b: in use · c: ready
  Object.assign(s.accounts[1], { subscriptionStatus: 'canceled', subscriptionCreatedAt: Date.parse('2026-06-14T12:00:00Z') });
  const out = renderIn(s, 'en-US');
  assert.match(rowOf(out, 'c'), /^● c@example\.com {2}subscription ended$/);
  // The card stops there. The bars under it would be the last figures of a
  // plan that no longer exists, with room in them.
  assert.equal(cardOf(out, 'c'), `${rowOf(out, 'c')}\n    Plan    canceled`);
  assert.match(cardOf(renderIn(status(), 'en-US'), 'c'), /Weekly/, 'the same account, plan running, has its bars');
  assert.match(out, /● 1 of 2 accounts available/);
  assert.match(out, /Needs attention\n {2}c@example\.com: subscription ended — subscribe again at claude\.ai, or take it out: aipool disable/);

  // The usage read on such an account fails too. That is the same fact, and
  // is not listed as a second thing to look into.
  s.probe = { accounts: [{ name: 'c@example.com', status: 'error', error: 'HTTP 403: OAuth authentication is currently not allowed for this organization.' }] };
  const refused = renderIn(s, 'en-US');
  assert.match(rowOf(refused, 'c'), /subscription ended$/);
  assert.equal(refused.split('\n').filter(l => l.includes('c@example.com:')).length, 1);

  // A standing that wants attention is not an ended plan, and neither is one never read.
  s.probe = { accounts: [] };
  s.accounts[1].subscriptionStatus = 'past_due';
  assert.match(rowOf(renderIn(s, 'en-US'), 'c'), /ready$/);
  delete s.accounts[1].subscriptionStatus;
  assert.match(rowOf(renderIn(s, 'en-US'), 'c'), /ready$/);
});

test('a language with no words of its own gets English words and its own days', () => {
  const s = claude(status(), { subscriptionStatus: 'active', subscriptionCreatedAt: Date.parse('2026-06-14T12:00:00Z') });
  const line = planLine(renderIn(s, 'de-DE'), 'b');
  assert.match(line, /^ {4}Plan {4}active · est\. renewal [^·]+$/);
  assert.match(line, /14\. Okt\.|Oct 14/, 'German days where the runtime has them');
});

// The detailed view adds the day the plan began, with its year: what the
// estimate was worked out from. Left out of the default line, where it made
// three things of a line read for one.
test('status -v gives the plan a row under the account, with the start beside the estimate', { skip: NO_KO }, () => {
  const s = claude(status(), { subscriptionStatus: 'active', subscriptionCreatedAt: Date.parse('2026-06-14T12:00:00Z') });
  const row = locale => {
    const lines = renderStatus(s, { color: false, now: NOW, locale }).split('\n');
    const header = lines.findIndex(l => l.includes('b@example.com (oauth'));
    assert.doesNotMatch(lines[header], /subscribed|구독/);
    return lines[header + 1];
  };
  assert.equal(row('en-US'), '  Plan     active · est. renewal Oct 14 · subscribed since Jun 14, 2026');
  assert.equal(row('ko-KR'), '  구독     활성 · 10월 14일 갱신 예상 · 시작 2026년 6월 14일');
});

// Routing sets such a pick aside, so the header naming it would send the
// reader to an account nothing goes to. The card keeps the mark, since the
// pick is followed again once the plan is taken up.
test('a pick whose plan has ended is not where the header says new sessions go', () => {
  const s = status({ expiryRouting: { enabled: true, tolerance: 1.5 } });
  Object.assign(s.accounts[3], { preferred: true, subscriptionStatus: 'canceled' });
  const out = render(s);
  assert.doesNotMatch(out, /new sessions to/);
  assert.match(out, /spending soonest-expiring quota first/);
  assert.match(rowOf(out, 'c'), /subscription ended · preferred$/);
  assert.match(out, /c@example\.com: subscription ended — subscribe again at claude\.ai, or take it out: aipool disable · picked for new sessions, which follow Auto until it is back/);
  // An ended plan that is nobody's pick says nothing about new sessions.
  s.accounts[3].preferred = false;
  assert.doesNotMatch(render(s), /follow Auto/);
});

test('the mark stays on a picked account that is out for now, and a disabled one is not a pick', () => {
  const s = status();
  s.accounts[1].preferred = true; // at its weekly limit
  assert.match(rowOf(render(s), 'a'), /limit reached · back in 2d4h · preferred$/);
  s.accounts[1].preferred = false;
  s.accounts[0].preferred = true; // disabled
  const out = render(s);
  assert.doesNotMatch(out, /new sessions to/);
  assert.doesNotMatch(rowOf(out, 'off'), /preferred/);
});

test('a pool with both providers lists each under its own heading', () => {
  const s = status();
  s.accounts.push(
    { name: 'b@example.com (codex)', type: 'oauth', provider: 'codex', quota: { unified5h: 0.05, unified7d: 0.1 } },
    { name: 'x@example.com', type: 'oauth', provider: 'codex', unavailable: 'quota', quota: { unified7d: 1, unified7dReset: inMs(5 * H) } },
  );
  const out = render(s);
  assert.match(out, /^Claude · 2 of 4 available$/m);
  assert.match(out, /^Codex · 1 of 2 available$/m);
  assert.match(out, /up 5m\n\nNow using\n(?: {2}.*\n)+\nClaude · /, 'the first heading is set off from what is above it');
  const claude = out.indexOf('\nClaude'), codex = out.indexOf('\nCodex');
  assert.ok(claude > 0 && codex > claude, out);
  // Each account sits under its own provider, in the usual most-useful order.
  // Looked for from the first heading on: the block above it names accounts too.
  for (const n of ['b', 'c', 'a', 'off']) {
    const at = out.indexOf(`${n}@example.com `, claude);
    assert.ok(at > claude && at < codex, `${n} under Claude:\n${out}`);
  }
  assert.ok(out.indexOf('b@example.com (codex)') > codex);
  assert.ok(out.indexOf('x@example.com') > out.indexOf('b@example.com (codex)'));
  // The weekly average stays within a provider: Claude's three, Codex's two.
  assert.match(out, /Claude · 2 of 4 available\nFleet weekly .* 71% used · average of 3 enabled accounts/);
  assert.match(out, /Codex · 1 of 2 available\nFleet weekly .* 55% used · average of 2 enabled accounts/);
  assert.equal(out.match(/Fleet weekly/g).length, 2);
});

test('a provider with nothing left says when its first account is back', () => {
  const s = status();
  s.accounts.push({ name: 'x@example.com', type: 'oauth', provider: 'codex', unavailable: 'quota', quota: { unified7d: 1, unified7dReset: inMs(5 * H) } });
  assert.match(render(s), /^Codex · none available — next back in 5h$/m);
});

test('Claude family readings never add Sonnet or Fable bars to Codex cards', () => {
  const s = status();
  s.accounts[2].quota.unified7dSonnet = 0.2;
  s.accounts.push(
    { name: 'wk@example.com', provider: 'codex', quota: { unified7d: 0.18 } },
    { name: 'both@example.com', provider: 'codex', quota: { unified5h: 0.3, unified7d: 0.1 } },
  );
  const out = render(s);
  assert.match(cardOf(out, 'b'), /Sonnet/);
  assert.match(cardOf(out, 'b'), /Fable/);
  for (const name of ['wk', 'both']) {
    assert.match(cardOf(out, name), /Weekly/);
    assert.doesNotMatch(cardOf(out, name), /Sonnet|Fable|no reading yet/);
  }
});

test('Codex readings never add empty windows to Claude cards', () => {
  const s = status({ accounts: [
    { name: 'claude@example.com', quota: { unified7d: 0.2 } },
    { name: 'codex@example.com', provider: 'codex', quota: { unified5h: 0.3, unified7d: 0.1 } },
  ] });
  const out = render(s);
  assert.match(cardOf(out, 'codex'), /5h/);
  assert.doesNotMatch(cardOf(out, 'claude'), /5h|no reading yet/);
});

test('a Codex-only pool ignores stale Claude family fields', () => {
  const s = status();
  s.accounts = s.accounts.map(a => ({ ...a, provider: 'codex' }));
  assert.doesNotMatch(render(s), /Sonnet|Fable/);
});

test('a single-provider pool has no provider heading', () => {
  const out = render(status());
  assert.doesNotMatch(out, /^(Claude|Codex)\b/m);
  const codexOnly = status();
  codexOnly.accounts = codexOnly.accounts.map(a => ({ ...a, provider: 'codex' }));
  assert.doesNotMatch(render(codexOnly), /^(Claude|Codex)\b/m);
});

test('a Codex account that reports no 5h window draws no 5h bar', () => {
  const s = status();
  s.accounts.push(
    { name: 'wk@example.com', type: 'oauth', provider: 'codex', quota: { unified7d: 0.01, unified7dReset: inMs(6 * 24 * H) } },
    { name: 'both@example.com', type: 'oauth', provider: 'codex', quota: { unified5h: 0.3, unified7d: 0.1 } },
  );
  const out = render(s);
  assert.doesNotMatch(cardOf(out, 'wk'), /5h/);
  assert.match(cardOf(out, 'wk'), /Weekly {2}\[.*\] {3}1%  resets in 6d/);
  // A plan that does report a 5h window keeps the row.
  assert.match(cardOf(out, 'both'), /5h {6}\[.*\]  30%/);
  // A Claude account without a 5h reading still says it has none yet.
  assert.match(cardOf(out, 'off'), /5h {6}\[·{30}\] {4}–  no reading yet/);
});

// ── Now using: the account each platform is on ───────────────────────────────
//
// The cards mark the current account with a dot and a state, among every other
// account's, and the state reads "in use" only while a session runs. The block
// under the header names it outright, one row per platform.

// The rows of the block, as `label -> rest of the line`.
const nowUsing = out => {
  const all = out.split('\n');
  const start = all.indexOf('Now using');
  if (start < 0) return null;
  const rows = {};
  for (let i = start + 1; i < all.length && all[i].startsWith('  '); i++) {
    const [, label, rest] = all[i].match(/^ {2}(\S+) +(.*)$/);
    rows[label] = rest;
  }
  return rows;
};
const renderWith = (s, agy = null) => renderStatusCompact(s, { color: false, now: NOW, agy });

function bothPlatforms(overrides = {}) {
  return status({
    currentAccount: 'c@example.com',
    currentAccounts: { anthropic: 'c@example.com', codex: 'x@example.com (codex)' },
    sessions: { active: 0, known: 3, mode: 'off' },
    accounts: [
      { name: 'b@example.com', type: 'oauth', quota: { unified7d: 0.34 } },
      { name: 'c@example.com', type: 'oauth', quota: { unified7d: 0.8 } },
      { name: 'w@example.com (codex)', type: 'oauth', provider: 'codex', quota: { unified7d: 0.1 } },
      { name: 'x@example.com (codex)', type: 'oauth', provider: 'codex', quota: { unified7d: 0.2 } },
    ],
    ...overrides,
  });
}

test('each platform names the account it is on, right under the header', () => {
  const out = renderWith(bothPlatforms());
  assert.deepEqual(nowUsing(out), { Claude: 'c@example.com', Codex: 'x@example.com (codex)' });
  assert.match(out, /up 5m\n\nNow using\n/);
});

test('the current account is named even with nothing running on it', () => {
  // Every card reads "ready" here, so the cards alone do not say which one.
  const out = renderWith(bothPlatforms());
  assert.match(rowOf(out, 'c'), /ready$/);
  assert.equal(nowUsing(out).Claude, 'c@example.com');
});

test('under adaptive distribution the accounts carrying sessions are named, busiest first', () => {
  const s = bothPlatforms({ sessions: { active: 5, known: 5, mode: 'adaptive' } });
  s.accounts[0].sessions = 1;
  s.accounts[1].sessions = 4;
  const rows = nowUsing(renderWith(s));
  assert.equal(rows.Claude, 'c@example.com 4 · b@example.com 1');
  // Nothing is running on Codex, so its cursor is the only answer there is.
  assert.equal(rows.Codex, 'x@example.com (codex)');
});

test('even distribution names the accounts carrying sessions as well', () => {
  // Neither picker moves the cursor, so in either mode it is not where the work is.
  const s = bothPlatforms({ sessions: { active: 3, known: 3, mode: 'even' } });
  s.accounts[0].sessions = 3;
  const rows = nowUsing(renderWith(s));
  assert.equal(rows.Claude, 'b@example.com 3', 'not c, where the cursor sits');
  assert.equal(rows.Codex, 'x@example.com (codex)');
});

test('with sessions distributed, a cursor parked on an account that cannot serve reads as idle', () => {
  // Nothing routes through the cursor here, so nothing moves it off an account
  // that has since broken. It is not what the platform is on.
  for (const broken of [{ status: 'error' }, { disabled: true }, { unavailable: 'weekly' }]) {
    const s = bothPlatforms({ sessions: { active: 0, known: 3, mode: 'even' } });
    Object.assign(s.accounts[1], broken);
    assert.equal(nowUsing(renderWith(s)).Claude, 'idle', JSON.stringify(broken));
  }
  // Once something runs, the accounts running it are named whatever the cursor says.
  const busy = bothPlatforms({ sessions: { active: 2, known: 3, mode: 'even' } });
  busy.accounts[1].status = 'error';
  busy.accounts[0].sessions = 2;
  assert.equal(nowUsing(renderWith(busy)).Claude, 'b@example.com 2');
  // With distribution off the cursor is where the next request goes, and stays named.
  const off = bothPlatforms();
  off.accounts[1].status = 'error';
  assert.equal(nowUsing(renderWith(off)).Claude, 'c@example.com');
});

test('a platform nothing can serve says none', () => {
  const s = bothPlatforms({ currentAccounts: { anthropic: 'c@example.com', codex: null } });
  assert.equal(nowUsing(renderWith(s)).Codex, 'none');
});

test('a server that reports one cursor for the whole pool names only the platform it belongs to', () => {
  // No `currentAccounts`: the one cursor is Claude's, and says nothing of Codex.
  const s = bothPlatforms({ currentAccounts: undefined });
  assert.deepEqual(nowUsing(renderWith(s)), { Claude: 'c@example.com' });
});

test('Antigravity is listed with the account its CLI last reported', () => {
  const agy = { email: 'g@example.com', quota: {}, observedAt: NOW - 60_000 };
  assert.equal(nowUsing(renderWith(bothPlatforms(), agy)).Antigravity, 'g@example.com  observed');
  const old = { ...agy, observedAt: NOW - 3600_000 };
  assert.equal(nowUsing(renderWith(bothPlatforms(), old)).Antigravity, 'g@example.com  last observed 1h ago');
});

// The CLI reports only while it runs with its status-line hook on, so a reading
// can be any age. A month-old one read `last observed`, the same as one from
// eleven minutes back, over four bars at the level its windows stood at before
// they reset.
const DAY = 86400_000;
const agyBlock = out => {
  const lines = out.split('\n');
  const at = lines.indexOf('Antigravity');
  return at < 0 ? null : lines.slice(at, lines.indexOf('', at));
};
const agyReading = (age, quota) => ({ email: 'g@example.com', observedAt: NOW - age, quota });
const bucket = (remaining, resetAt) => ({ remaining_fraction: remaining, reset_time: new Date(resetAt).toISOString() });

test('an old Antigravity reading says how old, and draws no bar for a window that has reset', () => {
  const taken = NOW - 28 * DAY;
  const block = agyBlock(renderWith(bothPlatforms(), agyReading(28 * DAY, {
    'gemini-5h': bucket(1, taken + 5 * 3600_000),
    'gemini-weekly': bucket(1, taken + 7 * DAY),
    '3p-5h': bucket(0.4, taken + 5 * 3600_000),
    '3p-weekly': bucket(0.4, taken + 7 * DAY),
  })));
  assert.deepEqual(block, [
    'Antigravity',
    '○ g@example.com  last observed 28d ago',
    '    no current figures: every window in this reading has reset since',
  ]);
});

test('a window still running is drawn from an older reading, beside its age', () => {
  const block = agyBlock(renderWith(bothPlatforms(), agyReading(6 * 3600_000, {
    'gemini-5h': bucket(0.9, NOW - 3600_000),      // reset an hour ago
    'gemini-weekly': bucket(0.75, NOW + 2 * DAY),  // still the same week
  })));
  assert.equal(block[1], '○ g@example.com  last observed 6h ago');
  assert.equal(block.length, 3, 'one bar: the week, not the five hours that have rolled');
  assert.match(block[2], /^ {4}Gemini week .* 25% {2}resets in 2d$/);
});

test('a reading that never carried a figure gets no line about resets', () => {
  assert.deepEqual(agyBlock(renderWith(bothPlatforms(), agyReading(28 * DAY, {}))),
    ['Antigravity', '○ g@example.com  last observed 28d ago']);
});

test('a single-platform pool still names its account', () => {
  const s = status({ sessions: { active: 2, known: 3, mode: 'off' } });
  assert.deepEqual(nowUsing(renderWith(s)), { Claude: 'b@example.com' });
});

test('with no accounts and no Antigravity reading there is no block', () => {
  assert.equal(nowUsing(renderWith(status({ accounts: [], currentAccount: undefined }))), null);
});

// ── Artifacts: the one account they are published under ──────────────────────
//
// Not a platform's current account: an artifact belongs to whoever published
// it, so it goes to one fixed account while rotation moves the rest. The row
// says which account, and whether that is the default or one that was set.

const withArtifacts = artifacts => renderWith(bothPlatforms({ artifacts }));

test('by default artifacts go to the Claude Code login, named when the server has seen it', () => {
  const out = withArtifacts({ account: null, setting: null, problem: null, logins: [{ name: 'c@example.com' }] });
  assert.equal(nowUsing(out).Artifacts, 'c@example.com  default: Claude Code login · change: aipool artifacts NAME');
});

test('before any client has been seen the default is still stated', () => {
  const out = withArtifacts({ account: null, setting: null, problem: null, logins: [] });
  assert.equal(nowUsing(out).Artifacts, 'Claude Code login  default · not seen yet · change: aipool artifacts NAME');
});

test('a login that is not a pool account is said to be outside it', () => {
  const out = withArtifacts({ account: null, setting: null, problem: null, logins: [{ name: null }] });
  assert.match(nowUsing(out).Artifacts, /^an account outside this pool {2}default: Claude Code login/);
});

test('an account set for artifacts is shown as set, with the way back', () => {
  const out = withArtifacts({ account: 'b@example.com', setting: 'b@example.com', problem: null, logins: [{ name: 'c@example.com' }] });
  assert.equal(nowUsing(out).Artifacts, 'b@example.com  set · undo: aipool artifacts reset');
});

test('a setting the server cannot use shows where artifacts really go, and why', () => {
  const out = withArtifacts({ account: null, setting: 'gone@example.com', problem: 'is not an account in this pool', logins: [{ name: 'c@example.com' }] });
  assert.match(nowUsing(out).Artifacts, /^c@example\.com {2}default: Claude Code login/);
  assert.match(out, /Needs attention\n(?: {2}.*\n)* {2}artifacts: "gone@example\.com" is not an account in this pool, so the Claude Code login is used — set another: aipool artifacts NAME \| reset/);
});

test('a server that does not report artifacts gets no row rather than a guess', () => {
  assert.equal('Artifacts' in nowUsing(renderWith(bothPlatforms())), false);
});
