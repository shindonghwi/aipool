import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccountManager } from '../src/account-manager.js';
import { syncAccountsFromDisk } from '../src/sync-accounts.js';
import { setPreferredAccount, ConfigOpError } from '../src/config-ops.js';
import { preferRows, preferSummary, savedSelection, selectRow, pendingChanges, moveHighlight, renderPreferList, pickPreferences, standingKey } from '../src/prefer.js';

// `aipool prefer`: the operator picks the account new sessions go to first, in
// place of the one the routing mode would have chosen. It holds while that
// account can serve and moves nothing that is already running.

const H = 3600_000;

function oauth(name, extra = {}) {
  return { name, type: 'oauth', accessToken: 't-' + name, refreshToken: 'r', expiresAt: Date.now() + H, ...extra };
}

// [weekly used, hours until that week resets]
function weekly(am, index, used, hours) {
  const q = am.accounts[index].quota;
  q.unified7d = used;
  q.unified7dReset = Date.now() + hours * H;
  am.accounts[index].probing = false;
}

// Three accounts where expiry routing has a clear first choice that is NOT the
// pick: `soon` holds most of its week and loses it in a day.
function fleet(preferred, opts = {}) {
  const am = new AccountManager(
    [oauth('soon'), oauth('picked', { preferred }), oauth('late')],
    0.98,
    { distributeSessions: true, expiryRouting: { enabled: true, tolerance: 1 }, ...opts },
  );
  weekly(am, 0, 0.10, 24);
  weekly(am, 1, 0.50, 120);
  weekly(am, 2, 0.50, 160);
  return am;
}

const place = (am, sessionId, provider) => {
  const account = am.getActiveAccount(null, null, null, sessionId, provider);
  if (account) am.recordSession(sessionId, account.index);
  return account?.name ?? null;
};

// ── where sessions go ───────────────────────────────────────────────────────

test('with nothing picked, new sessions follow expiry routing', () => {
  assert.equal(place(fleet(false), 's1'), 'soon');
});

test('new sessions go to the picked account, whatever expiry routing would choose', () => {
  const am = fleet(true);
  assert.deepEqual(['s1', 's2', 's3'].map(id => place(am, id)), ['picked', 'picked', 'picked']);
});

test('a session already running stays on its account when another is picked', () => {
  const am = fleet(false);
  assert.equal(place(am, 'running'), 'soon');
  am.accounts[1].preferred = true;
  assert.equal(place(am, 'running'), 'soon', 'its cache is on that account');
  assert.equal(place(am, 'new'), 'picked');
});

test('past its limit the pick steps aside, and comes back when it can serve', () => {
  const am = fleet(true);
  weekly(am, 1, 0.99, 120); // over the switch threshold
  assert.equal(place(am, 's1'), 'soon', 'the routing mode decides while the pick is out');
  weekly(am, 1, 0.05, 160); // its week rolled
  assert.equal(place(am, 's2'), 'picked');
});

test('a disabled or broken pick is passed over the same way', () => {
  const disabled = fleet(true);
  disabled.setDisabled(1, true);
  assert.equal(place(disabled, 's1'), 'soon');

  const broken = fleet(true);
  broken.accounts[1].status = 'error';
  assert.equal(place(broken, 's1'), 'soon');
});

// An ended plan is the one way a pick is out of reach that nothing else on the
// account shows: its status is `active` and its quota has room. Upstream
// refuses its requests, the refusal holds it out for a few minutes, and as the
// pick it was the whole candidate set again each time that hold lapsed.
test('a pick whose plan has ended is set aside, and followed again once the plan is taken up', () => {
  const am = fleet(true);
  am.applyProfileData(1, { subscriptionStatus: 'canceled' });
  assert.deepEqual(['s1', 's2'].map(id => place(am, id)), ['soon', 'soon'], 'the routing mode decides, as with nothing picked');
  assert.equal(am.accounts[1].preferred, true, 'the pick itself is kept');
  am.applyProfileData(1, { subscriptionStatus: 'active' });
  assert.equal(place(am, 's3'), 'picked');

  // Only on upstream's word that it is over: a plan that wants attention, or
  // one whose standing was never read, is still the pick.
  const pastDue = fleet(true);
  pastDue.applyProfileData(1, { subscriptionStatus: 'past_due' });
  assert.equal(place(pastDue, 's1'), 'picked');
  assert.equal(place(fleet(true), 's1'), 'picked');
});

