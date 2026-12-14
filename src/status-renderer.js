import { formatMoney } from './oauth.js';
import { findFamilyBlock, modelGlobOverlaps, gatingUtilization, resolveMaxUsage, resolveSwitchThreshold, resolveFleetThreshold, switchThresholdDiffs } from './model.js';
import { safeLine } from './safe-text.js';
import { ROUTE_COLORS } from './config-ops.js';
import { PROVIDERS, providerOf } from './provider.js';
import { readAgyStatus, agyObserved, agyRemaining } from './agy-status.js';
import { dayText, planWords, padCells } from './locale.js';
import { RESET_CREDIT_MAX_AGE_MS, heldResetCredits, creditsLeftText, resetCreditsAside } from './codex-credits.js';

const ESC = '\x1b[';
const RESET = `${ESC}0m`;

export function renderStatus(status, { color = process.stdout.isTTY, now = Date.now(), locale = undefined } = {}) {
  const paint = colors(color);
  const lines = [];
  const probe = status.probe || { enabled: false, intervalSeconds: 0, accounts: [] };
  const warm = status.warm || { enabled: false, intervalSeconds: 0, accounts: [] };
  // Listed in preference order, which is what an operator configured priority to
  // mean: the account the fleet reaches for first is at the top, the last resort
  // at the bottom. The payload arrives in config-file order, so an account moved
  // to the back of the ladder still read as second in the list. Ties keep their
  // configured order (the sort is stable), which is also the rotation cursor's.
    const accounts = [...(status.accounts || [])].sort((a, b) => (a.priority || 0) - (b.priority || 0));
  const blocked = (status.blockedModels || []).filter(p => typeof p === 'string' && p.length).map(p => safeLine(p, 64));
  // This payload can come off the wire (`aipool status` against a running
  // server), and account/route strings in it started life in an OAuth reply or
  // a config file. Names are cut down once here and compared in that form, so a
  // stripped account still matches a stripped current-account marker.
  const currentAccount = status.currentAccount == null ? null : nameText(status.currentAccount);

  // Session distribution swaps the Active row for a Serving row and lets the
  // `>` marker follow the sessions; see activeLabel for why.
  const followSessions = followsSessions(status);

  lines.push(paint.bold('AIPool status'));
  lines.push(`${paint.dim(activeLabel(followSessions).padEnd(12))} ${formatActive(status, currentAccount, followSessions, paint)}`);
  const artifacts = artifactsInUse(status);
  if (artifacts) {
    const { accounts: on, note } = artifacts.row;
    const shown = on.length ? on.map(a => paint.cyan(a.name)).join(paint.dim(' · ')) : paint.gray('Claude Code login');
    lines.push(`${paint.dim('Artifacts'.padEnd(12))} ${shown}${note ? ` ${paint.dim(`(${note})`)}` : ''}`);
    if (artifacts.problem) lines.push(`${' '.repeat(12)} ${paint.yellow(artifacts.problem)}`);
  }
  lines.push(`${paint.dim('Switch at'.padEnd(12))} ${formatPercent(status.switchThreshold)}`);
  // Only when something is blocked: a always-visible "Blocked" row would be
  // noise for the common case, but its ABSENCE is what made a blocked model
  // read as available — the per-account Models row reports quota headroom and
  // knows nothing about the blocklist.
  if (blocked.length) {
    lines.push(`${paint.dim('Blocked'.padEnd(12))} ${paint.red(blocked.join(', '))}`);
  }
  if (status.sessions) {
    lines.push(`${paint.dim('Sessions'.padEnd(12))} ${formatSessions(status.sessions, paint)}`);
  }
  lines.push(`${paint.dim('Probe'.padEnd(12))} ${formatProbeSummary(probe, now, paint)}`);
  if (warm.enabled) {
    lines.push(`${paint.dim('Keep-warm'.padEnd(12))} ${formatProbeSummary(warm, now, paint)}`);
  }
  if (status.server?.startedAt || status.server?.uptimeSeconds != null) {
    lines.push(`${paint.dim('Server'.padEnd(12))} ${formatServerSummary(status.server, now)}`);
  }
  lines.push('');

  for (const line of routingLines(status.routes, blocked, paint)) lines.push(line);

  // In a pool serving both providers each header names its own, as the TUI's
  // type column does; one provider would only repeat itself on every row.
  const mixed = new Set(accounts.map(providerOf)).size > 1;
  // Each platform has its own cursor, so the marker follows the account's own
  // one. `currentAccount` alone marked a single row in a pool serving several
  // platforms, and the others' current accounts read as idle.
  const currentOf = (/** @type {any} */ account) => {
    const own = status.currentAccounts?.[providerOf(account)];
    return own === undefined ? currentAccount : own == null ? null : nameText(own);
  };
  for (const account of accounts) {
    const accessCheck = quotaAccessCheck(account, status);
    const header = renderAccountHeader(account, currentOf(account), paint, now, followSessions, mixed);
    lines.push(header + (accessCheck ? ` / ${paint.yellow(ACCESS_CHECK_TEXT)}` : ''));
    const plan = planParts(account, now, locale, { detail: true });
    if (plan.length) lines.push(`  ${paint.dim(padCells(planWords(locale).label, 8))} ${paintPlan(plan, paint)}`);
    if (accessCheck) lines.push(`  ${paint.dim('Quota'.padEnd(8))} ${paint.yellow('usage refresh failed · figures below are last known')}`);
    for (const quotaLine of quotaLines(account, now, paint)) {
      lines.push(`  ${quotaLine}`);
    }
    // The account's OWN threshold (issue #409) for each bucket the row judges
    // — a per-bucket lookup, not one flat number, so a table that overrides
    // only unified7dFable reddens THAT cell at the account's own wall while
    // Opus/Sonnet still judge against the fleet's, exactly as the live gate
    // (thresholdFor(bucket, account)) does.
    /** @param {string} bucket */
    const accountThresholdFor = bucket => resolveSwitchThreshold(
      account.switchThreshold, bucket, resolveFleetThreshold(status.switchThreshold, status.switchThresholds, bucket));
    const routing = accessCheck
      ? `${paint.dim('Models'.padEnd(8))} ${paint.yellow('access unverified — check subscription / organization OAuth settings')}`
      : modelRoutingLine(account, accountThresholdFor, blocked, now, paint);
    if (routing) lines.push(`  ${routing}`);
    const threshold = thresholdLine(account, status, paint);
    if (threshold) lines.push(`  ${threshold}`);
    const why = unavailableLine(account, paint);
    if (why) lines.push(`  ${why}`);
    const spend = spendLine(account, paint);
    if (spend) lines.push(`  ${spend}`);
    const resetCredits = resetCreditLine(account, paint, now);
    if (resetCredits) lines.push(`  ${resetCredits}`);
    const purchased = purchasedCreditLine(account, paint);
    if (purchased) lines.push(`  ${purchased}`);
    lines.push(`  ${paint.dim('Usage'.padEnd(8))} ${formatUsage(account.usage, now)}`);
    lines.push(`  ${paint.dim('Probe'.padEnd(8))} ${formatAccountProbe(nameText(account.name), probe, now, paint)}`);
    const adaptive = adaptiveFor(status, nameText(account.name));
    if (adaptive) lines.push(`  ${paint.dim('Adaptive'.padEnd(8))} ${formatAdaptive(adaptive, paint)}`);
    lines.push('');
  }

  // Per-client usage (proxy.clientKeys) — only when something was attributed,
  // so deployments without client keys see no empty section.
  const clients = Object.entries(status.clients || {});
  if (clients.length) {
    lines.push(paint.bold('Clients'));
    renderUsageEntries(lines, clients, paint, now);
    lines.push('');
  }

  // One section per configured usage dimension (proxy.usageDimensions). The
  // dimension list is operator config and each tracker is key-capped, so the
  // size of this output is bounded by the config file, not by caller traffic.
  for (const [dimension, entries] of Object.entries(status.usageDimensions || {})) {
    const rows = Object.entries(entries || {});
    if (!rows.length) continue;
    lines.push(paint.bold(usageDimensionTitle(dimension)));
    renderUsageEntries(lines, rows, paint, now);
    lines.push('');
  }

  renderAgyStatus(lines, readAgyStatus(), paint, now);
  return lines.join('\n').trimEnd();
}

// A name-sized field, fit to print: an account or route name, a glob, a pin.
const nameText = value => safeLine(value, 64);

const ACCESS_CHECK_TEXT = 'subscription/access check needed';

// A usage-endpoint 403 does not prove a subscription expired or inference is
// blocked. Report the uncertainty without changing routing or credentials.
// Preserve the warning during an in-progress refresh; a successful one clears it.
/**
 * @param {Record<string, any>} account
 * @param {Record<string, any>} status
 */
function quotaAccessCheck(account, status) {
  if (account.type !== 'oauth' || providerOf(account) !== 'anthropic') return false;
  const probe = (status.probe?.accounts || []).find((/** @type {any} */ r) => r?.name === account.name);
  return !!probe && !['ok', 'never', 'not-applicable'].includes(probe.status)
    && /^HTTP 403(?:\s|:|$)/.test(String(probe.error || ''));
}

// The quota windows the default status shows, in column order. A column is
// drawn only when an account at the same provider reports that bucket.
const COMPACT_COLUMNS = [
  { key: 'unified5h', label: '5h' },
  { key: 'unified7d', label: 'Weekly' },
  { key: 'unified7dSonnet', label: 'Sonnet', provider: 'anthropic' },
  { key: 'unified7dFable', label: 'Fable', provider: 'anthropic' },
];

// Wider than renderStatus's bars: here they are the main thing on the screen.
const COMPACT_BAR = 30;

