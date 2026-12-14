// `aipool prefer`: where new sessions go first, chosen from a list.
//
// Two answers exist. Auto leaves it to the routing mode, which by default is
// the account whose weekly quota would expire unspent first. Or the operator
// names one account, and new sessions go there for as long as it can serve.
// The list is what makes the second usable: account names are email addresses,
// several of them alike, and typing one out is the part nobody wants.

import { emitKeypressEvents } from 'node:readline';
import { PROVIDERS, providerOf } from './provider.js';
import { expiryRoutingSetting } from './config-ops.js';
import { safeLine } from './safe-text.js';

/**
 * What Auto means for this config, in the words the list and the replies use.
 * @param {Record<string, any>} config
 */
export function autoModeText(config) {
  return expiryRoutingSetting(config).enabled
    ? 'soonest-expiring quota first'
    : 'no account first';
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
 * @typedef {{ id: string|null, entry: Record<string, any>|null, label: string,
 *   detail: string, current: boolean, heading: string|null }} PreferRow
 */

/**
 * The list: Auto, then every account a pick would change anything for.
 *
 * A platform with one account has nothing to put first, so it is left out
 * unless that account is the pick, which has to be shown to be undone.
 * Disabled accounts are out of rotation on purpose and are not offered. A
 * platform heading appears only when more than one platform is listed.
 * @param {Record<string, any>} config
 * @param {Map<string, Record<string, any>>} [live]  status rows by standingKey
 * @param {number} [now]
 * @returns {PreferRow[]}
 */
export function preferRows(config, live = new Map(), now = Date.now()) {
  const accounts = (Array.isArray(config.accounts) ? config.accounts : []).filter(a => a && !a.disabled);
  const picked = accounts.filter(a => a.preferred === true);
  /** @type {PreferRow[]} */
  const rows = [{
    id: null, entry: null, label: 'Auto', detail: autoModeText(config), current: picked.length === 0, heading: null,
  }];

  const groups = Object.keys(PROVIDERS)
    .map(id => ({ id, accounts: accounts.filter(a => providerOf(a) === id) }))
    .filter(g => g.accounts.length > 1 || g.accounts.some(a => a.preferred === true));
  for (const group of groups) {
    group.accounts.forEach((entry, i) => {
      rows.push({
        id: entry.id ?? null,
        entry,
        label: safeLine(String(entry.name), 64),
        detail: standingText(live.get(standingKey(entry)), now),
        current: entry.preferred === true,
        heading: groups.length > 1 && i === 0 ? PROVIDERS[/** @type {keyof typeof PROVIDERS} */ (group.id)].label : null,
      });
    });
  }
  return rows;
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
 * The list as lines, with `index` highlighted.
 * @param {PreferRow[]} rows
 * @param {number} index
 * @param {{ color?: boolean }} [opts]
 * @returns {string[]}
 */
export function renderPreferList(rows, index, { color = false } = {}) {
  const sgr = (/** @type {string} */ code, /** @type {string} */ text) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  const width = Math.max(...rows.map(r => r.label.length));
  const lines = ['New sessions go to:', ''];
  rows.forEach((row, i) => {
    if (row.heading) lines.push(`  ${sgr('2', row.heading)}`);
    const on = i === index;
    const label = row.label.padEnd(width);
    const tail = [row.detail, row.current ? 'current' : ''].filter(Boolean).join(' · ');
    const name = tail ? label : row.label;
    lines.push(`${on ? sgr('36', '❯') : ' '} ${on ? sgr('1', name) : name}${tail ? `  ${sgr('2', tail)}` : ''}`);
  });
  lines.push('', sgr('2', '↑/↓ move · enter apply · q cancel'));
  return lines;
}

/**
 * Show the list and let the operator choose. Resolves to the chosen row's
 * index, or null when they backed out.
 *
 * Draws on `output` and redraws in place, so what is left on screen at the end
 * is one list, not one per keypress. The terminal is put back as it was found
 * on every way out, ctrl-c included: raw mode left on is a shell that no longer
 * echoes.
 * @param {PreferRow[]} rows
 * @param {{ input?: any, output?: any, start?: number }} [opts]
 * @returns {Promise<number|null>}
 */
export function pickPreferRow(rows, { input = process.stdin, output = process.stdout, start = 0 } = {}) {
  return new Promise(resolve => {
    const color = !!output.isTTY;
    let index = Math.min(Math.max(start, 0), rows.length - 1);
    let drawn = 0;
    const draw = () => {
      const lines = renderPreferList(rows, index, { color });
      // Back to the top of the last frame, and clear from there down.
      output.write(`${drawn ? `\x1b[${drawn}A` : ''}\r\x1b[J${lines.join('\n')}\n`);
      drawn = lines.length;
    };

    emitKeypressEvents(input);
    const wasRaw = !!input.isRaw;
    input.setRawMode?.(true);
    input.resume?.();
    if (color) output.write('\x1b[?25l');

    const finish = (/** @type {number|null} */ result) => {
      input.off('keypress', onKey);
      input.setRawMode?.(wasRaw);
      input.pause?.();
      if (color) output.write('\x1b[?25h');
      resolve(result);
    };
    const onKey = (/** @type {string} */ _text, /** @type {any} */ key) => {
      if (key?.name === 'return' || key?.name === 'enter') return finish(index);
      if (key?.name === 'escape' || key?.name === 'q' || (key?.ctrl && (key.name === 'c' || key.name === 'd'))) return finish(null);
      const next = moveHighlight(index, key, rows.length);
      if (next !== index) { index = next; draw(); }
    };
    input.on('keypress', onKey);
    draw();
  });
}
