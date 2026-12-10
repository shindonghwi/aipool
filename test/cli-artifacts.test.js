import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Same shape as cli-expiry.test.js: the real CLI against a throwaway
// AIPOOL_CONFIG, on a port nothing listens on so the post-write reload
// notification is a no-op.

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));

async function writeConfig(artifactAccount) {
  const dir = await mkdtemp(join(tmpdir(), 'aipool-artifacts-'));
  const path = join(dir, 'config.json');
  const config = {
    proxy: { port: 3, apiKey: 'tc-test' },
    upstream: 'https://api.anthropic.com',
    upstreamProxy: false,
    accounts: [
      { name: 'a@example.com', type: 'oauth', accessToken: 't1', refreshToken: 'r1', expiresAt: 1 },
      { name: 'b@example.com', type: 'oauth', accessToken: 't2', refreshToken: 'r2', expiresAt: 1 },
      { name: 'key', type: 'apikey', apiKey: 'k1' },
      { name: 'c@example.com (codex)', type: 'oauth', provider: 'codex', accessToken: 't3', refreshToken: 'r3', expiresAt: 1 },
    ],
  };
  if (artifactAccount !== undefined) config.artifactAccount = artifactAccount;
  await writeFile(path, JSON.stringify(config));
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

const readSetting = async path => JSON.parse(await readFile(path, 'utf8')).artifactAccount;

test('artifacts with no argument states the default and lists what can be set', async () => {
  const path = await writeConfig();
  const res = await runCli(path, ['artifacts']);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /published under the account Claude Code is logged in to \(the default\)/);
  // Only the accounts that can hold an artifact: not the API key, not Codex.
  assert.match(res.stdout, /Accounts you can set:\n {2}a@example\.com\n {2}b@example\.com\n\n/);
  assert.equal(await readSetting(path), undefined, 'showing writes nothing');
});

test('artifacts NAME sets the account, and no argument then shows it', async () => {
  const path = await writeConfig();
  const res = await runCli(path, ['artifacts', 'b@example.com']);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /now published under "b@example\.com"/);
  assert.equal(await readSetting(path), 'b@example.com');
  assert.match((await runCli(path, ['artifacts'])).stdout, /published under "b@example\.com" \(set\)/);
});

test('artifacts reset goes back to the default', async () => {
  const path = await writeConfig('b@example.com');
  const res = await runCli(path, ['artifacts', 'reset']);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /the account Claude Code is logged in to \(the default\)/);
  assert.equal(await readSetting(path), undefined);
});

test('an account that cannot hold artifacts, or no such account, is refused and writes nothing', async () => {
  const path = await writeConfig('a@example.com');
  for (const [name, said] of [
    ['key', /"key" cannot hold artifacts/],
    ['c@example.com (codex)', /cannot hold artifacts/],
    ['nobody@example.com', /No account matches "nobody@example\.com"/],
  ]) {
    const res = await runCli(path, ['artifacts', name]);
    assert.equal(res.code, 1, `${name}: ${res.stdout}`);
    assert.match(res.stderr, said);
  }
  assert.equal(await readSetting(path), 'a@example.com');
});
