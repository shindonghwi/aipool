import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { AccountManager } from '../src/account-manager.js';
import { createProxyRequestListener, artifactAccountFor, relayArtifactUpgrade } from '../src/server.js';
import { ClientLogins, artifactStatus, canPublishArtifacts, isArtifactPath } from '../src/artifact-account.js';
import { setArtifactAccount, ConfigOpError } from '../src/config-ops.js';

// Artifacts are published under one fixed account. By default that is the
// account the client is logged in to (its own credential, relayed untouched —
// see oauth-client-credential.test.js). `artifactAccount` names a pool account
// to publish under instead, and these are the tests for that setting.

const HOUR = 3600_000;
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

function fleet() {
  return new AccountManager([
    { name: 'a@example.com', type: 'oauth', accountUuid: A, accessToken: 'fleet-a', refreshToken: 'ra', expiresAt: Date.now() + HOUR },
    { name: 'b@example.com', type: 'oauth', accountUuid: B, accessToken: 'fleet-b', refreshToken: 'rb', expiresAt: Date.now() + HOUR },
    { name: 'key', type: 'apikey', apiKey: 'sk-key' },
  ], 0.98);
}

async function listen(handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: server.address().port };
}

// An upstream that records who each request came from and answers `status`.
async function upstreamAnswering(status = 200) {
  const seen = [];
  const { server, port } = await listen((req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization || null });
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end('{}');
  });
  return { server, port, seen };
}

async function get(listener, path, headers = { authorization: 'Bearer client-own-token' }) {
  const { server, port } = await listen(listener);
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers });
    await res.text();
    return res.status;
  } finally {
    server.closeAllConnections?.(); server.close();
  }
}

test('with an account set, artifact requests leave as that account', async () => {
  const up = await upstreamAnswering();
  try {
    const am = fleet();
    const listener = createProxyRequestListener({ accountManager: am, upstream: `http://127.0.0.1:${up.port}`, config: { artifactAccount: 'b@example.com' } });
    for (const path of ['/api/artifacts/mcp', '/api/frame/artifacts?rel=mine', '/api/frame/deploy/direct']) {
      assert.equal(await get(listener, path), 200);
    }
    assert.deepEqual(up.seen.map(s => s.authorization), ['Bearer fleet-b', 'Bearer fleet-b', 'Bearer fleet-b']);
  } finally { up.server.close(); }
});

test('it is that account whichever one rotation is on', async () => {
  const up = await upstreamAnswering();
  try {
    const am = fleet();
    const listener = createProxyRequestListener({ accountManager: am, upstream: `http://127.0.0.1:${up.port}`, config: { artifactAccount: 'b@example.com' } });
    // Rotation rests on a; a completion goes there, the artifact does not.
    assert.equal(am.currentIndex, 0);
    await get(listener, '/v1/messages');
    await get(listener, '/api/artifacts/mcp');
    assert.deepEqual(up.seen.map(s => s.authorization), ['Bearer fleet-a', 'Bearer fleet-b']);
    assert.equal(am.currentIndex, 0, 'an artifact request moved the fleet cursor');
  } finally { up.server.close(); }
});

test('the rest of the client\'s identity plane keeps the client\'s own credential', async () => {
  const up = await upstreamAnswering();
  try {
    const listener = createProxyRequestListener({ accountManager: fleet(), upstream: `http://127.0.0.1:${up.port}`, config: { artifactAccount: 'b@example.com' } });
    for (const path of ['/api/oauth/profile', '/v1/code/sessions/abc/worker/events/stream']) await get(listener, path);
    assert.deepEqual(up.seen.map(s => s.authorization), ['Bearer client-own-token', 'Bearer client-own-token'],
      'the account set for artifacts was put on a path that is the client\'s own');
  } finally { up.server.close(); }
});

test('the setting is read per request, so a change needs no restart', async () => {
  const up = await upstreamAnswering();
  try {
    const config = {};
    const listener = createProxyRequestListener({ accountManager: fleet(), upstream: `http://127.0.0.1:${up.port}`, config });
    await get(listener, '/api/artifacts/mcp');
    config.artifactAccount = 'a@example.com';
    await get(listener, '/api/artifacts/mcp');
    delete config.artifactAccount;
    await get(listener, '/api/artifacts/mcp');
    assert.deepEqual(up.seen.map(s => s.authorization), ['Bearer client-own-token', 'Bearer fleet-a', 'Bearer client-own-token']);
  } finally { up.server.close(); }
});

