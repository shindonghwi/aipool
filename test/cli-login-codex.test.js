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

test('Codex login reloads the running server after adding or updating a login', async t => {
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
  await writeFile(path, JSON.stringify({
    proxy: { port: server.address().port, apiKey: 'tc-test' },
    accounts: [
      { name: 'me@example.com', type: 'oauth', accessToken: 'claude' },
      { name: 'first', provider: 'codex', type: 'oauth', accountId: 'first', accessToken: 'first' },
    ],
  }));

  for (const token of ['added', 'updated']) {
    await promisify(execFile)(process.execPath, ['--loader', loader, cli, 'login', '--codex', '--no-browser'], {
      env: { ...process.env, AIPOOL_CONFIG: path, TEST_TOKEN: token },
      timeout: 20_000,
    });
    assert.deepEqual(seen.splice(0), [['POST', '/aipool/reload', 'tc-test', ['claude', 'first', token]]]);
  }
});
