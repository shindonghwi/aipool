import { credentialsFileFor, importAccountCredentials } from './resolve-accounts.js';
import { sameIdentity } from './identity.js';
import { safeLine } from './safe-text.js';
import { removedAccountIds, configIndexFor } from './account-pairing.js';
import { ensureAccountIds } from './account-id.js';
import { accountSwitchThreshold, accountUseCredits, accountUseCreditsUntil } from './account-manager.js';
import { isTokenExpiringSoon } from './oauth.js';

/**
 * Hand a running account the token pair read for it, unless it already holds
 * that pair or a newer one. Returns whether it took them.
 * @param {import('./account-manager.js').AccountManager} accountManager
 * @param {Record<string, any>} mgr
 * @param {{ accessToken?: string, refreshToken?: string, expiresAt?: number, accountId?: string, subscriptionActiveUntil?: number }} cred
 */
function adoptTokens(accountManager, mgr, cred) {
  const changed = mgr.credential !== cred.accessToken ||
    mgr.refreshToken !== cred.refreshToken;
  // Don't overwrite in-memory credentials with staler ones from disk
  // (e.g. after a TUI import updated the AM before saveConfig wrote to disk)
  const diskIsStaler = cred.expiresAt && mgr.expiresAt &&
    cred.expiresAt < mgr.expiresAt;
  if (!changed || diskIsStaler) return false;
  // This pair is already on disk. Writing it back would copy a delegated
  // login into the config and detach an implicit ~/.codex/auth.json entry.
  accountManager.updateAccountTokens(mgr.index, cred, { persist: false });
  // A Codex token is scoped to one ChatGPT account and the request names that
  // account in a header, so a different login in the file needs its id too.
  if (cred.accountId) mgr.accountId = cred.accountId;
  // And the paid period that login states, which a new login may have moved.
  if (cred.subscriptionActiveUntil) mgr.subscriptionActiveUntil = cred.subscriptionActiveUntil;
  return true;
}

/**
 * @param {Record<string, any>} memConfig
 * @param {import('./account-manager.js').AccountManager} accountManager
 * @param {Record<string, any>} mgr
 */
async function reimportLogin(memConfig, accountManager, mgr, { sameAccountOnly = false } = {}) {
  const entry = memConfig.accounts[configIndexFor(memConfig.accounts, accountManager.accounts, mgr.index)];
  const from = entry && credentialsFileFor(entry);
  if (!from) return false;
  try {
    const creds = await importAccountCredentials(entry, from);
    if (accountManager.accounts[mgr.index] !== mgr || mgr.disabled || !creds.accessToken) return false;
    if (sameAccountOnly && (!mgr.accountId || !('accountId' in creds) || creds.accountId !== mgr.accountId)) return false;
    if (mgr._deadRefreshToken && mgr._deadRefreshToken === (creds.refreshToken || mgr.refreshToken)) return false;
    if (!adoptTokens(accountManager, mgr, creds)) return false;
    console.log(`[AIPool] Account "${safeLine(mgr.name, 64)}" picked up a new login from ${from}`);
    return true;
  } catch (/** @type {any} */ err) {
    console.error(`[AIPool] Re-import failed for "${safeLine(mgr.name, 64)}": ${err.message}`);
    return false;
  }
}

/**
 * The Codex CLI may already have rotated an expiring token. Check before a
 * probe spends that refresh token again or skips an earlier rejection. A
 * status read must not switch to a different ChatGPT account in the file.
 * @param {Record<string, any>} memConfig
 * @param {import('./account-manager.js').AccountManager} accountManager
 */
export async function syncCodexLoginsForProbe(memConfig, accountManager) {
  for (const mgr of accountManager.accounts) {
    if (mgr.provider !== 'codex' || mgr.type !== 'oauth' || mgr.disabled || mgr.upstream) continue;
    if (mgr.status !== 'error' && !isTokenExpiringSoon(mgr.expiresAt)) continue;
    await reimportLogin(memConfig, accountManager, mgr, { sameAccountOnly: true });
  }
}

/**
 * Re-read the credentials file behind each account upstream has rejected, and
 * put back in rotation any whose file now holds a different login. Returns how
 * many came back.
 *
 * An `importFrom` account is signed in somewhere else — the Codex CLI, Claude
 * Code — and that is where its owner signs in again once the login dies. The
 * new login then sat in the file unread: nothing looks at an account in
 * `error`, so every request went on getting the synthetic 429 until someone
 * thought to reload or restart the proxy. The caller is the request that found
 * no account to serve it, which is the moment the file is worth a look.
 * @param {Record<string, any>} memConfig
 * @param {import('./account-manager.js').AccountManager} accountManager
 */