// A setting that cannot be used must not take artifacts down with it: the
// request goes out as the client, as it would with nothing set, and status
// says the setting is broken.
for (const [setting, why] of [['gone@example.com', /not an account in this pool/], ['key', /not a Claude subscription login/]]) {
  test(`"${setting}" cannot be used, so the request leaves as the client`, async () => {
    const up = await upstreamAnswering();
    try {
      const am = fleet();
      const config = { artifactAccount: setting };
      const listener = createProxyRequestListener({ accountManager: am, upstream: `http://127.0.0.1:${up.port}`, config });
      assert.equal(await get(listener, '/api/artifacts/mcp'), 200);
      assert.equal(up.seen[0].authorization, 'Bearer client-own-token');
      const resolved = artifactAccountFor(config, am);
      assert.equal(resolved.account, null);
      assert.match(resolved.problem, why);
    } finally { up.server.close(); }
  });
}

test('a 403 from an artifact endpoint is relayed, not retried on another account', async () => {
  const up = await upstreamAnswering(403);
  try {
    const am = fleet();
    const listener = createProxyRequestListener({ accountManager: am, upstream: `http://127.0.0.1:${up.port}`, config: { artifactAccount: 'b@example.com' } });
    assert.equal(await get(listener, '/api/frame/artifacts?rel=mine'), 403);
    assert.deepEqual(up.seen.map(s => s.authorization), ['Bearer fleet-b']);
    assert.equal(am.currentIndex, 0);
  } finally { up.server.close(); }
});

test('a token past its expiry is refreshed before the request, and a 401 forces a refresh for the retry', async () => {
  const up = await upstreamAnswering(401);
  try {
    const am = fleet();
    const calls = [];
    am.ensureTokenFresh = async (index, force = false) => { calls.push([index, force]); };
    const listener = createProxyRequestListener({ accountManager: am, upstream: `http://127.0.0.1:${up.port}`, config: { artifactAccount: 'b@example.com' } });
    assert.equal(await get(listener, '/api/artifacts/mcp'), 401, 'the client sees the answer and retries it');
    assert.deepEqual(calls, [[1, false], [1, true]]);
  } finally { up.server.close(); }
});

// ── the comment channel ──────────────────────────────────────────────────────
//
// /api/frame/sync is a WebSocket, so it never reaches the request listener. It
// has to be opened as the account that owns the artifact, or the channel is
// watching a page it cannot see.

