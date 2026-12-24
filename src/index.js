#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createWriteStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import { loadOrCreateConfig, loadConfig, saveConfig, atomicConfigUpdate, getConfigPath, getCrashLogPath, loadState, saveState } from './config.js';
import { installCrashHandlers } from './crash-log.js';
import { AccountManager, distributionMode } from './account-manager.js';
import { validateAdaptiveConfig } from './adaptive-distribution.js';
import { createProxyServer, artifactAccountFor } from './server.js';
import { ClientLogins, artifactStatus, canPublishArtifacts } from './artifact-account.js';
import { importCredentials, loginOAuth, loginOAuthWithPastedCode, fetchProfile, refreshAccessToken, isTokenExpiringSoon } from './oauth.js';
import {
  sameIdentity,
  orgKey,
  matchAccounts,
  findUpsertTarget,
  updateAccountEntry,
  canUpsertOAuthAccount,
  oauthIdentityFields,
} from './identity.js';
import { resolveAccounts, credentialsFileFor, codexEntryReadingAccount } from './resolve-accounts.js';
import { loginCodex } from './codex-auth.js';
import { syncAccountsFromDisk, rejectedAccountReimporter, syncCodexLoginsForProbe } from './sync-accounts.js';
import { preferRows, preferSummary, pickPreferences, standingKey } from './prefer.js';
import { mergeAccountsForSave, syncRefreshedTokens, removedAccountIds, clearRemovedAccountIds } from './account-pairing.js';
import { ensureAccountIds } from './account-id.js';
import * as alias from './alias.js';
import { peerCommand, startWaiterSweeps } from './peer.js';
import { retryCommand } from './claude-retry.js';
import { ensureCerts, mitmHosts } from './mitm.js';
import { Prober } from './prober.js';
import { Warmer } from './warmer.js';
import { formatWarmupScheduleConfirmation, resolveWarmupConfig } from './warmup-schedule.js';
import { TUI } from './tui.js';
import { SessionTitles } from './session-titles.js';
import { captureEarlyConsole } from './early-log.js';
import { RemoteControl, createAttachSession } from './tui-remote.js';
import { SxManager } from './sx.js';
import { autoUpdate, checkForUpdate, currentVersion, resolveVersionLabel, runUpdate, installKind, updateAvailableFromCache, PKG_NAME, isPrivateBuild } from './updater.js';
import { renderStatus, renderStatusCompact, formatPercent } from './status-renderer.js';
import { creditsLeftText, resetCreditsAside } from './codex-credits.js';
import { PROVIDERS, providerOf } from './provider.js';
import { planEnded } from './plan-standing.js';
import { sanitizeText } from './safe-text.js';
import { ClientUsageTracker, UsageDimensionTracker } from './client-usage.js';
import { buildClaudeEnvLines, bypassesAllHosts, claudeLaunchArgs, clearSelfProxyEnvLines, encodePinComponent, mergeNoProxy, resolveClientMode } from './claude-env.js';
import { serviceKind, installService, uninstallService, restartService, serviceStatus, renderService, logPath } from './service.js';
import { resolveRunWaitMs, waitForProxy } from './proxy-wait.js';
import { formatTerminalTitle, titleSequence, TITLE_STACK_PUSH, TITLE_STACK_POP } from './terminal-title.js';
import { getUpstreamProxy, describeProxy, describeSelfProxy } from './upstream-proxy.js';
import { startEventLoopMonitor } from './event-loop-monitor.js';
import {
  ConfigOpError,
  DISTRIBUTE_MODES,
  distributeSetting,
  expiryRoutingSetting,
  removeRoute,
  setBucketThresholds,
  setArtifactAccount,
  setDistribution,
  setExpiryRouting,
  setPreferredAccount,
  setProbeSeconds,
  setThreshold,
  setWarmupSchedule,
  setWarmupSeconds,
  thresholdRatio,
  thresholdTable,
  upsertRoute,
} from './config-ops.js';
/** @typedef {import('./types.js').CodedError} CodedError */

// These constants are referenced by routeCommand, which the dispatch below
// reaches through a top-level `await`. The await suspends module evaluation at
// the switch, so a const declared under the switch is still in the temporal
// dead zone when the command body runs — keep them above the dispatch.
const ROUTE_USAGE = [
  'Usage: aipool route [list]',
  '       aipool route add <name> --match "<glob>[,<glob>]" [--accounts "<name-or-index>[,...]"] [--bucket <quota-bucket>] [--color <name>]',
  '       aipool route rm <name>',
  '',
  'A route pins model ids matching its globs to an exclusive set of accounts.',
  'Omit --accounts to route to all accounts (e.g. just to override --bucket).',
  '--color (red/green/yellow/blue/magenta/cyan) tints the route\'s inline marker in the TUI.',
  'First matching route wins. Changes apply to a running server immediately.',
].join('\n');

const THRESHOLD_USAGE = [
  'Usage: aipool threshold                 (show the current thresholds)',
  '       aipool threshold <1-100>         (one number for every bucket)',
  '       aipool threshold <bucket>=<1-100> [...]',
  '       aipool threshold <bucket>=default (drop that bucket)',
  '',
  'The utilization at which rotation stops sending work to an account. Tenths of',
  'a percent are kept, as on the TUI settings screen. Changes apply to a running',
  'server immediately.',
].join('\n');

const CREDITS_USAGE = [
  'Usage: aipool credits                    (show each Codex account\'s credits and setting)',
  '       aipool credits on  [account]      (keep serving on purchased credits once the plan is spent)',
  '       aipool credits off [account]      (stop when the plan is spent)',
  '',
  'Without an account name, applies to every Codex account. The setting stays',
  'until you change it, including across weekly resets and server restarts.',
  'Free limit resets are only reported; aipool never redeems them.',
].join('\n');

const ARTIFACTS_USAGE = [
  'Usage: aipool artifacts            (show which account artifacts are published under)',
  '       aipool artifacts <account>  (publish them under this pool account)',
  '       aipool artifacts reset      (back to the default: the account Claude Code is logged in to)',
].join('\n');

const DISTRIBUTE_USAGE = 'Usage: aipool distribute <on|off|adaptive>';
const EXPIRY_USAGE = 'Usage: aipool expiry [on|off] [--tolerance <ratio >= 1>]';
const PREFER_USAGE = [
  'Usage: aipool prefer                  choose per platform from a list',
  '       aipool prefer <account>        that account first, on its platform',
  '       aipool prefer auto [platform]  back to the routing mode (claude, codex; both when omitted)',
].join('\n');

const args = process.argv.slice(2);
const command = args[0];

switch (command) {
  case 'server':
    await serverCommand();
    break;
  case 'run':
    await runCommand();
    break;
  case 'import':
    await importCommand();
    process.exit(0);
    break;
  case 'login':
    await loginCommand();
    process.exit(0);
    break;
  case 'env':
    await envCommand();
    process.exit(0);
    break;
  case 'status':
    await statusCommand();
    process.exit(0);
    break;
  case 'attach':
    await attachCommand();
    process.exit(0);
    break;
  case 'dashboard':
    await dashboardCommand();
    process.exit(0);
    break;
  case 'accounts':
    await accountsCommand();
    process.exit(0);
    break;
  case 'switch':
    await switchCommand();
    process.exit(0);
    break;
  case 'remove':
    await removeCommand();
    process.exit(0);
    break;
  case 'priority':
    await priorityCommand();
    process.exit(0);
    break;
  case 'disable':
    await setDisabledCommand(true);
    process.exit(0);
    break;
  case 'enable':
    await setDisabledCommand(false);
    process.exit(0);
    break;
  case 'api':
    await apiCommand();
    process.exit(0);
    break;
  case 'alias':
    aliasCommand();
    process.exit(0);
    break;
  case 'peer':
    process.exit(await peerCommand(args.slice(1)));
    break;
  case 'retry':
    process.exit(retryCommand(args.slice(1)));
    break;
  case 'service':
    await serviceCommand();
    process.exit(0);
    break;
  case 'restart':
    await serviceCommand('restart');
    process.exit(0);
    break;
  case 'probe':
    await probeCommand();
    process.exit(0);
    break;
  case 'warmup':
    await warmupCommand();
    process.exit(0);
    break;
  case 'threshold':
    await thresholdCommand();
    process.exit(0);
    break;
  case 'credits':
    await creditsCommand();
    process.exit(0);
    break;
  case 'artifacts':
    await artifactsCommand();
    process.exit(0);
    break;
  case 'distribute':
    await distributeCommand();
    process.exit(0);
    break;
  case 'expiry':
    await expiryCommand();
    process.exit(0);
    break;
  case 'prefer':
    await preferCommand();
    process.exit(0);
    break;
  case 'route':
  case 'routes':
    await routeCommand();
    process.exit(0);
    break;
  case 'update':
    await updateCommand();
    process.exit(0);
    break;
  case 'version':
  case '--version':
  case '-V':
    console.log(currentVersion() || 'unknown');
    process.exit(0);
    break;
  case 'help':
  case '--help':
  case '-h':
    showHelp();
    break;
  default:
    // No command or unknown command → start server
    if (command && !command.startsWith('-')) {
      console.error(`Unknown command: ${command}\n`);
      showHelp();
      process.exit(1);
    }
    await serverCommand();
    break;
}

// ── server ──────────────────────────────────────────────────

