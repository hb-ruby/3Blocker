/**
 * 3Blocker Background Script
 * Intercepts top-level page requests via blocking webRequest.onBeforeRequest and enforces the
 * precedence: user allowlist > main blocklist > user custom blocks.
 * The main blocklist is HaGeZi's NSFW list: a copy is bundled (lists/hagezi-nsfw.txt) and a fresh
 * one is downloaded weekly (alarm), replacing it even if it is smaller.
 *
 * Firefox runs MV3 backgrounds as event pages that are unloaded when idle. Every event listener
 * is therefore registered synchronously at the top level (so Firefox can wake us for it), and
 * anything that needs the lists waits on `backgroundReady` first.
 */

const REFRESH_ALARM = "refresh-main-list";

// After removal, Firefox opens this page (set at the top level so every start re-registers it)
if (typeof browser !== "undefined" && browser.runtime && browser.runtime.setUninstallURL) {
  browser.runtime.setUninstallURL(BlocklistCore.UNINSTALL_URL).catch((err) => {
    console.warn("Could not set the uninstall page:", err);
  });
}

// In-memory runtime state
let activeBlocklistSet = new Set();
let userAllowlist = new Set();
let userCustomBlocks = new Set();
let blocklistMeta = null;

// Initialize on background startup (and on every wake-up after Firefox unloads the event page)
const backgroundReady = initBackground().catch((err) => {
  console.error("Failed to initialize 3Blocker background:", err);
});

async function initBackground() {
  console.log("3Blocker background initializing...");

  // 1. Load user rules from storage
  await loadUserRules();

  // Listen for storage changes to keep user rules in sync
  if (typeof browser !== "undefined" && browser.storage && browser.storage.onChanged) {
    browser.storage.onChanged.addListener((changes, area) => {
      if (area === "local") {
        if (changes.user_allowlist) {
          userAllowlist = new Set(changes.user_allowlist.newValue || []);
        }
        if (changes.user_custom_blocks) {
          userCustomBlocks = new Set(changes.user_custom_blocks.newValue || []);
        }
      }
    });
  }

  // 2. Load the main blocklist from the IndexedDB cache. After an install or update (the cache
  //    was last checked by another extension version), use the bundled copy instead if it is newer
  //    than the cached one, or if there is no usable cache (e.g. an older version's list).
  try {
    const loaded = await BlocklistDB.loadActiveBlocklist();
    const meta = loaded.meta || {};
    const usable = loaded.domains && loaded.domains.size > 0 && (meta.source === "bundled" || meta.source === "fetched");

    if (usable && meta.extVersion === extensionVersion()) {
      useCached(loaded);
    } else if (usable) {
      const bundled = await readBundledList();
      if (bundled && BlocklistCore.compareListVersions(bundled.header.version, meta.listVersion) > 0) {
        await saveMainList(bundled, "bundled");
      } else {
        blocklistMeta = await BlocklistDB.setMetadata({ extVersion: extensionVersion() });
        useCached(loaded);
      }
    } else {
      await loadBundledBlocklist();
    }
  } catch (dbErr) {
    console.warn("Could not load from IndexedDB, loading bundled list:", dbErr);
    await loadBundledBlocklist();
  }

  // 3. Make sure the weekly download is scheduled (alarms don't always survive a browser restart)
  try {
    await ensureRefreshAlarm();
  } catch (alarmErr) {
    console.warn("Could not schedule the main list download:", alarmErr);
  }
}

function useCached(loaded) {
  blocklistMeta = loaded.meta;
  activeBlocklistSet = loaded.domains;
  console.log(`Loaded ${activeBlocklistSet.size} domains from IndexedDB cache.`);
}

function extensionVersion() {
  return (typeof browser !== "undefined" && browser.runtime && browser.runtime.getManifest)
    ? browser.runtime.getManifest().version
    : "dev";
}

// Read and check the bundled list; null if that fails
async function readBundledList() {
  try {
    const response = await fetch(browser.runtime.getURL(BlocklistCore.MAIN_LIST_BUNDLED));
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const result = BlocklistCore.validateMainList(await response.text());
    if (!result.valid) throw new Error(result.error);
    return result;
  } catch (err) {
    console.error("Critical: Could not read the bundled blocklist:", err);
    return null;
  }
}

/**
 * Load the bundled main blocklist and cache it in IndexedDB.
 */
async function loadBundledBlocklist() {
  const bundled = await readBundledList();
  if (bundled) await saveMainList(bundled, "bundled");
}

