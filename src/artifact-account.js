// Which account artifacts are published under.
//
// An artifact belongs to the account whose token published it, and only that
// account can open it. By default that is the CLIENT's own login: Claude Code
// sends every request with the token of the account it is logged in to, and on
// the artifact paths this proxy leaves that token alone (see
// CLIENT_CREDENTIAL_PATHS in server.js). `artifactAccount` in the config names
// one pool account to publish under instead, for an operator who wants them
// somewhere other than the login Claude Code happens to hold.
//
// It is one fixed account either way, never the account rotation is on: that
// one changes with quota, and an artifact that changes owner between a publish
// and the next read is one nobody can find.

import { createHash } from 'node:crypto';
import { DEFAULT_PROVIDER, providerOf } from './provider.js';
import { emailOf } from './identity.js';

// Where artifacts live upstream: the tool endpoint, and everything under the
// frame API (listings, uploads, the comment channel).
const ARTIFACT_PATHS = ['/api/artifacts/', '/api/frame/'];

/** Whether a request path (in its classification form) is an artifact one. */
export function isArtifactPath(/** @type {string} */ path) {
  return ARTIFACT_PATHS.some(prefix => path.startsWith(prefix));
}

/**
 * Whether an account can hold artifacts at all: a Claude subscription login.
 * An API key has no claude.ai identity to own a page, and a third-party
 * backend's credential is not Anthropic's to begin with.
 * @param {Record<string, any>|null|undefined} account
 */
export function canPublishArtifacts(account) {
  return !!account && providerOf(account) === DEFAULT_PROVIDER && account.type === 'oauth' && !account.upstream;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The accounts clients of this proxy are logged in to: whose token each one
 * sends on the paths that are relayed as the client.
 *
 * Status needs it to name the account artifacts land on by default, and the
 * token is the only thing that decides that. Nothing the client SAYS about
 * itself will do: the account uuid Claude Code writes into its completions was
 * tried first and named accounts the token did not belong to (on a live fleet,
 * two different pool accounts from sessions sharing one login). So the token
 * is asked about, upstream, with the same profile call Claude Code makes for
 * itself: once per token, since a token never changes hands, and again only
 * if the call failed.
 *
 * The token is never kept: entries are keyed by its digest. Bounded both ways:
 * the map is capped, and a login not heard from in a day is no longer listed.
 */
export class ClientLogins {
  /**
   * @param {Object} o
   * @param {(accessToken: string) => Promise<Record<string, any>|null|undefined>} o.lookup
   *   resolves a token to its profile (`accountUuid`, `orgUuid`), or `{ error }`
   * @param {number} [o.max]
   * @param {number} [o.ttlMs]
   * @param {number} [o.retryMs]  how long a failed lookup waits before another
   */
  constructor({ lookup, max = 16, ttlMs = 24 * 3600_000, retryMs = 5 * 60_000 }) {
    this.lookup = lookup;
    this.max = max;
    this.ttlMs = ttlMs;
    this.retryMs = retryMs;
    /** @type {Map<string, { accountUuid: string|null, orgUuid: string|null, lastSeenAt: number, askedAt: number, pending: Promise<void>|null }>} */
    this.byToken = new Map();
  }

  /**
   * A client sent this `Authorization` on one of its own paths. Returns at
   * once; the lookup, when one is due, runs beside the request.
   * @param {unknown} authorization
   * @param {number} [now]
   */
  see(authorization, now = Date.now()) {
    const token = /^Bearer\s+(\S+)$/i.exec(typeof authorization === 'string' ? authorization : '')?.[1];
    if (!token) return;
    const key = createHash('sha256').update(token).digest('hex');
    const entry = this.byToken.get(key) || { accountUuid: null, orgUuid: null, lastSeenAt: now, askedAt: -Infinity, pending: null };
    entry.lastSeenAt = now;
    // Re-inserted so the map's own order is least-recently-seen first, which
    // is the order the cap evicts in.
    this.byToken.delete(key);
    this.byToken.set(key, entry);
    while (this.byToken.size > this.max) this.byToken.delete(/** @type {string} */ (this.byToken.keys().next().value));

    if (entry.accountUuid || entry.pending || now - entry.askedAt < this.retryMs) return;
    entry.askedAt = now;
    entry.pending = Promise.resolve()
      .then(() => this.lookup(token))
      .then((profile) => {
        if (!profile || profile.error || !UUID.test(String(profile.accountUuid))) return;
        entry.accountUuid = String(profile.accountUuid).toLowerCase();
        entry.orgUuid = UUID.test(String(profile.orgUuid)) ? String(profile.orgUuid).toLowerCase() : null;
      })
      .catch(() => { /* asked again after retryMs */ })
      .finally(() => { entry.pending = null; });
  }

  /** Resolves when every lookup now in flight has settled. For tests. */
  async settled() {
    await Promise.all([...this.byToken.values()].map(e => e.pending));
  }

  /**
   * One entry per account, most recently seen first.
   * @param {number} [now]
   * @returns {Array<{ accountUuid: string, orgUuid: string|null, lastSeenAt: number }>}
   */
  recent(now = Date.now()) {
    /** @type {Map<string, { accountUuid: string, orgUuid: string|null, lastSeenAt: number }>} */
    const byAccount = new Map();
    for (const [key, e] of this.byToken) {
      if (now - e.lastSeenAt > this.ttlMs) { this.byToken.delete(key); continue; }
      if (!e.accountUuid) continue;
      // A login holds a new token after every refresh: several tokens, one row.
      const id = `${e.accountUuid}/${e.orgUuid || ''}`;
      const had = byAccount.get(id);
      if (!had || e.lastSeenAt > had.lastSeenAt) byAccount.set(id, { accountUuid: e.accountUuid, orgUuid: e.orgUuid, lastSeenAt: e.lastSeenAt });
    }
    return [...byAccount.values()].sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }
}

/**
 * What status reports about artifacts.
 *
 * `account` is the pool account they are published under when one is set and
 * usable. Otherwise they go out as each client's own login, and `logins` names
 * those: by the pool account's address when the login is also in the pool,
 * and with a null name when it is not, since a uuid means nothing to a reader
 * and is not this proxy's to publish.
 *
 * @param {Object} o
 * @param {unknown} o.setting  `artifactAccount` as the config holds it
 * @param {{ account: Record<string, any>|null, problem: string|null }} o.resolved
 * @param {Array<Record<string, any>>} o.accounts
 * @param {Array<{ accountUuid: string, orgUuid?: string|null, lastSeenAt: number }>} o.logins
 */
export function artifactStatus({ setting, resolved, accounts, logins }) {
  const lower = (/** @type {unknown} */ v) => String(v || '').toLowerCase();
  return {
    account: resolved.account?.name ?? null,
    setting: typeof setting === 'string' && setting.trim() ? setting : null,
    problem: resolved.problem,
    logins: logins.map(({ accountUuid, orgUuid, lastSeenAt }) => {
      // One person can hold two organizations under one address; the entry
      // for the same organization is the login, when the pool has it.
      const same = accounts.filter(a => canPublishArtifacts(a) && lower(a.accountUuid) === accountUuid);
      const match = same.find(a => orgUuid && lower(a.orgUuid) === orgUuid) || same[0];
      return { name: match ? emailOf(match) : null, lastSeenAt: new Date(lastSeenAt).toISOString() };
    }),
  };
}
