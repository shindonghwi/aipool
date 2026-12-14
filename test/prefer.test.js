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
import { preferRows, moveHighlight, renderPreferList, pickPreferRow, standingKey } from '../src/prefer.js';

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

test('the list is Auto and then the accounts a pick would matter for', () => {
  const config = {
    accounts: [
      { id: '1', name: 'a@example.com', type: 'oauth' },
      { id: '2', name: 'b@example.com', type: 'oauth' },
      { id: '3', name: 'off@example.com', type: 'oauth', disabled: true },
      // The only Codex account: nothing to put it ahead of.
      { id: '4', name: 'a@example.com', type: 'oauth', provider: 'codex' },
    ],
  };
  const live = new Map([
    [standingKey(config.accounts[0]), { quota: { unified7d: 0.71, unified7dReset: NOW + 39 * H } }],
    [standingKey(config.accounts[1]), { status: 'error' }],
    // Same name, other platform: must not be read as the Claude account's row.
    [standingKey(config.accounts[3]), { quota: { unified7d: 0.02, unified7dReset: NOW + 165 * H } }],
  ]);
  const rows = preferRows(config, live, NOW);
  assert.deepEqual(rows.map(r => [r.label, r.detail, r.current, r.heading]), [
    ['Auto', 'soonest-expiring quota first', true, null],
    ['a@example.com', '29% left · resets in 1d15h', false, null],
    ['b@example.com', 'error, cannot serve until it is logged in again', false, null],
  ]);
  assert.equal(rows[1].entry, config.accounts[0]);
});

test('the pick is marked current, and two platforms each get a heading', () => {
  const config = {
    expiryRouting: { enabled: false },
    accounts: [
      { id: '1', name: 'a', type: 'oauth' }, { id: '2', name: 'b', type: 'oauth', preferred: true },
      { id: '3', name: 'x', type: 'oauth', provider: 'codex' }, { id: '4', name: 'y', type: 'oauth', provider: 'codex' },
    ],
  };
  const rows = preferRows(config, new Map(), NOW);
  assert.deepEqual(rows.map(r => [r.label, r.current, r.heading]), [
    ['Auto', false, null],
    ['a', false, 'Claude'], ['b', true, null],
    ['x', false, 'Codex'], ['y', false, null],
  ]);
  assert.equal(rows[0].detail, 'no account first', 'what auto means with expiry routing off');
});

test('a lone account is listed when it is the pick, so the pick can be seen and undone', () => {
  const config = { accounts: [{ id: '1', name: 'only', type: 'oauth', preferred: true }] };
  assert.deepEqual(preferRows(config, new Map(), NOW).map(r => r.label), ['Auto', 'only']);
  delete config.accounts[0].preferred;
  assert.deepEqual(preferRows(config, new Map(), NOW).map(r => r.label), ['Auto']);
});

test('the highlight moves with the arrows and wraps at both ends', () => {
  assert.equal(moveHighlight(0, { name: 'down' }, 3), 1);
  assert.equal(moveHighlight(2, { name: 'down' }, 3), 0);
  assert.equal(moveHighlight(0, { name: 'up' }, 3), 2);
  assert.equal(moveHighlight(1, { name: 'k' }, 3), 0);
  assert.equal(moveHighlight(1, { name: 'j' }, 3), 2);
  assert.equal(moveHighlight(1, { name: 'x' }, 3), 1);
  assert.equal(moveHighlight(1, undefined, 3), 1);
});

test('the list draws one line per row, with the highlight and the current choice marked', () => {
  const rows = [
    { id: null, entry: null, label: 'Auto', detail: 'soonest-expiring quota first', current: true, heading: null },
    { id: '1', entry: {}, label: 'a@example.com', detail: '29% left', current: false, heading: null },
    { id: '2', entry: {}, label: 'b@example.com', detail: '', current: false, heading: null },
  ];
  assert.deepEqual(renderPreferList(rows, 1), [
    'New sessions go to:',
    '',
    '  Auto           soonest-expiring quota first · current',
    '❯ a@example.com  29% left',
    '  b@example.com',
    '',
    '↑/↓ move · enter apply · q cancel',
  ]);
});

// A stream that takes keys the way a terminal hands them over.
function terminal() {
  const input = new PassThrough();
  const modes = [];
  input.setRawMode = on => { modes.push(on); input.isRaw = on; };
  const output = new PassThrough();
  output.resume();
  return { input, output, modes };
}
const DOWN = '\x1b[B';
const UP = '\x1b[A';
const threeRows = () => ['Auto', 'a', 'b'].map((label, i) => ({ id: i ? String(i) : null, entry: i ? {} : null, label, detail: '', current: i === 0, heading: null }));

test('arrows then enter choose a row, and the terminal is put back', async () => {
  const { input, output, modes } = terminal();
  const chosen = pickPreferRow(threeRows(), { input, output });
  for (const key of [DOWN, DOWN, UP, '\r']) input.write(key);
  assert.equal(await chosen, 1);
  assert.deepEqual(modes, [true, false]);
});

test('q, escape and ctrl-c all back out without choosing', async () => {
  for (const key of ['q', '\x1b', '\x03']) {
    const { input, output, modes } = terminal();
    const chosen = pickPreferRow(threeRows(), { input, output, start: 2 });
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

test('prefer NAME stores the pick, prefer auto clears it, and nothing else in the entry moves', async (t) => {
  const path = await withConfig(t, [
    { name: 'a@example.com', type: 'oauth', accessToken: 'tok-a', refreshToken: 'ref-a', expiresAt: 1, priority: 2 },
    { name: 'b@example.com', type: 'oauth', accessToken: 'tok-b', refreshToken: 'ref-b', expiresAt: 2 },
  ]);

  const set = await runCli(path, ['prefer', 'b@example.com']);
  assert.equal(set.code, 0, set.stderr);
  assert.match(set.stdout, /New sessions go to "b@example\.com" first\. Sessions already running stay on their account\./);
  let accounts = await stored(path);
  assert.deepEqual(accounts.map(a => a.preferred), [undefined, true]);
  assert.deepEqual(accounts.map(a => [a.accessToken, a.refreshToken, a.expiresAt, a.priority]),
    [['tok-a', 'ref-a', 1, 2], ['tok-b', 'ref-b', 2, undefined]]);

  // Not a terminal: no list, the current choice and how to change it.
  const show = await runCli(path, ['prefer']);
  assert.match(show.stdout, /New sessions go to "b@example\.com" first\./);
  assert.match(show.stdout, /aipool prefer auto/);

  const auto = await runCli(path, ['prefer', 'auto']);
  assert.equal(auto.code, 0, auto.stderr);
  assert.match(auto.stdout, /Auto: new sessions follow the routing mode \(soonest-expiring quota first\)\./);
  accounts = await stored(path);
  assert.equal(accounts.some(a => 'preferred' in a), false);
});

test('prefer refuses an unknown account and a disabled one', async (t) => {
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
  assert.equal((await stored(path)).some(a => 'preferred' in a), false);
});
