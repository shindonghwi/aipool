import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountManager } from '../src/account-manager.js';
import { Prober } from '../src/prober.js';
import { createProxyServer } from '../src/server.js';
import { resolveAccounts } from '../src/resolve-accounts.js';
import { syncAccountsFromDisk, reimportRejectedAccounts, rejectedAccountReimporter, syncCodexLoginsForProbe } from '../src/sync-accounts.js';

// Signing in to the Codex CLI again writes the new login to its auth.json, and
// an account that reads its credential from that file (`importFrom`) is meant
// to follow it. A running server did not: reload read the file as Claude Code's
// and found no token in it, and nothing read it at all once the account was in
// `error`. The owner signed in again and every Codex request still got the
// synthetic 429 until the proxy was restarted.

const DAY = 86400_000;
const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
// An access token the way the Codex CLI stores one: a JWT whose `exp` is the
// only expiry on record.
const accessToken = (label, expiresAt) => `${b64u({ alg: 'none' })}.${b64u({ exp: Math.floor(expiresAt / 1000), label })}.sig`;

async function withTmp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'aipool-relogin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeLogin(path, { access, refresh, accountId = 'acct-1' }) {
  await writeFile(path, JSON.stringify({ tokens: { access_token: access, refresh_token: refresh, account_id: accountId } }));
}

// A server that started on the first login in `path`, the way index.js builds
// one: the config entry delegates to the file and the manager holds what the
// file held at startup.
async function startedOn(path, entry = {}) {
  const config = { accounts: [{ id: 'e1', name: 'codex', type: 'oauth', provider: 'codex', importFrom: path, ...entry }] };
  const am = new AccountManager(await resolveAccounts(config), 0.98);
  return { config, am, account: am.accounts[0] };
}

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

test('a reload picks up a new Codex login from the file the account imports', async (t) => {
  const path = join(await withTmp(t), 'auth.json');
  const freshExpiry = Math.floor((Date.now() + 10 * DAY) / 1000) * 1000;
  const old = accessToken('old', Date.now() + 3 * DAY);
  const fresh = accessToken('new', freshExpiry);
  await writeLogin(path, { access: old, refresh: 'rt-old' });
  const { config, am, account } = await startedOn(path);
  account.status = 'error'; // upstream rejected the old login

  await writeLogin(path, { access: fresh, refresh: 'rt-new', accountId: 'acct-2' });
  await syncAccountsFromDisk({ accounts: config.accounts.map(a => ({ ...a })) }, config, am);

  assert.equal(account.credential, fresh);
  assert.equal(account.refreshToken, 'rt-new');
  assert.equal(account.status, 'active', 'a new login puts the account back in rotation');
  assert.equal(account.accountId, 'acct-2', 'the header names the account the new token is scoped to');
  assert.equal(account.expiresAt, freshExpiry, 'and its expiry is the new token\'s, not the old one\'s');
});

// The proxy refreshes the pair it holds, and the file keeps the older copy.
// That copy's refresh token is spent, so taking it back would break the account.
test('a reload keeps a token the proxy refreshed over the older copy in the file', async (t) => {
  const path = join(await withTmp(t), 'auth.json');
  await writeLogin(path, { access: accessToken('file', Date.now() + 3 * DAY), refresh: 'rt-file' });
  const { config, am, account } = await startedOn(path);
  am.updateAccountTokens(0, { accessToken: 'refreshed-here', refreshToken: 'rt-rotated', expiresAt: Date.now() + 10 * DAY });

  await syncAccountsFromDisk({ accounts: config.accounts.map(a => ({ ...a })) }, config, am);

  assert.equal(account.credential, 'refreshed-here');
  assert.equal(account.refreshToken, 'rt-rotated');
});

test('a rejected account comes back once its file holds a new login', async (t) => {
  const path = join(await withTmp(t), 'auth.json');
  const old = accessToken('old', Date.now() + 3 * DAY);
  await writeLogin(path, { access: old, refresh: 'rt-old' });
  const { config, am, account } = await startedOn(path);
  account.status = 'error';

  // Still the login upstream rejected: nothing to take.
  assert.equal(await reimportRejectedAccounts(config, am), 0);
  assert.equal(account.status, 'error');

  const fresh = accessToken('new', Date.now() + 10 * DAY);
  await writeLogin(path, { access: fresh, refresh: 'rt-new' });
  assert.equal(await reimportRejectedAccounts(config, am), 1);
  assert.equal(account.credential, fresh);
  assert.equal(account.status, 'active');
});

