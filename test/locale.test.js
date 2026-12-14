import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localeTag, userLocale, dayText, planWords, padCells } from '../src/locale.js';

// A date in `aipool status` is written for the person reading it. Node's own
// default comes from the environment, and a shell whose LANG is `C.UTF-8` on a
// Mac set to Korean made it `en-US`: the reader got `Dec 10` for `12월 10일`.

const HAS_KO = Intl.DateTimeFormat.supportedLocalesOf(['ko-KR']).length === 1;

test('POSIX and Apple locale names become tags Intl accepts', () => {
  assert.equal(localeTag('ko_KR.UTF-8'), 'ko-KR');
  assert.equal(localeTag('en_US'), 'en-US');
  assert.equal(localeTag('de_DE@euro'), 'de-DE');
  assert.equal(localeTag('ko_Kore_KR'), 'ko-Kore-KR');
  assert.equal(localeTag('en_KR@rg=krzzzz'), 'en-KR');
});

test('C, POSIX and anything unusable name no language', () => {
  for (const value of ['C', 'C.UTF-8', 'POSIX', 'posix', '', '   ', '.UTF-8', 'not a locale', '12345', undefined, null, 7]) {
    assert.equal(localeTag(value), null, JSON.stringify(value));
  }
});

const never = () => { throw new Error('the system setting must not be read'); };

test('the environment decides when it names a real locale, by POSIX precedence', () => {
  const env = { LC_ALL: 'fr_FR.UTF-8', LC_TIME: 'de_DE.UTF-8', LANG: 'ko_KR.UTF-8' };
  assert.equal(userLocale({ env, platform: 'darwin', appleLocale: never }), 'fr-FR');
  delete env.LC_ALL;
  assert.equal(userLocale({ env, platform: 'darwin', appleLocale: never }), 'de-DE');
  delete env.LC_TIME;
  assert.equal(userLocale({ env, platform: 'darwin', appleLocale: never }), 'ko-KR');
});

// The regression: `C.UTF-8` is what a shell holds when nobody chose, not a
// request for English.
test('a C locale is passed over, and macOS answers with its region setting', () => {
  const appleLocale = () => 'ko_Kore_KR';
  assert.equal(userLocale({ env: { LANG: 'C.UTF-8' }, platform: 'darwin', appleLocale }), 'ko-Kore-KR');
  assert.equal(userLocale({ env: {}, platform: 'darwin', appleLocale }), 'ko-Kore-KR');
  // A C level does not hide a real one below it.
  assert.equal(userLocale({ env: { LC_ALL: 'C', LANG: 'ja_JP.UTF-8' }, platform: 'darwin', appleLocale: never }), 'ja-JP');
});

test('with nothing to go on the choice is left to Intl', () => {
  assert.equal(userLocale({ env: { LANG: 'C' }, platform: 'darwin', appleLocale: () => null }), undefined);
  assert.equal(userLocale({ env: { LANG: 'C' }, platform: 'darwin', appleLocale: () => 'garbage value' }), undefined);
  // Only macOS has that setting to ask.
  assert.equal(userLocale({ env: {}, platform: 'linux', appleLocale: never }), undefined);
  assert.equal(userLocale({ env: {}, platform: 'win32', appleLocale: never }), undefined);
});

// Noon UTC, so the day is the same one in every time zone a test runs in.
const NOW = Date.parse('2026-09-30T12:00:00Z');
const SEP_14 = Date.parse('2026-09-14T12:00:00Z');

test('a day is written in the language asked for', { skip: !HAS_KO && 'this runtime has no Korean locale data' }, () => {
  assert.equal(dayText(SEP_14, NOW, 'en-US'), 'Sep 14');
  assert.equal(dayText(SEP_14, NOW, 'ko-KR'), '9월 14일');
  assert.equal(dayText(SEP_14, NOW, 'ko-Kore-KR'), '9월 14일');
});

test('the year is added once the month alone could name the wrong one', { skip: !HAS_KO && 'this runtime has no Korean locale data' }, () => {
  const far = Date.parse('2025-12-10T12:00:00Z');
  assert.equal(dayText(far, NOW, 'en-US'), 'Dec 10, 2025');
  assert.equal(dayText(far, NOW, 'ko-KR'), '2025년 12월 10일');
  // Either side of now: a renewal a year out is as ambiguous as an old start.
  assert.equal(dayText(Date.parse('2027-09-14T12:00:00Z'), NOW, 'en-US'), 'Sep 14, 2027');
  assert.equal(dayText(Date.parse('2027-01-14T12:00:00Z'), NOW, 'en-US'), 'Jan 14');
});

test('a day can be made to carry its year however near it is', { skip: !HAS_KO && 'this runtime has no Korean locale data' }, () => {
  assert.equal(dayText(SEP_14, NOW, 'en-US', { year: 'always' }), 'Sep 14, 2026');
  assert.equal(dayText(SEP_14, NOW, 'ko-KR', { year: 'always' }), '2026년 9월 14일');
});

test('a locale Intl rejects falls back to English rather than throwing', () => {
  assert.equal(dayText(SEP_14, NOW, 'not_a_locale!'), 'Sep 14');
});

// The words beside the days. English unless the language has its own here.
test('the plan line has Korean words for a Korean locale and English otherwise', () => {
  const ko = planWords('ko-KR');
  assert.equal(ko.label, '구독');
  assert.equal(ko.standing.active, '활성');
  assert.equal(ko.standing.canceled, '해지됨');
  assert.equal(ko.renewal('12월 19일'), '12월 19일 갱신 예상');
  assert.equal(ko.since('2026년 9월 19일'), '시작 2026년 9월 19일');
  assert.equal(ko.paidUntil('1월 14일'), '1월 14일까지 결제됨');
  assert.equal(planWords('ko-Kore-KR'), ko, 'the script subtag changes nothing');

  const en = planWords('en-US');
  assert.equal(en.label, 'Plan');
  assert.equal(en.renewal('Dec 19'), 'est. renewal Dec 19');
  assert.equal(en.paidUntil('Jan 14'), 'paid until Jan 14');
  for (const other of ['ja-JP', 'de-DE', 'xx', '']) assert.equal(planWords(other), en, other);
});

test('a label is padded by the columns it takes, not by its characters', () => {
  assert.equal(padCells('Plan', 7), 'Plan   ');
  assert.equal(padCells('구독', 7), '구독   ', 'two characters, four columns');
  assert.equal(padCells('プラン', 8), 'プラン  ');
  assert.equal(padCells('Updated', 7), 'Updated');
  assert.equal(padCells('too long a label', 7), 'too long a label');
});