async function serverCommand() {
  // Installed first: the server is the long-lived process, it runs under a TUI
  // that repaints over anything Node prints on the way out, and a crash here
  // takes every routed session with it. Without this, a proxy that vanished
  // overnight leaves nothing behind to explain why.
  const crashLog = getCrashLogPath();
  installCrashHandlers(crashLog);
  // Same motive as the crash log: when the process is wedged, the status
  // endpoint cannot say so. The monitor leaves the evidence (one bounded warning
  // per stall in the service log, lag figures under `server.eventLoop`).
  const eventLoopMonitor = startEventLoopMonitor();

  // With a TUI coming, hold what startup prints until the TUI owns the console,
  // then replay it into the activity pane (and its log file) — see early-log.js.
  // The same test `useTUI` applies below, taken here because the first lines are
  // printed long before that one is reached.
  const tuiExpected = !(args.includes('--headless') || args.includes('--no-tui'))
    && process.stdout.isTTY && process.stdin.isTTY;
  const earlyConsole = tuiExpected ? captureEarlyConsole() : null;

  const config = await loadOrCreateConfig();
  // Token writes below pair rows by entry id against a re-read of the file, so
  // the ids have to be on disk before the first refresh, not just in memory.
  await persistMintedAccountIds(config);

  // --log-to <dir>
  const logTo = argValue('--log-to');
  if (logTo) config.logDir = logTo;

  // --activity-log <file>
  const activityLogPath = argValue('--activity-log') || null;

  if (config.accounts.length === 0) {
    console.error('No accounts configured.\n');
    console.error('Add an account first:');
    console.error('  aipool import           Import from Claude Code');
    console.error('  aipool login            OAuth login via browser');
    console.error('  aipool login --api      Add an API key');
    process.exit(1);
  }

  const accounts = await resolveAccounts(config);
  if (accounts.length === 0) {
    console.error('No valid accounts after initialization');
    process.exit(1);
  }

  // `accounts[].models` (#74) is superseded by the `routes` table (#86). Routes
  // do the same job with glob matching, several accounts per rule and a bucket
  // override — and, unlike `models`, they don't silently change eligibility
  // fleet-wide the moment one account declares a list (see _accountOwnsModel).
  // Behaviour is unchanged; this only tells pre-#86 configs what to migrate to
  // before the field goes away. Reported against config.accounts so the notice
  // names what is actually written on disk, whatever resolution does with it.
  for (const acct of config.accounts) {
    if (!acct.models?.length) continue;
    const route = { name: acct.name, match: acct.models, accounts: [acct.name] };
    console.error(`[AIPool] Deprecated: account "${acct.name}" uses "models" — replace it with a routes entry: ${JSON.stringify(route)}`);
  }

  const threshold = config.switchThreshold || 0.98;
  // Fatal on purpose, like a bad `upstreamProxy`: a NaN or out-of-range value
  // in this block would not crash the router, it would make every adaptive
  // score NaN and silently fall through to even distribution, with nothing
  // pointing at the field that caused it. Checked whether or not the mode is
  // on, so `aipool distribute adaptive` later cannot activate a bad block.
  let adaptive;
  try {
    adaptive = validateAdaptiveConfig(config.adaptiveDistribution);
  } catch (err) {
    console.error(`[AIPool] Bad adaptiveDistribution setting in ${getConfigPath()}: ${err.message}`);
    process.exit(1);
  }
  const accountManager = new AccountManager(accounts, threshold, { routes: config.routes, ramp: config.stormRamp, distributeSessions: distributeSetting(config), expiryRouting: expiryRoutingSetting(config), adaptive });
  // Names the activity log's session column from Claude Code's own on-disk
  // session titles. Built whether or not the TUI runs, so a reload has one
  // object to reconfigure.
  const sessionTitles = new SessionTitles(config.sessionTitles);

  // Restore quota observed in a previous run so a restart doesn't lose rotation
  // state (passive — we never call the API to re-learn it). Stale windows are
  // cleared automatically on first use by _clearExpiredQuotas.
  const savedState = await loadState().catch(err => {
    console.error(`[AIPool] Could not read saved state: ${err.message}`);
    return null;
  });
  if (savedState?.quota) accountManager.restoreQuotaState(savedState.quota);

  // Per-client usage (proxy.clientKeys). Restored alongside quota so the
  // per-client counters survive a restart the same way rotation state does.
  const clientUsage = new ClientUsageTracker();
  if (savedState?.clients) clientUsage.restore(savedState.clients);
  const dimensionUsage = new UsageDimensionTracker();
  if (savedState?.usageDimensions) dimensionUsage.restore(savedState.usageDimensions);

  // With quota restored, pick the best account up front (highest priority /
  // soonest-resetting weekly window) instead of defaulting to the first one.
  accountManager.selectActiveAccount();

  // Periodically persist quota (and once more on shutdown) to the state file.
  const persistQuotaState = () =>
    saveState({ quota: accountManager.exportQuotaState(), clients: clientUsage.export(), usageDimensions: dimensionUsage.export() })
      .catch(err => console.error(`[AIPool] Failed to save quota state: ${err.message}`));
  let quotaSaveInterval = null;

  // Persist refreshed tokens back to config (re-read from disk to avoid clobbering
  // accounts added externally, e.g. by `aipool import` while server is running)
  accountManager.onTokenRefresh((idx, newTokens) => {
    const account = accountManager.accounts[idx];
    if (!account) return;
    // Keep config.accounts in sync so the TUI save does not clobber fresh tokens.
    // A -1 means no config entry pairs with this account and the in-memory copy
    // keeps what it had; the disk write below is unaffected either way, since it
    // resolves its own row through findConfigAccount rather than this pairing.
    syncRefreshedTokens(config.accounts, accountManager.accounts, idx, newTokens);
    atomicConfigUpdate(diskConfig => {
      // Pick up any new accounts from disk so the running fleet serves them
      // (only add, don't refresh credentials — we're about to write the authoritative tokens)
      const removed = removedAccountIds(config);
      for (const diskAcct of diskConfig.accounts) {
        // A row the TUI is in the middle of removing is not a new account (#422).
        if (diskAcct?.id && removed.has(diskAcct.id)) continue;
        const known = config.accounts.some(a => sameIdentity(a, diskAcct));
        if (!known) {
          // Same object into both lists, so the account carries its entry's id;
          // ensureAccountIds first, in case the entry brought in one this list
          // already uses. See the matching add in sync-accounts.js.
          config.accounts.push(diskAcct);
          ensureAccountIds(config.accounts);
          accountManager.addAccount(diskAcct);
        }
      }
      // By entry id only — the index may have shifted, and identity is not
      // one-to-one (see findConfigAccount). No row: nothing is written.
      const cfgIdx = findConfigAccount(diskConfig, account);
      if (cfgIdx >= 0) {
        diskConfig.accounts[cfgIdx].accessToken = newTokens.accessToken;
        diskConfig.accounts[cfgIdx].refreshToken = newTokens.refreshToken;
        diskConfig.accounts[cfgIdx].expiresAt = newTokens.expiresAt;
        // A refresh can state the ChatGPT paid period anew (after a renewal).
        if (newTokens.subscriptionActiveUntil) diskConfig.accounts[cfgIdx].subscriptionActiveUntil = newTokens.subscriptionActiveUntil;
      }
    }).catch(err => console.error(`[AIPool] Failed to save refreshed token: ${err.message}`));
  });
  const port = config.proxy.port;
  // Bind loopback by default so the proxy isn't reachable off-box (it injects
  // account tokens and — via CONNECT — can relay arbitrarily). Opt into a wider
  // bind explicitly with AIPOOL_HOST or config.proxy.host (e.g. '0.0.0.0'),
  // in which case set proxy.apiKey so the auth gate protects remote clients.
  const bindHost = process.env.AIPOOL_HOST || config.proxy.host || '127.0.0.1';
  const headless = args.includes('--headless') || args.includes('--no-tui');
  const useTUI = !headless && process.stdout.isTTY && process.stdin.isTTY;

  // Opt-in background quota probe (config.quotaProbeSeconds, default 0 = off).
  let prober = null;
  // Opt-in keep-warm scheduler (interval or persisted reset-target schedule).
  let warmer = null;
  const serverStartedAt = Date.now();
  // Read once here, not per request: `aipool update` swaps package.json on
  // disk while this process keeps running the old code, and status must report
  // what is running, not what is installed.
  const serverVersion = currentVersion();
  // What the header names this build, and whether the last recorded check saw
  // something newer. A checkout gets no update marker: autoUpdate refuses to
  // npm-install over one, so offering it would advertise a declined action.
  const { label: versionLabel, git: fromGit } = await resolveVersionLabel();
  const updateAvailable = !fromGit && await updateAvailableFromCache({ current: serverVersion });

  // sx.org proxy (IP-based-429 workaround). Dormant unless an API key is set in
  // config.sx.apiKey; when set we provision a proxy and route upstream through it.
  // Resolved per call, not captured. This manager speaks when it provisions,
  // and the provisioning just below is the only one that happens here — at
  // startup, with no TUI yet to paint over the answer. Every later one is
  // triggered from inside a running TUI: the settings screen's `sx.configure`
  // and `sx.setMode`, and the key/mode change picked up by `reloadAccounts`.
  // By then `tui.start()` has swapped `console.error` for the activity log, so
  // handing over the function object here would bind the pre-TUI console and
  // put "sx.org proxy ready" / "provisioning failed" on a terminal the
  // alternate screen has already covered.
  const sx = new SxManager({ log: line => console.error(line) });
  if (config.sx?.apiKey) {
    const r = await sx.configure(config.sx.apiKey, config.sx.mode);
    if (!r.ok) console.error(`[AIPool] sx.org disabled: ${r.error}`);
  } else if (config.sx?.mode) {
    await sx.setMode(config.sx.mode);
  }

  // Re-sync accounts from disk without a restart. The TUI's 'R' key, the
  // POST /aipool/reload endpoint, and the CLI notify after add/change all
  // funnel through here. Returns the number of newly added accounts. Also picks
  // up a changed probe interval so `aipool probe` applies live.
  const reloadAccounts = async () => {
    const diskConfig = await loadConfig();
    if (!diskConfig) return 0;
    const added = await syncAccountsFromDisk(diskConfig, config, accountManager);
    // Pick up client-key edits (proxy.clientKeys is read live by both auth
    // gates through the shared config object, so refreshing it here is all a
    // key add/rotate/revoke needs — no restart).
    if (config.proxy && diskConfig.proxy) {
      config.proxy.clientKeys = diskConfig.proxy.clientKeys;
      // Dimensions are resolved per request from this same object, so a
      // reload adds or drops one without a restart.
      config.proxy.usageDimensions = diskConfig.proxy.usageDimensions;
      config.proxy.sessionDetail = diskConfig.proxy.sessionDetail;
      // The shared key is read per request too, so a rotated key on disk
      // takes effect on reload the same way.
      config.proxy.apiKey = diskConfig.proxy.apiKey;
    }
    // The MCP endpoint's mode: read per request, so this is what opens,
    // narrows or closes it without a restart. Outside the guard above on
    // purpose: an operator who deletes the whole `proxy` section has asked for
    // the endpoint to be off as surely as one who deletes the key, and leaving
    // the old mode in memory would keep it served.
    if (config.proxy) config.proxy.mcp = diskConfig.proxy?.mcp;
    // Pick up route table edits (aipool route …, TUI editor, or a hand edit).
    config.routes = diskConfig.routes || [];
    accountManager.setRoutes(config.routes);
    // Pick up a distributeSessions change (hand edit or another writer) the same
    // way routes, sx, probe and warmup are picked up below.
    // Not coerced to a boolean: 'adaptive' is a third mode, and !! would flatten
    // it to plain even distribution on every config reload. Nor filled in with
    // the default: this object is what the server saves, and a default written
    // back would turn "the config does not say" into a stated choice.
    config.distributeSessions = diskConfig.distributeSessions;
    accountManager.setDistributeSessions(distributeSetting(config));
    // Pick up a switchThreshold change the same way (aipool threshold, the
    // TUI settings screen, or a hand edit). thresholdFor() reads it off the
    // manager on every decision, so assigning it is the whole application —
    // and without this a change from outside the TUI waited for a restart.
    if (diskConfig.switchThreshold != null) {
      config.switchThreshold = diskConfig.switchThreshold;
      accountManager.switchThreshold = diskConfig.switchThreshold;
    }
    // Pick up expiry-routing edits the same way, so the knob hot-applies.
    config.expiryRouting = diskConfig.expiryRouting;
    accountManager.setExpiryRouting(expiryRoutingSetting(config));
    config.sessionTitles = diskConfig.sessionTitles;
    sessionTitles.configure(config.sessionTitles);
    // Both are read per request off this object (server.js) and the TUI already
    // persists them; without this a hand edit or another writer waited for a restart.
    config.eventLogging = diskConfig.eventLogging || 'hide';
    // Read by `run`/`env` from disk, but the TUI settings screen shows it live.
    config.defaultClientMode = diskConfig.defaultClientMode === 'base-url' ? 'base-url' : 'mitm';
    config.blockedModels = Array.isArray(diskConfig.blockedModels) ? diskConfig.blockedModels : [];
    // Read per request (server.js), so this is all `aipool artifacts` needs.
    if (diskConfig.artifactAccount) config.artifactAccount = diskConfig.artifactAccount;
    else delete config.artifactAccount;
    // Apply an sx.org key/mode change made on disk (e.g. via POST /aipool/reload).
    const diskSxKey = diskConfig.sx?.apiKey || null;
    const diskSxMode = diskConfig.sx?.mode || 'always';
    if (diskSxKey !== sx.apiKey || diskSxMode !== sx.mode) {
      config.sx = diskConfig.sx;
      if (diskSxKey) await sx.configure(diskSxKey, diskSxMode);
      else { sx.disable(); await sx.setMode(diskSxMode); }
    }
    if (prober) {
      const ms = (diskConfig.quotaProbeSeconds || 0) * 1000;
      if (ms !== prober.intervalMs) {
        config.quotaProbeSeconds = diskConfig.quotaProbeSeconds || 0;
        prober.reschedule(ms);
      }
    }
    if (warmer) {
      const diskSchedule = diskConfig.warmupSchedule || null;
      const ms = (diskConfig.warmupSeconds || 0) * 1000;
      if (diskSchedule) {
        // Validate and arm before publishing the disk value to live readers. A
        // bad hand edit leaves the prior schedule intact and makes reload fail.
        warmer.rescheduleSchedule(diskSchedule);
        config.warmupSchedule = diskSchedule;
        config.warmupSeconds = 0;
      } else if (config.warmupSchedule || ms !== warmer.intervalMs) {
        warmer.reschedule(ms);
        delete config.warmupSchedule;
        config.warmupSeconds = diskConfig.warmupSeconds || 0;
      }
    }
    return added;
  };

  // The account half of a save. The TUI's save below starts with it, and the
  // MCP endpoint uses it alone: an account changed there is changed in-process,
  // on a server that may have no TUI to save for it, and writing the settings
  // too would pin this server's resolved defaults into a file that never
  // spelled them out.
  const mergeAccountsOnto = (/** @type {Record<string, any>} */ diskConfig) => {
    diskConfig.accounts = mergeAccountsForSave(
      config.accounts, accountManager.accounts, diskConfig.accounts, removedAccountIds(config),
    );
    // The written list omits them, so they are gone from disk too and there
    // is nothing left to re-adopt. Holding the ids any longer would only
    // refuse an account the operator re-adds later.
    clearRemovedAccountIds(config);
  };

  let tui = null;
  /** @type {Record<string, any>} */
  let hooks = {};

  if (useTUI) {
    tui = new TUI({
      accountManager, config, sx, activityLogPath, sessionTitles, versionLabel, updateAvailable,
      saveConfig: () => atomicConfigUpdate(async diskConfig => {
        mergeAccountsOnto(diskConfig);
        // Persist sx.org settings (set/cleared from the TUI settings screen).
        if (config.sx) diskConfig.sx = config.sx; else delete diskConfig.sx;
        // Persist other runtime-tunable settings edited from the TUI.
        if (config.switchThreshold != null) diskConfig.switchThreshold = config.switchThreshold;
        if (config.quotaProbeSeconds != null) diskConfig.quotaProbeSeconds = config.quotaProbeSeconds;
        if (config.warmupSeconds != null) diskConfig.warmupSeconds = config.warmupSeconds;
        // The telemetry mode and the model blocklist are edited from the settings
        // screen too; the server reads them live from `config`, but without this
        // the edit never reached disk and was silently undone by the next start.
        if (config.eventLogging != null) diskConfig.eventLogging = config.eventLogging;
        if (config.defaultClientMode != null) diskConfig.defaultClientMode = config.defaultClientMode;
        if (config.blockedModels != null) diskConfig.blockedModels = config.blockedModels;
        if (config.sessionTitles != null) diskConfig.sessionTitles = config.sessionTitles;
        // Persist the route table (edited from the TUI routes screen).
        if (config.routes != null) diskConfig.routes = config.routes;
      }),
      syncAccounts: reloadAccounts,
      // `p` key: on-demand fleet-wide quota refresh. The prober is constructed
      // after the TUI, so this is a thunk over the closure variable.
      probeQuota: () => prober?.probeAll(),
      // ctrl-c / q from the TUI: funnel through the same idempotent shutdown as
      // POSIX signals (defined below). In raw mode ctrl-c never reaches the OS as
      // a signal, so without this the process would only tear down via keypress.
      onQuit: () => shutdown(),
    });
    hooks = {
      onRequestStart: (id, info) => tui.onRequestStart(id, info),
      onRequestModel: (id, info) => tui.onRequestModel(id, info),
      onRequestRouted: (id, info) => tui.onRequestRouted(id, info),
      onRequestEnd: (id, info) => tui.onRequestEnd(id, info),
    };
  }

  // In headless mode, wire activity-log writes directly via hooks + console.
  if (!tui && activityLogPath) {
    // 0600, matching the request log and the config (see tui.js for why).
    const aStream = createWriteStream(activityLogPath, { flags: 'a', mode: 0o600 });
    aStream.on('error', err => process.stderr.write(`[AIPool] activity log error: ${err.message}\n`));
    const ts = () => new Date().toLocaleTimeString('en-US', { hour12: false });
    const writeActivity = msg => {
      // Strip [AIPool] prefix to match TUI behaviour. Sanitized because a
      // log line is one line: a value carrying a newline would otherwise write
      // a second entry that reads as genuine, and this file is what deployments
      // join against to attribute traffic to a person.
      aStream.write(`${ts()}  ${sanitizeText(msg.replace(/^\[AIPool\]\s*/, ''))}\n`);
    };
    // Capture request completions via the hook
    const inFlight = new Map();
    hooks.onRequestStart = (id, info) => inFlight.set(id, { ...info, started: Date.now() });
    hooks.onRequestModel = (id, info) => {
      const r = inFlight.get(id);
      if (r && info.model) r.model = info.model;
    };
    hooks.onRequestRouted = (id, info) => {
      const r = inFlight.get(id);
      if (r) r.account = info.account;
    };
    hooks.onRequestEnd = (id, info) => {
      const r = inFlight.get(id);
      inFlight.delete(id);
      const dur = r ? ((Date.now() - r.started) / 1000).toFixed(1) : '?';
      const acct = info.account || r?.account || '?';
      const model = info.model ? ` (${info.model})` : '';
      const sid = info.sessionId ? `${info.sessionId.slice(0, 6)} ` : '';
      const client = (info.client || r?.client) ? `[${info.client || r.client}] ` : '';
      const pin = (info.pinned || r?.pinned) ? ' [pin]' : '';
      writeActivity(`${client}${sid}${info.method} ${info.path}${model} → ${acct}${pin} (${info.status}, ${dur}s)`);
    };
    // Tee console output to the activity log as well
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...a) => { const m = a.join(' '); origLog(m); writeActivity(m); };
    console.error = (...a) => { const m = a.join(' '); origErr(m); writeActivity(m); };
    process.on('exit', () => aStream.end());
  }

  // Whose login each client holds, asked of upstream with the token the client
  // itself sends on its own paths (see ClientLogins for why nothing else will
  // do). Set here rather than in either hook block above: the TUI replaces
  // `hooks` wholesale, and this one is not activity.
  const clientLogins = new ClientLogins({ lookup: fetchProfile });
  hooks.onClientCredential = (/** @type {unknown} */ authorization) => clientLogins.see(authorization);

  // Expose reload to the proxy's control endpoint (works with or without TUI).
  hooks.reload = reloadAccounts;
  // Asked by a request that found no account to serve it, before it answers
  // 429: a login signed in again elsewhere is only in its credentials file.
  hooks.reimportCredentials = rejectedAccountReimporter(config, accountManager);
  hooks.persistAccounts = () => atomicConfigUpdate(mergeAccountsOnto);
  hooks.getStatusExtra = () => ({
    // Read live from the shared config (not a startup snapshot) so the TUI's
    // blocklist editor shows up in `status` immediately, the same way the
    // per-request gate in server.js picks it up.
    blockedModels: [...(config.blockedModels || [])],
    // Per-client usage (proxy.clientKeys) — empty object when unconfigured.
    clients: clientUsage.export(),
    // Per-dimension usage (proxy.usageDimensions) — empty when unconfigured.
    usageDimensions: dimensionUsage.export(),
    // Which account artifacts are published under: the pool account named for
    // them, or else the login each client holds.
    artifacts: artifactStatus({
      setting: config.artifactAccount,
      resolved: artifactAccountFor(config, accountManager),
      accounts: accountManager.accounts,
      logins: clientLogins.recent(),
    }),
    server: {
      version: serverVersion,
      versionLabel,
      updateAvailable,
      startedAt: new Date(serverStartedAt).toISOString(),
      uptimeSeconds: Math.round((Date.now() - serverStartedAt) / 1000),
      port,
      upstream: config.upstream || 'https://api.anthropic.com',
      eventLoop: eventLoopMonitor.status(),
    },
    probe: prober?.getStatus() || {
      enabled: false,
      intervalSeconds: config.quotaProbeSeconds || 0,
      running: false,
      accounts: accountManager.accounts.map(account => ({
        name: account.name,
        // Same rule as Prober._isProbeTarget: a third-party backend has no
        // Anthropic usage to read, so it is not-applicable rather than pending.
        status: (account.type === 'oauth' && !account.upstream) ? 'never' : 'not-applicable',
        lastProbedAt: null,
        startedAt: null,
        durationMs: null,
        error: null,
      })),
    },
    warm: warmer?.getStatus() || {
      enabled: false,
      intervalSeconds: config.warmupSeconds || 0,
      running: false,
      accounts: accountManager.accounts.map(account => ({
        name: account.name,
        status: (account.type === 'oauth' && !account.upstream) ? 'never' : 'not-applicable',
        lastWarmedAt: null,
        startedAt: null,
        durationMs: null,
        error: null,
      })),
    },
  });
  hooks.getQuotaExtra = () => ({ warmup: resolveWarmupConfig(config) });

  const server = createProxyServer(accountManager, config, hooks, sx, clientUsage, dimensionUsage, { bindHost });
  // Catch bind-time errors (e.g. EADDRINUSE) only. Once the socket is bound we
  // remove this handler so a later runtime 'error' isn't misreported as a
  // listen failure and exit the whole proxy.
  const onListenError = err => handleServerListenError(err, port);
  server.once('error', onListenError);

  server.listen(port, bindHost, () => {
    // Bind succeeded: stop treating errors as listen failures, but keep a
    // benign runtime handler so a later 'error' is logged rather than thrown.
    server.removeListener('error', onListenError);
    server.on('error', err => console.error(`[AIPool] Server error: ${err.message}`));
    // Announce an egress proxy, especially one inherited from the environment:
    // it changes where every upstream byte goes, and a value nobody typed here
    // should never be in force silently.
    const egressProxy = getUpstreamProxy();
    if (egressProxy.proxy) {
      const via = egressProxy.source.startsWith('env:') ? ` (from ${egressProxy.source.slice(4)})` : '';
      console.log(`[AIPool] Upstream proxy: ${describeProxy(egressProxy.proxy)}${via}`);
    } else if (egressProxy.source === 'self') {
      // Almost always a shell that ran `eval "$(aipool env)"` before starting
      // the server. Silently going direct is right; saying nothing is not.
      console.log(`[AIPool] Upstream proxy: direct — ${describeSelfProxy(egressProxy)}`);
    }
    if (tui) {
      const held = earlyConsole?.release() ?? [];
      tui.start();
      // In the order they were said, ahead of the line that follows them.
      for (const line of held) console.log(line);
      console.log(`Listening on port ${port} with ${accounts.length} account(s)`);
    } else {
      // Same test as `tuiExpected`, so this holds nothing; released all the same
      // so a line can never stay held if the two ever come to disagree.
      for (const line of earlyConsole?.release() ?? []) console.log(line);
      const sep = '='.repeat(60);
      console.log('');
      console.log(sep);
      console.log('  AIPool Proxy');
      console.log(sep);
      console.log(`  Bind:       ${bindHost}:${port}${bindHost === '127.0.0.1' ? ' (localhost only)' : ' (reachable off-box — ensure proxy.apiKey is set)'}`);
      console.log(`  Accounts:   ${accounts.length}`);
      console.log(`  Threshold:  ${(threshold * 100).toFixed(0)}%`);
      console.log(`  Upstream:   ${config.upstream || 'https://api.anthropic.com'}`);
      console.log('');
      accounts.forEach((a, i) => {
        console.log(`  [${i + 1}] ${a.name} (${a.type})`);
      });
      console.log('');
      console.log('  Run Claude through proxy:  aipool run');
      console.log('  Show env vars:             aipool env');
      console.log(sep);
      console.log('');
    }
  });

  // Reflect the active account in the terminal title so a backgrounded/tabbed
  // server is glanceable. Works in both TUI and headless modes.
  const stopTitle = startTerminalTitleUpdater(accountManager);

  // Persist quota every minute; unref so it never keeps the process alive.
  quotaSaveInterval = setInterval(persistQuotaState, 60_000);
  quotaSaveInterval.unref?.();

  // Waiters of `aipool peer` that a /resume or /clear left behind.
  const stopWaiterSweeps = startWaiterSweeps(message => console.error(`[AIPool] ${message}`));

  // Start the opt-in quota probe (no-op when quotaProbeSeconds is 0).
  prober = new Prober(accountManager, {
    intervalMs: (config.quotaProbeSeconds || 0) * 1000,
    profileFn: fetchProfile,
    syncCodexLogins: () => syncCodexLoginsForProbe(config, accountManager),
  });
  // The web dashboard's one-shot probe button uses the same zero-spend action
  // as the TUI's `p` key. Assigned after construction because the hook object
  // is already shared with the server created above.
  hooks.probeQuota = () => prober?.probeAll();
  // Upstream refused an account outright. If its plan is not already known to
  // be over, ask: an ended plan takes the account out of `aipool prefer`'s
  // way, and without this it was learned only at the next probe or status.
  hooks.onEntitlementDenied = (/** @type {number} */ index) => {
    const account = accountManager.accounts[index];
    if (account && !planEnded(account)) prober?.readStanding(account).catch(() => {});
  };
  prober.start();

  // Start the opt-in keep-warm scheduler. Interval mode runs relative to server
  // startup; reset-target modes restore their next occurrence from config.
  warmer = new Warmer(accountManager, {
    intervalMs: (config.warmupSeconds || 0) * 1000,
    schedule: config.warmupSchedule || null,
    port,
    apiKey: config.proxy?.apiKey,
  });
  warmer.start();

  // Background self-update for a backgrounded (headless) server. Skipped under
  // the TUI, where npm's install output would corrupt the display — interactive
  // users update via `aipool run` (post-session) or `aipool update`.
  // Not awaited, and nothing inside it is synchronous: the npm probe and the
  // install are child processes the loop runs beside (#353), so this never
  // holds up a request.
  if (!tui) autoUpdate({ config }).catch(() => {});

  // One idempotent shutdown funnel for BOTH modes and BOTH triggers: POSIX
  // signals (SIGINT/SIGTERM/SIGHUP) and the TUI's ctrl-c / q keypress (which in
  // raw mode never reaches the OS as a signal). Guards re-entry: a second ctrl-c — an
  // impatient user, or a signal racing the keypress — forces an immediate exit
  // instead of re-running teardown, which would re-arm server.close() and leak a
  // 'close' listener on the server each time (MaxListenersExceededWarning).
  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) process.exit(0); // second ctrl-c: stop waiting, just go
    shuttingDown = true;
    try { tui?.stop(); } catch { /* terminal already restored */ }
    stopTitle();
    if (!tui) console.log('\n[AIPool] Shutting down...');
    prober?.stop();
    warmer?.stop();
    eventLoopMonitor.stop();
    if (quotaSaveInterval) clearInterval(quotaSaveInterval);
    stopWaiterSweeps();
    await persistQuotaState();
    // Don't linger waiting on keep-alive / streaming connections: actively
    // destroy them so server.close() can complete promptly, and hard-exit after a
    // short grace period in case anything still hangs.
    setTimeout(() => process.exit(0), 2000).unref?.();
    server.closeAllConnections?.();
    server.close(() => process.exit(0));
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // A closed pane or a dropped SSH session hangs up the controlling terminal.
  // SIGHUP's default action kills the process where it stands, skipping stop()
  // and the quota-state save; routed through the same funnel, a vanished
  // terminal is an orderly exit like any other.
  process.on('SIGHUP', shutdown);
}