test('a pick on one platform says nothing about the other', () => {
  const am = new AccountManager([
    oauth('claude-a'), oauth('claude-b'),
    oauth('codex-a', { provider: 'codex', accountId: 'x' }), oauth('codex-b', { provider: 'codex', accountId: 'y', preferred: true }),
  ], 0.98, { distributeSessions: true });
  assert.equal(place(am, 'c1', 'codex'), 'codex-b');
  assert.equal(place(am, 'c2', 'codex'), 'codex-b');
  // Claude has no pick: its sessions spread as they always did.
  assert.deepEqual([place(am, 'a1', 'anthropic'), place(am, 'a2', 'anthropic')].sort(), ['claude-a', 'claude-b']);
});

// Without session distribution every request follows one cursor, and nothing
// would move it onto the pick short of the current account running out.
test('with distribution off the cursor moves to the pick and rests there', () => {
  const am = new AccountManager([oauth('a'), oauth('b', { preferred: false })], 0.98);
  assert.equal(am.getActiveAccount(null, null, null, 's1').name, 'a');
  am.accounts[1].preferred = true;
  assert.equal(am.getActiveAccount(null, null, null, 's1').name, 'b');
  assert.equal(am.getActiveAccount(null, null, null, 's2').name, 'b');
  // Cleared, it stays where it is: auto does not send traffic anywhere.
  am.accounts[1].preferred = false;
  assert.equal(am.getActiveAccount(null, null, null, 's1').name, 'b');
});

test('with distribution off the cursor is not drawn to a pick whose plan has ended', () => {
  const am = new AccountManager([oauth('a'), oauth('b', { preferred: false })], 0.98);
  assert.equal(am.getActiveAccount(null, null, null, 's1').name, 'a');
  am.applyProfileData(1, { subscriptionStatus: 'canceled' });
  am.accounts[1].preferred = true;
  assert.equal(am.getActiveAccount(null, null, null, 's1').name, 'a');
  am.applyProfileData(1, { subscriptionStatus: 'active' });
  assert.equal(am.getActiveAccount(null, null, null, 's1').name, 'b');
});

test('status reports the pick', () => {
  const rows = fleet(true).getStatus().accounts;
  assert.deepEqual(rows.map(a => a.preferred), [false, true, false]);
});

// ── the setting ─────────────────────────────────────────────────────────────

const entries = () => ({
  accounts: [
    { id: '1', name: 'a', type: 'oauth', accessToken: 't' },
    { id: '2', name: 'b', type: 'oauth', accessToken: 't' },
    { id: '3', name: 'x', type: 'oauth', provider: 'codex', accessToken: 't' },
    { id: '4', name: 'y', type: 'oauth', provider: 'codex', accessToken: 't' },
  ],
});
const picks = config => config.accounts.filter(a => a.preferred).map(a => a.name);

test('one pick per platform: a new one replaces the old one there and nowhere else', () => {
  const config = entries();
  assert.equal(setPreferredAccount(config, config.accounts[0]), true);
  assert.equal(setPreferredAccount(config, config.accounts[3]), true);
  assert.deepEqual(picks(config), ['a', 'y']);
  assert.equal(setPreferredAccount(config, config.accounts[1]), true);
  assert.deepEqual(picks(config), ['b', 'y'], 'the Codex pick stands');
  assert.equal(setPreferredAccount(config, config.accounts[1]), false, 'picking it again changes nothing');
});

test('auto for one platform clears that platform alone', () => {
  const config = entries();
  setPreferredAccount(config, config.accounts[0]);
  setPreferredAccount(config, config.accounts[2]);
  assert.equal(setPreferredAccount(config, null, 'codex'), true);
  assert.deepEqual(picks(config), ['a']);
  assert.equal(setPreferredAccount(config, null, 'codex'), false);
  assert.equal(setPreferredAccount(config, null, 'anthropic'), true);
  assert.deepEqual(picks(config), []);
});