// A raw upstream that accepts any Upgrade and records its Authorization.
async function upgradeUpstream() {
  const seen = [];
  const server = http.createServer();
  server.on('upgrade', (req, socket) => {
    seen.push({ url: req.url, authorization: req.headers.authorization || null });
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: server.address().port, seen };
}

// Send one Upgrade handshake through relayArtifactUpgrade and wait for the 101.
async function upgradeThrough({ config, accountManager, anthropic = true }, upstreamPort, path) {
  const proxy = http.createServer();
  proxy.on('upgrade', (req, socket, head) => {
    relayArtifactUpgrade(req, socket, head, `http://127.0.0.1:${upstreamPort}`, null, {
      config, accountManager, anthropic, options: { log: () => {} },
    });
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  try {
    const socket = net.connect(proxy.address().port, '127.0.0.1');
    await once(socket, 'connect');
    socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nAuthorization: Bearer client-own-token\r\n\r\n`);
    const [chunk] = await once(socket, 'data');
    socket.destroy();
    return String(chunk).split('\r\n')[0];
  } finally {
    proxy.closeAllConnections?.(); proxy.close();
  }
}

test('the artifact comment channel is opened as the account set for artifacts', async () => {
  const up = await upgradeUpstream();
  try {
    const am = fleet();
    const set = { config: { artifactAccount: 'b@example.com' }, accountManager: am };
    assert.match(await upgradeThrough(set, up.port, '/api/frame/sync?slug=abc'), /101/);
    // Any other channel is the client's own, set or not.
    assert.match(await upgradeThrough(set, up.port, '/v1/session_ingress/ws/abc'), /101/);
    // With nothing set, the artifact channel is the client's own too.
    assert.match(await upgradeThrough({ config: {}, accountManager: am }, up.port, '/api/frame/sync?slug=abc'), /101/);
    // And a handshake bound for another provider's host is not an artifact.
    assert.match(await upgradeThrough({ ...set, anthropic: false }, up.port, '/api/frame/sync?slug=abc'), /101/);
    assert.deepEqual(up.seen.map(s => s.authorization),
      ['Bearer fleet-b', 'Bearer client-own-token', 'Bearer client-own-token', 'Bearer client-own-token']);
  } finally { up.server.closeAllConnections?.(); up.server.close(); }
});

// ── which paths, which accounts ──────────────────────────────────────────────

test('artifact paths are the tool endpoint and the frame API', () => {
  for (const path of ['/api/artifacts/mcp', '/api/frame/artifacts', '/api/frame/sync']) assert.equal(isArtifactPath(path), true, path);
  for (const path of ['/v1/messages', '/api/oauth/profile', '/v1/code/mcp/ccr-artifacts', '/api/artifactsx']) assert.equal(isArtifactPath(path), false, path);
});

test('only a Claude subscription login can hold artifacts', () => {
  assert.equal(canPublishArtifacts({ name: 'a', type: 'oauth' }), true);
  assert.equal(canPublishArtifacts({ name: 'k', type: 'apikey' }), false);
  assert.equal(canPublishArtifacts({ name: 'c', type: 'oauth', provider: 'codex' }), false);
  assert.equal(canPublishArtifacts({ name: 't', type: 'oauth', upstream: 'https://third.example' }), false);
  assert.equal(canPublishArtifacts(null), false);
});

test('setting the account stores its name, and refuses one that cannot hold artifacts', () => {
  const config = { accounts: [{ name: 'a@example.com', type: 'oauth' }, { name: 'key', type: 'apikey' }] };
  assert.equal(setArtifactAccount(config, config.accounts[0]), true);
  assert.equal(config.artifactAccount, 'a@example.com');
  assert.equal(setArtifactAccount(config, config.accounts[0]), false, 'unchanged is reported as unchanged');
  assert.throws(() => setArtifactAccount(config, config.accounts[1]), ConfigOpError);
  assert.equal(config.artifactAccount, 'a@example.com', 'a refused change leaves the setting alone');
  assert.equal(setArtifactAccount(config, null), true);
  assert.equal('artifactAccount' in config, false);
  assert.equal(setArtifactAccount(config, null), false);
});

// ── who the client is logged in as ───────────────────────────────────────────
//
// The default account is the client's own login, and the token it sends is the
// only thing that decides whose that is. So the token is what gets asked about:
// the account uuid a client writes into its own requests named accounts the
// token did not belong to when that was tried.

const profiles = {
  'tok-a': { accountUuid: A, orgUuid: null },
  'tok-a-refreshed': { accountUuid: A, orgUuid: null },
  'tok-b': { accountUuid: B, orgUuid: null },
};
function loginsWith(opts = {}) {
  const asked = [];
  const logins = new ClientLogins({
    lookup: async (token) => { asked.push(token); return profiles[token] || { error: 'HTTP 401' }; },
    ...opts,
  });
  return { logins, asked };
}

test('a client\'s own request reports the credential it left with, and a pool account\'s never', async () => {
  const up = await upstreamAnswering();
  try {
    const sent = [];
    const config = {};
    const listener = createProxyRequestListener({
      accountManager: fleet(), upstream: `http://127.0.0.1:${up.port}`, config,
      hooks: { onClientCredential: authorization => sent.push(authorization) },
    });
    await get(listener, '/api/artifacts/mcp');
    await get(listener, '/api/oauth/usage');
    // Inference leaves with a pool token, and so does an artifact once an
    // account is set for them: neither is the client's login.
    await get(listener, '/v1/messages');
    config.artifactAccount = 'b@example.com';
    await get(listener, '/api/artifacts/mcp');
    assert.deepEqual(sent, ['Bearer client-own-token', 'Bearer client-own-token']);
  } finally { up.server.close(); }
});

test('a token is asked about once, and names the account it belongs to', async () => {
  const { logins, asked } = loginsWith();
  logins.see('Bearer tok-b', 1000);
  logins.see('Bearer tok-b', 1500);       // already asking: not asked twice
  await logins.settled();
  logins.see('Bearer tok-b', 2000);       // already known: never asked again
  await logins.settled();
  assert.deepEqual(asked, ['tok-b']);
  assert.deepEqual(logins.recent(3000), [{ accountUuid: B, orgUuid: null, lastSeenAt: 2000 }]);
});