// ── import ──────────────────────────────────────────────────

async function importCommand() {
  // First-run entry point: the file has to exist (and the egress proxy be
  // applied) before anything reaches the network. The list is not written back
  // from this copy — upsertOAuthAccount re-reads the file when it saves.
  await loadOrCreateConfig();

  let name = argValue('--name');
  const jsonStr = argValue('--json');

  let creds;
  if (jsonStr) {
    // Accept raw JSON: --json '{"claudeAiOauth":{"accessToken":"...","refreshToken":"...","expiresAt":...}}'
    // or flat: --json '{"accessToken":"...","refreshToken":"...","expiresAt":...}'
    try {
      const raw = JSON.parse(jsonStr);
      const data = raw.claudeAiOauth || raw;
      if (!data.accessToken) {
        console.error('JSON must contain "accessToken" (directly or under "claudeAiOauth")');
        process.exit(1);
      }
      creds = {
        accessToken: data.accessToken,
        refreshToken: data.refreshToken,
        expiresAt: data.expiresAt,
      };
    } catch (err) {
      console.error(`Failed to parse --json: ${err.message}`);
      process.exit(1);
    }
  } else {
    const fromPath = argValue('--from') || '~/.claude/.credentials.json';
    try {
      creds = await importCredentials(fromPath);
    } catch (err) {
      console.error(`Failed to import from ${fromPath}: ${err.message}`);
      process.exit(1);
    }
  }

  await upsertOAuthAccount(name, creds, 'import');
}

// ── login ───────────────────────────────────────────────────

/**
 * `aipool login --codex` — browser OAuth against OpenAI, then store the
 * account.
 *
 * Deliberately simpler than the Anthropic path: that one calls the profile
 * endpoint to discover identity, whereas a Codex id_token already carries the
 * email and the ChatGPT account id, so there is nothing further to fetch.
 */
async function loginCodexCommand() {
  // loadOrCreateConfig, not loadConfig: `login` is a first-run entry point and
  // must work before any config file exists. This copy is not what gets
  // written — see the atomicConfigUpdate below.
  await loadOrCreateConfig();
  let creds;
  try {
    creds = await loginCodex({ noBrowser: args.includes('--no-browser') });
  } catch (err) {
    console.error(`Codex login failed: ${err.message}`);
    console.error('');
    console.error('Alternative: sign in with the Codex CLI and import that login instead —');
    console.error('  CODEX_HOME=~/.codex-second codex login');
    console.error('  then add: { "name": "...", "type": "oauth", "provider": "codex", "importFrom": "~/.codex-second/auth.json" }');
    process.exit(1);
  }

  // The browser flow above can take minutes, and a running server may have
  // rotated another account's refresh token on disk in the meantime. Writing
  // the copy loaded before the flow would put the dead token back, and that
  // account would fail on its next restart. So the upsert runs against a fresh
  // read of the file, and only this account's row is touched.
  let saved = true;
  const savedConfig = await atomicConfigUpdate(async config => {
    const name = argValue('--name') || creds.email
      || `codex-${config.accounts.filter(a => a.provider === 'codex').length + 1}`;

    const account = {
      name,
      type: 'oauth',
      provider: 'codex',
      source: 'login',
      accountId: creds.accountId,
      accessToken: creds.accessToken,
      refreshToken: creds.refreshToken,
      expiresAt: creds.expiresAt,
      ...(creds.subscriptionActiveUntil && { subscriptionActiveUntil: creds.subscriptionActiveUntil }),
    };

    // A file-backed entry can have the same display name, or even a stale
    // token beside importFrom. Its current ChatGPT id lives in the file.
    const idx = config.accounts.findIndex(a =>
      a.provider === 'codex' && !credentialsFileFor(a) && sameIdentity(a, account));
    if (idx >= 0) {
      const prev = config.accounts[idx];
      config.accounts[idx] = updateAccountEntry(prev, account);
      console.log(`Updated account "${prev.name}"`);
      return;
    }
    // No entry stores this account, but one may read it from a credentials
    // file. That entry goes on taking its login from the file, so it is left
    // as it is and nothing is added beside it.
    const pooled = await codexEntryReadingAccount(config.accounts, account.accountId);
    if (pooled) {
      saved = false;
      console.log(`"${pooled.name}" already pools this ChatGPT account, reading its login from ${credentialsFileFor(pooled)}.`);
      console.log('Kept the file as the login source. The browser login was not saved.');
      console.log('If the account still needs to sign in, renew that file with codex login.');
      return;
    }
    config.accounts.push(account);
    console.log(`Added account "${account.name}"${creds.planType ? ` (${creds.planType})` : ''}`);
  });
  if (saved) console.log(`Saved to ${getConfigPath()}`);
  // The CLI may have rotated the file since the proxy last read it, even
  // when the pool entry itself did not change.
  await notifyRunningServer(savedConfig);
}

async function loginCommand() {
  if (args.includes('--api')) {
    await loginApiCommand();
    return;
  }
  if (args.includes('--token')) {
    await loginOAuthCommand({ pasteOnly: true });
    return;
  }
  if (args.includes('--oauth')) {
    await loginOAuthCommand();
    return;
  }
  if (args.includes('--codex') || args[1] === 'codex') {
    await loginCodexCommand();
    return;
  }

  // Default to OAuth if not a TTY
  if (!process.stdout.isTTY) {
    await loginOAuthCommand();
    return;
  }

  // Interactive menu
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  console.log('Select login method:\n');
  console.log('  1. Claude subscription  (Pro, Max, Team, Enterprise)');
  console.log('  2. Anthropic API key    (Console API billing)');
  console.log('  3. Codex subscription   (ChatGPT Plus, Pro, Team)');
  console.log('');
  const choice = await new Promise(resolve => rl.question('Choice [1]: ', resolve));
  rl.close();

  switch (choice.trim() || '1') {
    case '3': await loginCodexCommand(); break;
    case '1': await loginOAuthCommand(); break;
    case '2': await loginApiCommand(); break;
    default:
      console.error(`Invalid choice: ${choice.trim()}`);
      process.exit(1);
  }
}

async function loginApiCommand() {
  await loadOrCreateConfig(); // first run: create the file; the save re-reads it
  let name = argValue('--name');

  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const apiKey = await new Promise(resolve => rl.question('Anthropic API key: ', resolve));
  rl.close();

  if (!apiKey.trim()) {
    console.error('No API key provided');
    process.exit(1);
  }

  // The prompt above waits on the user for as long as they take, and a running
  // server may have rotated an OAuth account's refresh token on disk meanwhile.
  // Saving the copy loaded before the prompt would put the dead token back and
  // lose that account on its next restart, so the row is added to a fresh read.
  const config = await atomicConfigUpdate(disk => {
    if (!name) {
      const n = disk.accounts.filter(a => a.name.startsWith('api-')).length + 1;
      name = `api-${n}`;
    }
    disk.accounts.push({ name, type: 'apikey', apiKey: apiKey.trim() });
  });
  console.log(`Added API key account "${name}"`);
  console.log(`Saved to ${getConfigPath()}`);
  await notifyRunningServer(config);
}

async function loginOAuthCommand({ pasteOnly = false } = {}) {
  await loadOrCreateConfig(); // first run: create the file; the save re-reads it
  let name = argValue('--name');

  console.log('Starting OAuth login...');
  let creds;
  try {
    creds = pasteOnly ? await loginOAuthWithPastedCode() : await loginOAuth();
  } catch (err) {
    console.error(`OAuth login failed: ${err.message}`);
    console.error('');
    console.error('Alternatives:');
    console.error('  aipool import        Import from existing Claude Code credentials');
    console.error('  aipool login --api   Add an API key instead');
    process.exit(1);
  }

  await upsertOAuthAccount(name, creds, 'login');
}

// ── env ─────────────────────────────────────────────────────