test('a quota probe recovers a rejected CLI login even with another Codex account available', async t => {
  const path = join(await withTmp(t), 'auth.json');
  const old = accessToken('old', Date.now() + DAY);
  await writeLogin(path, { access: old, refresh: 'rt-old' });
  const { config, am, account } = await startedOn(path);
  am.addAccount({ id: 'e2', name: 'other', type: 'oauth', provider: 'codex', accountId: 'acct-2', accessToken: 'other' });
  let writes = 0;
  am.onTokenRefresh(() => { writes++; });
  account.status = 'error';
  account._deadRefreshToken = 'rt-old';
  const seen = [];
  const prober = new Prober(am, {
    syncCodexLogins: () => syncCodexLoginsForProbe(config, am),
    codexProbeFn: async a => { seen.push(a.credential); return {}; },
  });
  await prober.probeAll();
  assert.deepEqual(seen.splice(0), ['other'], 'the rejected login stays out');

  const fresh = accessToken('new', Date.now() + 10 * DAY);
  await writeLogin(path, { access: fresh, refresh: 'rt-new', accountId: 'acct-2' });
  await prober.probeAll();
  assert.deepEqual(seen.splice(0), ['other'], 'a status check must not switch the row to a different account');
  assert.equal(account.status, 'error');

  await writeLogin(path, { access: fresh, refresh: 'rt-new' });
  await prober.probeAll();
  assert.deepEqual(seen, [fresh, 'other']);
  assert.equal(account.status, 'active');
  assert.equal(prober.getStatus().accounts[0].status, 'ok');
  assert.equal(writes, 0, 'reading the CLI login must not copy it to the pool config');
});

test('a probe uses a rotated CLI login before trying to refresh the expired one', async t => {
  const path = join(await withTmp(t), 'auth.json');
  await writeLogin(path, { access: accessToken('expired', Date.now() - DAY), refresh: 'rt-used' });
  const { config, am } = await startedOn(path);
  let refreshes = 0;
  am._codexRefreshFn = async () => { refreshes++; throw new Error('spent refresh token'); };
  const fresh = accessToken('rotated', Date.now() + 10 * DAY);
  await writeLogin(path, { access: fresh, refresh: 'rt-rotated' });
  const seen = [];
  const prober = new Prober(am, {
    syncCodexLogins: () => syncCodexLoginsForProbe(config, am),
    codexProbeFn: async a => { seen.push(a.credential); return {}; },
  });
  await prober.probeAll();
  assert.equal(refreshes, 0);
  assert.deepEqual(seen, [fresh]);
});

test('only a rejected account that delegates to a file is re-read', async (t) => {
  const path = join(await withTmp(t), 'auth.json');
  await writeLogin(path, { access: accessToken('cli', Date.now() + 10 * DAY), refresh: 'rt-cli' });
  const config = {
    accounts: [
      // In rotation: its file is left alone, whatever it holds.
      { id: 'e1', name: 'healthy', type: 'oauth', provider: 'codex', importFrom: path, accessToken: 'held', refreshToken: 'rt-held' },
      // Rejected, but its credential came from `aipool login --codex`.
      { id: 'e2', name: 'own', type: 'oauth', provider: 'codex', accessToken: 'own', refreshToken: 'rt-own', accountId: 'acct-own' },
    ],
  };
  const am = new AccountManager(config.accounts.map(a => ({ ...a })), 0.98);
  am.accounts[1].status = 'error';

  assert.equal(await reimportRejectedAccounts(config, am), 0);
  assert.equal(am.accounts[0].credential, 'held');
  assert.equal(am.accounts[1].credential, 'own');
  assert.equal(am.accounts[1].status, 'error');
});