// Why an account is out, in the words of someone deciding whether to wait.
/** @type {Record<string, string>} */
const OUT_TEXT = {
  throttled: 'rate limited',
  exhausted: 'exhausted',
  'upstream-rejected': 'limit reached',
  quota: 'limit reached',
  capped: 'usage cap reached',
  'advisor-capped': 'advisor cap reached',
  entitlement: 'refused for org',
  route: 'no route allows it',
  'advisor-quota': 'advisor limit reached',
  'advisor-route': 'no route for advisor',
};

// Reasons that end when a quota window rolls, so "back in" is that window's reset.
const WINDOW_REASONS = new Set(['quota', 'upstream-rejected', 'capped']);

/**
 * The default `aipool status`, written for the person using the fleet
 * rather than the one tuning it. It answers, in order: can I keep working (the
 * header), what is each account doing and when does a blocked one come back
 * (STATE), how much is left (the LEFT columns — remaining, not used), and is
 * there anything to do (Needs attention). Rotation settings and the learners'
 * internals are renderStatus's (`status -v`).
 * @param {Record<string, any>} status  the /aipool/status payload
 * @param {{ color?: boolean, now?: number, agy?: ReturnType<typeof readAgyStatus>, locale?: string }} [opts]
 *   `agy` is the Antigravity reading to show; left out, it is read from the
 *   cache its CLI writes, and null shows none. `locale` is the language dates
 *   are written in; left out, it is the reader's own (see locale.js).
 */
export function renderStatusCompact(status, { color = process.stdout.isTTY, now = Date.now(), agy = readAgyStatus(), locale = undefined } = {}) {
  const paint = colors(color);
  const lines = [];
  const sep = paint.dim(' · ');
  const all = Array.isArray(status.accounts) ? status.accounts : [];
  const blocked = (status.blockedModels || []).filter((/** @type {any} */ p) => typeof p === 'string' && p.length).map((/** @type {string} */ p) => safeLine(p, 64));

  // Most useful first: in use (busiest first), ready, out (soonest back first),
  // broken, disabled. Ties keep preference order, as renderStatus lists them.
  const rows = [...all]
    .sort((a, b) => (a.priority || 0) - (b.priority || 0))
    .map(account => compactRow(account, status, now))
    .sort((a, b) => a.rank - b.rank || a.order - b.order);

  const names = rows.map(r => nameText(r.account.name));

  // A pool serving both Claude and Codex lists each provider under its own
  // heading, as the TUI splits them into panes: the two are separate plans, so
  // an account's standing — and the weekly average — reads against its own
  // provider's accounts. A single-provider pool keeps the one list.
  const groups = Object.keys(PROVIDERS)
    .map(id => ({ id, rows: rows.filter(r => providerOf(r.account) === id) }))
    .filter(g => g.rows.length);
  const mixed = groups.length > 1;

  // ── Header: can I keep working? ──
  const usable = rows.filter(r => r.rank <= 1).length;
  const head = [paint.bold('AIPool')];
  if (!all.length) {
    head.push(paint.yellow('no accounts — add one with: aipool login'));
  } else if (usable) {
    head.push(paint.green(`● ${usable} of ${all.length} account${all.length === 1 ? '' : 's'} available`));
  } else {
    const next = Math.min(...rows.map(r => r.backAt ?? Infinity));
    head.push(paint.red(`● no account available${Number.isFinite(next) ? ` — next back in ${formatDuration(next - now)}` : ''}`));
  }
  if (status.sessions) head.push(`${status.sessions.active || 0} session${status.sessions.active === 1 ? '' : 's'} active`);
  // The one routing choice that changes which account a reader should expect
  // new work on, so it is named here rather than left to -v.
  // The operator's pick (`aipool prefer`) is where new sessions go while it
  // can serve, ahead of whatever the routing mode would have chosen.
  const picked = all.filter((/** @type {any} */ a) => a?.preferred && !a.disabled).map((/** @type {any} */ a) => nameText(a.name));
  if (picked.length) head.push(paint.cyan(`new sessions to ${picked.join(', ')} first`));
  else if (status.expiryRouting?.enabled) head.push(paint.cyan('spending soonest-expiring quota first'));
  if (status.server?.startedAt || status.server?.uptimeSeconds != null) head.push(paint.dim(formatServerSummary(status.server, now)));
  lines.push(head.join(sep));

  // The weekly window is the one that runs out, so the fleet's is worth one
  // line: how full the enabled accounts are on average.
  const pushFleetWeekly = (/** @type {typeof rows} */ group) => {
    const weekly = group
      .filter(r => !quotaAccessCheck(r.account, status))
      .filter(r => r.rank < 4 && r.account.quota?.unified7d != null && Number.isFinite(Number(r.account.quota.unified7d)))
      .map(r => Number(r.account.quota.unified7d));
    if (weekly.length > 1) {
      const avg = weekly.reduce((a, b) => a + b, 0) / weekly.length;
      lines.push(`${paint.dim('Fleet weekly')} ${usageBar(avg, paint, null, { width: COMPACT_BAR })} ${formatPercent(Math.round(avg * 100) / 100)} used ${paint.dim(`· average of ${weekly.length} enabled accounts`)}`);
    }
  };
  if (!mixed) pushFleetWeekly(rows);
  lines.push('');

  // ── Which account is each platform on, and where do artifacts go? ──
  const using = platformsInUse(status, agy, now);
  const artifacts = artifactsInUse(status);
  if (artifacts) using.push(artifacts.row);
  if (using.length) {
    const labelWidth = Math.max(...using.map(u => u.label.length));
    lines.push(paint.bold('Now using'));
    for (const { label, accounts: on, note, idle } of using) {
      const shown = on.length
        ? on.map(a => paint.cyan(a.name) + (a.sessions ? ` ${paint.dim(String(a.sessions))}` : '')).join(sep)
        : paint.gray(idle ? 'idle' : label === 'Artifacts' ? 'Claude Code login' : 'none');
      lines.push(`  ${paint.dim(label.padEnd(labelWidth))}  ${shown}${note ? `  ${paint.dim(note)}` : ''}`);
    }
    lines.push('');
  }

  // ── The accounts: a card each — name and state, then a bar per window ──
  const nameWidth = Math.max(7, ...names.map(n => n.length));
  const pushCard = (/** @type {typeof rows[number]} */ row, /** @type {typeof COMPACT_COLUMNS} */ columns) => {
    const { account } = row;
    const off = row.rank >= 4;
    const accessCheck = quotaAccessCheck(account, status);
    const tint = row.tint(paint);
    const dot = tint(row.rank === 1 || off ? '○' : '●');
    const shown = nameText(account.name).padEnd(nameWidth);
    const name = off ? paint.gray(shown) : paint.bold(shown);
    lines.push(`${dot} ${name}  ${tint(row.state)}`);
    // The plan's date on a line of its own, labelled like the rows under it.
    // Dim text trailing the state was there and could not be found.
    const plan = planParts(account, now, locale);
    if (plan.length) lines.push(`    ${paint.dim(padCells(planWords(locale).label, 7))} ${paintPlan(plan, paint, off)}`);
    // A plan that has ended has nothing more to show: the bars under it would
    // be the last figures of a plan that no longer exists, with room in them,
    // under an account that cannot be used.
    if (planEnded(account)) { lines.push(''); return; }
    const check = (status.probe?.accounts || []).find((/** @type {any} */ r) => r?.name === account.name);
    const checkedAt = check?.status === 'ok' ? parseTs(check.lastProbedAt) : null;
    if (checkedAt) lines.push(`    ${paint.dim('Updated'.padEnd(7))} ${paint.dim(formatAgo(checkedAt, now))}`);
    if (accessCheck) lines.push(`    ${paint.yellow('Usage refresh failed · figures below are last known')}`);

    const q = account.quota || {};
    // An account without the unified windows carries its own figure in the
    // state line; a column of empty bars would say nothing about it.
    const hasWindows = columns.some(({ key }) => q[key] != null);
    // A Codex plan that reports its weekly window without a 5h one has no 5h
    // reading coming, so "no reading yet" would wait forever. The TUI drops its
    // Ses bar on the same signal; an account yet to report keeps the row.
    const noSession = providerOf(account) === 'codex' && q.unified5h == null && q.unified7d != null;
    for (const { key, label } of hasWindows ? columns : []) {
      if (key === 'unified5h' && noSession) continue;
      const lbl = paint.dim(label.padEnd(7));
      const used = q[key];
      if (used == null || Number.isNaN(Number(used))) {
        lines.push(`    ${lbl} ${paint.gray(`[${'·'.repeat(COMPACT_BAR)}]`)}    ${paint.gray('–')}  ${paint.dim('no reading yet')}`);
        continue;
      }
      const cap = resolveMaxUsage(account.maxUsage, key);
      const spent = Number(used) >= Number(row.thresholdFor(key)) || (cap != null && Number(used) >= cap);
      const pctTint = off || accessCheck ? paint.gray : spent ? paint.red : Number(used) >= 0.7 ? paint.yellow : paint.green;
      const resetTs = parseTs(q[`${key}Reset`]);
      const reset = resetTs && resetTs > now ? `resets in ${formatDuration(resetTs - now)}` : '';
      const capText = cap != null ? `${reset ? ' · ' : ''}cap ${formatPercent(cap)}` : '';
      const bar = usageBar(used, paint, cap, { width: COMPACT_BAR, muted: off || accessCheck });
      lines.push(`    ${lbl} ${bar} ${pctTint(formatPercent(used).padStart(4))}  ${paint.dim(`${reset}${capText}`)}`.trimEnd());
    }
    // Purchased credits sit under the bars whenever the account holds some:
    // the balance is capacity past the plan limit, and whether aipool may
    // spend it is the operator's call, so both are on the card.
    const credits = creditStanding(account);
    if (credits) {
      lines.push(`    ${paint.dim('Credits'.padEnd(7))} ${off ? paint.gray(credits.held) : paint.cyan(credits.held)}${paint.dim(` · ${credits.decision}`)}`);
    }
    lines.push('');
  };
  for (const group of groups) {
    if (mixed) {
      const usable = group.rows.filter(r => r.rank <= 1).length;
      const next = Math.min(...group.rows.map(r => r.backAt ?? Infinity));
      const standing = usable
        ? paint.green(`${usable} of ${group.rows.length} available`)
        : paint.red(`none available${Number.isFinite(next) ? ` — next back in ${formatDuration(next - now)}` : ''}`);
      lines.push(`${paint.bold(PROVIDERS[group.id].label)}${sep}${standing}`);
      pushFleetWeekly(group.rows);
      lines.push('');
    }
    const columns = COMPACT_COLUMNS.filter(c => (!c.provider || c.provider === group.id)
      && group.rows.some(r => r.account.quota?.[c.key] != null));
    group.rows.forEach(row => pushCard(row, columns));
  }

  renderAgyStatus(lines, agy, paint, now);

  // ── Needs attention: only what a person should act on or know ──
  const attention = [];
  if (blocked.length) attention.push(`${paint.red('blocked models')} ${blocked.join(', ')}`);
  if (artifacts?.problem) attention.push(`artifacts: ${paint.yellow(artifacts.problem)} — set another: aipool artifacts NAME | reset`);
  rows.forEach((row, i) => {
    const { account } = row;
    const who = names[i];
    const accessCheck = quotaAccessCheck(account, status);
    const ended = planEnded(account);
    if (ended) attention.push(`${who}: ${paint.red('subscription ended')} — subscribe again at claude.ai, or take it out: aipool disable`);
    else if (row.rank === 3 && !accessCheck) attention.push(`${who}: ${paint.red('account error')} — see the proxy log; if it persists, log in again: aipool login`);
    const spend = account.quota?.spend;
    if (spend && spend.enabled) {
      attention.push((spend.usedMinor || 0) > 0
        ? `${who}: ${paint.red(`⚠ billing real money — ${formatMoney(spend)} used this month`)}`
        : `${who}: ${paint.yellow(`⚠ can bill real money past its plan (${formatMoney(spend)} used)`)}`);
    }
    const probeRow = (status.probe?.accounts || []).find((/** @type {any} */ r) => r?.name === account.name);
    if (ended) {
      // Said once, above. A usage read that fails on an ended plan is that
      // same fact again, not a second thing to look into.
    } else if (accessCheck) {
      attention.push(`${who}: ${paint.yellow(ACCESS_CHECK_TEXT)} — check Claude subscription and organization OAuth settings; usage refresh failed (HTTP 403)`);
    } else if (probeRow && !['ok', 'running', 'never', 'not-applicable'].includes(probeRow.status)) {
      attention.push(`${who}: ${paint.yellow('quota figures are not refreshing')}${probeRow.error ? paint.dim(` (${safeLine(probeRow.error, 60)})`) : ''}`);
    }
    // Purchased credits, and the free resets told alongside them. The resets
    // are only ever reported: aipool does not redeem them.
    const resets = resetCreditsAside(account.quota, now);
    if (account.creditsQuestion) {
      attention.push(`${who}: ${paint.yellow(`plan limit reached, ${creditsLeftText(account.quota)} — keep going on credits?`)} aipool credits on | off`
        + (resets ? paint.dim(` (${resets})`) : ''));
    } else {
      if (account.onCredits) {
        attention.push(`${who}: ${paint.yellow(`⚠ spending purchased credits — ${creditsLeftText(account.quota)}`)}${paint.dim(' (stop: aipool credits off)')}`);
      }
      if (resets) attention.push(`${who}: ${paint.cyan(resets)}`);
    }
  });
  if (attention.length) {
    lines.push(paint.bold('Needs attention'));
    for (const line of attention) lines.push(`  ${line}`);
  }

  // Routes the operator configured are part of how their traffic flows; the
  // auto-created per-family ones repeat the fleet and are left to -v.
  const routes = (status.routes || []).filter((/** @type {any} */ r) => r && !r.autocreated);
  if (routes.length) {
    if (attention.length) lines.push('');
    lines.push(paint.bold('Routes'));
    for (const route of routes) {
      const accts = (route.accounts || []).map((/** @type {any} */ a) => (a.eligible ? paint.green(nameText(a.name)) : paint.red(nameText(a.name)))).join(' ') || paint.gray('(none)');
      const pin = route.pinned ? paint.dim(` [pinned: ${nameText(route.pinned)}]`) : '';
      lines.push(`  ${paintRoute(paint, route.color, (route.match || []).map(nameText).join(', '))} ${paint.dim('→')} ${accts}${pin}`);
    }
  }

  if (attention.length || routes.length) lines.push('');
  lines.push(paint.dim('More detail: aipool status -v'));
  return lines.join('\n');
}