// `aipool env [--no-mitm]` — print the export lines that point Claude Code
// at the proxy, for `eval "$(aipool env)"`. Mirrors `aipool run`'s
// environment (MITM forward-proxy by default; --no-mitm for base-URL only) so a
// tool that spawns claude itself — an agent multiplexer, a CI job, a manual
// shell — gets the same routing without going through `run`. Only the export
// lines go to stdout; all guidance goes to stderr so the output stays eval-safe.
async function envCommand() {
  // Use loadConfig (not loadOrCreateConfig): a query command must never write to
  // stdout — creating a config prints "Created config at …", which would poison
  // `eval "$(aipool env)"` — nor silently create config as a side effect.
  const config = await loadConfig();
  if (!config) {
    process.stderr.write(`No config found at ${getConfigPath()}. Add an account first: aipool login\n`);
    process.exit(1);
  }
  const port = config.proxy.port;
  let useMitm;
  try {
    useMitm = resolveClientMode(config, args.slice(1)) === 'mitm';
  } catch (/** @type {any} */ err) {
    process.stderr.write(`aipool env: ${err.message}\n`);
    process.exit(1);
  }

  let caPath = null;
  // The leaf has to name every host MITM will intercept, or the CONNECT for
  // a second provider fails the handshake instead of being served.
  if (useMitm) ({ caPath } = await ensureCerts(mitmHosts(config)));

  // Same pin as `aipool run`, so `eval "$(aipool env)"` and `run` agree.
  const account = (process.env.TC_ACCT || '').trim();
  let lines;
  try {
    lines = buildClaudeEnvLines({
      port, useMitm, caPath, holdSeconds: config.holdSeconds,
      account, proxyApiKey: config.proxy?.apiKey || '',
      // The shell doing the eval keeps its own NO_PROXY entries; re-running is
      // idempotent, since the merged value is what it will have next time.
      inheritedNoProxy: [process.env.NO_PROXY, process.env.no_proxy].filter(Boolean).join(','),
    });
    // Base-URL mode takes the proxy back OUT of a shell an earlier MITM eval
    // put it into; only this proxy's own loopback address is unset.
    if (!useMitm) lines.push(...clearSelfProxyEnvLines(port));
  } catch (err) {
    // A bad proxy.port. Nothing reaches stdout: the shell is eval'ing it.
    process.stderr.write(`aipool env: ${err.message} (in ${getConfigPath()})\n`);
    process.exit(1);
  }
  process.stdout.write(`${lines.join('\n')}\n`);

  const mode = useMitm ? 'MITM forward-proxy' : 'base-URL';
  process.stderr.write(`# AIPool env: ${mode} mode, localhost:${port}\n`);
  if (account) {
    process.stderr.write(`# pinned to account "${account}" (TC_ACCT)\n`);
    // Warn, don't fail: the account list can change before the shell is used,
    // and this command must stay eval-safe.
    if (!(config.accounts || []).some((a, i) => a.name === account || String(i) === account)) {
      process.stderr.write(`# warning: no account named "${account}" in the config — the proxy will refuse this pin\n`);
    }
  }
  // The flag that reproduces this mode whatever the config's default says.
  process.stderr.write(`# apply to this shell:  eval "$(aipool env${useMitm ? ' --mitm' : ' --no-mitm'})"\n`);
  process.stderr.write(`# default mode is ${config.defaultClientMode === 'base-url' ? 'base-URL' : 'MITM'} (config defaultClientMode; the TUI settings screen toggles it)\n`);
  if (!(await isProxyUp(port))) {
    process.stderr.write(`# note: proxy not running on port ${port} — start it with: aipool server\n`);
  }
  if (config.proxy?.apiKey) {
    process.stderr.write(`# remote (non-loopback) clients must also present the proxy key: ANTHROPIC_API_KEY=<proxy.apiKey> (base-URL), or http://<key>@host:${port} (MITM)\n`);
  }
}

// ── run ─────────────────────────────────────────────────────

async function runCommand() {
  const config = await loadOrCreateConfig();

  // Args after 'run'. aipool flags (e.g. --no-mitm) are recognized only
  // before an optional `--` separator; everything after `--` goes verbatim to
  // claude. MITM forward-proxy mode is the default so hardcoded api.anthropic.com
  // endpoints are intercepted too; the config's `defaultClientMode` can make
  // base-URL the default instead, and --mitm / --no-mitm decide per launch.
  const rest = args.slice(1);
  const sep = rest.indexOf('--');
  const tcFlags = sep >= 0 ? rest.slice(0, sep) : rest;
  let useMitm;
  try {
    useMitm = resolveClientMode(config, tcFlags) === 'mitm';
  } catch (/** @type {any} */ err) {
    console.error(`[AIPool] ${err.message}`);
    process.exit(1);
  }
  const autoFallback = tcFlags.includes('--auto-fallback');
  const claudeArgs = sep >= 0
    ? rest.slice(sep + 1)
    : rest.filter(a => a !== '--mitm' && a !== '--no-mitm' && a !== '--auto-fallback');

  // Route through the proxy when it's up. When it's down we refuse by default —
  // silently launching claude directly hides that requests are bypassing the
  // proxy (no rotation, spending the user's own quota). Pass --auto-fallback to
  // opt back into the transparent direct launch (e.g. for a dumb shell alias).
  const port = config.proxy.port;
  const env = { ...process.env };
  // TC_ACCT pins this session to one account, in either mode. It is aipool's
  // own knob, so it never reaches the child: claude has no use for it, and an
  // account name is not something to leak into a subprocess environment that
  // gets inherited by every tool and MCP server claude spawns.
  const tcAcct = (process.env.TC_ACCT || '').trim();
  delete env.TC_ACCT;
  // Legacy: a caller-supplied ANTHROPIC_BASE_URL of http://<this proxy>/tc-acct/…
  // also pins (shipped in 1.1.10). TC_ACCT is the supported way now — it works in
  // MITM mode too, and keeps the pin out of the API path.
  const pinnedBase = isLocalAccountPin(process.env.ANTHROPIC_BASE_URL, port);
  // One probe decides this session's routing for its whole life, so a proxy the
  // service is still starting is waited for rather than bypassed (see
  // proxy-wait.js).
  let proxyUp = await isProxyUp(port);
  if (!proxyUp) {
    const waitMs = resolveRunWaitMs({ serviceInstalled: (await serviceStatus().catch(() => null))?.installed === true });
    if (waitMs > 0) {
      console.error(`[AIPool] Proxy not answering on port ${port} yet — waiting up to ${Math.ceil(waitMs / 1000)}s for it to start`);
      proxyUp = await waitForProxy(() => isProxyUp(port), { waitMs });
    }
  }
  if (proxyUp) {
    if (useMitm) {
      // Route ALL of claude's traffic through us as an HTTPS forward proxy, so
      // even hardcoded api.anthropic.com endpoints (e.g. the design MCP) get the
      // real token injected. claude trusts our MITM leaf via NODE_EXTRA_CA_CERTS.
      const { caPath } = await ensureCerts(mitmHosts(config));
      // The pin rides in the proxy URL's userinfo, which the client forwards as
      // `Proxy-Authorization: Basic <acct>:<key>` on each CONNECT — the only pin
      // channel an HTTPS_PROXY env var can express. The password slot keeps the
      // proxy apiKey, matching the existing `--proxy http://<key>@host:port`
      // form, so auth and pinning coexist in one URL.
      const userinfo = tcAcct
        ? `${encodePinComponent(tcAcct)}:${encodePinComponent(config.proxy?.apiKey || '')}@`
        : '';
      const proxyUrl = `http://${userinfo}127.0.0.1:${port}`;
      env.HTTPS_PROXY = env.HTTP_PROXY = env.https_proxy = env.http_proxy = proxyUrl;
      // Keep the operator's own NO_PROXY and add ours — see mergeNoProxy. Both
      // spellings are read: a tool that set only one still meant it.
      const inheritedNoProxy = [process.env.NO_PROXY, process.env.no_proxy];
      env.NO_PROXY = env.no_proxy = mergeNoProxy(...inheritedNoProxy);
      if (inheritedNoProxy.some(bypassesAllHosts)) {
        console.error('[AIPool] NO_PROXY=* ignored: it would send api.anthropic.com around the proxy (no rotation). Use --no-mitm for a direct launch.');
      }
      env.NODE_EXTRA_CA_CERTS = caPath;
      if (tcAcct) console.error(`[AIPool] Pinned to account "${tcAcct}" (TC_ACCT)`);
      else if (pinnedBase) {
        console.error('[AIPool] Account pin in ANTHROPIC_BASE_URL ignored: MITM mode does not use a base URL.');
        console.error('[AIPool] Use TC_ACCT=<account> instead — it pins in both modes.');
      }
      delete env.ANTHROPIC_BASE_URL;
    } else {
      // Only set ANTHROPIC_BASE_URL — Claude Code keeps its own OAuth token
      // which the proxy accepts from localhost. Not setting ANTHROPIC_API_KEY
      // lets Claude Code stay in subscription mode (full model access).
      // TC_ACCT wins; aipool builds the pinned URL itself rather than making
      // the caller hand-write one. Otherwise an existing /tc-acct/ base URL
      // pointing at this proxy is preserved for configs written against 1.1.10.
      if (tcAcct) {
        env.ANTHROPIC_BASE_URL = `http://localhost:${port}/tc-acct/${encodePinComponent(tcAcct)}`;
        console.error(`[AIPool] Pinned to account "${tcAcct}" (TC_ACCT)`);
      } else if (!pinnedBase) {
        env.ANTHROPIC_BASE_URL = `http://localhost:${port}`;
      }
    }
  } else if (autoFallback) {
    console.error(`[AIPool] Proxy not running on port ${port} — launching claude directly (--auto-fallback; start it with: aipool server)`);
  } else {
    console.error(`[AIPool] Proxy not running on port ${port}.`);
    console.error('Start it with: aipool server');
    console.error('Or pass --auto-fallback to launch claude directly (bypassing the proxy) when it is down.');
    process.exit(1);
  }

  // If holdSeconds is set, ensure API_TIMEOUT_MS on the Claude Code side is
  // large enough for the hold to complete. Add 60s padding (one extra poll
  // cycle) so the client doesn't time out while we're still waiting.
  // Claude Code defaults API_TIMEOUT_MS to 600000ms (10 min) when unset, so
  // use that as the baseline to avoid accidentally lowering the timeout.
  const holdMs = (config.holdSeconds || 0) * 1000;
  if (holdMs > 0) {
    const needed = holdMs + 60_000;
    const API_TIMEOUT_DEFAULT_MS = 600_000;
    const current = parseInt(env.API_TIMEOUT_MS || '0', 10) || API_TIMEOUT_DEFAULT_MS;
    if (current < needed) env.API_TIMEOUT_MS = String(needed);
  }

  const isRoot = process.getuid?.() === 0 && process.env.IS_SANDBOX !== '1';

  // Use spawnSync so the Node process blocks entirely — behaves like execvp.
  const result = spawnSync('claude', claudeLaunchArgs(config, claudeArgs, { isRoot }), {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env,
  });

  if (result.error) {
    if (/** @type {CodedError} */ (result.error).code === 'ENOENT') {
      console.error('Claude Code not found in PATH. Install it first.');
    } else {
      console.error(`Failed to start claude: ${result.error.message}`);
    }
    process.exit(1);
  }

  // Session over — check for a newer aipool and (for a global npm install)
  // self-update. Throttled to once/day, so this is a no-op on almost every run;
  // it applies to the NEXT launch, never the session that just ran.
  await autoUpdate({ config }).catch(() => {});

  process.exit(result.status ?? 1);
}

// ── status ──────────────────────────────────────────────────

// process.stdout.write is asynchronous when stdout is a pipe, so a write that
// is followed by process.exit loses whatever has not reached the pipe yet: on
// macOS a 15 KB status came out as its first 512 bytes through `| jq`. This
// resolves once the bytes are handed off. A reader that quits early (`| head`)
// raises EPIPE, which console.log swallows; the listener keeps that behaviour.
function writeStdout(text) {
  return new Promise(resolve => {
    process.stdout.write(text, err => {
      if (err) process.stdout.once('error', () => {});
      resolve();
    });
  });
}

async function statusCommand() {
  const config = await loadOrCreateConfig();
  const url = `http://localhost:${config.proxy.port}/aipool/status`;
  const json = args.includes('--json');
  const cached = args.includes('--cached');
  const headers = { 'x-api-key': config.proxy.apiKey };
  const colorArg = argValue('--color') || args.find(arg => arg.startsWith('--color='))?.slice('--color='.length);
  const color = colorArg === 'always'
    || (colorArg !== 'never' && process.stdout.isTTY);

  // A connection that is accepted and then never answered is a different
  // failure from a refused one — a stalled or overloaded server rather than a
  // stopped one — and without a deadline this command would just hang on it.
  const configuredTimeout = Number(process.env.AIPOOL_STATUS_TIMEOUT_MS);
  const timeoutMs = configuredTimeout > 0 ? configuredTimeout : 5_000;
  // Usage reads can take longer than the local status snapshot, especially
  // when they have to renew an OAuth token. They never send inference traffic.
  const refreshTimeoutMs = configuredTimeout > 0 ? configuredTimeout : 35_000;
  const refreshDeadline = Date.now() + refreshTimeoutMs;
  let refreshing = false;
  if (!cached) {
    try {
      const refresh = await fetch(`http://localhost:${config.proxy.port}/aipool/probe`, {
        method: 'POST', headers,
        signal: AbortSignal.timeout(refreshTimeoutMs),
      });
      if (!refresh.ok) throw new Error(`HTTP ${refresh.status}`);
      await refresh.text();
      refreshing = true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`Could not refresh account quotas (${message}); showing last known readings.`);
    }
  }

  try {
    const readStatus = async () => {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    };
    let data = await readStatus();
    // The server may already be probing for another caller. Older servers
    // acknowledge that request immediately; wait for its results as well.
    while (refreshing && data.probe?.running) {
      if (Date.now() >= refreshDeadline) {
        console.error('Quota refresh is still running; showing last known readings.');
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
      data = await readStatus();
    }
    if (json) {
      await writeStdout(`${JSON.stringify(data, null, 2)}\n`);
      return;
    }
    const verbose = args.includes('-v') || args.includes('--verbose');
    await writeStdout(`${(verbose ? renderStatus : renderStatusCompact)(data, { color })}\n`);
  } catch (err) {
    if (err?.name === 'TimeoutError') {
      console.error(`Proxy at localhost:${config.proxy.port} did not answer status within ${timeoutMs}ms.`);
      console.error('The process may be overloaded or its event loop may be stalled.');
      console.error(`Check the service log: ${logPath()}`);
      process.exit(1);
    }
    console.error('Cannot connect to proxy at localhost:' + config.proxy.port);
    console.error('Is the server running? Start with: aipool server');
    if (err?.message) console.error(`Details: ${err.message}`);
    process.exit(1);
  }
}

// ── attach ──────────────────────────────────────────────────

// The interactive dashboard against a server that is ALREADY running. A proxy
// installed as a background service has no foreground TUI, so this is the only
// way to watch and steer it live; it renders from polled status and can only do
// what the control plane exposes (switch, reload).
async function attachCommand() {
  const config = await loadOrCreateConfig();
  const port = config.proxy.port;
  // Reach the server where it actually binds (see serverCommand): a host set in
  // the config or the environment is not reachable as localhost, and reporting
  // "not running" for a server that is plainly up is the worst of the answers.
  // A wildcard bind is not an address to dial, so dial this machine instead.
  const bound = process.env.AIPOOL_HOST || config.proxy.host || '127.0.0.1';
  const host = (bound === '0.0.0.0' || bound === '::') ? '127.0.0.1' : bound;

  // Checked before connecting: the dashboard needs raw-mode input, and failing
  // on that after a successful poll would be a confusing order to report it in.
  if (!process.stdin.isTTY) {
    console.error('aipool attach needs a terminal. For a one-shot readout use: aipool status');
    process.exit(1);
  }

  const control = new RemoteControl({ port, host, apiKey: config.proxy.apiKey });
  let first;
  try {
    first = await control.status(); // fail here, with a usable message, not inside the TUI
  } catch (err) {
    console.error(`Cannot connect to proxy at ${host}:${port}`);
    console.error('Is the server running? Start with: aipool server');
    if (err?.message) console.error(`Details: ${err.message}`);
    process.exit(1);
  }

  await new Promise(resolve => {
    const session = createAttachSession({ control, config, onQuit: resolve });
    // The status just fetched is the first frame: without it the alt-screen opens
    // on a disconnected, empty dashboard until the first poll lands.
    session.am.applyStatus(first);
    session.start();
  });
}

// Open the browser dashboard against a running server. The page is served by
// the proxy itself, so this is `attach` for the browser: it does not start a
// server. A background daemon started from here would run with no log and no
// supervisor, which is what `aipool service install` exists to avoid.
async function dashboardCommand() {
  const config = await loadOrCreateConfig();
  const port = config.proxy.port;
  const bound = process.env.AIPOOL_HOST || config.proxy.host || '127.0.0.1';
  const host = (bound === '0.0.0.0' || bound === '::') ? '127.0.0.1' : bound;
  const dashboardUrl = `http://${host}:${port}/aipool/dashboard`;
  if (!(await isProxyUp(port))) {
    console.error(`[AIPool] Proxy not running on port ${port}.`);
    console.error('Start it with: aipool server   (or: aipool service install)');
    process.exit(1);
  }

  console.log(`Dashboard: ${dashboardUrl}`);
  const opener = process.platform === 'darwin' ? 'open'
    : process.platform === 'win32' ? 'start'
    : 'xdg-open';
  const opened = spawnSync(opener, process.platform === 'win32' ? ['', dashboardUrl] : [dashboardUrl], { stdio: 'ignore', shell: process.platform === 'win32' });
  if (opened.error || opened.status !== 0) console.error('Could not open a browser; open the URL above by hand.');
}