export async function reimportRejectedAccounts(memConfig, accountManager) {
  let revived = 0;
  for (const mgr of accountManager.accounts) {
    if (mgr.status !== 'error' || mgr.disabled || mgr.type !== 'oauth') continue;
    if (await reimportLogin(memConfig, accountManager, mgr)) revived++;
  }
  return revived;
}

/**
 * `reimportRejectedAccounts` as the request path may call it: one read at a
 * time, and none within `floorMs` of the last.
 *
 * Every request refused while an account stays dead reaches this, and a client
 * retrying a 429 sends several a minute. Reading the same file for each is
 * waste, and for Claude Code's own login the read is a Keychain lookup in a
 * subprocess.
 * @param {Record<string, any>} memConfig
 * @param {import('./account-manager.js').AccountManager} accountManager
 * @param {{ floorMs?: number, now?: () => number }} [options]
 * @returns {() => Promise<number>}
 */
export function rejectedAccountReimporter(memConfig, accountManager, { floorMs = 5000, now = Date.now } = {}) {
  /** @type {Promise<number>|null} */
  let running = null;
  /** @type {number|null} */
  let finishedAt = null;
  return () => {
    if (running) return running;
    if (finishedAt !== null && now() - finishedAt < floorMs) return Promise.resolve(0);
    running = reimportRejectedAccounts(memConfig, accountManager).finally(() => {
      finishedAt = now();
      running = null;
    });
    return running;
  };
}

/**
 * Sync accounts from disk config: add new accounts and refresh credentials
 * for existing ones (handles re-imported OAuth tokens, rotated API keys, etc.).
 * Returns the number of new accounts added.
 * @param {Record<string, any>} diskConfig
 * @param {Record<string, any>} memConfig
 * @param {import('./account-manager.js').AccountManager} accountManager
 */