/**
 * The account each platform is on right now, one entry per platform.
 *
 * The cards mark it too, but as a dot and a state among every other account's,
 * and the state reads "in use" only while a session is running: with nothing
 * in flight the current account is one "ready" row among several. This names
 * it outright, per platform, because the platforms are separate plans with
 * separate cursors.
 *
 * Claude and Codex come from the server's own cursor (`currentAccounts`), which
 * is where the next request goes. Under session distribution the cursor is
 * not where the work is (see activeLabel), so the accounts carrying sessions
 * are named instead, as formatActive does for -v. With nothing running the
 * cursor is all there is to name, unless its account can no longer serve:
 * nothing routes through the cursor while sessions are distributed, so nothing
 * moves it off an account that has since broken, and the platform reads as
 * idle rather than as on that account. Antigravity is not routed by this
 * proxy: its entry is the account its CLI last reported, and says so.
 *
 * A platform whose cursor the payload does not name is left out rather than
 * shown as "none": a server that predates `currentAccounts` reports one cursor
 * for the whole pool, and that says nothing about the other platform.
 * @param {Record<string, any>} status  the /aipool/status payload
 * @param {ReturnType<typeof readAgyStatus>} agy
 * @param {number} now
 * @returns {Array<{ label: string, accounts: Array<{ name: string, sessions?: number }>, note?: string, idle?: boolean }>}
 */
function platformsInUse(status, agy, now) {
  const accounts = Array.isArray(status.accounts) ? status.accounts : [];
  const follow = followsSessions(status);
  const byProvider = status.currentAccounts && typeof status.currentAccounts === 'object' ? status.currentAccounts : null;
  const poolCursor = accounts.find((/** @type {any} */ a) => a?.name === status.currentAccount);
  const out = [];
  for (const id of /** @type {Array<keyof typeof PROVIDERS>} */ (Object.keys(PROVIDERS))) {
    const own = accounts.filter((/** @type {any} */ a) => providerOf(a) === id);
    if (!own.length) continue;
    const label = PROVIDERS[id].label;
    const serving = follow
      ? own.filter((/** @type {any} */ a) => sessionCount(a) > 0).sort((/** @type {any} */ a, /** @type {any} */ b) => sessionCount(b) - sessionCount(a))
      : [];
    if (serving.length) {
      out.push({ label, accounts: serving.map((/** @type {any} */ a) => ({ name: nameText(a.name), sessions: sessionCount(a) })) });
      continue;
    }
    let cursor;
    if (byProvider && Object.hasOwn(byProvider, id)) cursor = byProvider[id];
    else if (poolCursor && providerOf(poolCursor) === id) cursor = status.currentAccount;
    else continue;
    // Judged as its card is: out for now, broken and disabled are not serving.
    const parked = follow && own.find((/** @type {any} */ a) => a?.name === cursor);
    if (parked && compactRow(parked, status, now).rank >= 2) {
      out.push({ label, accounts: [], idle: true });
      continue;
    }
    out.push({ label, accounts: cursor == null ? [] : [{ name: nameText(cursor) }] });
  }
  if (agy) {
    out.push({
      label: 'Antigravity',
      accounts: [{ name: nameText(agy.email) }],
      note: agyObserved(agy, now),
    });
  }
  return out;
}

/**
 * The account artifacts are published under, as a row for the same block.
 *
 * It is not the account a platform is on: an artifact belongs to whoever
 * published it, so it goes to one fixed account while rotation moves the rest.
 * That is the account Claude Code itself is logged in to unless the operator
 * named a pool account for it, and the row says which of the two it is showing.
 *
 * Null from a server that does not report it, rather than a guess.
 * @param {Record<string, any>} status
 * @returns {{ row: { label: string, accounts: Array<{ name: string }>, note: string }, problem: string|null }|null}
 */
function artifactsInUse(status) {
  const a = status.artifacts;
  if (!a || typeof a !== 'object') return null;
  const label = 'Artifacts';
  // A setting the server could not use: it is publishing under the login
  // instead, and the row shows that, with the reason under Needs attention.
  const problem = a.setting && a.problem
    ? `"${nameText(a.setting)}" ${safeLine(a.problem, 64)}, so the Claude Code login is used`
    : null;
  if (a.account) {
    return { row: { label, accounts: [{ name: nameText(a.account) }], note: 'set · undo: aipool artifacts reset' }, problem };
  }
  // The login is in the pool when its account is one of ours; a client logged
  // in elsewhere has no name here, and is said to be outside rather than left out.
  const logins = Array.isArray(a.logins) ? a.logins : [];
  const names = [...new Set(logins.map((/** @type {any} */ l) => (l?.name ? nameText(l.name) : 'an account outside this pool')))];
  const how = 'change: aipool artifacts NAME';
  if (!names.length) return { row: { label, accounts: [], note: `default · not seen yet · ${how}` }, problem };
  return { row: { label, accounts: names.map(name => ({ name })), note: `default: Claude Code login · ${how}` }, problem };
}