// ── switch ──────────────────────────────────────────────────

// Manual account switch against a RUNNING server — the headless equivalent of
// pressing 's' in the TUI, which is unreachable when the proxy runs as a
// background service. Nothing is written to the config: like the TUI's switch
// this is a runtime preference that dies with the process, so the server is the
// only place that can answer or apply it.
async function switchCommand() {
  const config = await loadOrCreateConfig();
  const port = config.proxy.port;
  const headers = { 'x-api-key': config.proxy.apiKey };
  const name = args[1] && !args[1].startsWith('-') ? args[1] : null;

  try {
    if (!name) {
      const res = await fetch(`http://localhost:${port}/aipool/status`, { headers });
      // Something answered on the port. Whether it is our proxy is a separate
      // question, and getting it wrong would blame a down server for a reply we
      // simply could not read — or report an unreadable reply as an empty fleet.
      const data = res.ok ? await res.json().catch(() => null) : null;
      if (!data || !Array.isArray(data.accounts)) {
        console.error(`Unexpected reply from localhost:${port} (HTTP ${res.status}) — no account list in it.`);
        console.error('Something is listening there, but it does not answer like this aipool version.');
        process.exit(1);
      }
      if (!data.accounts.length) {
        console.log('No accounts configured.');
        return;
      }
      for (const a of data.accounts) {
        // Flag what would stop traffic reaching an account. The TUI shows this in
        // its table, so leaving it out here would make the headless half of the
        // feature the only place a disabled account looks switchable.
        const state = a.disabled ? 'disabled' : (a.status && a.status !== 'active' ? a.status : null);
        console.log(`${a.name === data.currentAccount ? '*' : ' '} ${a.name}${state ? `  (${state})` : ''}`);
      }
      console.log('\nSwitch with: aipool switch <name>');
      return;
    }

    const res = await fetch(`http://localhost:${port}/aipool/switch`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: name }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      // Our own errors are strings. A server too old to know this endpoint
      // forwards the request upstream instead, and Anthropic's error is an
      // object — printing that raw gives the user "[object Object]".
      const detail = typeof data.error === 'string' ? data.error : null;
      console.error(detail || `Switch failed: unexpected reply from localhost:${port} (HTTP ${res.status}).`);
      if (!detail) console.error('An older server without this endpoint answers this way; restart it to pick up the new version.');
      if (data.accounts?.length) {
        console.error('Known accounts:');
        for (const n of data.accounts) console.error(`  ${n}`);
      }
      process.exit(1);
    }
    console.log(`Switched to "${data.account}"`);
    // Recorded is not the same as in effect: rotation skips an account it cannot
    // use on the very next request, so saying nothing here would be a quiet lie.
    if (data.eligible === false) {
      console.error(`Warning: "${data.account}" is ${data.reason || 'not currently eligible'}, so requests will not route to it until that changes.`);
    }
  } catch (err) {
    console.error('Cannot connect to proxy at localhost:' + port);
    console.error('Is the server running? Start with: aipool server');
    if (err?.message) console.error(`Details: ${err.message}`);
    process.exit(1);
  }
}

// ── accounts ────────────────────────────────────────────────

async function accountsCommand() {
  const config = await loadOrCreateConfig();
  const verbose = args.includes('-v') || args.includes('--verbose');

  if (config.accounts.length === 0) {
    console.log('No accounts configured.');
    console.log('Add one with: aipool import, aipool login, or aipool login --api');
    return;
  }

  // Both writes below pair rows by entry id against a fresh read of the file,
  // so a file written before ids existed needs its ids on disk first.
  await persistMintedAccountIds(config);

  // Refresh expired tokens before fetching profiles
  const refreshed = [];
  await Promise.all(config.accounts.map(async (a) => {
    if (a.type !== 'oauth' || !a.refreshToken) return;
    if (!isTokenExpiringSoon(a.expiresAt)) return;
    try {
      const newTokens = await refreshAccessToken(a.refreshToken);
      a.accessToken = newTokens.accessToken;
      a.refreshToken = newTokens.refreshToken;
      a.expiresAt = newTokens.expiresAt;
      refreshed.push(a);
    } catch {
      // refresh failed — fetchProfile will report the specific error
    }
  }));
  // Only the refreshed rows are written, each onto the on-disk row with its id.
  // Saving the whole in-memory list here would put back whatever a running
  // server rotated on disk since the load — a refresh token that is now dead,
  // and an account lost on its next restart.
  if (refreshed.length > 0) {
    await atomicConfigUpdate(disk => {
      for (const a of refreshed) {
        const i = findConfigAccount(disk, a);
        if (i < 0) continue; // no row of its own; any other row would be another account's
        disk.accounts[i].accessToken = a.accessToken;
        disk.accounts[i].refreshToken = a.refreshToken;
        disk.accounts[i].expiresAt = a.expiresAt;
      }
    });
  }

  // Fetch profiles in parallel for all OAuth accounts
  const profiles = await Promise.all(
    config.accounts.map(a =>
      a.type === 'oauth' && a.accessToken ? fetchProfile(a.accessToken) : null
    )
  );

  // Backfill account+org identity from profiles, then deduplicate by
  // (accountUuid, org): the same person in a different org is a distinct
  // account, not a duplicate. Keep the last (most recently added) entry.
  const seen = new Map();
  let removed = 0;
  // Which entries changed, by id, so the write below touches only those rows.
  const touchedIds = new Set();
  const removedIds = new Set();
  for (let i = config.accounts.length - 1; i >= 0; i--) {
    const a = config.accounts[i];
    const p = profiles[i];
    if (p && !p.error) {
      if (p.accountUuid && a.accountUuid !== p.accountUuid) { a.accountUuid = p.accountUuid; touchedIds.add(a.id); }
      if (p.orgUuid && a.orgUuid !== p.orgUuid) { a.orgUuid = p.orgUuid; touchedIds.add(a.id); }
      if (p.orgName && a.orgName !== p.orgName) { a.orgName = p.orgName; touchedIds.add(a.id); }
      for (const field of ['organizationType', 'rateLimitTier', 'seatTier', 'hasClaudeMax', 'hasClaudePro']) {
        if (p[field] != null && a[field] !== p[field]) { a[field] = p[field]; touchedIds.add(a.id); }
      }
    }
    const uuid = a.accountUuid;
    if (!uuid) continue;
    const key = `${uuid}::${orgKey(a) || ''}`;
    if (seen.has(key)) {
      config.accounts.splice(i, 1);
      profiles.splice(i, 1);
      removed++;
      removedIds.add(a.id);
    } else {
      seen.set(key, i);
    }
  }

  // Name accounts from their email: plain when the person has a single org,
  // "email (Org)" when the same person spans multiple orgs. Names must stay
  // unique — they are the user-facing key for remove/api/selection.
  const orgCount = new Map();
  for (const a of config.accounts) {
    if (a.accountUuid) orgCount.set(a.accountUuid, (orgCount.get(a.accountUuid) || 0) + 1);
  }
  for (const [i, a] of config.accounts.entries()) {
    const p = profiles[i];
    const email = (p && !p.error && p.email) ? p.email : null;
    if (!email) continue;
    const newName = orgCount.get(a.accountUuid) > 1 ? `${email} (${orgLabel(a)})` : email;
    if (a.name !== newName) { a.name = newName; touchedIds.add(a.id); }
  }

  // Same discipline as the token write: drop the duplicates by id and copy the
  // profile fields onto the touched rows only, leaving every other row — and
  // every other field of these rows — as it is on disk.
  if (touchedIds.size > 0 || removedIds.size > 0) {
    const fields = ['name', 'accountUuid', 'orgUuid', 'orgName', 'organizationType', 'rateLimitTier', 'seatTier', 'hasClaudeMax', 'hasClaudePro'];
    await atomicConfigUpdate(disk => {
      disk.accounts = disk.accounts.filter(d => !removedIds.has(d?.id));
      for (const a of config.accounts) {
        if (!touchedIds.has(a.id)) continue;
        const i = findConfigAccount(disk, a);
        if (i < 0) continue;
        for (const f of fields) if (a[f] !== undefined) disk.accounts[i][f] = a[f];
      }
    });
  }
  if (removed > 0) console.log(`Removed ${removed} duplicate account(s)\n`);

  for (const [i, a] of config.accounts.entries()) {
    const p = profiles[i];

    if (a.type === 'apikey') {
      console.log(`  [${i + 1}] ${a.name} (apikey)  ${a.apiKey?.slice(0, 15)}...`);
      continue;
    }

    // OAuth account
    const hasProfile = p && !p.error;
    const tier = hasProfile ? (p.hasClaudeMax ? 'Max' : p.hasClaudePro ? 'Pro' : 'subscription') : null;
    const status = hasProfile ? `Claude ${tier}` : `unknown (${p?.error || 'no token'})`;
    const src = a.source ? `, ${a.source}` : '';
    console.log(`  [${i + 1}] ${a.name} (${status}${src})`);
    if (hasProfile && p.email && p.email !== a.name) console.log(`       Email: ${p.email}`);
    if (hasProfile && p.orgName) console.log(`       Org:   ${p.orgName}`);
    // The stable pin identity (TC_ACCT), unlike the display name above.
    if (a.accountUuid) console.log(`       ID:    ${a.accountUuid}`);
    if (verbose && a.expiresAt) {
      const remaining = a.expiresAt - Date.now();
      if (remaining <= 0) {
        console.log(`       Token: expired`);
      } else {
        const mins = Math.floor(remaining / 60000);
        const hrs = Math.floor(mins / 60);
        const expiry = hrs > 0 ? `${hrs}h ${mins % 60}m` : `${mins}m`;
        console.log(`       Token: expires in ${expiry}`);
      }
    }
  }
}

// ── api ─────────────────────────────────────────────────────

async function apiCommand() {
  const config = await loadOrCreateConfig();
  const path = args[1];

  if (!path) {
    console.error('Usage: aipool api <path> [--account NAME] [--method POST] [--data JSON]');
    console.error('Example: aipool api /api/oauth/claude_cli/roles');
    process.exit(1);
  }

  // Find account to use
  const accountName = argValue('--account');
  const method = (argValue('--method') || 'GET').toUpperCase();
  const data = argValue('--data');

  const accounts = await resolveAccounts(config);
  let account;
  if (accountName) {
    account = resolveAccount(accounts, accountName, argValue('--org'));
    if (!account) { console.error(`Account "${accountName}" not found`); process.exit(1); }
  } else {
    account = accounts.find(a => a.type === 'oauth') || accounts[0];
    if (!account) { console.error('No accounts configured'); process.exit(1); }
  }

  const credential = account.accessToken || account.apiKey;
  const isOAuth = account.type === 'oauth';
  const upstream = config.upstream || 'https://api.anthropic.com';
  const url = path.startsWith('http') ? path : `${upstream}${path}`;

  const headers = isOAuth
    ? { 'Authorization': `Bearer ${credential}` }
    : { 'x-api-key': credential };

  const fetchOpts = { method, headers };
  if (data) {
    headers['Content-Type'] = 'application/json';
    fetchOpts.body = data;
  }

  const res = await fetch(url, fetchOpts);

  // Print response headers to stderr
  console.error(`${res.status} ${res.statusText}`);
  for (const [k, v] of res.headers.entries()) {
    console.error(`  ${k}: ${v}`);
  }
  console.error('');

  // Print body to stdout
  const body = await res.text();
  try {
    console.log(JSON.stringify(JSON.parse(body), null, 2));
  } catch {
    console.log(body);
  }
}

// ── alias ───────────────────────────────────────────────────

function aliasCommand() {
  const shell = argValue('--shell') || undefined;
  if (args.includes('--uninstall')) {
    alias.uninstallAlias({ shell });
  } else if (args.includes('--install')) {
    alias.installAlias({ shell });
  } else {
    alias.printAlias({ shell });
  }
}

// ── service ─────────────────────────────────────────────────

async function serviceCommand(sub = args[1] || 'status') {
  const kind = serviceKind();
  if (!kind) {
    console.error(`aipool service: no service integration for ${process.platform}`);
    console.error('Run the proxy yourself with: aipool server --headless');
    process.exit(1);
  }
  // Carry an explicit config path into the unit: a service started by launchd or
  // systemd does not inherit the shell's AIPOOL_CONFIG, so a non-default
  // config would silently be ignored and the service would serve a different
  // (or empty) account list than the CLI does.
  const configPath = process.env.AIPOOL_CONFIG || null;

  switch (sub) {
    case 'install': {
      const res = await installService({ configPath });
      if (!res.ok) { console.error(`aipool service install failed: ${res.error}`); process.exit(1); }
      break;
    }
    case 'uninstall': {
      const res = await uninstallService();
      if (!res.ok) { console.error(`aipool service uninstall failed: ${res.error}`); process.exit(1); }
      break;
    }
    case 'restart': {
      const res = await restartService();
      if (!res.ok) { console.error(`aipool service restart failed: ${res.error}`); process.exit(1); }
      // Restarted is not the same as serving again: say when it answers, or
      // point at the log when it does not, rather than leaving the next
      // command to find out.
      const config = await loadConfig();
      const port = config?.proxy?.port;
      if (port) {
        const deadline = Date.now() + 15_000;
        // A beat first, so the probe does not catch the old process on its way out.
        await new Promise(r => setTimeout(r, 500));
        while (!(await isProxyUp(port)) && Date.now() < deadline) await new Promise(r => setTimeout(r, 250));
        if (await isProxyUp(port)) console.log(`[AIPool] Proxy is up on localhost:${port}`);
        else console.error(`[AIPool] Proxy is not answering on localhost:${port} yet; check the log: ${kind === 'launchd' ? logPath() : 'journalctl --user --unit aipool.service'}`);
      }
      break;
    }
    case 'print':
      process.stdout.write(renderService({ configPath }));
      break;
    case 'status': {
      const s = await serviceStatus();
      console.log(`Service:   ${s.installed ? s.file : 'not installed'}`);
      console.log(`State:     ${s.running ? `running${s.pid ? ` (pid ${s.pid})` : ''}` : s.detail}`);
      if (kind === 'launchd') console.log(`Logs:      ${logPath()}`);
      else console.log('Logs:      journalctl --user --unit aipool.service');
      break;
    }
    default:
      console.error('Usage: aipool service <install|uninstall|restart|status|print>');
      process.exit(1);
  }
}

// ── probe ───────────────────────────────────────────────────

async function probeCommand() {
  const config = await loadOrCreateConfig();
  const arg = args[1];

  if (arg === undefined) {
    const cur = config.quotaProbeSeconds || 0;
    console.log(cur > 0 ? `Quota probe: every ${cur}s` : 'Quota probe: off (passive only)');
    console.log('Set with: aipool probe <off|seconds>   e.g. aipool probe 300');
    return;
  }

  let seconds;
  if (arg === 'off' || arg === '0') {
    seconds = 0;
  } else {
    seconds = parseInt(arg, 10);
    if (Number.isNaN(seconds) || seconds < 0) {
      console.error('Usage: aipool probe <off|seconds>');
      process.exit(1);
    }
  }

  applyOrExit(() => setProbeSeconds(config, seconds));
  await saveConfig(config);
  console.log(seconds > 0
    ? `Quota probe set to every ${seconds}s (reads /api/oauth/usage; does not spend quota).`
    : 'Quota probe disabled (passive only).');
  await notifyRunningServer(config);
}

// ── warmup ──────────────────────────────────────────────────