// Store a checked list ({ domains, header }) in IndexedDB and make it the active one
async function saveMainList(list, source) {
  blocklistMeta = await BlocklistDB.saveBlocklistAtomic(list.domains, {
    source,
    listVersion: list.header.version || null,
    listModified: list.header.modified || null,
    extVersion: extensionVersion()
  });
  activeBlocklistSet = new Set(list.domains);
  console.log(`Loaded ${source} blocklist with ${activeBlocklistSet.size} domains.`);
}

/**
 * Weekly download of the main list. The status (last success, last error, added/removed counts)
 * lives in storage.local so the options page can show it and follow changes.
 */
async function getListStatus() {
  const data = await browser.storage.local.get(BlocklistCore.MAIN_LIST_STATUS_KEY);
  return data[BlocklistCore.MAIN_LIST_STATUS_KEY] || {};
}

async function scheduleRefresh(when) {
  await browser.alarms.create(REFRESH_ALARM, { when });
}

async function ensureRefreshAlarm() {
  if (!browser.alarms) return;
  if (await browser.alarms.get(REFRESH_ALARM)) return;
  const status = await getListStatus();
  const due = status.lastSuccessAt ? status.lastSuccessAt + BlocklistCore.MAIN_LIST_REFRESH_MS : 0;
  // Never sooner than a minute from now, so starting the browser doesn't wait on a download
  await scheduleRefresh(Math.max(Date.now() + 60 * 1000, due));
}

let refreshInFlight = null;

// One download at a time; the alarm and "Check now" share it
function refreshMainList() {
  if (!refreshInFlight) {
    refreshInFlight = downloadMainList().finally(() => { refreshInFlight = null; });
  }
  return refreshInFlight;
}

async function downloadMainList() {
  await backgroundReady;
  const attemptAt = Date.now();
  const errors = [];
  let list = null;

  for (const url of BlocklistCore.MAIN_LIST_URLS) {
    try {
      const response = await fetch(url, { cache: "no-store", credentials: "omit" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const result = BlocklistCore.validateMainList(await response.text());
      if (!result.valid) throw new Error(result.error);
      list = result;
      break;
    } catch (err) {
      errors.push(`${new URL(url).hostname}: ${err.message}`);
    }
  }

  const status = await getListStatus();
  status.lastAttemptAt = attemptAt;

  if (!list) {
    status.lastError = errors.join("; ");
    status.nextCheckAt = Date.now() + BlocklistCore.MAIN_LIST_RETRY_MS;
    await browser.storage.local.set({ [BlocklistCore.MAIN_LIST_STATUS_KEY]: status });
    await scheduleRefresh(status.nextCheckAt);
    return { success: false, error: status.lastError };
  }

  const previousCount = activeBlocklistSet.size;
  const diff = BlocklistCore.diffDomainLists(activeBlocklistSet, list.domains);
  await saveMainList(list, "fetched");

  Object.assign(status, {
    lastSuccessAt: Date.now(),
    lastError: null,
    added: diff.added,
    removed: diff.removed,
    previousCount,
    previousVersion: status.listVersion || null,
    count: list.domains.length,
    listVersion: list.header.version || null,
    listModified: list.header.modified || null,
    nextCheckAt: Date.now() + BlocklistCore.MAIN_LIST_REFRESH_MS
  });
  await browser.storage.local.set({ [BlocklistCore.MAIN_LIST_STATUS_KEY]: status });
  await scheduleRefresh(status.nextCheckAt);
  return { success: true, ...diff, count: list.domains.length };
}

if (typeof browser !== "undefined" && browser.alarms && browser.alarms.onAlarm) {
  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === REFRESH_ALARM) {
      refreshMainList().catch((err) => console.warn("Main list download failed:", err));
    }
  });
}

/**
 * Load user custom blocklist and allowlist.
 */
async function loadUserRules() {
  const rules = await BlocklistDB.getUserRules();
  userAllowlist = rules.allowlist;
  userCustomBlocks = rules.customBlocks;
}

/**
 * Request Interception & Redirection:
 * Checks top-level page requests against the Allowlist, Main Blocklist, and Custom Blocks (in that order).
 * If blocked, the request is redirected to the local blocked/blocked.html before anything is sent.
 * Firefox holds the request while this (async) blocking listener runs, including while a
 * suspended event page wakes up and reloads the lists.
 */