/**
 * The Antigravity block: the quota the Antigravity CLI last reported through
 * its status line (see agy-status.js), or nothing when it never has.
 * @param {string[]} lines
 * @param {ReturnType<typeof readAgyStatus>} agy
 * @param {ReturnType<typeof colors>} paint
 * @param {number} now
 */
function renderAgyStatus(lines, agy, paint, now) {
  if (!agy) return;
  lines.push(paint.bold('Antigravity'));
  lines.push(`○ ${nameText(agy.email)}  ${paint.dim(agyObserved(agy, now))}`);
  let reported = 0;
  let current = 0;
  for (const [label, key] of [['Gemini 5h', 'gemini-5h'], ['Gemini week', 'gemini-weekly'], ['Claude/GPT 5h', '3p-5h'], ['Claude/GPT week', '3p-weekly']]) {
    const bucket = agy.quota[key];
    // Asked as of the start of time, when no window had reset: is there a
    // figure at all, whatever has become of its window.
    if (agyRemaining(bucket, -Infinity) != null) reported++;
    const remaining = agyRemaining(bucket, now);
    if (remaining == null) continue;
    current++;
    const used = 1 - remaining;
    const resetTs = parseTs(bucket.reset_time);
    const reset = resetTs && resetTs > now ? `resets in ${formatDuration(resetTs - now)}` : '';
    lines.push(`    ${paint.dim(label.padEnd(15))} ${usageBar(used, paint, null, { width: COMPACT_BAR })} ${formatPercent(used).padStart(4)}  ${paint.dim(reset)}`.trimEnd());
  }
  // Said, not left blank: an account with nothing under it reads as a fault.
  if (reported && !current) lines.push(`    ${paint.dim('no current figures: every window in this reading has reset since')}`);
  lines.push('');
}

/**
 * One account's place in the default status: its rank (0 in use, 1 ready,
 * 2 out for now, 3 broken, 4 disabled), its STATE text, and when it is back.
 * @param {Record<string, any>} account
 * @param {Record<string, any>} status
 * @param {number} now
 */
function compactRow(account, status, now) {
  const q = account.quota || {};
  /** @param {string} bucket */
  const thresholdFor = bucket => resolveSwitchThreshold(
    account.switchThreshold, bucket, resolveFleetThreshold(status.switchThreshold, status.switchThresholds, bucket));
  const active = sessionCount(account);
  /** @typedef {(paint: ReturnType<typeof colors>) => (value: string) => string} Tint */
  /** @type {{ account: Record<string, any>, thresholdFor: (bucket: string) => number, rank: number, order: number, state: string, tint: Tint, backAt: number|null }} */
  const row = { account, thresholdFor, rank: 1, order: 0, state: 'ready', tint: p => p.green, backAt: null };

  // An account without the unified windows (an API key, a third-party backend)
  // has nothing in the LEFT columns, so its own figure rides on the state.
  /** @type {string[]} */
  const own = [];
  if (q.unified5h == null && q.unified7d == null) {
    if (q.tokensLimit != null && q.tokensRemaining != null) own.push(`tokens ${formatPercent(q.tokensRemaining / q.tokensLimit)} left`);
    if (q.requestsLimit != null && q.requestsRemaining != null) own.push(`requests ${formatPercent(q.requestsRemaining / q.requestsLimit)} left`);
    if (q.backend?.text) own.push(safeLine(q.backend.text, 32));
  }
  const withOwn = (/** @type {string} */ text) => [text, ...own].join(' · ');

  if (account.disabled) {
    Object.assign(row, { rank: 4, state: 'disabled', tint: /** @type {Tint} */ (p => p.gray) });
  } else if (planEnded(account)) {
    // Upstream says the plan is over, and it refuses the account's requests.
    // Nothing else on the account says so: its status is `active`, its last
    // quota figures have headroom, and it read `ready` beside a plan line that
    // said canceled. Ahead of the access check below, which is the same fact
    // seen less clearly, and only when the usage read happened to answer 403.
    Object.assign(row, { rank: 3, state: 'subscription ended', tint: /** @type {Tint} */ (p => p.red) });
  } else if (quotaAccessCheck(account, status)) {
    // A live session is evidence of activity even if quota access was denied.
    // An idle account with that denial cannot be confidently labelled ready.
    Object.assign(row, {
      rank: active > 0 ? 0 : 2, order: active > 0 ? -active : Infinity,
      state: `${active > 0 ? `in use · ${active} active · ` : ''}${ACCESS_CHECK_TEXT}`,
      tint: /** @type {Tint} */ (p => p.yellow),
    });
  } else if (account.onCredits) {
    // Past its plan limit and serving anyway, on purchased credits the operator
    // allowed: available, but in the colour of money being spent.
    const state = ['on credits', creditsLeftText(account.quota).replace(/ credits left$/, ' left')];
    if (active > 0) state.push(`${active} active`);
    Object.assign(row, { rank: active > 0 ? 0 : 1, order: -active, state: state.join(' · '), tint: /** @type {Tint} */ (p => p.yellow) });
  } else if (account.onPlanRemainder) {
    // Past its switch threshold, but nothing else has headroom, so it spends
    // the rest of its plan: still free, and still available.
    const state = ['using the rest of its plan'];
    if (active > 0) state.push(`${active} active`);
    Object.assign(row, { rank: active > 0 ? 0 : 1, order: -active, state: state.join(' · ') });
  } else if (account.unavailable === 'error' || account.status === 'error') {
    Object.assign(row, { rank: 3, state: 'error', tint: /** @type {Tint} */ (p => p.red) });
  } else if (account.unavailable) {
    const reason = account.unavailable;
    const backAt = reason === 'throttled' ? parseTs(account.rateLimitedUntil)
      : reason === 'entitlement' ? parseTs(account.entitlementDeniedUntil)
      : WINDOW_REASONS.has(reason) ? windowBackAt(account, thresholdFor)
      : null;
    const back = backAt && backAt > now ? backAt : null;
    const text = OUT_TEXT[reason] || safeLine(reason, 32);
    Object.assign(row, {
      rank: 2, order: back ?? Infinity, backAt: back,
      state: back ? `${text} · back in ${formatDuration(back - now)}` : text,
      tint: /** @type {Tint} */ (p => p.yellow),
    });
  } else if (active > 0) {
    Object.assign(row, { rank: 0, order: -active, state: withOwn(`in use · ${active} active`) });
  } else {
    row.state = withOwn('ready');
  }
  // Beside whatever the account is doing, since the pick holds through all of
  // it: an account that is out for now is still where sessions go once it is back.
  if (account.preferred && !account.disabled) row.state = `${row.state} · preferred`;
  return row;
}

/**
 * When a quota-blocked account can serve again: the latest reset among the
 * windows it is over (its threshold or its cap), since all of them have to
 * roll. Null when one of those windows reports no reset — a guess would be
 * a promise the fleet may not keep.
 * @param {Record<string, any>} account
 * @param {(bucket: string) => number} thresholdFor
 */
function windowBackAt(account, thresholdFor) {
  const q = account.quota || {};
  const over = COMPACT_COLUMNS.map(c => c.key).filter(key => {
    const used = q[key];
    if (used == null) return false;
    const cap = resolveMaxUsage(account.maxUsage, key);
    return Number(used) >= Number(thresholdFor(key)) || (cap != null && Number(used) >= cap);
  });
  if (!over.length) return null;
  const resets = over.map(key => parseTs(q[`${key}Reset`]));
  return resets.every(Boolean) ? Math.max(.../** @type {number[]} */ (resets)) : null;
}

function renderUsageEntries(lines, entries, paint, now) {
  entries.sort(([, a], [, b]) => ((b.inputTokens || 0) + (b.outputTokens || 0)) - ((a.inputTokens || 0) + (a.outputTokens || 0)));
  for (const [name, c] of entries) {
    const tokens = `${formatNumber(c.inputTokens)} in / ${formatNumber(c.outputTokens)} out`;
    const last = parseTs(c.lastUsed);
    const lastText = last ? `, last ${formatAgo(last, now)}` : '';
    // WebSocket channels (Remote Control) are counted apart from requests and
    // shown only where a client has opened one, so the row reads as before
    // everywhere else.
    const conns = c.connections ? `, ${c.connections} ws` : '';
    lines.push(`  ${paint.cyan(safeLine(name).padEnd(20))} ${c.requests || 0} req${conns}, ${tokens}${lastText}`);
  }
}

function usageDimensionTitle(name) {
  const safe = safeLine(name);
  return `${safe.charAt(0).toUpperCase()}${safe.slice(1)} usage`;
}

// Why an account is out of rotation, in the operator's terms. Reading
// `unifiedStatus: allowed` next to an account that refuses everything used to
// leave no way to tell whether the refusal was upstream's or the proxy's own
// threshold policy (#166); this says which.
export const UNAVAILABLE_TEXT = {
  disabled: 'disabled by operator',
  throttled: 'upstream 429 hold',
  exhausted: 'marked exhausted',
  error: 'account error (see logs)',
  'upstream-rejected': 'upstream reports quota rejected',
  quota: 'local switch threshold reached',
  capped: 'account usage cap reached (maxUsage)',
  'advisor-capped': "advisor model's usage cap reached (maxUsage)",
  entitlement: 'upstream refused this account for the organization (cooldown)',
  route: 'no route allows this account',
  'advisor-quota': "advisor model's weekly bucket spent",
  'advisor-route': 'no route allows the advisor model',
};

/**
 * The paid-overage warning line, or null when this account cannot bill and
 * never has. Rendered separately from the quota bars on purpose: those all
 * measure a plan allowance that simply runs out, while this one says that
 * running out is billable here. An operator scanning the bars has no other way
 * to see that rotation onto this account spends money rather than quota.
 *
 * Shown whenever billing is possible OR anything has already been billed — an
 * account that spent this month and has since been switched off is still a
 * fact about where the money went.
 */