async function warmupCommand() {
  const config = await loadOrCreateConfig();
  const arg = args[1];

  if (arg === undefined) {
    if (config.warmupSchedule) {
      console.log(formatWarmupScheduleConfirmation(config.warmupSchedule));
      return;
    }
    const cur = config.warmupSeconds || 0;
    console.log(cur > 0 ? `Keep-warm: every ${cur}s` : 'Keep-warm: off');
    console.log('Set with: aipool warmup <off|seconds>');
    console.log('          aipool warmup reset HH:MM --timezone Area/City');
    console.log('          aipool warmup rolling HH:MM --timezone Area/City');
    console.log('Note: warming spawns a minimal `claude` per idle account and DOES spend a little quota');
    console.log('(unlike the passive quota probe). It only warms accounts whose 5h window is idle.');
    return;
  }

  if (arg === 'reset' || arg === 'rolling') {
    const resetTime = args[2];
    const timezoneFlag = args.indexOf('--timezone', 3);
    const timezone = timezoneFlag >= 0 ? args[timezoneFlag + 1] : null;
    if (!resetTime || !timezone || args.length !== 5 || timezoneFlag !== 3) {
      console.error(`Usage: aipool warmup ${arg} HH:MM --timezone Area/City`);
      process.exit(1);
    }
    applyOrExit(() => setWarmupSchedule(config, arg, { resetTime, timezone }));
    await saveConfig(config);
    console.log(formatWarmupScheduleConfirmation(config.warmupSchedule));
    await notifyRunningServer(config);
    return;
  }

  let seconds;
  if (arg === 'off' || arg === '0') {
    seconds = 0;
  } else {
    seconds = parseInt(arg, 10);
    if (Number.isNaN(seconds) || seconds < 0) {
      console.error('Usage: aipool warmup <off|seconds>');
      process.exit(1);
    }
  }

  applyOrExit(() => setWarmupSeconds(config, seconds));
  await saveConfig(config);
  console.log(seconds > 0
    ? `Keep-warm set to every ${seconds}s (spawns a minimal \`claude\` per idle account; spends a little quota).`
    : 'Keep-warm disabled.');
  await notifyRunningServer(config);
}

// ── threshold ───────────────────────────────────────────────

function printThresholds(value) {
  const table = thresholdTable(value);
  console.log(`Switch threshold: ${formatPercent(table.default)}`);
  for (const [bucket, ratio] of Object.entries(table)) {
    if (bucket !== 'default' && typeof ratio === 'number') {
      console.log(`  ${bucket}: ${formatPercent(ratio)}`);
    }
  }
}

async function thresholdCommand() {
  const config = await loadOrCreateConfig();
  const rest = args.slice(1);

  if (!rest.length) {
    printThresholds(config.switchThreshold);
    console.log('Set with: aipool threshold <1-100>   e.g. aipool threshold 90');
    console.log('Per bucket: aipool threshold unified7d=90   (=default drops it again)');
    return;
  }

  const keyed = rest.filter(arg => arg.includes('='));
  if (keyed.length && keyed.length !== rest.length) {
    console.error(THRESHOLD_USAGE);
    process.exit(1);
  }

  // One number: the plain form the setting has always had, and it replaces any
  // per-bucket table rather than hiding one behind the number now in effect.
  if (!keyed.length) {
    if (rest.length > 1) {
      console.error(THRESHOLD_USAGE);
      process.exit(1);
    }
    if (thresholdRatio(rest[0]) === null) {
      console.error(THRESHOLD_USAGE);
      process.exit(1);
    }
    const { dropped } = applyOrExit(() => setThreshold(config, rest[0]));
    await saveConfig(config);
    if (dropped.length) {
      console.log(`Dropped the per-bucket thresholds (${dropped.join(', ')}) — one number governs every bucket.`);
    }
    console.log(`Switch threshold set to ${formatPercent(config.switchThreshold)}.`);
    await notifyRunningServer(config);
    return;
  }

  // `bucket=default` is the command's spelling of "drop this override".
  const pairs = keyed.map(pair => {
    const at = pair.indexOf('=');
    const value = pair.slice(at + 1);
    return /** @type {[string, unknown]} */ ([pair.slice(0, at), value === 'default' ? null : value]);
  });
  // A value that is not a percentage gets the usage text, as it always has;
  // what a bucket may be called is the shared rule's to say.
  if (pairs.some(([, value]) => value !== null && thresholdRatio(value) === null)) {
    console.error(THRESHOLD_USAGE);
    process.exit(1);
  }
  applyOrExit(() => setBucketThresholds(config, pairs));
  await saveConfig(config);
  printThresholds(config.switchThreshold);
  await notifyRunningServer(config);
}

// ── distribute ──────────────────────────────────────────────


// ── expiry ──────────────────────────────────────────────────

async function expiryCommand() {
  const config = await loadOrCreateConfig();
  const arg = args[1];
  const current = expiryRoutingSetting(config);
  const tolerance = typeof current.tolerance === 'number' ? current.tolerance : 1.5;

  if (arg === undefined) {
    const strategy = current.strategy === 'pressure' ? `pressure, tolerance ${tolerance}` : 'earliest reset';
    console.log(`Expiry routing: ${current.enabled ? `on (${strategy})` : 'off'}`);
    console.log('Use "expiry on" to spend the earliest weekly reset first until the switch threshold.');
    console.log('Add --tolerance to share new sessions by weekly quota left per hour until reset.');
    console.log('Existing conversations keep their account while eligible.');
    await printExpiryOrder(config);
    console.log(`\nSet with: aipool expiry <on|off> [--tolerance ${tolerance}]`);
    return;
  }

  let enabled = null;
  if (['on', 'true', 'yes', '1'].includes(arg)) enabled = true;
  else if (['off', 'false', 'no', '0'].includes(arg)) enabled = false;
  const tolArg = argValue('--tolerance');
  const nextTolerance = tolArg === undefined || tolArg === null ? undefined : Number(tolArg);
  if (enabled === null || (nextTolerance !== undefined && Number.isNaN(nextTolerance))) {
    console.error(EXPIRY_USAGE);
    process.exit(1);
  }
  const changed = applyOrExit(() => setExpiryRouting(config, { enabled, tolerance: nextTolerance }));
  // Unchanged is not rewritten, but the server is still told, as `distribute` does.
  if (changed) await saveConfig(config);
  if (!enabled) console.log('Expiry routing off — new sessions are placed by the distribution mode alone.');
  else if (nextTolerance !== undefined) console.log(`Expiry routing on (pressure, tolerance ${nextTolerance}).`);
  else console.log('Expiry routing on (earliest reset).');
  await notifyRunningServer(config);
  if (enabled) await printExpiryOrder(config);
}

// ── prefer ──────────────────────────────────────────────────

// Where new sessions go first, answered per platform: one account the operator
// picks, or (auto) the routing mode. With no argument on a terminal the answer
// is marked in a list and saved with Apply; a name or `auto` is the same change
// for a script.
async function preferCommand() {
  const config = await loadOrCreateConfig();
  const arg = args[1] && !args[1].startsWith('-') ? args[1] : null;
  const accounts = Array.isArray(config.accounts) ? config.accounts : [];

  // What a running server knows about each account, for the list and for the
  // warning below. Without one the list is names alone, which is still enough
  // to choose from.
  /** @type {Map<string, Record<string, any>>} */
  const live = new Map();
  try {
    const res = await fetch(`http://localhost:${config.proxy.port}/aipool/status`, {
      headers: { 'x-api-key': config.proxy.apiKey || '' },
      signal: AbortSignal.timeout(3_000),
    });
    for (const row of (await res.json()).accounts || []) live.set(standingKey(row), row);
  } catch { /* no server running */ }

  // One answer per platform named: its account, or null for auto.
  /** @type {Array<{ provider: string, entry: Record<string, any>|null }>} */
  let choices;
  if (arg && ['auto', 'off', 'none'].includes(arg.toLowerCase())) {
    const which = args[2] && !args[2].startsWith('-') ? args[2].toLowerCase() : null;
    const ids = /** @type {Array<keyof typeof PROVIDERS>} */ (Object.keys(PROVIDERS));
    const provider = which ? ids.find(id => id === which || PROVIDERS[id].label.toLowerCase() === which) : null;
    if (which && !provider) {
      console.error(PREFER_USAGE);
      process.exit(1);
    }
    choices = (provider ? [provider] : ids).map(id => ({ provider: id, entry: null }));
  } else if (arg) {
    const entry = resolveAccount(accounts, arg, argValue('--org'));
    if (!entry) {
      console.error(`Account "${arg}" not found`);
      process.exit(1);
    }
    choices = [{ provider: providerOf(entry), entry }];
  } else {
    const rows = preferRows(config, live);
    if (!rows.length) {
      console.log('No accounts to choose from.');
      return;
    }
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      for (const line of preferSummary(config)) console.log(line);
      console.log(`\n${PREFER_USAGE}`);
      return;
    }
    const picked = await pickPreferences(rows);
    // Apply with every mark where it was is the same answer as backing out.
    if (!picked || picked.every(r => r.current)) {
      console.log('No change.');
      return;
    }
    choices = picked.map(r => ({ provider: r.provider, entry: r.entry }));
  }

  // Applied to a fresh read of the file, under its lock, touching this one
  // field. The list can sit open for minutes, and writing back the copy loaded
  // before it would undo every token the server refreshed in the meantime.
  // Every platform's answer lands in the one write, or none does.
  let changed = false;
  /** @type {Record<string, any>} */
  let saved = config;
  try {
    saved = await atomicConfigUpdate((/** @type {Record<string, any>} */ disk) => {
      for (const { provider, entry } of choices) {
        const own = entry && (disk.accounts.find((/** @type {any} */ a) => a?.id && a.id === entry.id)
          || disk.accounts.find((/** @type {any} */ a) => a?.name === entry.name && providerOf(a) === provider));
        if (entry && !own) throw new ConfigOpError(`"${entry.name}" is no longer in the config.`);
        if (setPreferredAccount(disk, own || null, provider)) changed = true;
      }
    });
  } catch (err) {
    if (!(err instanceof ConfigOpError)) throw err;
    console.error(err.message);
    process.exit(1);
  }

  if (!changed) console.log('No change.');
  for (const line of preferSummary(saved)) console.log(line);
  if (changed && choices.some(c => c.entry)) console.log('Sessions already running stay on their account.');
  for (const { entry } of choices) {
    const row = entry && live.get(standingKey(entry));
    if (row && (row.status === 'error' || row.unavailable)) {
      console.error(`Warning: "${entry.name}" cannot serve right now, so the routing mode decides until it can.`);
    }
  }
  await notifyRunningServer(config);
}

// Show shared weekly windows separately for each provider. A family with
// its own quota (e.g. Fable) can have a different order.
/** @param {Record<string, any>} config */
async function printExpiryOrder(config) {
  const port = config?.proxy?.port;
  if (!port || !(await isProxyUp(port))) return;
  let data;
  try {
    const res = await fetch(`http://localhost:${port}/aipool/status`, {
      headers: { 'x-api-key': config.proxy?.apiKey || '' },
      signal: AbortSignal.timeout(3_000),
    });
    data = await res.json();
  } catch { return; }
  const routing = data?.expiryRouting;
  if (!routing?.enabled) return;
  const pressure = routing.strategy !== 'earliest'; // older servers only support pressure
  if (!routing.strategy && expiryRoutingSetting(config).strategy !== 'pressure') {
    console.log('The running server still uses pressure routing. Restart it to apply earliest reset.');
  }
  const now = Date.now();
  const accounts = Array.isArray(data.accounts) ? data.accounts : [];
  for (const { id, label } of Object.values(PROVIDERS)) {
    const rows = accounts.filter((/** @type {any} */ a) =>
      providerOf(a) === id && !a.disabled && !a.unavailable && !planEnded(a));
    if (!rows.length) continue;
    const reset = (/** @type {any} */ a) => a.quota?.unified7dReset > now ? a.quota.unified7dReset : Infinity;
    rows.sort((/** @type {any} */ a, /** @type {any} */ b) =>
      Number(!!b.preferred) - Number(!!a.preferred) || (a.priority || 0) - (b.priority || 0)
      || (pressure ? (b.pressure ?? Infinity) - (a.pressure ?? Infinity) : 0)
      || reset(a) - reset(b));
    console.log(`\n${label} · shared weekly quota (${pressure ? 'pressure' : 'earliest reset'}):`);
    rows.forEach((/** @type {any} */ a, /** @type {number} */ i) => {
      const used = a.quota?.unified7d;
      const left = Number.isFinite(used) ? `${Math.round((1 - used) * 100)}% left` : 'unknown';
      const when = Number.isFinite(reset(a)) ? `resets in ${formatHours(reset(a) - now)}` : 'reset unknown';
      console.log(`  ${i + 1}. ${sanitizeText(String(a.name)).slice(0, 64).padEnd(34)} ${left.padEnd(10)} ${when}`);
    });
  }
}

/** @param {number} ms */
function formatHours(ms) {
  const h = Math.floor(ms / 3_600_000);
  return h >= 24 ? `${Math.floor(h / 24)}d${h % 24}h` : `${h}h${Math.floor((ms % 3_600_000) / 60_000)}m`;
}

async function distributeCommand() {
  const config = await loadOrCreateConfig();
  const arg = args[1];
  // The mode, not a boolean: `!!` would report "adaptive" as a plain "on" and,
  // worse, write `true` back over it on the next set.
  const current = distributionMode(distributeSetting(config));

  if (arg === undefined) {
    console.log(`Session distribution: ${current}`);
    console.log('Set with: aipool distribute <on|off|adaptive>');
    console.log('On: each session stays on its account for cache reuse, and new sessions spread');
    console.log('across equal-priority accounts by load. Off: quota-driven rotation only.');
    console.log('Adaptive: spread by remaining weekly credit and load rather than evenly, so the');
    console.log('most-spent account is finished off first without being run into its threshold.');
    return;
  }

  let next = null;
  if (['on', 'true', 'yes', '1'].includes(arg)) next = 'even';
  else if (['off', 'false', 'no', '0'].includes(arg)) next = 'off';
  else if (arg === 'adaptive') next = 'adaptive';
  if (!next) {
    console.error(DISTRIBUTE_USAGE);
    process.exit(1);
  }

  // An unchanged setting is not rewritten — the config file is a
  // read-modify-write shared with the running server — but the server is still
  // notified, so a config that already says `on` can be made to take effect.
  if (setDistribution(config, next)) await saveConfig(config);
  console.log(DISTRIBUTE_MODES[next].said);
  await notifyRunningServer(config);
}

// ── update ──────────────────────────────────────────────────

async function updateCommand() {
  const cur = currentVersion();
  console.log(`Current version: ${cur || 'unknown'}`);

  const kind = await installKind();
  if (kind === 'git') {
    console.log('This is a git checkout — update it with `git pull`, not npm.');
    return;
  }
  if (isPrivateBuild()) {
    console.log('This is a private build — it is not on npm. Update the checkout it runs from.');
    return;
  }

  const info = await checkForUpdate({ force: true });
  if (!info) {
    console.error('Could not reach the npm registry to check for updates.');
    process.exitCode = 1;
    return;
  }
  if (!info.updateAvailable) {
    console.log(`Already up to date (latest is ${info.latest}).`);
    return;
  }

  console.log(`Updating ${info.current} → ${info.latest} …`);
  const ok = await runUpdate(info.latest);
  if (ok) {
    console.log(`Updated to ${info.latest}. Restart aipool to use the new version.`);
  } else {
    console.error(`Update failed. Try manually: npm install -g ${PKG_NAME}@latest`);
    process.exitCode = 1;
  }
}

// ── remove ──────────────────────────────────────────────────

/**
 * Resolve a single account from a name-or-email query.
 *
 * An exact display-name match wins. Otherwise match by email (the part before a
 * " (org)" suffix), optionally narrowed by --org. If still ambiguous across
 * orgs, print the candidates and exit so the caller can disambiguate with --org.
 * Returns the matched account, or null if nothing matched.
 */
function resolveAccount(accounts, query, orgFilter) {
  const matches = matchAccounts(accounts, query, orgFilter);
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) return null;
  console.error(`"${query}" matches ${matches.length} accounts — disambiguate with --org <name|uuid>:`);
  for (const a of matches) {
    console.error(`  - ${a.name}${a.orgName ? `  (org: ${a.orgName})` : ''}`);
  }
  process.exit(1);
}

