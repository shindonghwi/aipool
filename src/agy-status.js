import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const cacheDir = join(homedir(), '.cache', 'aipool');
const cachePath = join(cacheDir, 'agy-status.json');

/** @returns {{email: string, quota: Record<string, any>, observedAt: number}|null} */
export function readAgyStatus() {
  try {
    const data = JSON.parse(readFileSync(cachePath, 'utf8'));
    if (!data || typeof data.observedAt !== 'number' || !data.email || !data.quota) return null;
    return data;
  } catch { return null; }
}

// Past this a reading is called the last one seen rather than the current one:
// the CLI reports on its own schedule, and only while it runs.
export const AGY_STALE_MS = 600_000;

/**
 * How current a reading is, as the text beside its account: `observed` while it
 * is recent, and after that when it was taken.
 *
 * The bare `last observed` said the same for ten minutes and for a month. The
 * CLI only reports while it runs with its status-line hook on, so a reading can
 * be any age, and one from four weeks back read as if it described today.
 * @param {{observedAt: number}} data
 * @param {number} [now]
 */
export function agyObserved(data, now = Date.now()) {
  const age = now - data.observedAt;
  if (!(age > AGY_STALE_MS)) return 'observed';
  const minutes = Math.floor(age / 60_000);
  const span = minutes < 60 ? `${minutes}m`
    : minutes < 1440 ? `${Math.floor(minutes / 60)}h`
      : `${Math.floor(minutes / 1440)}d`;
  return `last observed ${span} ago`;
}

/**
 * The share of a bucket's window still left, or null when the reading has no
 * figure for it that holds now.
 *
 * A window that has reset since the reading was taken is one its figure no
 * longer describes: what was used then is gone, and what has been used since
 * was never reported. Drawn anyway, an old reading showed every window at the
 * level it stood at weeks before.
 * @param {Record<string, any>|null|undefined} bucket
 * @param {number} [now]
 * @returns {number|null}
 */
export function agyRemaining(bucket, now = Date.now()) {
  if (!bucket) return null;
  const remaining = bucket.remaining_fraction;
  if (typeof remaining !== 'number' || remaining < 0 || remaining > 1) return null;
  const reset = Date.parse(bucket.reset_time);
  return Number.isFinite(reset) && reset <= now ? null : remaining;
}

/**
 * @param {{email: string, quota: Record<string, any>, observedAt: number}|null} data
 * @param {number} [now]
 */
export function formatAgyStatus(data, now = Date.now()) {
  if (!data) return '';
  const buckets = Object.entries(data.quota).flatMap(([name, value]) => {
    if (value?.remaining_fraction == null) return [];
    const fraction = Number(value?.remaining_fraction);
    if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) return [];
    return [`${name.replace(/[^a-zA-Z0-9_-]/g, '')} ${Math.round(fraction * 100)}% left`];
  });
  const email = String(data.email).replace(/[^a-zA-Z0-9@._+-]/g, '').slice(0, 100);
  const stale = now - data.observedAt > 10 * 60_000 ? ' (last observed)' : '';
  return `Antigravity: ${email}${buckets.length ? ` · ${buckets.join(' · ')}` : ' · quota unavailable'}${stale}`;
}

// The CLI calls this status-line command with its current state on stdin.
async function capture() {
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 1_000_000) return;
  }
  try {
    const state = JSON.parse(input);
    if (!state.email || !state.quota || typeof state.quota !== 'object') return;
    const data = { email: state.email, quota: state.quota, observedAt: Date.now() };
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const tmp = `${cachePath}.${process.pid}`;
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    renameSync(tmp, cachePath);
  } catch { /* Never interrupt the user's CLI for a status update. */ }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await capture();
