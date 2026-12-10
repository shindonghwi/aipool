// Resume a failed Claude turn once, at the session layer. Replaying an HTTP
// stream after some tool calls have reached Claude would duplicate SSE events.
import { closeSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic } from './alias.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EVENTS = ['UserPromptSubmit', 'StopFailure'];
export const RETRY_MARKER = '[aipool:connection-retry-once]';
const RESUME = `${RETRY_MARKER}\nThe API connection was interrupted. This is the single automatic retry for the last user request. Continue fulfilling that same request in this conversation. First check the results of completed tools and any still-running commands; reuse their work and do not repeat completed actions. If the connection fails again, stop and wait for the user.`;
const quote = (/** @type {string} */ s) => `'${s.replace(/'/g, "'\\''")}'`;
const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
const isOurHook = (/** @type {any} */ h) => typeof h?.command === 'string' && /(?:^|[/\\])retry-hook\.js['"]?$/.test(h.command.trim());

/** @param {any} settings @param {string|null} command */
export function withRetryHooks(settings, command) {
  const hooks = { ...(settings.hooks || {}) };
  for (const event of EVENTS) {
    const groups = (hooks[event] || [])
      .map((/** @type {any} */ g) => ({ ...g, hooks: (g.hooks || []).filter((/** @type {any} */ h) => !isOurHook(h)) }))
      .filter((/** @type {any} */ g) => g.hooks.length);
    if (command) groups.push({ hooks: [{
      type: 'command', command, timeout: 10,
      ...(event === 'StopFailure' ? {
        asyncRewake: true,
        rewakeMessage: 'AIPool: resume the interrupted user request once.',
        rewakeSummary: 'AIPool: connection interrupted; retrying once',
      } : {}),
    }] });
    if (groups.length) hooks[event] = groups;
    else delete hooks[event];
  }
  const out = { ...settings };
  if (Object.keys(hooks).length) out.hooks = hooks;
  else delete out.hooks;
  return out;
}

// Only transport interruptions get an automatic continuation. Authentication,
// quota, invalid requests and unrelated server errors keep their normal flow.
/** @param {any} input */
export function isConnectionFailure(input) {
  return input?.hook_event_name === 'StopFailure' && input.error === 'server_error'
    && /^API Error: (?:Connection lost (?:mid-response|before a response was produced)\.|Connection to the API was lost \([A-Z_]+\)\.|The response (?:stopped arriving|stalled before a response was produced)\.|Part of the response never arrived\.)/.test(input.last_assistant_message || '');
}

/**
 * Only a real user submission creates a budget. Claude also fires
 * UserPromptSubmit for asyncRewake notifications, with a NEW prompt_id; our
 * marker must be checked before saving it or retry failures loop forever.
 * Stop, successful tools and a second StopFailure never replenish it. The wx
 * claim persists across hook processes, including simultaneous failures.
 * @param {any} input
 */
export async function retryHook(input, {
  root = join(claudeDir(), 'aipool-retry'),
  delayMs = 1000,
  write = (/** @type {string} */ s) => process.stderr.write(s),
} = {}) {
  if (!UUID_RE.test(input?.session_id || '') || !UUID_RE.test(input?.prompt_id || '') || input.agent_id) return 0;
  const dir = join(root, input.session_id);
  const current = join(dir, 'current');
  try {
    if (input.hook_event_name === 'UserPromptSubmit') {
      if (typeof input.prompt !== 'string' || input.prompt.includes(RETRY_MARKER)) return 0;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileAtomic(current, input.prompt_id);
      return 0;
    }
    if (!isConnectionFailure(input)) return 0;
    const turn = readFileSync(current, 'utf8');
    if (!UUID_RE.test(turn) || turn !== input.prompt_id) return 0;
    const fd = openSync(join(dir, `${turn}.claimed`), 'wx', 0o600);
    closeSync(fd);
    // Give the failed turn time to settle. A new user submission supersedes
    // this continuation, even when it arrived while the hook was waiting.
    if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
    if (readFileSync(current, 'utf8') !== turn) return 0;
    write(RESUME + '\n');
    return 2;
  } catch {
    // Missing budget, existing claim, or an unreadable state: do not wake.
    return 0;
  }
}

/** @param {string[]} args */
export function retryCommand(args, { dir = claudeDir(), log = console.log } = {}) {
  const action = args[0] || 'status';
  if (args.length > 1 || !['on', 'off', 'status'].includes(action)) {
    log('Usage: aipool retry [on|off|status]');
    return 1;
  }
  const path = join(dir, 'settings.json');
  /** @type {Record<string, any>} */
  let settings = {};
  try { settings = JSON.parse(readFileSync(path, 'utf8')); }
  catch (err) {
    if (/** @type {any} */ (err).code !== 'ENOENT') throw new Error(`${path} could not be read as JSON; left untouched`);
  }
  if (action === 'status') {
    const on = EVENTS.every(event => (settings.hooks?.[event] || []).some((/** @type {any} */ g) => (g.hooks || []).some(isOurHook)));
    log(`Claude connection retry: ${on ? 'on (once per user request)' : 'off'}`);
    return 0;
  }
  const command = `${quote(process.execPath)} ${quote(fileURLToPath(new URL('./retry-hook.js', import.meta.url)))}`;
  mkdirSync(dir, { recursive: true });
  writeFileAtomic(path, JSON.stringify(withRetryHooks(settings, action === 'on' ? command : null), null, 2) + '\n');
  log(`Claude connection retry: ${action}${action === 'on' ? ' (once per user request)' : ''}`);
  log('Reopen existing Claude sessions to apply the hook change.');
  return 0;
}