async function removeCommand() {
  const config = await loadOrCreateConfig();
  const name = args[1];

  if (!name) {
    console.error('Usage: aipool remove <account-name|email> [--org <name|uuid>]');
    process.exit(1);
  }

  const account = resolveAccount(config.accounts, name, argValue('--org'));
  if (!account) {
    console.error(`Account "${name}" not found`);
    process.exit(1);
  }

  // A running server is asked first. It holds the account in memory, a reload
  // never drops one, and its next save would write the entry straight back —
  // so removing the row here alone left the account in rotation and in
  // `status` until a restart. The server saves the file itself when it does.
  const live = await removeFromRunningServer(config, account);

  // Under the config lock, against a fresh read: the server may just have
  // written the file, and a save from the copy read above would undo that.
  await atomicConfigUpdate((/** @type {Record<string, any>} */ disk) => {
    const i = account.id
      ? disk.accounts.findIndex((/** @type {any} */ a) => a?.id === account.id)
      : disk.accounts.findIndex((/** @type {any} */ a) => a?.name === account.name);
    if (i >= 0) disk.accounts.splice(i, 1);
  });
  console.log(`Removed account "${account.name}"`);
  if (live === 'removed') console.log('Removed from the running server too.');
  if (live === 'stale') {
    console.error('Warning: the running server could not drop it, so it stays in rotation and may be written back to the config.');
    console.error(`Restart the server to finish the removal${serviceKind() ? ' (as a service: aipool restart)' : ''}.`);
  }
}

/**
 * Ask a running server to drop an account from its fleet and save.
 * 'removed' — it did; 'absent' — it runs without that account, or no server is
 * up; 'stale' — a server is up and still holds it (too old for the endpoint,
 * refused, or the save failed), so only a restart finishes the job.
 * @param {Record<string, any>} config
 * @param {Record<string, any>} account
 * @returns {Promise<'removed'|'absent'|'stale'>}
 */
async function removeFromRunningServer(config, account) {
  const port = config?.proxy?.port;
  if (!port || !(await isProxyUp(port))) return 'absent';
  if (!account.id) return 'stale';
  try {
    const res = await fetch(`http://localhost:${port}/aipool/remove`, {
      method: 'POST',
      headers: { 'x-api-key': config.proxy?.apiKey || '', 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: account.id }),
      signal: AbortSignal.timeout(5_000),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) return data.removed ? 'removed' : 'absent';
    if (typeof data.error === 'string') console.error(`Running server: ${data.error}`);
  } catch { /* fall through: it is up but did not answer */ }
  return 'stale';
}

// ── route ───────────────────────────────────────────────────

function splitList(value) {
  return (value || '').split(',').map(s => s.trim()).filter(Boolean);
}

async function routeCommand() {
  const sub = args[1] || 'list';
  const config = await loadOrCreateConfig();
  config.routes = Array.isArray(config.routes) ? config.routes : [];

  if (sub === 'list') {
    if (!config.routes.length) { console.log('No routes configured.'); return; }
    for (const r of config.routes) {
      const match = (Array.isArray(r.match) ? r.match : [r.match]).join(', ');
      const accts = (r.accounts && r.accounts.length) ? r.accounts.join(', ') : '(all accounts)';
      const bucket = r.bucket ? `  bucket=${r.bucket}` : '';
      const color = r.color ? `  color=${r.color}` : '';
      console.log(`${r.name || '(unnamed)'}: ${match} → ${accts}${bucket}${color}`);
    }
    return;
  }

  if (sub === 'add') {
    const name = args[2] && !args[2].startsWith('--') ? args[2] : null;
    const match = splitList(argValue('--match'));
    const accounts = splitList(argValue('--accounts'));
    const bucket = argValue('--bucket');
    const color = argValue('--color');
    if (!name || !match.length) {
      console.error(ROUTE_USAGE);
      process.exit(1);
    }
    const { route, updated, unknownAccounts } = applyOrExit(() => upsertRoute(config, { name, match, accounts, bucket, color }));
    for (const a of unknownAccounts) console.error(`Warning: no account named "${a}" (yet)`);
    console.log(`${updated ? 'Updated' : 'Added'} route "${route.name}"`);
    await saveConfig(config);
    await notifyRunningServer(config);
    return;
  }

  if (sub === 'rm' || sub === 'remove' || sub === 'delete') {
    const name = args[2];
    applyOrExit(() => removeRoute(config, name));
    await saveConfig(config);
    await notifyRunningServer(config);
    console.log(`Removed route "${name}"`);
    return;
  }

  console.error(ROUTE_USAGE);
  process.exit(1);
}

// ── priority ────────────────────────────────────────────────

async function priorityCommand() {
  const config = await loadOrCreateConfig();
  const name = args[1];

  if (!name) {
    console.error('Usage: aipool priority <account-name|email> <n> [--org <name|uuid>]');
    console.error('       aipool priority <account-name|email> --first | --last');
    console.error('Lower priority is preferred for rotation (default 0).');
    process.exit(1);
  }

  const account = resolveAccount(config.accounts, name, argValue('--org'));
  if (!account) {
    console.error(`Account "${name}" not found`);
    process.exit(1);
  }

  const priorities = config.accounts.map(a => a.priority || 0);
  let priority;
  if (args.includes('--first')) {
    priority = Math.min(0, ...priorities) - 1;
  } else if (args.includes('--last')) {
    priority = Math.max(0, ...priorities) + 1;
  } else {
    // Accept the integer in any position (e.g. after --org) — first int-looking token.
    const numTok = args.slice(2).find(t => /^-?\d+$/.test(t));
    priority = numTok != null ? parseInt(numTok, 10) : NaN;
    if (Number.isNaN(priority)) {
      console.error('Provide an integer priority, or --first / --last.');
      process.exit(1);
    }
  }

  account.priority = priority;
  await saveConfig(config);
  console.log(`Set priority of "${account.name}" to ${priority} (lower = preferred)`);
  await notifyRunningServer(config);
}

// ── credits ─────────────────────────────────────────────────

/**
 * The running server's status rows by account name, or an empty map when no
 * server answers. The credit balance and the weekly reset live there; the
 * answer lives in config.
 * @param {Record<string, any>} config
 * @returns {Promise<Map<string, Record<string, any>>>}
 */
async function liveAccountRows(config) {
  /** @type {Map<string, Record<string, any>>} */
  const live = new Map();
  try {
    const res = await fetch(`http://localhost:${config.proxy.port}/aipool/status`, {
      headers: { 'x-api-key': config.proxy.apiKey },
      signal: AbortSignal.timeout(5_000),
    });
    const data = await res.json();
    for (const a of data.accounts || []) live.set(a.name, a);
  } catch { /* server not running */ }
  return live;
}

/** "in 4d2h" for a future ms epoch, for the credits listing. */
function untilText(/** @type {number} */ until) {
  const ms = until - Date.now();
  const hours = Math.max(0, Math.round(ms / 3_600_000));
  return hours >= 24 ? `in ${Math.floor(hours / 24)}d${hours % 24}h` : `in ${hours}h`;
}

async function creditsCommand() {
  const config = await loadOrCreateConfig();
  const sub = args[1];
  const codexAccounts = config.accounts.filter((/** @type {Record<string, any>} */ a) => providerOf(a) === 'codex');

  if (!sub || sub === 'list' || sub === 'status') {
    if (!codexAccounts.length) { console.log('No Codex accounts configured.'); return; }
    const live = await liveAccountRows(config);
    for (const account of codexAccounts) {
      const row = live.get(account.name);
      // The server's answer has already lapsed at a passed weekly reset; with
      // no server, apply the same rule to what config holds.
      const until = Number(account.useCreditsUntil);
      const lapsed = Number.isFinite(until) && until > 0 && Date.now() >= until;
      const answer = row ? row.useCredits : (lapsed ? null : account.useCredits);
      const setting = answer === true ? 'on' : answer === false ? 'off' : 'not asked yet';
      const parts = [`credits ${setting}${answer != null && Number.isFinite(until) && until > 0 ? ` until the weekly reset (${untilText(until)})` : ''}`];
      if (row?.quota?.credits) parts.push(creditsLeftText(row.quota));
      if (row?.onCredits) parts.push('spending now');
      else if (row?.onPlanRemainder) parts.push('using the rest of its plan');
      else if (row?.creditsQuestion) parts.push('plan limit reached — waiting for your answer');
      const resets = row ? resetCreditsAside(row.quota) : '';
      if (resets) parts.push(resets);
      console.log(`${account.name}: ${parts.join(' · ')}`);
    }
    return;
  }

  if (sub !== 'on' && sub !== 'off') {
    console.error(CREDITS_USAGE);
    process.exit(1);
  }

  const name = args[2] && !args[2].startsWith('--') ? args[2] : null;
  let targets = codexAccounts;
  if (name) {
    const account = resolveAccount(codexAccounts, name, argValue('--org'));
    if (!account) {
      console.error(`No Codex account matches "${name}"`);
      process.exit(1);
    }
    targets = [account];
  }
  if (!targets.length) {
    console.error('No Codex accounts configured.');
    process.exit(1);
  }

  // An explicit choice stands until changed. Expiring it at a weekly reset
  // silently stops the next conversation that needs credits. Clear any
  // deadline left by an older version of this command.
  for (const account of targets) {
    account.useCredits = sub === 'on';
    delete account.useCreditsUntil;
  }
  await saveConfig(config);
  for (const account of targets) {
    console.log(sub === 'on'
      ? `"${account.name}" automatically serves on purchased credits once its plan is spent, until you run aipool credits off.`
      : `"${account.name}" stops when its plan is spent, until you run aipool credits on.`);
  }
  await notifyRunningServer(config);
}

// ── artifacts ───────────────────────────────────────────────

// Which account artifacts are published under. One fixed account, never the
// one rotation is on: the default is the account Claude Code itself is logged
// in to, and this names a pool account to use instead.
async function artifactsCommand() {
  const config = await loadOrCreateConfig();
  const sub = args[1] && !args[1].startsWith('--') ? args[1] : null;
  const eligible = config.accounts.filter((/** @type {Record<string, any>} */ a) => canPublishArtifacts(a));

  if (!sub || sub === 'status' || sub === 'show') {
    // The running server knows two things the config does not: whether the
    // account set still resolves, and who the clients are logged in as.
    /** @type {Record<string, any>|null} */
    let live = null;
    try {
      const res = await fetch(`http://localhost:${config.proxy.port}/aipool/status`, {
        headers: { 'x-api-key': config.proxy.apiKey },
        signal: AbortSignal.timeout(5_000),
      });
      live = (await res.json())?.artifacts || null;
    } catch { /* server not running */ }
    const setting = typeof config.artifactAccount === 'string' && config.artifactAccount ? config.artifactAccount : null;
    if (setting) {
      console.log(`Artifacts are published under "${setting}" (set).`);
      if (live?.problem && live.setting === setting) {
        console.log(`  But "${setting}" ${live.problem}, so they are going out under the Claude Code login instead.`);
      }
    } else {
      const names = (live?.logins || []).map((/** @type {any} */ l) => l?.name || 'an account that is not in this pool');
      console.log('Artifacts are published under the account Claude Code is logged in to (the default).');
      if (names.length) console.log(`  Right now that is: ${[...new Set(names)].join(', ')}`);
      else if (live) console.log('  The running server has not seen a Claude Code request yet, so it cannot name it.');
    }
    console.log('A link opens only in a browser signed in to that same account.');
    if (eligible.length) {
      console.log('\nAccounts you can set:');
      for (const a of eligible) console.log(`  ${a.name}`);
    }
    console.log(`\n${ARTIFACTS_USAGE}`);
    return;
  }

  if (sub === 'reset' || sub === 'default') {
    const changed = setArtifactAccount(config, null);
    if (changed) await saveConfig(config);
    console.log('Artifacts are published under the account Claude Code is logged in to (the default).');
    await notifyRunningServer(config);
    return;
  }

  const account = resolveAccount(eligible, sub, argValue('--org'));
  if (!account) {
    // Said apart from "no such account": naming a Codex account or an API key
    // is a different mistake from a typo, and has a different fix.
    const other = matchAccounts(config.accounts, sub, argValue('--org'))[0];
    console.error(other
      ? `"${other.name}" cannot hold artifacts: only a Claude subscription login can.`
      : `No account matches "${sub}".`);
    if (eligible.length) console.error(`Accounts you can set: ${eligible.map((/** @type {any} */ a) => a.name).join(', ')}`);
    process.exit(1);
  }
  const changed = applyOrExit(() => setArtifactAccount(config, account));
  if (changed) await saveConfig(config);
  console.log(`Artifacts are now published under "${account.name}".`);
  console.log('Open their links in a browser signed in to that account. Ones already published stay where they are.');
  await notifyRunningServer(config);
}

// ── enable / disable ────────────────────────────────────────

async function setDisabledCommand(disabled) {
  const config = await loadOrCreateConfig();
  const name = args[1];
  const verb = disabled ? 'disable' : 'enable';

  if (!name) {
    console.error(`Usage: aipool ${verb} <account-name|email> [--org <name|uuid>]`);
    process.exit(1);
  }

  const account = resolveAccount(config.accounts, name, argValue('--org'));
  if (!account) {
    console.error(`Account "${name}" not found`);
    process.exit(1);
  }

  if (disabled) {
    account.disabled = true;
  } else {
    delete account.disabled;
  }
  await saveConfig(config);
  console.log(`${disabled ? 'Disabled' : 'Enabled'} account "${account.name}"`);
  await notifyRunningServer(config);
}

// ── help ────────────────────────────────────────────────────