test('auto clears every pick and leaves no key behind', () => {
  const config = entries();
  setPreferredAccount(config, config.accounts[0]);
  setPreferredAccount(config, config.accounts[2]);
  assert.equal(setPreferredAccount(config, null), true);
  assert.equal(config.accounts.some(a => 'preferred' in a), false);
  assert.equal(setPreferredAccount(config, null), false);
});

test('a disabled account, or one that is not in the config, is refused', () => {
  const config = entries();
  config.accounts[1].disabled = true;
  assert.throws(() => setPreferredAccount(config, config.accounts[1]), ConfigOpError);
  assert.throws(() => setPreferredAccount(config, { name: 'stranger' }), ConfigOpError);
  assert.deepEqual(picks(config), []);
});

test('a reload applies the pick to the running fleet, and takes it back off', async () => {
  const mem = [oauth('a'), oauth('b')].map((a, i) => ({ ...a, id: `e${i}` }));
  const am = new AccountManager(mem.map(a => ({ ...a })), 0.98, { distributeSessions: true });
  const disk = mem.map(a => ({ ...a }));

  disk[1].preferred = true;
  await syncAccountsFromDisk({ accounts: disk }, { accounts: mem }, am);
  assert.deepEqual(am.accounts.map(a => a.preferred), [false, true]);
  assert.equal(mem[1].preferred, true, 'the server saves from this copy');

  delete disk[1].preferred;
  await syncAccountsFromDisk({ accounts: disk }, { accounts: mem }, am);
  assert.deepEqual(am.accounts.map(a => a.preferred), [false, false]);
  assert.equal('preferred' in mem[1], false, 'or its next save would put the pick back');
});

// ── the list ────────────────────────────────────────────────────────────────

const NOW = Date.parse('2026-12-14T00:00:00Z');
const shape = rows => rows.map(r => [r.provider, r.label, r.current, r.heading]);

test('each platform gets its own Auto row and its accounts, one account or several', () => {
  const config = {
    accounts: [
      { id: '1', name: 'a@example.com', type: 'oauth' },
      { id: '2', name: 'b@example.com', type: 'oauth' },
      { id: '3', name: 'off@example.com', type: 'oauth', disabled: true },
      // The only Codex account. Its platform is still answered for itself.
      { id: '4', name: 'a@example.com', type: 'oauth', provider: 'codex' },
    ],
  };
  const live = new Map([
    [standingKey(config.accounts[0]), { quota: { unified7d: 0.71, unified7dReset: NOW + 39 * H } }],
    [standingKey(config.accounts[1]), { status: 'error' }],
    // Same name, other platform: each row reads its own account's standing.
    [standingKey(config.accounts[3]), { quota: { unified7d: 0.02, unified7dReset: NOW + 165 * H } }],
  ]);
  const rows = preferRows(config, live, NOW);
  assert.deepEqual(rows.map(r => [r.provider, r.label, r.detail, r.current, r.heading]), [
    ['anthropic', 'Auto', 'soonest-expiring quota first', true, 'Claude'],
    ['anthropic', 'a@example.com', '29% left · resets in 1d15h', false, null],
    ['anthropic', 'b@example.com', 'error, cannot serve until it is logged in again', false, null],
    ['codex', 'Auto', 'soonest-expiring quota first', true, 'Codex'],
    ['codex', 'a@example.com', '98% left · resets in 6d21h', false, null],
  ]);
  assert.equal(rows[1].entry, config.accounts[0]);
  assert.equal(rows[4].entry, config.accounts[3]);
});

test('an account whose plan has ended says so in the list', () => {
  const config = { accounts: [{ id: '1', name: 'a', type: 'oauth' }, { id: '2', name: 'b', type: 'oauth' }] };
  const live = new Map([[standingKey(config.accounts[1]), { subscriptionStatus: 'canceled', quota: { unified7d: 0.05, unified7dReset: NOW + 100 * H } }]]);
  const rows = preferRows(config, live, NOW);
  assert.equal(rows[2].detail, 'subscription ended, its requests are refused');
});