export function spendLine(account, paint) {
  const spend = account?.quota?.spend;
  if (!spend) return null;
  const spent = (spend.usedMinor || 0) > 0;
  if (!spend.enabled && !spent) return null;

  const amount = formatMoney(spend);
  if (spend.enabled) {
    // Already billing is the louder of the two: red, and named as money rather
    // than as a percentage, so it cannot be mistaken for another quota bar.
    const text = spent
      ? `billing real money — ${amount} used this month`
      : `can bill real money past its plan limits — ${amount} used`;
    return `${paint.dim('Spend'.padEnd(8))} ${(spent ? paint.red : paint.yellow)(`\u26a0 ${text}`)}`;
  }
  // Not enabled, but money was spent this month. Say why it is off now, since
  // "out_of_credits" and "the member turned it off" have different futures.
  const why = spend.userDisabled ? 'now disabled by the account holder'
    : spend.disabledReason ? `now off (${safeLine(spend.disabledReason, 64)})`
    : 'now off';
  return `${paint.dim('Spend'.padEnd(8))} ${paint.yellow(`${amount} spent this month, ${why}`)}`;
}

/**
 * The free-reset-credit line, or null when this account holds none.
 *
 * Its own line rather than another bar: every bar above measures an allowance
 * running down, while this counts something the account can spend to put one
 * back. `applicable` is named alongside because a credit upstream would
 * currently decline to apply is a different situation from one it would honour,
 * and the count on its own reads the same either way.
 *
 * The reading's age rides along ("as of 3h ago"): the count is only refreshed
 * by the usage probe, which is off by default, so how old it is says how much
 * it is worth. Past RESET_CREDIT_MAX_AGE_MS the line is dropped altogether.
 *
 * @param {Record<string, any>|null|undefined} account  a row of the status payload
 * @param {ReturnType<typeof colors>} paint
 * @param {number} [now]  ms epoch the age is measured from
 */
export function resetCreditLine(account, paint, now = Date.now()) {
  const credits = account?.quota?.resetCredits;
  const available = heldResetCredits(account?.quota, now);
  if (!available) return null;
  const noun = `free rate-limit reset ${available === 1 ? 'credit' : 'credits'}`;
  const notes = [];
  if (credits.applicable === 0) notes.push('none applicable to a window right now');
  if (Number.isFinite(credits.seenAt)) notes.push(`as of ${formatAgo(Math.min(credits.seenAt, now), now)}`);
  const note = notes.length ? ` — ${notes.join(', ')}` : '';
  return `${paint.dim('Reset'.padEnd(8))} ${paint.cyan(`${available} ${noun}`)}${paint.gray(note)}`;
}

// The reset-credit age rule lives beside the credit question in codex-credits.js;
// re-exported here because the TUI and the dashboard have always read it here.
export { RESET_CREDIT_MAX_AGE_MS, heldResetCredits };

/**
 * The purchased-credit line of `status -v`, or null when the account has never
 * reported any. Says what is held and what the operator has decided about it,
 * since that decision is what turns the balance into capacity.
 *
 * @param {Record<string, any>|null|undefined} account  a row of the status payload
 * @param {ReturnType<typeof colors>} paint
 */
export function purchasedCreditLine(account, paint) {
  if (!holdsCredits(account)) return null;
  const c = account.quota.credits;
  const held = creditsLeftText(account.quota);
  const decision = c.overageLimitReached === true ? 'spend control reached, none usable'
    : account.onCredits ? 'spending now (aipool credits off to stop)'
    : account.useCredits === true ? `used once the plan is spent${Number(account.useCreditsUntil) > 0 ? ', until the weekly reset' : ''}`
    : account.useCredits === false ? 'not used (aipool credits on to allow)'
    : 'not allowed yet (aipool credits on to allow)';
  return `${paint.dim('Credits'.padEnd(8))} ${paint.cyan(held)}${paint.gray(` — ${decision}`)}`;
}

/**
 * Whether this account reports purchased credits worth showing: a balance,
 * or overage paid without one.
 * @param {Record<string, any>|null|undefined} account
 * @returns {account is Record<string, any>}
 */
function holdsCredits(account) {
  const c = account?.quota?.credits;
  return !!c && (c.hasCredits === true || c.unlimited === true || Number(c.balance) > 0);
}

/**
 * The card's Credits line in words: what is held, and the short form of what
 * the operator decided about it. Null when the account holds none.
 * @param {Record<string, any>|null|undefined} account  a row of the status payload
 * @returns {{held: string, decision: string}|null}
 */
export function creditStanding(account) {
  if (!account || !holdsCredits(account)) return null;
  const c = account.quota.credits;
  const held = creditsLeftText(account.quota).replace(/ credits left$/, ' left');
  const decision = c.overageLimitReached === true ? 'spend limit reached'
    : account.onCredits ? 'spending now'
    : account.useCredits === true ? 'on'
    : account.useCredits === false ? 'off'
    : 'not asked yet';
  return { held, decision };
}

export function unavailableLine(account, paint) {
  const reason = account?.unavailable;
  if (!reason) return null;
  const text = UNAVAILABLE_TEXT[reason] || safeLine(reason, 64);
  return `${paint.dim('Blocked'.padEnd(8))} ${paint.yellow(text)}`;
}

// Compact names for the "switch NN%" line below — short enough that several
// can sit on one line (`switch 7d 90%, fable 80%`), and the same short form
// `aipool threshold <bucket>=<pct>` already uses on the command line.
/** @type {Object<string, string>} */
const THRESHOLD_BUCKET_LABELS = {
  unified5h: '5h', unified7d: '7d', unified7dSonnet: 'sonnet', unified7dFable: 'fable',
  tokens: 'tokens', requests: 'requests',
};

/**
 * "switch at 100%" / "switch 7d 90%, fable 80%" — this account's OWN
 * switchThreshold (issue #409), shown ONLY where it actually moves rotation
 * away from the fleet-wide setting a bare read of the header row already
 * named. Silent for an account with no override, and silent for one whose
 * table merely repeats the fleet's own numbers — the diff, not the config, is
 * what earns a line (see switchThresholdDiffs).
 *
 * `default` reads as "at" rather than the bucket name: it is the account's
 * own bare-number override, or its table's own `default`, and neither is a
 * quota window a reader would recognise as a bucket.
 * @param {any} account
 * @param {any} status
 * @param {any} paint
 */
export function thresholdLine(account, status, paint) {
  /** @param {string} bucket */
  const fleetFor = bucket => resolveFleetThreshold(status.switchThreshold, status.switchThresholds, bucket);
  const diffs = switchThresholdDiffs(account?.switchThreshold, fleetFor);
  if (!diffs.length) return null;
  const parts = diffs.map(({ bucket, value }) => {
    const label = bucket === 'default' ? 'at' : (THRESHOLD_BUCKET_LABELS[bucket] || bucket);
    return `${label} ${formatPercent(value)}`;
  });
  return `${paint.dim('Switch'.padEnd(8))} ${paint.cyan(`switch ${parts.join(', ')}`)}`;
}

function colors(enabled) {
  const wrap = code => value => enabled ? `${ESC}${code}m${value}${RESET}` : String(value);
  return {
    rgb: (r, g, b, value) => enabled ? `${ESC}38;2;${r};${g};${b}m${value}${RESET}` : String(value),
    bold: wrap(1),
    dim: wrap(2),
    gray: wrap(90),
    green: wrap(32),
    yellow: wrap(33),
    red: wrap(31),
    blue: wrap(34),
    magenta: wrap(35),
    cyan: wrap(36),
  };
}

// Paint a route's name/globs in its configured color, defaulting to cyan.
function paintRoute(paint, color, value) {
  const fn = ROUTE_COLORS.includes(String(color || '').toLowerCase()) ? paint[color.toLowerCase()] : paint.cyan;
  return fn(value);
}

// The routing table: one line per route (configured first, then auto-detected),
// listing the model globs it matches and the accounts it can use, each colored
// by live eligibility. Auto-created routes (a family metered separately with no
// configured route) are tagged (auto); a bucket override shows in [brackets].
function routingLines(routes, blocked, paint) {
  if (!Array.isArray(routes) || routes.length === 0) return [];
  const lines = [paint.bold('Routing')];
  for (const route of routes) {
    const globs = (route.match || []).map(nameText);
    const match = globs.join(', ');
    // A route every one of whose globs is blocked can carry no traffic at all —
    // say so, rather than listing eligible accounts it will never reach.
    const routeBlocked = globs.length > 0
      && globs.every(g => blocked.some(p => modelGlobOverlaps(p, g)));
    const accounts = routeBlocked
      ? paint.red('blocked')
      : (route.accounts || [])
        .map(a => (a.eligible ? paint.green(nameText(a.name)) : paint.red(nameText(a.name)))).join(' ') || paint.gray('(none)');
    const tag = route.autocreated ? paint.dim(' (auto)') : route.bucket ? paint.dim(` [${nameText(route.bucket)}]`) : '';
    const pin = route.pinned ? paint.dim(` [pinned: ${nameText(route.pinned)}]`) : '';
    // padEnd on the raw text, color after, so ANSI codes don't throw off alignment.
    const label = paintRoute(paint, route.color, match.padEnd(16));
    lines.push(`  ${label} ${paint.dim('→')} ${accounts}${tag}${pin}`);
  }
  lines.push('');
  return lines;
}