function showHelp() {
  console.log(`AIPool - Multi-account Claude proxy

Usage: aipool [command] [options]

Commands:
  server              Start the proxy server (default; --headless to skip the TUI)
  import              Import credentials from Claude Code
  login               OAuth login via browser
  login codex         Sign in to Codex via browser (alias for login --codex)
  login --token       OAuth login via copy/paste (no local callback; for headless/remote)
  login --api         Add an API key account
  env [--mitm|--no-mitm]
                      Print export lines to point Claude Code at the proxy, for
                      'eval "$(aipool env)"'. MITM forward-proxy unless the
                      config's defaultClientMode is "base-url"; a flag decides
                      per call. Handy for agent multiplexers that spawn claude
                      themselves instead of via 'aipool run'
  run [--no-mitm] [--auto-fallback] [-- args...]
                      Run Claude Code through the proxy (errors if it's down,
                      unless --auto-fallback launches claude directly instead).
                      Routes via an HTTPS forward proxy + local CA by default, so
                      even hardcoded api.anthropic.com endpoints are intercepted;
                      --no-mitm uses base-URL routing only. Set TC_ACCT to pin
                      the session to one account (see Environment below).
                      Passes --dangerously-skip-permissions unless the config
                      sets skipPermissions: false or args pick --permission-mode
  alias               Print a shell alias so plain 'claude' routes via the proxy
                      (--install to write it to your shell rc; --uninstall to remove)
  service <sub>       Run the proxy as a user service that starts at login and
                      restarts on its own: install | uninstall | restart |
                      status | print
                      (LaunchAgent on macOS, systemd --user unit on Linux;
                      'print' writes the unit to stdout without touching anything)
  restart             Restart the installed service (same as 'service restart')
  status [-v|--json]  Refresh account quotas and show status; --cached skips
                      upstream reads. -v shows the full per-account breakdown;
                      --json prints the same data for scripts
                      Use --color=always|never to control ANSI colors
  attach              Open the live dashboard against a running server; s
                      switches account, R reloads config, q leaves it running
  dashboard           Open the web dashboard of a running server in the browser
  accounts            List configured accounts
  switch [NAME]       Make the running server prefer one account (as 's' in the
                      TUI does); with no NAME, list accounts and mark the current
  remove <name>       Remove an account (by name or email; --org to disambiguate)
  disable <name>      Temporarily exclude an account from rotation
  enable <name>       Re-enable a disabled account (also clears a stuck error)
  priority <name> <n> Set rotation priority (lower = preferred; --first/--last)
  route [list|add|rm] Per-model routing: pin model globs to specific accounts
                      (add <name> --match "<glob>" [--accounts "<name>"] [--bucket <b>])
  credits [on|off]    Codex: keep serving on purchased credits past the plan
                      limit (on), or stop there (off); no argument shows them
  artifacts [NAME|reset]
                      Which account artifacts are published under. Default: the
                      account Claude Code is logged in to. NAME publishes them
                      under that pool account instead; no argument shows it
  threshold [pct]     Utilization at which rotation leaves an account (1-100);
                      per bucket with 'unified7d=90', and '=default' drops one
  distribute [on|off|adaptive]
                      Spread new sessions across equal-priority accounts, each
                      pinned to its own for cache reuse (on by default);
                      'adaptive' spreads by remaining weekly credit and load
  expiry [on|off]     Use the earliest weekly reset until the switch threshold
                      (default). Add --tolerance N to rank by quota left per hour.
                      No argument shows the current spend order.
  prefer [NAME|auto]  Choose, per platform, the account new sessions go to
                      first. No argument lists Auto and the accounts under
                      each platform: space marks one, Apply saves. It holds
                      while that account can serve; past its limit the routing
                      mode decides again. 'auto [claude|codex]' clears the
                      choice. Running sessions are not moved
  probe [off|secs]    Opt-in background quota refresh for idle accounts
                      (off by default; reads usage endpoint, spends no quota)
  warmup [off|secs]   Opt-in: keep idle accounts' 5h timers running by sending
                      a minimal claude request to each (spends a little quota)
  warmup reset HH:MM --timezone Area/City
                      Schedule daily warm-up for a target reset in an IANA zone
  warmup rolling HH:MM --timezone Area/City
                      Anchor a continuous five-hour reset cadence in an IANA zone
  peer <sub>          Message between the Claude Code and Codex sessions on this
                      machine: list | send <session> <text> [--wait] | read |
                      wait | whoami | name <thread> <name> | install | uninstall |
                      sweep
                      ('install' adds the hook that wakes Claude sessions)
  retry [on|off|status]
                      Resume a Claude connection failure once per user request
                      (opt-in; installs Claude Code hooks)
  api <path>          Call an API endpoint with account credentials
  update              Check npm for a newer aipool and install it
  version             Print the installed version
  help                Show this help

Options:
  --name NAME         Set account name (import/login)
  --org NAME|UUID     Disambiguate when an email spans multiple orgs (remove/priority/api)
  --from PATH         Credentials path (import, default: ~/.claude/.credentials.json;
                      on macOS the default falls back to the Keychain)
  --json JSON         Import from inline JSON (import), e.g.:
                      --json '{"accessToken":"...","refreshToken":"...","expiresAt":1234}'
  --log-to DIR        Log requests/responses to DIR (server, one file per request)
  --activity-log FILE Append TUI activity lines to FILE (server; works in headless mode too)
  --headless          Run the server without the interactive TUI (for backgrounding)
  --no-mitm           (run) skip the forward proxy; route via ANTHROPIC_BASE_URL only
  --auto-fallback     (run) if the proxy is down, launch claude directly instead
                      of erroring out (bypasses the proxy: no rotation)

Environment:
  TC_ACCT             Pin a session to ONE account, bypassing rotation. Works in
                      both modes. Accepts accountUuid, orgUuid,
                      accountUuid/orgUuid, or a display name/email:
                        TC_ACCT=me@example.com aipool run
                      Prefer a UUID for anything scripted: display names are
                      rewritten when an email gains a second org. Read by 'run'
                      and 'env', then removed from the environment so it never
                      reaches claude or the tools it spawns. An unknown account
                      is refused rather than silently rotated.
  AIPOOL_CONFIG   Path to the config file (default below)
  AIPOOL_DISABLE_AUTOUPDATE=1
                      Skip the background self-update check

The server always accepts both base-URL and proxy/CONNECT clients, so instances
launched with and without --no-mitm can share one server.

A running server re-syncs accounts from config on POST /aipool/reload
(local only). add/login/enable/disable/priority trigger it automatically.
POST /aipool/switch {"account": "<name>"} makes one account the preferred
one, which is what 'aipool switch' calls.

MCP endpoint (off by default). With "proxy": { "mcp": "read" } the server
serves its status, quota and settings as MCP tools at /aipool/mcp; "full"
adds the tools that change them (switch, enable/disable, priority, remove,
threshold, distribute, probe, warmup, routes, blocked models, client mode).
Connect Claude Code with:
  claude mcp add --transport http aipool http://localhost:3456/aipool/mcp
Same gates as the other /aipool/ routes. A named client key is served
read-only even in "full" mode: the write tools answer to the shared proxy key
and to local callers. With no proxy key configured, only local callers are served.

Upstream proxy. On a host with no direct route to the internet, set
"upstreamProxy": "http://user:pass@host:3128" (or just "host:3128") and every
outbound connection — request forwarding, OAuth login, token refresh, profile
and usage — is CONNECT-tunneled through it, TLS end to end. HTTPS_PROXY /
ALL_PROXY are honored when the config says nothing, NO_PROXY exempts hosts, and
"upstreamProxy": false ignores the environment entirely. Settable live in the
TUI settings screen. Distinct from "proxy" (the local port Claude Code talks to)
and from sx.org (a specific residential-egress provider with its own policy).

Egress pin (opt-in, off unless configured). Set "egress": { "pin": "auto" } to
hold requests whenever the exit IP is not the pinned one — a VPN that dropped
mid-session otherwise sends the request from an unexpected region, and upstream
answers 403, which Claude Code reports as a dead session and demands a re-login.
"auto" pins whatever address the server sees first; an explicit IP (or a list of
them) pins those. Held requests wait up to holdSeconds (default 120), then get a
503. See config.example.json.

A global npm install self-updates in the background (checked once/day, applied
on the next launch). Disable with AIPOOL_DISABLE_AUTOUPDATE=1 or
"autoUpdate": false in the config.

Config: ${getConfigPath()}
Crash log: ${getCrashLogPath()} (server; written when the process dies unexpectedly)
`);
}

// ── shared account upsert ────────────────────────────────────

/** Short human label for an account's organization, for disambiguating names. */
function orgLabel(a) {
  return a.orgName || (a.orgUuid ? a.orgUuid.slice(0, 8) : 'org');
}

async function upsertOAuthAccount(name, creds, source = 'unknown') {
  // Fetch profile to auto-name and deduplicate by account+org identity.
  const userNamed = !!name;
  const profile = await fetchProfile(creds.accessToken);
  const profileOk = profile && !profile.error;

  if (!canUpsertOAuthAccount(profile, userNamed)) {
    console.error(`Could not identify OAuth account — ${profile?.error || 'profile unavailable'}`);
    console.error('Retry with valid credentials, or pass --name to add the account without profile detection.');
    process.exit(1);
  }

  if (!profileOk) {
    console.error(`Warning: importing named account without profile detection — ${profile?.error || 'profile unavailable'}`);
  }
  if (!name && profile?.email) {
    name = profile.email;
    const tier = profile.hasClaudeMax ? 'Max' : profile.hasClaudePro ? 'Pro' : null;
    if (tier) console.log(`Detected Claude ${tier} account: ${profile.email}`);
  }
  // The login or import that produced `creds` ran between the caller's config
  // load and this save — a browser flow can take minutes — and a running server
  // may have rotated another account's refresh token on disk meanwhile. Saving
  // a copy loaded before that would put the dead token back, and the account
  // would fail on its next restart. So the whole upsert runs against a fresh
  // read of the file: only this account's row (and, in the multi-org case, the
  // display name of its namesakes) changes; every other row stays as it is on
  // disk.
  const config = await atomicConfigUpdate(config => {
    if (!name) {
      const n = config.accounts.filter(a => a.name.startsWith('account-')).length + 1;
      name = `account-${n}`;
    }

    const account = {
      name,
      type: 'oauth',
      source,
      ...oauthIdentityFields(profile),
      organizationType: profile?.organizationType || null,
      rateLimitTier: profile?.rateLimitTier || creds.rateLimitTier || null,
      seatTier: profile?.seatTier || null,
      hasClaudeMax: profile?.hasClaudeMax ?? null,
      hasClaudePro: profile?.hasClaudePro ?? null,
      ...(profile?.subscriptionCreatedAt && { subscriptionCreatedAt: profile.subscriptionCreatedAt }),
      accessToken: creds.accessToken,
      refreshToken: creds.refreshToken,
      expiresAt: creds.expiresAt,
    };

    // Deduplicate by account+org identity (same email in a different org is a
    // distinct account), then by name — but only where the name is not standing in
    // for a different account+org, which is exactly the multi-org case below.
    const idx = findUpsertTarget(config.accounts, account);

    if (idx >= 0) {
      // Same account+org: refresh credentials and org info, but keep the existing
      // display name, entry id, and any disk-only fields (e.g. importFrom).
      const prev = config.accounts[idx];
      config.accounts[idx] = updateAccountEntry(prev, account);
      console.log(`Updated account "${prev.name}"`);
    } else {
      // New org for this person: if another entry shares the accountUuid, the bare
      // email name would collide — disambiguate both with " (org)".
      if (!userNamed && account.accountUuid) {
        const collisions = config.accounts.filter(
          a => a.accountUuid === account.accountUuid && !sameIdentity(a, account)
        );
        if (collisions.length > 0) {
          for (const c of collisions) {
            if (!c.name.includes(' (')) c.name = `${c.name} (${orgLabel(c)})`;
          }
          account.name = `${name} (${orgLabel(account)})`;
        }
      }
      config.accounts.push(account);
      console.log(`Added account "${account.name}"`);
    }
  });
  console.log(`Saved to ${getConfigPath()}`);
  await notifyRunningServer(config);
}

// ── config sync helpers ─────────────────────────────────────

/**
 * Find the config entry a running account came from, by entry id only; -1 when
 * no row carries its id.
 *
 * There is deliberately no identity fallback (mirroring syncRefreshedTokens).
 * sameIdentity is not one-to-one: it compares organization only when BOTH
 * records carry one and falls back to the name otherwise, so for one person
 * holding accounts in two organizations — the case the identity module exists
 * for — both rows match and the first one wins. Resolving a token write that way
 * records one account's refresh-token family against another account's row
 * (#203), and on a fleet holding other people's accounts that is a credential
 * crossing. A -1 means the write is skipped: an account the file no longer
 * describes has no row of its own, and any row picked for it would be another
 * account's.
 *
 * The id is exact and survives the refresh that rewrites the credential. A file
 * written before the field existed gets its ids persisted at startup
 * (persistMintedAccountIds), so the in-memory ids are the on-disk ids.
 */
function findConfigAccount(diskConfig, account) {
  if (!account?.id) return -1;
  return diskConfig.accounts.findIndex(a => a?.id === account.id);
}

/**
 * Persist the entry ids loadConfig just minted, if the file did not carry them.
 *
 * Every later token write pairs its row by id and re-reads the file to do it. A
 * config written before the field existed has ids in memory only, and the
 * re-read would mint a second, different set — nothing would pair until the
 * next start, and refreshed tokens would never reach disk. One save up front
 * makes the in-memory ids the on-disk ids. A file that already carries a
 * complete, unique set is left alone.
 */
async function persistMintedAccountIds(config) {
  let raw;
  try {
    raw = JSON.parse(await readFile(getConfigPath(), 'utf-8'));
  } catch {
    return; // nothing on disk to reconcile with (or unreadable — the next save will tell)
  }
  const ids = (Array.isArray(raw?.accounts) ? raw.accounts : []).map(a => a?.id);
  const complete = ids.every(id => typeof id === 'string' && id !== '') && new Set(ids).size === ids.length;
  if (!complete) await saveConfig(config);
}

// ── helpers ─────────────────────────────────────────────────

// Is `url` a /tc-acct/<name> account pin aimed at OUR proxy? Parsed rather than
// prefix-matched so every local spelling counts (localhost, 127.0.0.1, [::1]),
// while a pin URL for a different host/port is not ours to honour.
function isLocalAccountPin(url, port) {
  if (!url) return false;
  let u;
  try { u = new URL(url); } catch { return false; }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  // An omitted port means the scheme default, which still matches a proxy that
  // happens to run on 80/443.
  const urlPort = u.port || (u.protocol === 'https:' ? '443' : '80');
  return isLocal && urlPort === String(port) && u.pathname.startsWith('/tc-acct/');
}

function argValue(flag) {
  const i = args.indexOf(flag);
  return (i >= 0 && args[i + 1]) ? args[i + 1] : null;
}

/**
 * Apply a settings change, exiting with its message when the change is refused.
 * @template T
 * @param {() => T} change
 * @returns {T}
 */
function applyOrExit(change) {
  try {
    return change();
  } catch (err) {
    if (!(err instanceof ConfigOpError)) throw err;
    console.error(err.message);
    process.exit(1);
  }
}

// Keep the terminal title in sync with the active account (e.g. "aipool 2/4
// work") so a backgrounded or tabbed `aipool server` is glanceable. TTY-only
// — never emit escapes into a pipe, a `--log-to` redirect, or a systemd journal;
// opt out entirely with AIPOOL_NO_TITLE. Polls (rather than hooking every
// currentIndex mutation) and writes only when the title actually changes.
// Returns an idempotent stop() that restores the shell's previous title.
function startTerminalTitleUpdater(accountManager) {
  const out = process.stdout;
  if (!out.isTTY || process.env.AIPOOL_NO_TITLE) return () => {};

  let last = null;
  const render = () => {
    const total = accountManager.accounts.length;
    const index = Math.min(accountManager.currentIndex || 0, Math.max(0, total - 1));
    const name = accountManager.accounts[index]?.name || null;
    const title = formatTerminalTitle({ index, total, name });
    if (title !== last) { last = title; out.write(titleSequence(title)); }
  };

  out.write(TITLE_STACK_PUSH); // save whatever title the shell had
  render();
  const timer = setInterval(render, 2000);
  timer.unref?.();

  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    try { out.write(TITLE_STACK_POP); } catch { /* terminal gone */ }
  };
  process.on('exit', stop); // backstop for exits that bypass shutdown()
  return stop;
}

// Best-effort: tell a running server (if any) to re-sync accounts from config so
// CLI changes take effect without a restart. A closed local port refuses the
// connection immediately, so this is a no-op (and near-instant) when nothing is
// running. Reload picks up new accounts, credential, priority, and enable/disable
// changes, plus eventLogging and blockedModels edits; account removals still
// need a restart.
async function notifyRunningServer(config) {
  const port = config?.proxy?.port;
  if (!port) return;
  try {
    const res = await fetch(`http://localhost:${port}/aipool/reload`, {
      method: 'POST',
      headers: { 'x-api-key': config.proxy?.apiKey || '' },
    });
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      console.log(`Reloaded running server${data.added ? ` (+${data.added} new account)` : ''}.`);
    }
  } catch { /* no server running — nothing to notify */ }
}

// Quick liveness probe: is something listening on the local proxy port?
// A successful TCP connect is enough (the proxy is local). Times out fast so a
// down proxy doesn't add noticeable latency to `claude` launches via the alias.
function isProxyUp(port, timeout = 600) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = up => { socket.destroy(); resolve(up); };
    socket.setTimeout(timeout);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => resolve(false));
  });
}

function handleServerListenError(err, port) {
  if (err.code === 'EADDRINUSE') {
    console.error(`[AIPool] Port ${port} is already in use.`);
    console.error('Another AIPool proxy may already be running.');
    console.error('Check the existing server with: aipool status');
    console.error(`Find the listener with: lsof -nP -iTCP:${port} -sTCP:LISTEN`);
  } else if (err.code === 'EACCES') {
    console.error(`[AIPool] Permission denied while listening on port ${port}.`);
    console.error('Choose a non-privileged port in the AIPool config.');
  } else {
    console.error(`[AIPool] Failed to listen on port ${port}: ${err.message}`);
  }
  process.exit(1);
}