test('what the config holds is marked current, platform by platform', () => {
  const config = {
    expiryRouting: { enabled: false },
    accounts: [
      { id: '1', name: 'a', type: 'oauth' }, { id: '2', name: 'b', type: 'oauth', preferred: true },
      { id: '3', name: 'x', type: 'oauth', provider: 'codex' }, { id: '4', name: 'y', type: 'oauth', provider: 'codex' },
    ],
  };
  const rows = preferRows(config, new Map(), NOW);
  assert.deepEqual(shape(rows), [
    ['anthropic', 'Auto', false, 'Claude'], ['anthropic', 'a', false, null], ['anthropic', 'b', true, null],
    ['codex', 'Auto', true, 'Codex'], ['codex', 'x', false, null], ['codex', 'y', false, null],
  ]);
  assert.equal(rows[0].detail, 'no account first', 'what auto means with expiry routing off');
  assert.deepEqual(preferSummary(config), [
    'Claude: new sessions go to "b" first',
    'Codex: auto (no account first)',
  ]);
});

test('a platform with no enabled account is not listed', () => {
  const config = { accounts: [{ id: '1', name: 'x', type: 'oauth', provider: 'codex' }, { id: '2', name: 'gone', type: 'oauth', disabled: true }] };
  assert.deepEqual(shape(preferRows(config, new Map(), NOW)), [['codex', 'Auto', true, 'Codex'], ['codex', 'x', false, null]]);
  assert.deepEqual(preferRows({ accounts: [] }), []);
});

// ── marking rows ────────────────────────────────────────────────────────────

const twoPlatforms = () => preferRows({
  accounts: [
    { id: '1', name: 'a', type: 'oauth' }, { id: '2', name: 'b', type: 'oauth', preferred: true },
    { id: '3', name: 'x', type: 'oauth', provider: 'codex' }, { id: '4', name: 'y', type: 'oauth', provider: 'codex' },
  ],
}, new Map(), NOW);
// rows: 0 Claude Auto · 1 a · 2 b (saved) · 3 Codex Auto (saved) · 4 x · 5 y

test('the list opens marked as the config stands, and a mark replaces only its own platform\'s', () => {
  const rows = twoPlatforms();
  const saved = savedSelection(rows);
  assert.deepEqual([...saved], [['anthropic', 2], ['codex', 3]]);
  assert.equal(pendingChanges(rows, saved), 0);

  const codex = selectRow(saved, rows, 5);
  assert.deepEqual([...codex], [['anthropic', 2], ['codex', 5]], 'the Claude mark is untouched');
  assert.equal(pendingChanges(rows, codex), 1);
  assert.deepEqual([...saved], [['anthropic', 2], ['codex', 3]], 'marking does not edit the map it was given');

  const both = selectRow(codex, rows, 0);
  assert.deepEqual([...both], [['anthropic', 0], ['codex', 5]]);
  assert.equal(pendingChanges(rows, both), 2);
  // Marked back to what is saved, it is no longer a change.
  assert.equal(pendingChanges(rows, selectRow(both, rows, 2)), 1);
  // Apply is not a row.
  assert.equal(selectRow(both, rows, rows.length), both);
});

test('the highlight moves with the arrows and wraps at both ends', () => {
  assert.equal(moveHighlight(0, { name: 'down' }, 3), 1);
  assert.equal(moveHighlight(2, { name: 'down' }, 3), 0);
  assert.equal(moveHighlight(0, { name: 'up' }, 3), 2);
  assert.equal(moveHighlight(1, { name: 'k' }, 3), 0);
  assert.equal(moveHighlight(1, { name: 'j' }, 3), 2);
  assert.equal(moveHighlight(0, { name: 'end' }, 3), 2);
  assert.equal(moveHighlight(2, { name: 'home' }, 3), 0);
  assert.equal(moveHighlight(1, { name: 'x' }, 3), 1);
  assert.equal(moveHighlight(1, undefined, 3), 1);
});