test('a login is one row however many tokens it has held, most recent first', async () => {
  const { logins } = loginsWith();
  logins.see('Bearer tok-a', 1000);
  logins.see('Bearer tok-b', 2000);
  logins.see('Bearer tok-a-refreshed', 3000);
  await logins.settled();
  assert.deepEqual(logins.recent(4000).map(l => [l.accountUuid, l.lastSeenAt]), [[A, 3000], [B, 2000]]);
});

test('a lookup that fails is asked again later, not on every request', async () => {
  const { logins, asked } = loginsWith({ retryMs: 60_000 });
  logins.see('Bearer tok-unknown', 0);
  await logins.settled();
  logins.see('Bearer tok-unknown', 30_000);
  await logins.settled();
  assert.deepEqual(asked, ['tok-unknown'], 'asked again inside the retry window');
  logins.see('Bearer tok-unknown', 61_000);
  await logins.settled();
  assert.deepEqual(asked, ['tok-unknown', 'tok-unknown']);
  assert.deepEqual(logins.recent(61_000), [], 'an unresolved token names nobody');
  // A lookup that throws is the same failure, and must not escape.
  const throwing = new ClientLogins({ lookup: async () => { throw new Error('network down'); } });
  throwing.see('Bearer tok-a', 0);
  await throwing.settled();
  assert.deepEqual(throwing.recent(0), []);
});

test('logins are capped, forgotten after a day, and the token itself is never kept', async () => {
  const { logins } = loginsWith({ max: 2, ttlMs: 24 * HOUR });
  logins.see('Bearer tok-a', 1000);
  logins.see('Bearer tok-b', 2000);
  logins.see('Bearer tok-a-refreshed', 3000);   // over the cap: the oldest token goes
  await logins.settled();
  assert.equal(logins.byToken.size, 2);
  assert.equal(JSON.stringify([...logins.byToken]).includes('tok-'), false, 'a client token was stored');
  assert.deepEqual(logins.recent(4000).map(l => l.accountUuid), [A, B]);
  assert.deepEqual(logins.recent(3000 + 24 * HOUR + 1), []);
  // Only a bearer credential is a login: nothing else is asked about.
  const { logins: none, asked } = loginsWith();
  for (const junk of [undefined, null, '', 'Basic abc', 'Bearer', 42]) none.see(junk, 0);
  await none.settled();
  assert.deepEqual(asked, []);
});

test('status names a login by its pool account, and says nothing of one outside the pool', () => {
  const am = fleet();
  const base = { accounts: am.accounts, logins: [{ accountUuid: B, orgUuid: null, lastSeenAt: 0 }, { accountUuid: '99999999-9999-4999-8999-999999999999', orgUuid: null, lastSeenAt: 0 }] };
  const byDefault = artifactStatus({ ...base, setting: undefined, resolved: artifactAccountFor({}, am) });
  assert.equal(byDefault.account, null);
  assert.equal(byDefault.setting, null);
  assert.deepEqual(byDefault.logins.map(l => l.name), ['b@example.com', null]);
  assert.equal(JSON.stringify(byDefault).includes('9999'), false, 'an account uuid is not status\'s to publish');

  const set = artifactStatus({ ...base, setting: 'a@example.com', resolved: artifactAccountFor({ artifactAccount: 'a@example.com' }, am) });
  assert.equal(set.account, 'a@example.com');
  assert.equal(set.problem, null);

  const broken = artifactStatus({ ...base, setting: 'gone@example.com', resolved: artifactAccountFor({ artifactAccount: 'gone@example.com' }, am) });
  assert.equal(broken.account, null);
  assert.equal(broken.setting, 'gone@example.com');
  assert.match(broken.problem, /not an account in this pool/);
});

test('one address in two organizations: the login is the entry for the same organization', () => {
  const ORG1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const ORG2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const accounts = [
    { name: 'p@example.com (Work)', type: 'oauth', accountUuid: A, orgUuid: ORG1 },
    { name: 'p@example.com (Home)', type: 'oauth', accountUuid: A, orgUuid: ORG2 },
  ];
  const resolved = { account: null, problem: null };
  const at = org => artifactStatus({ setting: null, resolved, accounts, logins: [{ accountUuid: A, orgUuid: org, lastSeenAt: 0 }] }).logins[0].name;
  // Both entries share the address, which is what the row shows either way.
  assert.equal(at(ORG2), 'p@example.com');
  assert.equal(at(null), 'p@example.com');
});
