// `aipool prefer`: where new sessions go first, chosen from a list.
//
// Each platform answers for itself, because Claude and Codex are separate
// plans: one can follow the routing mode while the other sends its sessions to
// an account the operator picked. Two answers exist per platform. Auto leaves
// it to the routing mode, which by default is the account whose weekly quota
// would expire unspent first. Or the operator picks one account, and new
// sessions go there for as long as it can serve.
//
// The list is what makes that usable: account names are email addresses,
// several of them alike, and typing one out is the part nobody wants. Space
// marks a row, the mark shows at once, and nothing is saved until Apply.

import { emitKeypressEvents } from 'node:readline';
import { PROVIDERS, providerOf } from './provider.js';
import { expiryRoutingSetting } from './config-ops.js';
import { safeLine } from './safe-text.js';
import { planEnded } from './plan-standing.js';

/**
 * What Auto means for this config, in the words the list and the replies use.
 * @param {Record<string, any>} config
 */
export function autoModeText(config) {
  const expiry = expiryRoutingSetting(config);
  if (!expiry.enabled) return 'no account first';
  return expiry.strategy === 'pressure' ? 'quota left per hour' : 'soonest-expiring quota first';
}

/** @param {number} ms */
function spanText(ms) {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours}h${minutes % 60}m` : `${hours}h`;
  return hours % 24 ? `${Math.floor(hours / 24)}d${hours % 24}h` : `${Math.floor(hours / 24)}d`;
}

/**
 * What a running server knows about an account, in a few words: how much of
 * its week is left and when that resets, or what is keeping it out.
 * @param {Record<string, any>|undefined} row  the account's /aipool/status row
 * @param {number} now
 */
function standingText(row, now) {
  if (!row) return '';
  if (row.status === 'error' || row.unavailable === 'error') return 'error, cannot serve until it is logged in again';
  if (planEnded(row)) return 'subscription ended, its requests are refused';
  const parts = [];
  const used = row.quota?.unified7d;
  if (Number.isFinite(used)) parts.push(`${Math.round((1 - used) * 100)}% left`);
  const rawReset = row.quota?.unified7dReset;
  const resetAt = typeof rawReset === 'number' ? rawReset : Date.parse(rawReset);
  if (Number.isFinite(resetAt) && resetAt > now) parts.push(`resets in ${spanText(resetAt - now)}`);
  if (row.unavailable) parts.push('out for now');
  return parts.join(' · ');
}

/**
 * The key a status row and a config entry are matched on. Names alone are not
 * enough: one email can hold a Claude plan and a Codex one.
 * @param {Record<string, any>} account
 */
export const standingKey = account => `${providerOf(account)}\n${account.name}`;

/**
 * @typedef {{ provider: string, entry: Record<string, any>|null, label: string,
 *   detail: string, current: boolean, heading: string|null }} PreferRow
 */

/**
 * The list: for each platform with an account, Auto and then its accounts.
 *
 * Every platform is listed, one account or several, so that each can be
 * answered where it is read. Disabled accounts are out of rotation on purpose
 * and are not offered. `current` marks what the config holds now.
 * @param {Record<string, any>} config
 * @param {Map<string, Record<string, any>>} [live]  status rows by standingKey
 * @param {number} [now]
 * @returns {PreferRow[]}
 */
export function preferRows(config, live = new Map(), now = Date.now()) {
  const accounts = (Array.isArray(config.accounts) ? config.accounts : []).filter(a => a && !a.disabled);
  /** @type {PreferRow[]} */
  const rows = [];
  for (const id of /** @type {Array<keyof typeof PROVIDERS>} */ (Object.keys(PROVIDERS))) {
    const own = accounts.filter(a => providerOf(a) === id);
    if (!own.length) continue;
    rows.push({
      provider: id, entry: null, label: 'Auto', detail: autoModeText(config),
      current: !own.some(a => a.preferred === true), heading: PROVIDERS[id].label,
    });
    for (const entry of own) {
      rows.push({
        provider: id,
        entry,
        label: safeLine(String(entry.name), 64),
        detail: standingText(live.get(standingKey(entry)), now),
        current: entry.preferred === true,
        heading: null,
      });
    }
  }
  return rows;
}

/**
 * What the config holds, one line per platform, for a reply and for a reader
 * with no terminal to draw the list on.
 * @param {Record<string, any>} config
 * @returns {string[]}
 */
export function preferSummary(config) {
  const rows = preferRows(config);
  return rows.filter(r => r.heading).map(auto => {
    const pick = rows.find(r => r.provider === auto.provider && r.entry && r.current);
    return pick
      ? `${auto.heading}: new sessions go to "${pick.label}" first`
      : `${auto.heading}: auto (${auto.detail})`;
  });
}

/**
 * The row marked for each platform as the list opens: what the config holds.
 * @param {PreferRow[]} rows
 * @returns {Map<string, number>}  platform → row index
 */
export function savedSelection(rows) {
  /** @type {Map<string, number>} */
  const selected = new Map();
  rows.forEach((row, i) => {
    if (row.current && !selected.has(row.provider)) selected.set(row.provider, i);
  });
  return selected;
}

/**
 * `selected` with row `index` marked. One mark per platform: marking a row
 * takes the mark off the other rows of its platform and leaves the rest alone.
 * @param {Map<string, number>} selected
 * @param {PreferRow[]} rows
 * @param {number} index
 */
export function selectRow(selected, rows, index) {
  const row = rows[index];
  return row ? new Map(selected).set(row.provider, index) : selected;
}

/**
 * How many platforms are marked differently from what the config holds.
 * @param {PreferRow[]} rows
 * @param {Map<string, number>} selected
 */
export function pendingChanges(rows, selected) {
  let changes = 0;
  for (const index of selected.values()) if (!rows[index].current) changes++;
  return changes;
}

/**
 * Where the highlight goes for a key, or the same place for a key that does
 * not move it. The list wraps at both ends.
 * @param {number} index
 * @param {{ name?: string }|undefined} key
 * @param {number} count
 */
export function moveHighlight(index, key, count) {
  if (key?.name === 'up' || key?.name === 'k') return (index - 1 + count) % count;
  if (key?.name === 'down' || key?.name === 'j') return (index + 1) % count;
  if (key?.name === 'home') return 0;
  if (key?.name === 'end') return count - 1;
  return index;
}

/**
 * The list as lines: the rows with their marks, then Apply. `index` is the
 * highlighted line, and `rows.length` is Apply.
 * @param {PreferRow[]} rows
 * @param {number} index
 * @param {Map<string, number>} selected
 * @param {{ color?: boolean }} [opts]
 * @returns {string[]}
 */
export function renderPreferList(rows, index, selected, { color = false } = {}) {
  const sgr = (/** @type {string} */ code, /** @type {string} */ text) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  const pointer = (/** @type {boolean} */ on) => (on ? sgr('36', '❯') : ' ');
  const width = Math.max(...rows.map(r => r.label.length));
  const lines = ['New sessions go to:', ''];
  rows.forEach((row, i) => {
    if (row.heading) lines.push(`  ${sgr('1', row.heading)}`);
    const on = i === index;
    const marked = selected.get(row.provider) === i;
    const tail = [row.detail, row.current ? 'current' : ''].filter(Boolean).join(' · ');
    const name = tail ? row.label.padEnd(width) : row.label;
    lines.push(`${pointer(on)}   ${marked ? sgr('32', '●') : sgr('2', '○')} ${on || marked ? sgr('1', name) : name}${tail ? `  ${sgr('2', tail)}` : ''}`);
  });
  const onApply = index === rows.length;
  const changes = pendingChanges(rows, selected);
  const note = changes ? `${changes} change${changes === 1 ? '' : 's'}` : 'no changes';
  lines.push('', `${pointer(onApply)}   ${onApply ? sgr('1;36', '[ Apply ]') : '[ Apply ]'}  ${sgr('2', note)}`);
  lines.push('', sgr('2', '↑/↓ move · space select · enter on Apply to save · q cancel'));
  return lines;
}

/**
 * Show the list and let the operator mark a row per platform. Resolves to the
 * marked rows, one per platform, once they choose Apply, or to null when they
 * backed out.
 *
 * Space marks the highlighted row, and so does enter, so that enter saves
 * nothing anywhere but on Apply. Draws on `output` and redraws in place, so
 * what is left on screen at the end is one list, not one per keypress. The
 * terminal is put back as it was found on every way out, ctrl-c included: raw
 * mode left on is a shell that no longer echoes.
 * @param {PreferRow[]} rows
 * @param {{ input?: any, output?: any }} [opts]
 * @returns {Promise<PreferRow[]|null>}
 */
export function pickPreferences(rows, { input = process.stdin, output = process.stdout } = {}) {
  return new Promise(resolve => {
    const color = !!output.isTTY;
    let selected = savedSelection(rows);
    let index = selected.values().next().value ?? 0;
    let drawn = 0;
    const draw = () => {
      const lines = renderPreferList(rows, index, selected, { color });
      // Back to the top of the last frame, and clear from there down.
      output.write(`${drawn ? `\x1b[${drawn}A` : ''}\r\x1b[J${lines.join('\n')}\n`);
      drawn = lines.length;
    };

    emitKeypressEvents(input);
    const wasRaw = !!input.isRaw;
    input.setRawMode?.(true);
    input.resume?.();
    if (color) output.write('\x1b[?25l');

    const finish = (/** @type {PreferRow[]|null} */ result) => {
      input.off('keypress', onKey);
      input.setRawMode?.(wasRaw);
      input.pause?.();
      if (color) output.write('\x1b[?25h');
      resolve(result);
    };
    const onKey = (/** @type {string} */ _text, /** @type {any} */ key) => {
      if (key?.name === 'escape' || key?.name === 'q' || (key?.ctrl && (key.name === 'c' || key.name === 'd'))) return finish(null);
      if (key?.name === 'space' || key?.name === 'return' || key?.name === 'enter') {
        if (index === rows.length) return finish([...selected.values()].map(i => rows[i]));
        selected = selectRow(selected, rows, index);
        return draw();
      }
      const next = moveHighlight(index, key, rows.length + 1);
      if (next !== index) { index = next; draw(); }
    };
    input.on('keypress', onKey);
    draw();
  });
}