test('the list shows each platform\'s mark, and Apply says how much would change', () => {
  const rows = twoPlatforms();
  const marked = selectRow(savedSelection(rows), rows, 4);
  assert.deepEqual(renderPreferList(rows, 4, marked), [
    'New sessions go to:',
    '',
    '  Claude',
    '    ○ Auto  soonest-expiring quota first',
    '    ○ a',
    '    ● b     current',
    '  Codex',
    '    ○ Auto  soonest-expiring quota first · current',
    '❯   ● x',
    '    ○ y',
    '',
    '    [ Apply ]  1 change',
    '',
    '↑/↓ move · space select · enter on Apply to save · q cancel',
  ]);
  const onApply = renderPreferList(rows, rows.length, savedSelection(rows));
  assert.equal(onApply[11], '❯   [ Apply ]  no changes');
  assert.equal(onApply[5], '    ● b     current');
});

// A stream that takes keys the way a terminal hands them over.
function terminal() {
  const input = new PassThrough();
  const modes = [];
  input.setRawMode = on => { modes.push(on); input.isRaw = on; };
  const output = new PassThrough();
  let screen = '';
  output.on('data', chunk => { screen += chunk; });
  return { input, output, modes, lastFrame: () => screen.slice(screen.lastIndexOf('New sessions go to:')) };
}
const DOWN = '\x1b[B';
const UP = '\x1b[A';
const END = '\x1b[F';
const labels = picked => picked && picked.map(r => `${r.provider}:${r.label}`);

test('space marks a row and shows it at once; nothing is chosen until Apply', async () => {
  const { input, output, modes, lastFrame } = terminal();
  const rows = twoPlatforms();
  const chosen = pickPreferences(rows, { input, output });
  let settled = false;
  chosen.then(() => { settled = true; });

  // Opens on the Claude mark (b). Up one to `a`, space.
  input.write(UP);
  input.write(' ');
  await new Promise(resolve => setImmediate(resolve));
  assert.match(lastFrame(), /❯ {3}● a\n {4}○ b {5}current/, 'the mark moved to a, on screen');
  assert.match(lastFrame(), /\[ Apply \] {2}1 change/);
  assert.equal(settled, false, 'marking saves nothing');

  // Down to Codex y, space; then Apply, enter.
  for (const key of [DOWN, DOWN, DOWN, DOWN, ' ', DOWN, '\r']) input.write(key);
  assert.deepEqual(labels(await chosen), ['anthropic:a', 'codex:y']);
  assert.deepEqual(modes, [true, false], 'the terminal is put back');
});

test('enter on a row marks it like space, and only Apply ends the list', async () => {
  const { input, output } = terminal();
  const chosen = pickPreferences(twoPlatforms(), { input, output });
  // On b. Enter there, then on Codex Auto, changes nothing and does not apply.
  for (const key of ['\r', DOWN, '\r', END, ' ']) input.write(key);
  const picked = await chosen;
  assert.deepEqual(labels(picked), ['anthropic:b', 'codex:Auto']);
  assert.equal(picked.every(r => r.current), true, 'the answer the config already holds');
});

test('q, escape and ctrl-c all back out without choosing', async () => {
  for (const key of ['q', '\x1b', '\x03']) {
    const { input, output, modes } = terminal();
    const chosen = pickPreferences(twoPlatforms(), { input, output });
    input.write(' ');
    input.write(key);
    assert.equal(await chosen, null, JSON.stringify(key));
    assert.deepEqual(modes, [true, false]);
  }
});

// ── the command ─────────────────────────────────────────────────────────────

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));