if (typeof browser !== "undefined" && browser.webRequest && browser.webRequest.onBeforeRequest) {
  browser.webRequest.onBeforeRequest.addListener(
    async (details) => {
      await backgroundReady;

      const check = checkUrl(details.url);
      if (check.blocked) {
        return { redirectUrl: blockedPageUrl(details.url, check.reason, check.matchedRule) };
      }
      return {};
    },
    { urls: ["http://*/*", "https://*/*"], types: ["main_frame"] },
    ["blocking"]
  );
}

/**
 * Single-page sites (e.g. Reddit) change the URL with history.pushState instead of
 * loading a new page, which onBeforeRequest never sees. Check those URL changes too.
 */
if (typeof browser !== "undefined" && browser.webNavigation && browser.webNavigation.onHistoryStateUpdated) {
  browser.webNavigation.onHistoryStateUpdated.addListener(
    async (details) => {
      if (details.frameId !== 0) return;
      await backgroundReady;

      const check = checkUrl(details.url);
      if (check.blocked) {
        try {
          await browser.tabs.update(details.tabId, { url: blockedPageUrl(details.url, check.reason, check.matchedRule) });
        } catch (tabErr) {
          console.warn("Could not redirect blocked tab:", tabErr);
        }
      }
    },
    { url: [{ schemes: ["http", "https"] }] }
  );
}

function checkUrl(url) {
  return BlocklistCore.checkUrlPrecedence(url, {
    allowlist: userAllowlist,
    customBlocks: userCustomBlocks,
    mainBlocklistSet: activeBlocklistSet
  });
}

function blockedPageUrl(targetUrl, reason, matchedRule) {
  return browser.runtime.getURL(
    `blocked/blocked.html?url=${encodeURIComponent(targetUrl)}&reason=${encodeURIComponent(reason)}&match=${encodeURIComponent(matchedRule || "")}`
  );
}

/**
 * Messaging API for the popup, options page and block page.
 */
if (typeof browser !== "undefined" && browser.runtime && browser.runtime.onMessage) {
  browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
    handleMessage(message).then(sendResponse).catch((err) => {
      sendResponse({ success: false, error: err.message });
    });
    return true; // Keep message channel open for async response
  });
}

async function handleMessage(message) {
  if (!message || !message.type) return { success: false, error: "Missing message type" };

  // After a wake-up the rule sets are empty until loaded; writing before then would
  // overwrite the user's stored rules.
  await backgroundReady;

  switch (message.type) {
    case "GET_STATUS": {
      const meta = blocklistMeta || await BlocklistDB.getMetadata();
      return {
        success: true,
        domainCount: activeBlocklistSet.size || (meta ? meta.domainCount : 0),
        source: meta.source || null,
        listVersion: meta.listVersion || null,
        listModified: meta.listModified || null,
        fetch: await getListStatus(),
        allowlistCount: userAllowlist.size,
        customBlocksCount: userCustomBlocks.size
      };
    }

    case "REFRESH_MAIN_LIST": {
      return refreshMainList();
    }

    case "CHECK_URL": {
      return { success: true, ...checkUrl(message.url) };
    }

    case "GET_USER_RULES": {
      return {
        success: true,
        allowlist: [...userAllowlist].sort(),
        customBlocks: [...userCustomBlocks].sort(),
        customBlockGrace: await customBlockGrace()
      };
    }

    case "ADD_CUSTOM_BLOCK": {
      const rule = BlocklistCore.normalizeRule(message.rule);
      if (!rule) return { success: false, error: "Not a valid rule" };
      // Only a rule that wasn't already there starts a grace period (re-adding doesn't reset it)
      const isNew = !userCustomBlocks.has(rule);
      userCustomBlocks.add(rule);
      // The allowlist wins over blocks, so drop the same rule there or the block would do nothing
      userAllowlist.delete(rule);
      await BlocklistDB.setUserRules(userAllowlist, userCustomBlocks);
      await syncRuleAddedTimes(isNew ? rule : null);
      const graceEnds = (await customBlockGrace())[rule] || null;
      return { success: true, rule, count: userCustomBlocks.size, graceUntil: graceEnds };
    }

    case "GET_CHALLENGE": {
      const prep = await prepareLoosening(message);
      if (prep.error) return { success: false, ...prep };
      return { success: true, action: prep.action, rule: prep.rule, target: prep.target, text: prep.text };
    }

    case "GET_UNBLOCK_LOG": {
      return { success: true, entries: (await BlocklistDB.getUnblockLog()).slice().reverse() };
    }

    // Loosening actions: need the challenge paragraph typed exactly, and a reason for the log
    case "REMOVE_CUSTOM_BLOCK":
    case "ADD_ALLOWLIST": {
      // Within the grace period after adding it, a custom block comes off freely (not logged)
      if (message.type === "REMOVE_CUSTOM_BLOCK" && typeof message.rule === "string") {
        const rule = message.rule.toLowerCase().trim();
        if (userCustomBlocks.has(rule) && (await customBlockGrace())[rule]) {
          userCustomBlocks.delete(rule);
          await BlocklistDB.setUserRules(userAllowlist, userCustomBlocks);
          await syncRuleAddedTimes(null);
          return { success: true, rule, count: userCustomBlocks.size, grace: true };
        }
      }
      const prep = await prepareLoosening({ ...message, action: message.type === "ADD_ALLOWLIST" ? "allow" : "unblock" });
      if (prep.error) return { success: false, ...prep };
      if (!BlocklistCore.challengeMatches(message.typed, prep.text)) {
        return { success: false, error: "The paragraph doesn't match. Type it out exactly.", challenge: prep.text };
      }
      const reason = BlocklistCore.cleanReason(message.reason);
      if (!reason) return { success: false, error: "Give a reason for the log.", reasonRequired: true };

      if (prep.action === "allow") {
        userAllowlist.add(prep.rule);
        // If rule was also in custom blocks, remove it to resolve conflict
        userCustomBlocks.delete(prep.rule);
      } else {
        userCustomBlocks.delete(prep.rule);
      }
      await BlocklistDB.setUserRules(userAllowlist, userCustomBlocks);
      await syncRuleAddedTimes(null);
      const entry = { at: Date.now(), action: prep.action, rule: prep.rule, reason };
      if (prep.url) entry.url = prep.url;
      await BlocklistDB.appendUnblockLog(entry);
      return { success: true, rule: prep.rule, count: prep.action === "allow" ? userAllowlist.size : userCustomBlocks.size };
    }

    case "REMOVE_ALLOWLIST": {
      if (!message.rule) return { success: false, error: "Rule is required" };
      userAllowlist.delete(message.rule.toLowerCase().trim());
      await BlocklistDB.setUserRules(userAllowlist, userCustomBlocks);
      return { success: true, count: userAllowlist.size };
    }

    default:
      return { success: false, error: `Unknown message type: ${message.type}` };
  }
}

