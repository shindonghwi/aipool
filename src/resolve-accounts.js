import { importCredentials } from './oauth.js';
import { importCodexCredentials, DEFAULT_CODEX_CREDENTIALS_PATH } from './codex-auth.js';
import { providerOf } from './provider.js';

/**
 * The file an OAuth account reads its credential from, or null when the entry
 * carries its own.
 *
 * A Codex account defaults to the Codex CLI's own credentials file, so
 * `{ "name": "...", "type": "oauth", "provider": "codex" }` is enough to pool
 * an already-signed-in Codex login. A default, not an override: that file holds
 * ONE ChatGPT login, and importing it over an account that has its own
 * credential collapsed every Codex row onto that login, discarding what
 * `aipool login --codex` had stored.
 * @param {Record<string, any>} acct
 * @returns {string|null}
 */
export function credentialsFileFor(acct) {
  if (acct.importFrom) return acct.importFrom;
  return providerOf(acct) === 'codex' && !acct.accessToken ? DEFAULT_CODEX_CREDENTIALS_PATH : null;
}

/**
 * Read `from` with the parser for the account's provider.
 *
 * The one place that choice is made. Startup and reload each made it on their
 * own, and reload read every file as Claude Code's: a Codex login came back
 * with no token in it and was dropped without a word, so signing in to Codex
 * again did nothing for a running server until it was restarted.
 * @param {Record<string, any>} acct
 * @param {string} from
 */
export function importAccountCredentials(acct, from) {
  return providerOf(acct) === 'codex' ? importCodexCredentials(from) : importCredentials(from);
}

/**
 * The Codex entry that already pools ChatGPT account `accountId` through the
 * credentials file it reads, or null.
 *
 * Such an entry stores no account id of its own: the id is in the file, beside
 * the login. `aipool login --codex` compared stored ids and names only, so a
 * login for the account an entry already reads from the Codex CLI's file found
 * no entry to update and was added as a second one — one subscription listed
 * twice, under a name `aipool remove` cannot tell from the Claude account that
 * shares its email.
 * @param {Array<Record<string, any>>} accounts
 * @param {string|null|undefined} accountId
 * @returns {Promise<Record<string, any>|null>}
 */
export async function codexEntryReadingAccount(accounts, accountId) {
  if (!accountId) return null;
  for (const acct of accounts) {
    if (acct?.type !== 'oauth' || providerOf(acct) !== 'codex') continue;
    const from = credentialsFileFor(acct);
    if (!from) continue;
    try {
      if ((await importCodexCredentials(from)).accountId === accountId) return acct;
    } catch { /* an unreadable file names no account */ }
  }
  return null;
}

/**
 * Turn configured accounts into the objects the AccountManager is built from:
 * `importFrom` entries have their credentials read from disk, and entries with
 * no usable credential are dropped with a message.
 *
 * Config fields are carried through verbatim — the import supplies ONLY the
 * credential fields. Rebuilding an imported account as `{ name, type, ...creds }`
 * used to discard everything else on it (`disabled`, `priority`, `upstream`,
 * `modelMap`, `models`), so an account disabled on disk silently rejoined
 * rotation on every restart and a third-party backend lost its upstream.
 * @param {{ accounts: Array<Record<string, any>> }} config
 */
export async function resolveAccounts(config) {
  const accounts = [];
  for (const acct of config.accounts) {
    if (acct.type === 'oauth') {
      const from = credentialsFileFor(acct);
      if (from) {
        try {
          const creds = await importAccountCredentials(acct, from);
          // A readable file with no token is as unusable as a missing one; the
          // non-import branch below already refuses that case, and pushing it
          // anyway would send `Bearer undefined` upstream on every request.
          if (!creds.accessToken) {
            console.error(`No token in ${from} for "${acct.name}", skipping`);
            continue;
          }
          accounts.push({ ...acct, ...creds });
          console.log(`Imported "${acct.name}" from ${from}`);
        } catch (/** @type {any} */ err) {
          console.error(`Failed to import "${acct.name}": ${err.message}`);
        }
      } else if (acct.accessToken) {
        accounts.push(acct);
      } else {
        console.error(`No token for "${acct.name}", skipping`);
      }
    } else if (acct.type === 'apikey' && acct.apiKey) {
      accounts.push(acct);
    }
  }
  return accounts;
}
