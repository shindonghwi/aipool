import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = fileURLToPath(new URL('../src/index.js', import.meta.url));

async function loginFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'aipool-login-codex-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');

  // Stub only the CLI's browser login. The config write and reload are real.
  const loader = join(dir, 'login.mjs');
  await writeFile(loader, `
    export function resolve(specifier, context, next) {
      if (specifier !== './codex-auth.js' || !context.parentURL?.endsWith('/src/index.js')) {
        return next(specifier, context);
      }
      const source = 'export async function loginCodex() { return { email: "me@example.com", accountId: "second", accessToken: process.env.TEST_TOKEN } }';
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
    }
  `);

  const seen = [];
  const server = http.createServer(async (req, res) => {
    const { accounts } = JSON.parse(await readFile(path, 'utf8'));
    seen.push([req.method, req.url, req.headers['x-api-key'], accounts.map(a => a.accessToken)]);
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const configure = accounts => writeFile(path, JSON.stringify({
    proxy: { port: server.address().port, apiKey: 'tc-test' }, accounts,
  }));
  const login = (token, method = '--codex') =>
    promisify(execFile)(process.execPath, ['--loader', loader, cli, 'login', method, '--no-browser'], {
      env: { ...process.env, AIPOOL_CONFIG: path, TEST_TOKEN: token },
      timeout: 20_000,
    });
  return { dir, path, seen, configure, login };
}

test('Codex login reloads the running server after adding or updating a login', async t => {
  const { seen, configure, login } = await loginFixture(t);
  await configure([
    { name: 'me@example.com', type: 'oauth', accessToken: 'claude' },
    { name: 'first', provider: 'codex', type: 'oauth', accountId: 'first', accessToken: 'first' },
  ]);
  for (const token of ['added', 'updated']) {
    await login(token);
    assert.deepEqual(seen.splice(0), [['POST', '/aipool/reload', 'tc-test', ['claude', 'first', token]]]);
  }
});

test('Codex login reloads a pooled CLI login without replacing the file or adding a duplicate', async t => {
  const { dir, path, seen, configure, login } = await loginFixture(t);
  const importFrom = join(dir, 'auth.json');
  const file = JSON.stringify({ tokens: { access_token: 'cli', refresh_token: 'rt-cli', account_id: 'second' } });
  await writeFile(importFrom, file);
  for (const [name, method] of [['me@example.com (codex)', '--codex'], ['me@example.com', 'codex']]) {
    const entry = { id: 'pooled', name, type: 'oauth', provider: 'codex', importFrom, accessToken: 'stale' };
    await configure([entry]);
    const { stdout } = await login('browser', method);
    assert.deepEqual(seen.splice(0), [['POST', '/aipool/reload', 'tc-test', ['stale']]]);
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).accounts, [entry]);
    assert.equal(await readFile(importFrom, 'utf8'), file);
    assert.match(stdout, /codex login/);
    assert.doesNotMatch(stdout, /Saved to|Added account|Updated account/);
  }
});