// `currentAccount` is the ROTATION CURSOR. Under session distribution that is
// not the account serving the traffic: both pickers, even and adaptive, choose
// an account per conversation and never move the cursor, so it is just where
// the server last rested, and reporting it as "Active" points at one account
// while others are serving. Observed live, adaptive: the cursor sat on an
// account holding a 34% share while the account beside it held 66%. Even, with
// expiry routing: the cursor sat on an account in error while every session
// ran on another.
//
// So the label follows the mode. Off, the cursor is the active account and the
// row reads as it always has. Distributing, the cursor is named for what it is
// and the accounts actually carrying sessions are listed instead.
function activeLabel(followSessions) {
  return followSessions ? 'Serving' : 'Active';
}

/**
 * Whether sessions are being distributed, in either mode. `mode` is absent
 * from a server that predates it, which reports the boolean alone.
 * @param {Record<string, any>} status
 */
function followsSessions(status) {
  const sessions = status?.sessions;
  if (!sessions || typeof sessions !== 'object') return false;
  return typeof sessions.mode === 'string' ? sessions.mode !== 'off' : sessions.distribute === true;
}

// A session count off the wire: anything that is not a finite number is zero.
function sessionCount(account) {
  return Number.isFinite(account?.sessions) ? account.sessions : 0;
}

function formatActive(status, currentAccount, followSessions, paint) {
  if (!followSessions) {
    // One cursor per platform: the single `currentAccount` is whichever
    // platform routed last, so in a pool serving several it named one and left
    // the reader to find the others among the account rows.
    const per = platformsInUse(status, null, 0);
    if (per.length > 1) {
      return per
        .map(p => `${paint.dim(p.label)} ${paint.cyan(p.accounts[0]?.name || 'none')}`)
        .join(paint.dim(' · '));
    }
    return paint.cyan(currentAccount || 'none');
  }
  const serving = (status.accounts || []).filter(a => sessionCount(a) > 0);
  const cursor = paint.dim(`cursor ${currentAccount || 'none'}`);
  if (!serving.length) {
    // Nothing is running, so the cursor is the only answer there is — but say
    // that it is the cursor, since the next request may not go there.
    return `${paint.dim('idle')} ${cursor}`;
  }
  const named = serving
    .sort((a, b) => sessionCount(b) - sessionCount(a))
    .map(a => `${paint.cyan(nameText(a.name))} ${paint.dim(`${sessionCount(a)}`)}`)
    .join(paint.dim(' · '));
  return `${named}  ${cursor}`;
}

function renderAccountHeader(account, currentAccount, paint, now, followSessions = false, showProvider = false) {
  const acctName = nameText(account.name);
  // Under session distribution the marker follows the sessions rather than the
  // cursor, so the accounts flagged here are the ones the fleet is running on.
  const current = followSessions ? sessionCount(account) > 0 : acctName === currentAccount;
  const marker = current ? paint.cyan('>') : ' ';
  const shown = current ? paint.bold(acctName) : acctName;
  const status = formatAccountStatus(account, now, paint);
  const org = account.orgName ? ` ${paint.dim(nameText(account.orgName))}` : '';
  const sessions = sessionCount(account);
  const sess = sessions
    ? ` ${paint.dim(`${sessions} sess${formatSessionBuckets(account.sessionsByBucket)}`)}`
    : '';
  const provider = showProvider ? `${PROVIDERS[providerOf(account)].label}, ` : '';
  return `${marker} ${shown} ${paint.dim(`(${provider}${safeLine(account.type, 16)}, prio ${account.priority || 0}${account.preferred ? ', preferred' : ''})`)} ${status}${org}${sess}`;
}

/**
 * When a plan that began at `start` is next charged, if it is charged monthly
 * on the day it began: the first monthly anniversary after `now`. A day the
 * month does not have (the 31st in a 30-day month) falls on its last day.
 * Worked in UTC, where `start` was stated.
 * @param {number} start
 * @param {number} now
 * @returns {number}
 */
export function nextMonthlyRenewal(start, now) {
  const s = new Date(start);
  const at = (/** @type {number} */ months) => {
    const month = s.getUTCMonth() + months;
    const lastDay = new Date(Date.UTC(s.getUTCFullYear(), month + 1, 0)).getUTCDate();
    return Date.UTC(s.getUTCFullYear(), month, Math.min(s.getUTCDate(), lastDay),
      s.getUTCHours(), s.getUTCMinutes(), s.getUTCSeconds());
  };
  const n = new Date(now);
  let months = Math.max(1, (n.getUTCFullYear() - s.getUTCFullYear()) * 12 + (n.getUTCMonth() - s.getUTCMonth()));
  while (at(months) <= now) months++;
  return at(months);
}

// A plan's next charge this close is worth a second look.
const RENEWAL_SOON_MS = 3 * 86400_000;

// What upstream's word for a plan means for whoever is reading: `good` is a
// plan that is running, `bad` one that has ended, and anything else is a plan
// that still exists and wants attention (a payment that failed, a pause).
const STANDING_ENDED = new Set(['canceled', 'cancelled', 'unpaid', 'incomplete_expired']);

/**
 * Whether upstream says this account's plan is over. Only on its word: an
 * account whose standing was never read is not judged.
 * @param {Record<string, any>} account
 */
function planEnded(account) {
  return typeof account?.subscriptionStatus === 'string' && STANDING_ENDED.has(account.subscriptionStatus);
}

/**
 * What is known about the account's plan, as the pieces of its line, each with
 * the kind of thing it is. Empty when nothing is known.
 *
 * In pieces because they do not weigh the same, and one flat colour hid that:
 * `active` beside `canceled` looked alike, and the day to act on was no easier
 * to find than the day the plan began. A piece is `good`, `bad` or `warn` (the
 * plan's standing), `date` (a day ahead), `soon` (that day within three days)
 * or `quiet` (background: the start).
 *
 * The two platforms answer differently. ChatGPT's login names the day the paid
 * period ends: the renewal day, or the last day if the plan was cancelled,
 * which the token does not tell apart. A period already over is left out: the
 * plan renewed or lapsed since the login that stated it.
 *
 * Claude states less. Its profile gives when the subscription began and
 * whether it is active, and nothing about when it is charged next or how often:
 * the endpoints that hold the billing period refuse an OAuth token outright
 * (`oauth_token_not_accepted`), and Claude Code itself has no call that reads
 * it. So for a plan upstream calls active, the next charge is worked out from
 * the start as if it were charged monthly on the day it began, and labelled an
 * estimate, because the interval is our assumption: an annual plan renews on
 * that day of one month only. The start itself is left to the detailed view:
 * on its own, months back, it read as a renewal date gone wrong, and beside
 * the estimate it made a line of three things where one was being looked for.
 *
 * A plan that is anything but active gets no renewal, only its standing. One
 * whose standing is not known gets nothing: the estimate is offered for a plan
 * known to be running, not for one that may have ended.
 *
 * Written in the reader's language where there are words for it (see
 * planWords), with the days in their language and time zone either way.
 * @param {Record<string, any>} account
 * @param {number} now
 * @param {string} [locale]  the reader's own when left out
 * @param {{ detail?: boolean }} [opts]  `detail` adds the day the plan began
 * @returns {Array<{ text: string, tone: 'good'|'bad'|'warn'|'date'|'soon'|'quiet' }>}
 */
function planParts(account, now, locale, { detail = false } = {}) {
  const ahead = (/** @type {number} */ at) => (at - now <= RENEWAL_SOON_MS ? 'soon' : 'date');
  const until = Number(account.subscriptionActiveUntil);
  if (Number.isFinite(until) && until > now) {
    return [{ text: planWords(locale).paidUntil(dayText(until, now, locale)), tone: ahead(until) }];
  }
  const standing = typeof account.subscriptionStatus === 'string' ? safeLine(account.subscriptionStatus, 32) : '';
  if (!standing) return [];
  const words = planWords(locale);
  const since = Number(account.subscriptionCreatedAt);
  const began = account.subscriptionCreatedAt != null && Number.isFinite(since) && since > 0;
  /** @type {ReturnType<typeof planParts>} */
  const parts = [{
    text: words.standing[standing] || standing,
    tone: standing === 'active' ? 'good' : STANDING_ENDED.has(standing) ? 'bad' : 'warn',
  }];
  if (standing === 'active' && began) {
    const next = nextMonthlyRenewal(since, now);
    parts.push({ text: words.renewal(dayText(next, now, locale)), tone: ahead(next) });
  }
  if (detail && began) parts.push({ text: words.since(dayText(since, now, locale, { year: 'always' })), tone: 'quiet' });
  return parts;
}

/**
 * The plan line's pieces, coloured by kind: a running plan green, an ended one
 * red, one wanting attention yellow; the day ahead plain, and yellow once it is
 * within three days; the start dimmed. All grey for an account that is off.
 * @param {ReturnType<typeof planParts>} parts
 * @param {ReturnType<typeof colors>} paint
 * @param {boolean} [off]
 */
function paintPlan(parts, paint, off = false) {
  const tone = {
    good: paint.green, bad: paint.red, warn: paint.yellow,
    date: (/** @type {string} */ v) => String(v), soon: paint.yellow, quiet: paint.dim,
  };
  return parts.map(p => (off ? paint.gray(p.text) : tone[p.tone](p.text))).join(paint.dim(' · '));
}

// "2 active / 3 known · distributing" — the running-sessions readout. While a
// distribution toggle drains, say so and how many sessions are left to finish,
// so "single-account" is not claimed before it is actually true.
function formatSessions(sessions, paint) {
  const active = sessions.active || 0;
  const known = sessions.known || 0;
  const draining = sessions.draining || 0;
  let mode;
  // Name WHICH distribution is running: "distributing" and "adapting" pick
  // different accounts for the same fleet, so an operator reading the line
  // needs to know which rule produced what they are looking at.
  if (sessions.mode === 'adaptive') mode = paint.green('adapting');
  else if (sessions.distribute) mode = paint.green('distributing');
  else if (draining) mode = paint.yellow(`draining ${draining}`);
  else mode = paint.dim('single-account');
  return `${active} active / ${known} known ${paint.dim('·')} ${mode}`;
}