/**
 * Custom blocks still in their grace period (removable without the challenge).
 * @returns {Promise<Object<string, number>>} rule -> when the grace ends (ms)
 */
async function customBlockGrace(now = Date.now()) {
  const times = await BlocklistDB.getRuleAddedTimes();
  const grace = {};
  for (const rule of userCustomBlocks) {
    const until = BlocklistCore.graceUntil(times[rule], now);
    if (until) grace[rule] = until;
  }
  return grace;
}

/**
 * Keep the added-times of custom blocks still in their grace period, and start one for `added`.
 * Expired and removed rules drop out, so an old rule re-added while still present gets no grace.
 */
async function syncRuleAddedTimes(added) {
  const now = Date.now();
  const times = await BlocklistDB.getRuleAddedTimes();
  const next = {};
  for (const rule of userCustomBlocks) {
    if (BlocklistCore.graceUntil(times[rule], now)) next[rule] = times[rule];
  }
  if (added && userCustomBlocks.has(added)) next[added] = now;
  await BlocklistDB.setRuleAddedTimes(next);
}

/**
 * Work out what a loosening action would do and the paragraph it needs.
 * message: { action: "allow" | "unblock", rule, url? }. For "allow" from the block page, `url` is
 * the blocked page: the paragraph then names that full URL, if the rule really is what blocks it.
 * @returns {{ action, rule, target, text, url? } | { error }}
 */
async function prepareLoosening(message) {
  const action = message.action;
  let rule;
  let url = "";
  if (action === "allow") {
    rule = BlocklistCore.normalizeRule(message.rule);
    if (!rule) return { error: "Not a valid rule" };
    if (message.url) {
      const check = checkUrl(message.url);
      if (check.blocked && check.matchedRule === rule) {
        url = BlocklistCore.challengeTargetFromUrl(message.url);
      }
    }
  } else if (action === "unblock") {
    if (!message.rule) return { error: "Rule is required" };
    rule = message.rule.toLowerCase().trim();
    if (!userCustomBlocks.has(rule)) return { error: "That rule isn't on your blocklist." };
  } else {
    return { error: "Unknown action" };
  }
  const target = url || rule;
  const text = BlocklistCore.challengeText(target, await BlocklistDB.getChallengeParagraph());
  return url ? { action, rule, target, text, url } : { action, rule, target, text };
}