export async function syncAccountsFromDisk(diskConfig, memConfig, accountManager) {
  let added = 0;
  // Greedy 1:1 pairing of disk entries to in-memory accounts, account+org aware.
  // Each disk entry claims at most one unclaimed manager account, so multiple
  // same-person/different-org entries pair correctly instead of all matching the
  // first one with that accountUuid.
  const claimed = new Set();
  const claim = (/** @type {Record<string, any>} */ diskAcct) => {
    for (let i = 0; i < accountManager.accounts.length; i++) {
      if (!claimed.has(i) && sameIdentity(accountManager.accounts[i], diskAcct)) {
        claimed.add(i);
        return i;
      }
    }
    return -1;
  };

  // The memConfig list needs the same greedy 1:1 pairing, for the same reason
  // and then some: it is not index-aligned with the manager (resolveAccounts
  // drops credential-less entries at startup, shifting every later index), and
  // its entries never receive the org backfill below, so a first-match scan
  // pairs an unorged entry with whichever same-uuid disk entry comes first.
  const cfgClaimed = new Set();
  const claimConfig = (/** @type {Record<string, any>} */ diskAcct) => {
    for (let i = 0; i < memConfig.accounts.length; i++) {
      if (!cfgClaimed.has(i) && sameIdentity(memConfig.accounts[i], diskAcct)) {
        cfgClaimed.add(i);
        return memConfig.accounts[i];
      }
    }
    return null;
  };

  // The TUI's remove changes memory first and saves second. A reload landing
  // between the two reads the file the save has not rewritten yet, finds a row
  // with no running account, and would add it straight back — after which the
  // save writes it back too. The ids are recorded for exactly that window
  // (cleared once the save lands), so a row naming one is the removal itself,
  // not a new account (#422).
  const removed = removedAccountIds(memConfig);
  for (const diskAcct of diskConfig.accounts) {
    if (diskAcct?.id && removed.has(diskAcct.id)) continue;
    const mgrIdx = claim(diskAcct);
    // Claimed once per disk entry and reused below. Calling claimConfig twice
    // for one entry would consume two different config rows.
    const cfgAcct = claimConfig(diskAcct);

    if (mgrIdx < 0) {
      // No manager account — which is NOT the same as "not yet known".
      // resolveAccounts drops every entry without a usable credential (an oauth
      // entry with no token, or an importFrom whose file has gone away — what
      // logging out of Claude Code produces), so such an entry has no account
      // for the life of the process. Pushing a config row for it on every pass
      // grew the list without bound: the save carried the duplicate to disk, the
      // next reload found another unclaimable row, and the pair compounded
      // (#200, #235).
      //
      // The account is still added, so an entry whose credential reappears heals
      // on the next reload rather than needing a restart. Only the duplicate
      // config row is suppressed.
      if (!cfgAcct) {
        // Genuinely new. Both lists take the same object, so the account is
        // built carrying its entry's id and the two pair from the moment they
        // exist. ensureAccountIds runs between the two: a hand-copied section
        // arrives holding an id this list already uses, and re-minting it before
        // the account is built keeps the pair correct.
        memConfig.accounts.push(diskAcct);
        ensureAccountIds(memConfig.accounts);
        cfgClaimed.add(memConfig.accounts.length - 1);
      }
      accountManager.addAccount(diskAcct);
      claimed.add(accountManager.accounts.length - 1);
      added++;
      console.log(cfgAcct
        ? `[AIPool] Re-admitting known account "${diskAcct.name}" from config`
        : `[AIPool] Picked up new account "${diskAcct.name}" from config`);
      continue;
    }

    const mgr = accountManager.accounts[mgrIdx];

    // Backfill org identity and pick up renames/priority onto the running
    // account (e.g. after disk-side org disambiguation or a `priority` change).
    if (diskAcct.orgUuid && !mgr.orgUuid) mgr.orgUuid = diskAcct.orgUuid;
    if (diskAcct.orgName && !mgr.orgName) mgr.orgName = diskAcct.orgName;
    for (const field of /** @type {const} */ (['organizationType', 'rateLimitTier', 'seatTier', 'hasClaudeMax', 'hasClaudePro', 'subscriptionCreatedAt'])) {
      if (diskAcct[field] != null) mgr[field] = diskAcct[field];
    }
    if (diskAcct.name && mgr.name !== diskAcct.name) mgr.name = diskAcct.name;
    if (diskAcct.priority != null && mgr.priority !== diskAcct.priority) mgr.priority = diskAcct.priority;
    // `aipool prefer` writes this and the next new session must see it.
    mgr.preferred = diskAcct.preferred === true;
    // A list position edited on disk applies on reload for the same reason a
    // priority edit does, and `null` rather than `??` so deleting the field
    // puts the account back among the unplaced instead of leaving it stuck at
    // the position it last held. Display only — see makeAccount.
    mgr.displayOrder = Number.isFinite(diskAcct.displayOrder) ? diskAcct.displayOrder : null;
    // A cap edit applies live for the same reason priority does: it is an
    // operator decision about a running fleet, and waiting for a restart to
    // honour a budget defeats the budget.
    mgr.maxUsage = diskAcct.maxUsage ?? null;
    // Same for a per-account switch threshold (#409): thresholdFor() reads it
    // straight off the account, so a disk edit takes effect on the very next
    // selection without a restart, exactly like the fleet-wide setting does.
    // Through the constructor's own range check, so an edit to `98` is refused
    // and reported here as it would be at startup. The config entry below keeps
    // the operator's text as written: this only decides what the gate reads.
    mgr.switchThreshold = accountSwitchThreshold(diskAcct);
    // `aipool credits on|off` writes this, and the next request must see it.
    mgr.useCredits = accountUseCredits(diskAcct);
    mgr.useCreditsUntil = accountUseCreditsUntil(diskAcct);
    // Third-party-backend bindings are read per request off this object
    // (`account.upstream || upstream`, `account.modelMap` in server.js), so a
    // disk edit must land here to take effect on reload. `|| null` mirrors the
    // constructor's normalization, letting a removal on disk revert the account
    // to the fleet default instead of sticking on the old value.
    // Re-arm the one-shot operator line whenever either input it reports on
    // changes — the setting, or the upstream it was reported for. An operator
    // who takes `messageThreads` back off, or who moves the account to a
    // different backend, needs to be told again that continues are refused;
    // otherwise their only signal stays silent. Read before the assignments
    // below, which are what it compares against.
    if (mgr.upstream !== (diskAcct.upstream || null)
      || mgr.messageThreads !== (diskAcct.messageThreads === true)) mgr.threadRefusalReported = false;
    mgr.upstream = diskAcct.upstream || null;
    mgr.modelMap = diskAcct.modelMap || null;
    // Read per request like the two above (server.js rewriteRequestBody), and
    // missing from this sync until #374: an edit waited for a restart.
    mgr.stripRequestFields = diskAcct.stripRequestFields || null;
    mgr.messageThreads = diskAcct.messageThreads === true;
    // Mirror onto the memConfig entry: the TUI save stencil rebuilds
    // diskConfig.accounts from config.accounts as `{ ...diskAcct, ...live }`,
    // so a stale key there would win the spread and silently overwrite this
    // disk edit on the next save — and the following reload would then revert
    // the running account too. Delete-on-absence keeps the saved JSON clean,
    // the same shape a hand edit produces.
    if (cfgAcct) {
      if (diskAcct.upstream) cfgAcct.upstream = diskAcct.upstream; else delete cfgAcct.upstream;
      if (diskAcct.modelMap) cfgAcct.modelMap = diskAcct.modelMap; else delete cfgAcct.modelMap;
      if (diskAcct.stripRequestFields) cfgAcct.stripRequestFields = diskAcct.stripRequestFields; else delete cfgAcct.stripRequestFields;
      if (diskAcct.messageThreads === true) cfgAcct.messageThreads = true; else delete cfgAcct.messageThreads;
      if (diskAcct.maxUsage != null) cfgAcct.maxUsage = diskAcct.maxUsage; else delete cfgAcct.maxUsage;
      if (diskAcct.switchThreshold != null) cfgAcct.switchThreshold = diskAcct.switchThreshold; else delete cfgAcct.switchThreshold;
      if (typeof diskAcct.useCredits === 'boolean') cfgAcct.useCredits = diskAcct.useCredits; else delete cfgAcct.useCredits;
      if (diskAcct.useCreditsUntil != null) cfgAcct.useCreditsUntil = diskAcct.useCreditsUntil; else delete cfgAcct.useCreditsUntil;
      if (diskAcct.priority != null) cfgAcct.priority = diskAcct.priority; else delete cfgAcct.priority;
      if (diskAcct.preferred === true) cfgAcct.preferred = true; else delete cfgAcct.preferred;
      // The TUI's reorder writes this key onto the entry, so after one
      // arrangement every entry carries a value for a hand edit to lose to.
      if (Number.isFinite(diskAcct.displayOrder)) cfgAcct.displayOrder = diskAcct.displayOrder; else delete cfgAcct.displayOrder;
      if (diskAcct.disabled) cfgAcct.disabled = true; else delete cfgAcct.disabled;
    }
    // Pick up enable/disable toggles; re-enabling clears a stuck error state.
    const wantDisabled = !!diskAcct.disabled;
    if (mgr.disabled !== wantDisabled) accountManager.setDisabled(mgr.index, wantDisabled);

    // Existing account — resolve fresh credentials from disk
    /** @type {{ accessToken?: string, refreshToken?: string, expiresAt?: number, accountId?: string, subscriptionActiveUntil?: number, apiKey?: string }|null} */
    let freshCred = null;
    // The same file, read the same way, as a restart would read it.
    const from = diskAcct.type === 'oauth' ? credentialsFileFor(diskAcct) : null;
    if (from) {
      try {
        freshCred = await importAccountCredentials(diskAcct, from);
      } catch (/** @type {any} */ err) {
        console.error(`[AIPool] Re-import failed for "${safeLine(diskAcct.name, 64)}": ${err.message}`);
      }
    } else if (diskAcct.type === 'oauth' && diskAcct.accessToken) {
      freshCred = {
        accessToken: diskAcct.accessToken, refreshToken: diskAcct.refreshToken, expiresAt: diskAcct.expiresAt,
        subscriptionActiveUntil: diskAcct.subscriptionActiveUntil,
      };
    } else if (diskAcct.type === 'apikey' && diskAcct.apiKey) {
      freshCred = { apiKey: diskAcct.apiKey };
    }

    if (!freshCred) continue;

    // The paid period a login states only moves forward, so a later one is
    // taken even when the tokens beside it are not: the file can hold an older
    // token than the proxy has since refreshed, next to a newer period.
    if (Number(freshCred.subscriptionActiveUntil) > (mgr.subscriptionActiveUntil || 0)) {
      mgr.subscriptionActiveUntil = Number(freshCred.subscriptionActiveUntil);
    }

    if (freshCred.accessToken) {
      if (adoptTokens(accountManager, mgr, freshCred)) {
        console.log(`[AIPool] Refreshed credentials for "${safeLine(mgr.name, 64)}"`);
      }
    } else if (freshCred.apiKey && mgr.credential !== freshCred.apiKey) {
      mgr.credential = freshCred.apiKey;
      if (mgr.status === 'error') mgr.status = 'active';
      console.log(`[AIPool] Updated API key for "${safeLine(mgr.name, 64)}"`);
    }
  }
  return added;
}
