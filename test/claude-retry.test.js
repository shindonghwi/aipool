import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { isConnectionFailure, retryCommand, retryHook, withRetryHooks, RETRY_MARKER } from '../src/claude-retry.js';

const SID = '3f2b6c1e-8d4a-4e5f-9a7b-1c2d3e4f5a6b';
const PID = '0198a2b4-7c3d-7e5f-8a9b-0c1d2e3f4a5b';
const NEXT_PID = '0198a2b4-7c3d-7e5f-8a9b-0c1d2e3f4a5c';
const prompt = { session_id: SID, prompt_id: PID, hook_event_name: 'UserPromptSubmit', prompt: 'finish the work' };
const failure = {
  session_id: SID, prompt_id: PID, hook_event_name: 'StopFailure', error: 'server_error',
  last_assistant_message: 'API Error: Connection lost mid-response. The response above may be incomplete.',
};

function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), 'aipool-retry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const output = [];
  const options = { root, delayMs: 0, write: s => output.push(s) };
  return { root, output, options };
}

test('a failed auto-retry stops even after successful tools and normal Stop events', async t => {
  const { options, output } = scratch(t);
  assert.equal(await retryHook(failure, options), 0, 'no user request, no budget');
  await retryHook(prompt, options);
  assert.equal(await retryHook(failure, options), 2);
  for (const hook_event_name of ['PostToolUse', 'Stop', 'SessionStart']) {
    await retryHook({ session_id: SID, hook_event_name }, options);
  }
  assert.equal(await retryHook(failure, options), 0, 'retry must not recurse');
  assert.equal(output.length, 1);
  assert.match(output[0], /do not repeat completed actions/);
  await retryHook(prompt, options);
  assert.equal(await retryHook(failure, options), 0, 'the same prompt ID must never replenish the budget');
  await retryHook({ ...prompt, prompt_id: NEXT_PID }, options);
  assert.equal(await retryHook({ ...failure, prompt_id: NEXT_PID }, options), 2, 'a new user submission replenishes the budget');
});

test('simultaneous failure hooks can claim only one retry', async t => {
  const { options, output } = scratch(t);
  await retryHook(prompt, options);
  const results = await Promise.all(Array.from({ length: 8 }, () => retryHook(failure, { ...options, delayMs: 15 })));
  assert.equal(results.filter(code => code === 2).length, 1);
  assert.equal(output.length, 1);
});

test('Claude auto-wake UserPromptSubmit with a new prompt ID cannot replenish the budget', async t => {
  const { root, options, output } = scratch(t);
  await retryHook(prompt, options);
  assert.equal(await retryHook(failure, options), 2);
  const notification = `<system-reminder>\nAIPool: resume the interrupted user request once. ${output[0]}\n</system-reminder>`;
  assert.ok(notification.includes(RETRY_MARKER));
  await retryHook({ ...prompt, prompt_id: NEXT_PID, prompt: notification }, options);
  assert.equal(readFileSync(join(root, SID, 'current'), 'utf8'), PID);
  assert.equal(await retryHook({ ...failure, prompt_id: NEXT_PID }, options), 0);
  assert.equal(await retryHook(failure, options), 0);
  assert.equal(output.length, 1);
});

test('a new user submission cancels a pending automatic continuation', async t => {
  const { options, output } = scratch(t);
  await retryHook(prompt, options);
  const pending = retryHook(failure, { ...options, delayMs: 30 });
  await retryHook({ ...prompt, prompt_id: NEXT_PID }, options);
  assert.equal(await pending, 0);
  assert.deepEqual(output, []);
  assert.equal(await retryHook(failure, options), 0, 'late errors from the old request are ignored');
  assert.equal(await retryHook({ ...failure, prompt_id: NEXT_PID }, options), 2);
});

test('only connection interruptions retry; other API failures and subagents do not', async t => {
  const { options } = scratch(t);
  await retryHook(prompt, options);
  for (const last_assistant_message of [
    'API Error: Server error mid-response. The response above may be incomplete.',
    'API Error: 401 Unauthorized', 'API Error: 429 Rate limit exceeded',
    'Some text quoting API Error: Connection lost mid-response.',
  ]) assert.equal(await retryHook({ ...failure, last_assistant_message }, options), 0);
  assert.equal(await retryHook({ ...failure, error: 'authentication_failed' }, options), 0);
  assert.equal(await retryHook({ ...failure, agent_id: 'child' }, options), 0);
  assert.equal(await retryHook(failure, options), 2, 'ignored errors do not consume the budget');
  for (const text of ['Connection lost before a response was produced', 'The response stopped arriving', 'The response stalled before a response was produced', 'Part of the response never arrived']) {
    assert.ok(isConnectionFailure({ ...failure, last_assistant_message: `API Error: ${text}. Try again.` }));
  }
  assert.ok(isConnectionFailure({ ...failure, last_assistant_message: 'API Error: Connection to the API was lost (ECONNRESET). This is usually temporary — try again.' }));
});

test('malformed input or state fails closed', async t => {
  const { root, options } = scratch(t);
  assert.equal(await retryHook(null, options), 0);
  assert.equal(await retryHook({ ...prompt, session_id: '../../elsewhere' }, options), 0);
  await retryHook(prompt, options);
  writeFileSync(join(root, SID, 'current'), '../../unsafe');
  assert.equal(await retryHook(failure, options), 0);
});

test('install is idempotent, preserves other hooks, and can be disabled', t => {
  const { root } = scratch(t);
  const theirs = { model: 'x', hooks: { StopFailure: [{ matcher: 'other', hooks: [{ type: 'command', command: 'say done' }] }], Stop: [{ hooks: [{ type: 'command', command: 'peer rewake' }] }] } };
  const installed = withRetryHooks(withRetryHooks(theirs, "'node' '/old/retry-hook.js'"), "'node' '/new/retry-hook.js'");
  assert.equal(installed.hooks.StopFailure.length, 2);
  assert.equal(installed.hooks.UserPromptSubmit.length, 1);
  assert.equal(installed.hooks.StopFailure[1].hooks[0].asyncRewake, true);
  assert.equal(installed.hooks.UserPromptSubmit[0].hooks[0].asyncRewake, undefined);
  assert.deepEqual(withRetryHooks(installed, null), theirs);
  writeFileSync(join(root, 'settings.json'), JSON.stringify(theirs));
  const output = [];
  const options = { dir: root, log: s => output.push(s) };
  assert.equal(retryCommand(['on'], options), 0);
  retryCommand(['status'], options);
  assert.match(output.at(-1), /on \(once per user request\)/);
  retryCommand(['off'], options);
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8')), theirs);
  writeFileSync(join(root, 'settings.json'), '{broken');
  assert.throws(() => retryCommand(['on'], options), /left untouched/);
  assert.equal(readFileSync(join(root, 'settings.json'), 'utf8'), '{broken');
});

test('separate hook processes share the one-retry budget', t => {
  const { root } = scratch(t);
  const run = input => spawnSync(process.execPath, ['src/retry-hook.js'], {
    input: JSON.stringify(input), encoding: 'utf8',
    env: { ...process.env, CLAUDE_CONFIG_DIR: root },
  });
  assert.equal(run(prompt).status, 0);
  const first = run(failure);
  assert.equal(first.status, 2);
  assert.match(first.stderr, /single automatic retry/);
  assert.equal(run(failure).status, 0);
  assert.equal(run({ ...prompt, session_id: '../../unsafe' }).status, 0);
});