test('the file is read once for a burst of refused requests, and again after the floor', async (t) => {
  const path = join(await withTmp(t), 'auth.json');
  await writeLogin(path, { access: accessToken('old', Date.now() + 3 * DAY), refresh: 'rt-old' });
  const { config, am, account } = await startedOn(path);
  account.status = 'error';
  let clock = 1_000_000;
  const reimport = rejectedAccountReimporter(config, am, { floorMs: 5000, now: () => clock });

  assert.equal(await reimport(), 0);
  await writeLogin(path, { access: accessToken('new', Date.now() + 10 * DAY), refresh: 'rt-new' });
  clock += 1000;
  assert.equal(await reimport(), 0, 'inside the floor the file is not read again');
  assert.equal(account.status, 'error');

  clock += 5000;
  // Two requests refused at once share one read and both learn the outcome.
  assert.deepEqual(await Promise.all([reimport(), reimport()]), [1, 1]);
  assert.equal(account.status, 'active');
});

// End to end: the account is already out of rotation when the owner signs in
// again, so the next request is the first thing that can notice.
test('a request refused for a dead login is served once the owner has signed in again', async (t) => {
  const path = join(await withTmp(t), 'auth.json');
  const old = accessToken('old', Date.now() + 3 * DAY);
  const fresh = accessToken('new', Date.now() + 10 * DAY);
  await writeLogin(path, { access: old, refresh: 'rt-old' });

  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push((req.headers.authorization || '').replace(/^Bearer /, ''));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const upstreamPort = await listen(upstream);
  const { config, am, account } = await startedOn(path, { upstream: `http://127.0.0.1:${upstreamPort}` });
  account.status = 'error';

  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, accounts: config.accounts }, {
    reimportCredentials: rejectedAccountReimporter(config, am, { floorMs: 0 }),
  });
  const proxyPort = await listen(proxy);
  t.after(() => { proxy.close(); proxy.closeAllConnections(); upstream.close(); upstream.closeAllConnections(); });

  const send = async () => {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/backend-api/codex/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.6-sol', input: [], stream: true }),
    });
    await res.text();
    return res.status;
  };

  assert.equal(await send(), 429, 'the file still holds the rejected login');
  assert.deepEqual(seen, []);

  await writeLogin(path, { access: fresh, refresh: 'rt-new' });
  assert.equal(await send(), 200);
  assert.deepEqual(seen, [fresh], 'served on the new login, with no restart or reload');
  assert.equal(account.status, 'active');
});

// The paid period rides in the same file as the login. It is taken with a new
// login, and on its own when the file's tokens are older than the proxy's.
test('the paid period in the credentials file reaches the running account', async (t) => {
  const path = join(await withTmp(t), 'auth.json');
  const idToken = until => `${b64u({ alg: 'none' })}.${b64u({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1', chatgpt_subscription_active_until: until } })}.sig`;
  const write = (access, refresh, until) => writeFile(path, JSON.stringify({
    tokens: { access_token: access, refresh_token: refresh, account_id: 'acct-1', id_token: idToken(until) },
  }));
  const JAN = Date.parse('2027-01-14T02:05:07Z');
  const FEB = Date.parse('2027-02-14T02:05:07Z');

  await write(accessToken('old', Date.now() + 3 * DAY), 'rt-old', '2027-01-14T02:05:07+00:00');
  const { config, am, account } = await startedOn(path);
  assert.equal(account.subscriptionActiveUntil, JAN);
  assert.equal(am.getStatus().accounts[0].subscriptionActiveUntil, JAN);

  // The proxy refreshed since, so the file's tokens are the older ones and are
  // not taken. The renewed period beside them still is.
  am.updateAccountTokens(0, { accessToken: 'refreshed-here', refreshToken: 'rt-rotated', expiresAt: Date.now() + 10 * DAY });
  await write(accessToken('old', Date.now() + 3 * DAY), 'rt-old', '2027-02-14T02:05:07+00:00');
  await syncAccountsFromDisk({ accounts: config.accounts.map(a => ({ ...a })) }, config, am);
  assert.equal(account.credential, 'refreshed-here');
  assert.equal(account.subscriptionActiveUntil, FEB);
});