// Weekly buckets, named for the model family an operator thinks in rather than
// for the quota field. 'unified7d' is deliberately "opus+": it is the SHARED
// weekly bucket, so Opus, Haiku and anything unclassified all meter there
// together — calling it "opus" would misreport the other two as absent.
const BUCKET_LABELS = {
  unified7d: 'opus+',
  unified7dFable: 'fable',
  unified7dSonnet: 'sonnet',
};

// " (opus+ 2, fable 1)" — which families an account's sessions are on. A session
// holding two families on one account appears in both, so these can sum to more
// than the total they follow; that is the same double-count the per-account
// totals already carry against `active`, for the same reason.
//
// Suppressed when there is only one family in play: "3 sess (opus+ 3)" adds a
// parenthesis and no information, and the breakdown exists to show a split.
function formatSessionBuckets(byBucket) {
  const entries = Object.entries(byBucket || {}).filter(([, n]) => Number.isFinite(n) && n > 0);
  if (entries.length < 2) return '';
  entries.sort((a, b) => b[1] - a[1]);
  return ` (${entries.map(([b, n]) => `${bucketLabel(b)} ${n}`).join(', ')})`;
}

// A bucket key is a quota field name on our side, but it arrives in the status
// payload like everything else, so an unknown one is printed stripped and short.
function bucketLabel(key) {
  return BUCKET_LABELS[key] || safeLine(key, 24);
}

// A number in the adaptive readout, or `?` when the payload did not carry one:
// an older server omits fields, a hostile one sends strings, and neither may
// throw inside `aipool status`.
function pct(value, digits) {
  return Number.isFinite(value) ? `${(value * 100).toFixed(digits)}%` : '?';
}
function num(value, digits = 0) {
  return Number.isFinite(value) ? value.toFixed(digits) : '?';
}

// The adaptive row for one account, or null when the mode is off (getStatus
// sends an empty list) or this account predates the snapshot.
// Matched on the stripped name, the form the account header was rendered in.
function adaptiveFor(status, name) {
  const rows = Array.isArray(status.adaptive) ? status.adaptive : [];
  return rows.find(r => r && typeof r === 'object' && nameText(r.name) === name) || null;
}

// "next · weight 62%  ·  3 sess / 1 inflight  ·  head 38.0% of 98%  ·  plan 20x
//  ·  conc 6"
//
// `next` is the deterministic routing result. `weight` is the account's score
// normalized across competitors, useful for explaining why it won without
// misrepresenting the picker as a weighted random draw.
function formatAdaptive(a, paint) {
  const parts = [];
  const family = bucketLabel(a.bucket);
  const prefix = a.next ? `${paint.green('next')} ${paint.dim('·')} ` : '';
  parts.push(a.weight == null
    // Every candidate scored zero: the whole tier is inside its reserve, so
    // there is no weight to report and saying "0%" everywhere would imply the
    // router had stopped, which it has not.
    ? `${prefix}${paint.yellow(`weight n/a (all reserved, ${family})`)}`
    : `${prefix}${paint.bold(`weight ${pct(a.weight, 0)} of ${family}`)}`);
  parts.push(`${num(a.sessions)} sess / ${num(a.inFlight)} inflight`);
  parts.push(`head ${pct(a.headroom, 1)} of ${pct(a.threshold, 0)}`);
  parts.push(a.planWeight == null
    ? paint.dim('plan unknown')
    : `plan ${Number.isFinite(a.planWeight) ? a.planWeight : '?'}x`);
  parts.push(`conc ${num(a.concCap, 1)}`);
  const line = parts.join(paint.dim('  ·  '));
  return a.competing ? line : `${paint.dim('(not competing)')} ${line}`;
}

function formatAccountStatus(account, now, paint) {
  const parts = [];
  if (account.disabled) parts.push(paint.gray('disabled'));

  const status = safeLine(account.status || 'unknown', 32) || 'unknown';
  const colored = status === 'active'
    ? paint.green(status)
    : status === 'throttled'
      ? paint.yellow(status)
      : status === 'error' || status === 'exhausted'
        ? paint.red(status)
        : status;
  parts.push(colored);

  const throttleAt = parseTs(account.rateLimitedUntil);
  if (throttleAt && throttleAt > now) {
    parts.push(`throttle ${formatDuration(throttleAt - now)}`);
  }

  const entitlementAt = parseTs(account.entitlementDeniedUntil);
  if (entitlementAt && entitlementAt > now) {
    parts.push(paint.yellow(`entitlement cooldown ${formatDuration(entitlementAt - now)}`));
  }

  return parts.join(' / ');
}

// Per-account, per-family eligibility — the "some accounts are disabled for
// specific models" view. Only rendered for accounts that meter a family
// separately (a Sonnet or Fable weekly bucket), since that is the only case
// where a request's model changes where it can route. A family reads ✗ when the
// shared 5h bucket is spent (blocks everything) or when the utilization that
// GATES it is over the switch threshold, which is the higher of its own weekly
// bucket and the shared weekly one, since family spend meters into both.
//
// That gating value comes from `gatingUtilization`, the same function the router
// gates on, rather than being recomputed here: this row DISPLAYS a routing
// decision, so a second derivation of it is a copy that drifts. Reading the
// family bucket alone printed `Fable ✓` on an account the router had already
// refused, in one render.
//
// `thresholdFor` is a per-bucket lookup, `bucket => number`, not one flat
// number — a per-account switchThreshold table (#409) can set Fable's own
// bucket lower than the shared weekly's, exactly the case `_isNearQuota`
// itself honors bucket by bucket. A single shared number here would show a
// Fable override on the fleet-wide Weekly bar while the Models row quietly
// judged Fable against the fleet's number instead of the account's own —
// this row displays a routing decision, and that decision is per bucket.
/**
 * @param {any} account
 * @param {(bucket: string) => number} thresholdFor
 * @param {any} blocked
 * @param {any} now
 * @param {any} paint
 */
function modelRoutingLine(account, thresholdFor, blocked, now, paint) {
  const q = account.quota || {};
  // A family is metered here when its own weekly bucket is known, or when only
  // the learned one is: a spent reading is cleared for revalidation (see
  // refreshExpiredQuotas) while `scopedWeekly` keeps its own until that bucket's
  // reset passes. Reading the dedicated field alone, the whole row vanished from
  // an account that still routes both families. The mark stays on the dedicated
  // key regardless, which is what the router gates on.
  const metered = family => q[`unified7d${family}`] != null || q.scopedWeekly?.[family.toLowerCase()] != null;
  if (!metered('Sonnet') && !metered('Fable')) return null;
  const overThreshold = (v, bucket) => {
    const t = Number(thresholdFor(bucket));
    return v != null && !Number.isNaN(t) && v >= t;
  };
  // A per-account cap is the other ceiling a family can be over. Without it a
  // capped family reads ✓ on the very line that exists to say where a model can
  // still run, right beside the Blocked line saying it cannot.
  const overCap = (v, bucket) => {
    const cap = resolveMaxUsage(account.maxUsage, bucket);
    return cap != null && v != null && v >= cap;
  };
  // Blocks every family: the shared 5-hour bucket, and the shared weekly at its
  // CAP — family spend meters into the shared bucket, so a cap written against
  // it stops the families too (see AccountManager.capExceeded).
  const sharedOver = overThreshold(q.unified5h, 'unified5h') || overCap(q.unified5h, 'unified5h')
    || overCap(q.unified7d, 'unified7d');

  const cell = (label, bucketKey, reset) => {
    // The blocklist outranks quota: a blocked family cannot be served however
    // much headroom the account has, so it must not read ✓. Reporting quota
    // alone is what made a fully-blocked model look available.
    if (findFamilyBlock(blocked, label)) {
      return `${label} ${paint.red('⊘')}${paint.dim(' blocked')}`;
    }
    // Two different ceilings, deliberately read from two different values —
    // this row mirrors routing, and routing does not treat them alike:
    //   - the THRESHOLD gates on the governing value, the max of this family's
    //     bucket and the shared weekly (#175), which is what _governingWeekly
    //     hands the selector;
    //   - the CAP is compared against the family's OWN spend, because that is
    //     what AccountManager.capExceeded does. The shared weekly's own cap is
    //     folded into `sharedOver` instead, so a family still inherits it.
    // Using the governing value for the cap would redden Fable because Opus
    // spent the shared weekly, which is not a decision the router made.
    const gating = gatingUtilization(q, bucketKey);
    const weeklyOver = overThreshold(gating, bucketKey) || overCap(q[bucketKey] ?? null, bucketKey);
    const mark = sharedOver || weeklyOver ? paint.red('✗') : paint.green('✓');
    // The recovery time is the LATEST reset among the two WEEKLY buckets
    // currently over the threshold, not this bucket's. The weekly half of the
    // mark comes from a maximum, so it only clears once BOTH weekly blockers
    // have rolled; showing the family reset beside a ✗ the shared weekly
    // produced told an operator that a week-long block clears tomorrow. An
    // unreported reset among the blockers means the recovery time is unknown,
    // and a known-but-earlier one would understate it, so say nothing rather
    // than name a time that is not when this clears.
    //
    // The shared 5h bucket is deliberately NOT in this set, and that is a known
    // gap rather than an oversight. It can raise the mark through `fiveOver`
    // while contributing no candidate reset, so an account blocked longer by 5h
    // than by its weekly buckets still shows the weekly clearing time. Stock
    // renders the identical line, so this is not a regression, and it is narrow:
    // it needs the 5h reset to fall later than the blocking weekly reset, which
    // only happens while the weekly window is within about five hours of
    // rolling. Closing it means restructuring the cell rather than adding a
    // third candidate, since the whole `when` clause is gated on `weeklyOver`
    // and a 5h-only block suppresses the time entirely.
    // Same bucket's threshold for both readings, matching `weeklyOver`'s own
    // single comparison above: the governing value is the max of this
    // family's bucket and the shared one, judged against THIS bucket's own
    // threshold — never the shared bucket's, which is a different number
    // once a per-account table sets them apart (#409).
    const t = Number(thresholdFor(bucketKey));
    const over = [];
    if (!Number.isNaN(t)) {
      if (q[bucketKey] != null && q[bucketKey] >= t) over.push(parseTs(reset));
      if (bucketKey !== 'unified7d' && q.unified7d != null && q.unified7d >= t) {
        over.push(parseTs(q.unified7dReset));
      }
    }
    const resetTs = over.length && over.every(Boolean) ? Math.max(...over) : null;
    const when = weeklyOver && resetTs && resetTs > now ? paint.dim(` ${formatDuration(resetTs - now)}`) : '';
    return `${label} ${mark}${when}`;
  };

  const cells = [cell('Opus', 'unified7d', q.unified7dReset)];
  if (metered('Sonnet')) cells.push(cell('Sonnet', 'unified7dSonnet', q.unified7dSonnetReset));
  if (metered('Fable')) cells.push(cell('Fable', 'unified7dFable', q.unified7dFableReset));
  return `${paint.dim('Models'.padEnd(8))} ${cells.join('   ')}`;
}