async function withConfig(t, accounts) {
  const dir = await mkdtemp(join(tmpdir(), 'aipool-prefer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  // A port nothing listens on, so the reload notification is a no-op.
  await writeFile(path, JSON.stringify({ proxy: { port: 3, apiKey: 'tc-test' }, upstream: 'https://api.anthropic.com', upstreamProxy: false, accounts }));
  return path;
}

function runCli(configPath, cliArgs) {
  const child = spawn(process.execPath, [cliPath, ...cliArgs], {
    env: { ...process.env, AIPOOL_CONFIG: configPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', c => { stdout += c; });
  child.stderr.on('data', c => { stderr += c; });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI did not exit')); }, 10_000);
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('exit', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

const stored = async path => JSON.parse(await readFile(path, 'utf8')).accounts;
const storedPicks = async path => (await stored(path)).filter(a => a.preferred).map(a => a.name);

test('prefer NAME stores the pick and nothing else in the entry moves', async (t) => {
  const path = await withConfig(t, [
    { name: 'a@example.com', type: 'oauth', accessToken: 'tok-a', refreshToken: 'ref-a', expiresAt: 1, priority: 2 },
    { name: 'b@example.com', type: 'oauth', accessToken: 'tok-b', refreshToken: 'ref-b', expiresAt: 2 },
  ]);

  const set = await runCli(path, ['prefer', 'b@example.com']);
  assert.equal(set.code, 0, set.stderr);
  assert.match(set.stdout, /^Claude: new sessions go to "b@example\.com" first$/m);
  assert.match(set.stdout, /^Sessions already running stay on their account\.$/m);
  const accounts = await stored(path);
  assert.deepEqual(accounts.map(a => a.preferred), [undefined, true]);
  assert.deepEqual(accounts.map(a => [a.accessToken, a.refreshToken, a.expiresAt, a.priority]),
    [['tok-a', 'ref-a', 1, 2], ['tok-b', 'ref-b', 2, undefined]]);

  const again = await runCli(path, ['prefer', 'b@example.com']);
  assert.match(again.stdout, /^No change\.$/m);
});

test('each platform is set and cleared on its own from the command line', async (t) => {
  const path = await withConfig(t, [
    { name: 'a@example.com', type: 'oauth', accessToken: 't' },
    { name: 'b@example.com', type: 'oauth', accessToken: 't' },
    { name: 'x@example.com', type: 'oauth', provider: 'codex', accessToken: 't' },
    { name: 'y@example.com', type: 'oauth', provider: 'codex', accessToken: 't' },
  ]);
  await runCli(path, ['prefer', 'b@example.com']);
  await runCli(path, ['prefer', 'y@example.com']);
  assert.deepEqual(await storedPicks(path), ['b@example.com', 'y@example.com']);

  // Not a terminal: no list. Where each platform stands, and how to change it.
  const show = await runCli(path, ['prefer']);
  assert.equal(show.code, 0, show.stderr);
  assert.match(show.stdout, /^Claude: new sessions go to "b@example\.com" first\nCodex: new sessions go to "y@example\.com" first\n/);
  assert.match(show.stdout, /aipool prefer auto \[platform\]/);

  const codex = await runCli(path, ['prefer', 'auto', 'codex']);
  assert.equal(codex.code, 0, codex.stderr);
  assert.match(codex.stdout, /^Claude: new sessions go to "b@example\.com" first\nCodex: auto \(soonest-expiring quota first\)$/m);
  assert.deepEqual(await storedPicks(path), ['b@example.com']);

  // By its label too, and then everything at once.
  await runCli(path, ['prefer', 'x@example.com']);
  await runCli(path, ['prefer', 'auto', 'Claude']);
  assert.deepEqual(await storedPicks(path), ['x@example.com']);
  const all = await runCli(path, ['prefer', 'auto']);
  assert.match(all.stdout, /^Claude: auto \(soonest-expiring quota first\)\nCodex: auto \(soonest-expiring quota first\)$/m);
  assert.equal((await stored(path)).some(a => 'preferred' in a), false);
});

test('prefer refuses an unknown account, a disabled one, and a platform it does not route', async (t) => {
  const path = await withConfig(t, [
    { name: 'a@example.com', type: 'oauth', accessToken: 't' },
    { name: 'off@example.com', type: 'oauth', accessToken: 't', disabled: true },
  ]);
  const unknown = await runCli(path, ['prefer', 'nobody@example.com']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /Account "nobody@example\.com" not found/);

  const disabled = await runCli(path, ['prefer', 'off@example.com']);
  assert.equal(disabled.code, 1);
  assert.match(disabled.stderr, /is disabled/);

  const platform = await runCli(path, ['prefer', 'auto', 'antigravity']);
  assert.equal(platform.code, 1);
  assert.match(platform.stderr, /Usage: aipool prefer/);
  assert.equal((await stored(path)).some(a => 'preferred' in a), false);
});
