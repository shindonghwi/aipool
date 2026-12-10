import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDefaultConfig } from '../src/config.js';
import { DEFAULT_DISTRIBUTE_SESSIONS, distributeSetting, expiryRoutingSetting } from '../src/config-ops.js';

// A config that does not mention session distribution or expiry routing gets
// both, so a pool spends the weekly quota that would expire unspent first
// without being told to. The router's own reading is unchanged (only a literal
// `true` turns expiry routing on); the default is resolved where the config is
// read, and these cover that seam: the resolvers, then the real server at
// startup and across a reload.

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));

test('distribution is on unless the config states a value', () => {
  assert.equal(DEFAULT_DISTRIBUTE_SESSIONS, true);
  for (const config of [undefined, null, {}, { distributeSessions: undefined }, { distributeSessions: null }]) {
    assert.equal(distributeSetting(config), true, JSON.stringify(config));
  }
  for (const stated of [false, true, 'adaptive', 'off', 0]) {
    assert.equal(distributeSetting({ distributeSessions: stated }), stated, JSON.stringify(stated));
  }
});

test('expiry routing is on unless the config states otherwise', () => {
  for (const config of [undefined, null, {}, { expiryRouting: null }, { expiryRouting: {} }, { expiryRouting: 'on' }]) {
    assert.equal(expiryRoutingSetting(config).enabled, true, JSON.stringify(config));
  }
  assert.equal(expiryRoutingSetting({ expiryRouting: { enabled: true } }).enabled, true);
  // Stated, only a literal true is on. A hand-edited "false" is a truthy string.
  for (const enabled of [false, null, 0, 1, 'true', 'false', 'yes', {}]) {
    assert.equal(expiryRoutingSetting({ expiryRouting: { enabled } }).enabled, false, JSON.stringify(enabled));
  }
});

test('the rest of the expiry block passes through, and the config is not written to', () => {
  const config = { expiryRouting: { tolerance: 3, preempt: false } };
  assert.deepEqual(expiryRoutingSetting(config), { tolerance: 3, preempt: false, enabled: true });
  assert.deepEqual(config, { expiryRouting: { tolerance: 3, preempt: false } });
});

test('a new config starts with distribution on', () => {
  const config = createDefaultConfig();
  assert.equal(config.distributeSessions, true);
  assert.equal(expiryRoutingSetting(config).enabled, true);
});

// A port nothing is listening on: bind one, learn its number, give it back.
function closedPort() {
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function startServer(configPath) {
  const child = spawn(process.execPath, [cliPath, 'server', '--headless'], {
    env: { ...process.env, AIPOOL_CONFIG: configPath, AIPOOL_DISABLE_AUTOUPDATE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', c => { output += c; });
  child.stderr.on('data', c => { output += c; });
  const stop = async () => {
    child.kill('SIGTERM');
    const killer = setTimeout(() => child.kill('SIGKILL'), 5000);
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise(resolve => child.on('exit', resolve));
    }
    clearTimeout(killer);
  };
  return { stop, output: () => output };
}

async function statusOf(port) {
  const res = await fetch(`http://127.0.0.1:${port}/aipool/status`);
  assert.equal(res.status, 200);
  return res.json();
}

async function waitForServer(port, childOutput) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/aipool/status`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`server did not start:\n${childOutput()}`);
    await new Promise(r => setTimeout(r, 100));
  }
}

async function reload(port) {
  const res = await fetch(`http://127.0.0.1:${port}/aipool/reload`, { method: 'POST' });
  const text = await res.text();
  assert.equal(res.status, 200, text);
}

async function withServer(settings, fn) {
  const port = await closedPort();
  const dir = await mkdtemp(join(tmpdir(), 'aipool-routing-defaults-'));
  const configPath = join(dir, 'config.json');
  const base = {
    proxy: { port, apiKey: 'tc-test' },
    // Never dialled: nothing here sends a request upstream.
    upstream: 'http://127.0.0.1:9',
    upstreamProxy: false,
    accounts: [
      { name: 'a@example.com', type: 'apikey', apiKey: 'k1' },
      { name: 'b@example.com', type: 'apikey', apiKey: 'k2' },
    ],
  };
  const write = extra => writeFile(configPath, JSON.stringify({ ...base, ...extra }));
  await write(settings);
  const server = startServer(configPath);
  try {
    await waitForServer(port, server.output);
    await fn({ port, write, configPath });
  } finally {
    await server.stop();
  }
}

const routing = status => ({ distribution: status.sessions.mode, expiry: status.expiryRouting.enabled });

test('a server whose config mentions neither setting starts with both on', async () => {
  await withServer({}, async ({ port, configPath }) => {
    assert.deepEqual(routing(await statusOf(port)), { distribution: 'even', expiry: true });
    // The default is applied, not written: the config still says nothing.
    const onDisk = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal('distributeSessions' in onDisk, false);
    assert.equal('expiryRouting' in onDisk, false);
  });
});

test('a config that turns them off is honoured at startup', async () => {
  await withServer({ distributeSessions: false, expiryRouting: { enabled: false } }, async ({ port }) => {
    assert.deepEqual(routing(await statusOf(port)), { distribution: 'off', expiry: false });
  });
});

test('a reload applies a stated value, and the default once it is removed', async () => {
  await withServer({}, async ({ port, write }) => {
    await write({ distributeSessions: false, expiryRouting: { enabled: false } });
    await reload(port);
    assert.deepEqual(routing(await statusOf(port)), { distribution: 'off', expiry: false });

    await write({ distributeSessions: 'adaptive', expiryRouting: { tolerance: 2 } });
    await reload(port);
    const status = await statusOf(port);
    assert.deepEqual(routing(status), { distribution: 'adaptive', expiry: true });
    assert.equal(status.expiryRouting.tolerance, 2);

    await write({});
    await reload(port);
    assert.deepEqual(routing(await statusOf(port)), { distribution: 'even', expiry: true });
  });
});