function quotaLines(account, now, paint) {
  const quota = account.quota || {};
  const lines = [];

  // A configured cap (accounts[].maxUsage) is drawn on the bucket it caps, so the
  // budget is visible before it binds rather than only as a Blocked line after.
  const cap = bucket => resolveMaxUsage(account.maxUsage, bucket);

  if (quota.unified5h != null || quota.unified7d != null || quota.unified7dSonnet != null || quota.unified7dFable != null) {
    lines.push(formatQuotaLine('Session', quota.unified5h, quota.unified5hReset, now, paint, cap('unified5h')));
    lines.push(formatQuotaLine('Weekly', quota.unified7d, quota.unified7dReset, now, paint, cap('unified7d')));
    if (quota.unified7dSonnet != null) {
      lines.push(formatQuotaLine('Sonnet', quota.unified7dSonnet, quota.unified7dSonnetReset, now, paint, cap('unified7dSonnet')));
    }
    if (quota.unified7dFable != null) {
      lines.push(formatQuotaLine('Fable', quota.unified7dFable, quota.unified7dFableReset, now, paint, cap('unified7dFable')));
    }
    return lines;
  }

  if (quota.tokensLimit != null && quota.tokensRemaining != null) {
    const ratio = 1 - quota.tokensRemaining / quota.tokensLimit;
    lines.push(formatQuotaLine('Tokens', ratio, quota.resetsAt, now, paint, cap('tokens')));
  }
  if (quota.requestsLimit != null && quota.requestsRemaining != null) {
    const ratio = 1 - quota.requestsRemaining / quota.requestsLimit;
    lines.push(formatQuotaLine('Requests', ratio, quota.resetsAt, now, paint, cap('requests')));
  }
  // A third-party backend publishes its own figure (a balance, a percentage —
  // backend-quota.js decides). Drawn from the normalized reading alone: a bar
  // when the provider reports a fraction, its text when it does not.
  const backend = quota.backend;
  if (backend?.text) {
    const label = String(backend.label || 'Quota').padEnd(8);
    const bar = backend.utilization != null ? `${usageBar(backend.utilization, paint)} ` : '';
    lines.push(`${paint.dim(label)} ${bar}${backend.text}`);
  }

  if (lines.length === 0) lines.push(`${paint.dim('Quota'.padEnd(8))} ${paint.gray('unknown')}`);
  return lines;
}

function formatQuotaLine(label, ratio, resetAt, now, paint, cap = null) {
  const resetTs = parseTs(resetAt);
  const reset = resetTs && resetTs > now ? ` reset ${formatDuration(resetTs - now)}` : '';
  // Name the cap in words as well as marking it on the bar: one bar cell is ~6%,
  // so the mark alone cannot say 60% rather than 61%.
  const reached = cap != null && ratio != null && Number(ratio) >= cap;
  const capText = cap == null ? ''
    : ` ${(reached ? paint.red : paint.yellow)(`cap ${formatPercent(cap)}`)}`;
  return `${paint.dim(label.padEnd(8))} ${usageBar(ratio, paint, cap)} ${formatPercent(ratio)}${capText}${reset}`;
}

const BAR_WIDTH = 18;

/**
 * @param {any} ratio
 * @param {ReturnType<typeof colors>} paint
 * @param {number|null} [cap]
 * @param {{ width?: number, muted?: boolean }} [opts]
 */
function usageBar(ratio, paint, cap = null, { width = BAR_WIDTH, muted = false } = {}) {
  if (ratio == null || Number.isNaN(Number(ratio))) return `[${paint.gray('?'.repeat(width))}]`;
  const safeRatio = Math.max(0, Math.min(1, Number(ratio)));
  const full = Math.round(safeRatio * width);
  const cells = Array.from({ length: width }, (_, i) => {
    if (i >= full) return paint.gray('░');
    // A disabled account's bar is there to be read, not to draw the eye.
    if (muted) return paint.gray('█');
    const [r, g, b] = gradientColor(i, width);
    return paint.rgb(r, g, b, '█');
  });
  // The cap sits where the bar may not pass. Drawn INSIDE the bar rather than
  // inserted, so a capped row still lines up with an uncapped one.
  if (cap != null && cap > 0 && cap < 1) {
    const at = Math.min(width - 1, Math.round(cap * width));
    cells[at] = (safeRatio >= cap ? paint.red : paint.yellow)('┃');
  }
  return `[${cells.join('')}]`;
}

function gradientColor(index, width) {
  const t = width <= 1 ? 1 : index / (width - 1);
  const from = t < 0.5 ? [35, 209, 96] : [245, 185, 40];
  const to = t < 0.5 ? [245, 185, 40] : [239, 68, 68];
  const p = t < 0.5 ? t * 2 : (t - 0.5) * 2;
  return from.map((value, i) => Math.round(value + (to[i] - value) * p));
}

function formatProbeSummary(probe, now, paint) {
  if (!probe.enabled) {
    const last = parseTs(probe.lastRunFinishedAt);
    return paint.gray(probe.running ? 'on-demand refresh running'
      : last ? `background off, last refresh ${formatAgo(last, now)}` : 'off (passive only)');
  }
  let bits;
  if (probe.mode === 'reset') {
    bits = [`daily ${probe.warmupTime} ${probe.timezone} → reset ${probe.resetTime}`];
  } else if (probe.mode === 'rolling') {
    bits = [`rolling every ${formatDuration(probe.cadenceSeconds * 1000)}, reset anchor ${probe.resetTime} ${probe.timezone}`];
  } else {
    bits = [`on every ${formatDuration((probe.intervalSeconds || 0) * 1000)}`];
  }
  if (probe.running) bits.push(paint.yellow('running'));
  const last = parseTs(probe.lastRunFinishedAt);
  if (last) bits.push(`last ${formatAgo(last, now)}`);
  const next = parseTs(probe.nextWarmupAt || probe.nextRunAt);
  if (next && next > now) bits.push(`next ${formatDuration(next - now)}`);
  return bits.join(', ');
}

function formatAccountProbe(accountName, probe, now, paint) {
  const row = (probe.accounts || []).find(account => account.name === accountName);
  if (!probe.enabled && (!row || row.status === 'never')) return paint.gray('off');
  if (!row) return paint.gray('never');
  if (row.status === 'not-applicable') return paint.gray('not applicable');
  const status = row.status === 'ok'
    ? paint.green('ok')
    : row.status === 'running'
      ? paint.yellow('running')
      : row.status === 'never'
        ? paint.gray('never')
        : paint.red(safeLine(row.status, 32) || 'error');
  const last = parseTs(row.lastProbedAt || row.startedAt);
  const when = last ? ` ${formatAgo(last, now)}` : '';
  const duration = typeof row.durationMs === 'number' ? `, ${Math.round(row.durationMs)}ms` : '';
  const error = row.error ? `, ${safeLine(row.error)}` : '';
  return `${status}${when}${duration}${error}`;
}

function formatUsage(usage = {}, now) {
  const requests = usage.totalRequests || 0;
  const tokens = (usage.totalInputTokens || 0) + (usage.totalOutputTokens || 0);
  const last = parseTs(usage.lastUsed);
  const lastText = last ? `, last ${formatAgo(last, now)}` : '';
  return `${requests} req, ${formatNumber(tokens)} tok${lastText}`;
}

function formatServerSummary(server, now) {
  if (server.uptimeSeconds != null) return `up ${formatDuration(server.uptimeSeconds * 1000)}`;
  const started = parseTs(server.startedAt);
  return started ? `up ${formatDuration(now - started)}` : 'unknown';
}

export function formatPercent(value) {
  if (value == null || Number.isNaN(Number(value))) return '-';
  // The switch threshold can be set to a tenth of a percent, so rounding to a
  // whole one would print a value that was never stored. Reported utilization
  // arrives on a whole-percent grid, so bars are unaffected.
  return `${Math.round(Number(value) * 1000) / 10}%`;
}

function formatNumber(value) {
  const num = Number(value) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}m`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(num);
}

function formatAgo(timestamp, now) {
  const delta = now - timestamp;
  if (delta < 0) return `in ${formatDuration(-delta)}`;
  return `${formatDuration(delta)} ago`;
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '-';
  const totalSeconds = Math.max(1, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.ceil(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) return minutes ? `${hours}h${minutes}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days}d${remHours}h` : `${days}d`;
}

function parseTs(value) {
  if (value == null) return null;
  if (typeof value === 'number') return value;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}
