// The language and region to write a date in for whoever is reading it.
//
// Node takes its default locale from the environment, and a terminal does not
// always carry the user's: a shell whose LANG is `C.UTF-8` on a Mac set to
// Korean gets `en-US`, so a date meant for that reader came out as `Dec 10`
// where they read `12월 10일`. The environment still decides when it names a
// real locale. When it names none, the system's own setting is asked.

import { spawnSync } from 'node:child_process';

/**
 * A POSIX or Apple locale name as a tag `Intl` accepts: `ko_KR.UTF-8` →
 * `ko-KR`, `ko_Kore_KR` → `ko-Kore-KR`. Null for `C` and `POSIX`, which name
 * no language, and for anything this runtime has no data for.
 * @param {unknown} value
 * @returns {string|null}
 */
export function localeTag(value) {
  if (typeof value !== 'string') return null;
  // Drop the codeset and the modifier: `.UTF-8`, `@euro`, `@rg=krzzzz`.
  const base = value.split(/[.@]/)[0].trim();
  if (!base || /^(c|posix)$/i.test(base)) return null;
  try {
    return Intl.DateTimeFormat.supportedLocalesOf([base.replace(/_/g, '-')])[0] || null;
  } catch {
    return null; // not a well-formed tag
  }
}

/** macOS's region setting (System Settings → Language & Region), or null. */
function readAppleLocale() {
  try {
    const out = spawnSync('defaults', ['read', '-g', 'AppleLocale'], { encoding: 'utf8', timeout: 1000 });
    return out.status === 0 ? out.stdout.trim() : null;
  } catch {
    return null;
  }
}

/**
 * The reader's locale, or undefined to leave the choice to `Intl`.
 *
 * In order: the environment, by POSIX precedence for a date (`LC_ALL`,
 * `LC_TIME`, `LANG`), then on macOS the system's region setting. `C` and
 * `POSIX` are passed over at every step rather than taken as a request for
 * English: they are what a shell holds when nobody chose, and reading them as
 * a choice is how the system's language was lost. Someone who does want
 * English dates on a system set otherwise says so with `LC_TIME=en_US.UTF-8`.
 * @param {{ env?: Record<string, string|undefined>, platform?: string, appleLocale?: () => string|null }} [opts]
 * @returns {string|undefined}
 */
export function userLocale({ env = process.env, platform = process.platform, appleLocale = readAppleLocale } = {}) {
  for (const key of ['LC_ALL', 'LC_TIME', 'LANG']) {
    const tag = localeTag(env[key]);
    if (tag) return tag;
  }
  if (platform === 'darwin') {
    const tag = localeTag(appleLocale());
    if (tag) return tag;
  }
  return undefined;
}

/** @type {{ value: string|undefined }|null} */
let resolved = null;

/** `userLocale()` for this process, worked out once: on macOS it runs a command. */
export function systemLocale() {
  resolved ??= { value: userLocale() };
  return resolved.value;
}

/**
 * A day in the reader's language and time zone: `Sep 14`, `9월 14일`,
 * `14 sept.`. The year is added once the day is far enough from `now` that
 * the month alone could name the wrong one, or always when `year` says so:
 * a day in the past with no year reads as this year's.
 * @param {number} ts
 * @param {number} now
 * @param {string} [locale]  defaults to the reader's own
 * @param {{ year?: 'auto'|'always' }} [opts]
 */
export function dayText(ts, now, locale = systemLocale(), { year = 'auto' } = {}) {
  const far = year === 'always' || Math.abs(ts - now) > 180 * 86400_000;
  /** @type {Intl.DateTimeFormatOptions} */
  const options = { month: 'short', day: 'numeric', ...(far && { year: 'numeric' }) };
  try {
    return new Intl.DateTimeFormat(locale, options).format(ts);
  } catch {
    return new Intl.DateTimeFormat('en-US', options).format(ts);
  }
}

/**
 * The words of the plan line in `aipool status`, for one language.
 *
 * English is the fallback for every language without an entry here: the days
 * beside these words are still written the reader's way by `Intl`, which knows
 * every locale, while a phrase is only as good as whoever wrote it. `standing`
 * maps upstream's own word for the plan (`active`, `canceled`) and passes
 * through any it does not list.
 * @typedef {{ label: string, standing: Record<string, string>,
 *   renewal: (day: string) => string, since: (day: string) => string,
 *   paidUntil: (day: string) => string }} PlanWords
 */

/** @type {Record<string, PlanWords>} */
const PLAN_WORDS = {
  en: {
    label: 'Plan',
    standing: {},
    renewal: day => `est. renewal ${day}`,
    since: day => `subscribed since ${day}`,
    paidUntil: day => `paid until ${day}`,
  },
  ko: {
    label: '구독',
    standing: {
      active: '활성', canceled: '해지됨', cancelled: '해지됨', past_due: '결제 연체',
      unpaid: '미결제', trialing: '체험 중', paused: '일시 중지',
    },
    renewal: day => `${day} 갱신 예상`,
    since: day => `시작 ${day}`,
    paidUntil: day => `${day}까지 결제됨`,
  },
};

/**
 * @param {string} [locale]  defaults to the reader's own
 * @returns {PlanWords}
 */
export function planWords(locale = systemLocale()) {
  return PLAN_WORDS[String(locale || '').split('-')[0].toLowerCase()] || PLAN_WORDS.en;
}

/**
 * `text` padded with spaces to `width` terminal columns. Hangul, kana, CJK
 * ideographs and fullwidth forms take two columns each, which `padEnd` counts
 * as one, so a Korean label under English ones pushed its row out of line.
 * @param {string} text
 * @param {number} width
 */
export function padCells(text, width) {
  let cells = 0;
  for (const ch of text) {
    const cp = /** @type {number} */ (ch.codePointAt(0));
    cells += (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0xac00 && cp <= 0xd7a3)
      || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) ? 2 : 1;
  }
  return text + ' '.repeat(Math.max(0, width - cells));
}
