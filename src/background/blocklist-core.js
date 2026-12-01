/**
 * 3Blocker Core Blocklist Engine
 * Handles parsing, validation, parent domain resolution and precedence rules.
 */
(function (global) {
  "use strict";

  // Main blocklist: HaGeZi's NSFW list (wildcard "onlydomains" format: one domain per line, each
  // also covering its subdomains). A copy is bundled in lists/; the background downloads a fresh one
  // weekly, trying each URL in turn. The list may shrink between downloads.
  const MAIN_LIST_HOMEPAGE = "https://github.com/hagezi/dns-blocklists";
  const MAIN_LIST_BUNDLED = "lists/hagezi-nsfw.txt";
  const MAIN_LIST_URLS = [
    "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/nsfw-onlydomains.txt",
    "https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/wildcard/nsfw-onlydomains.txt"
  ];
  const MAIN_LIST_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
  const MAIN_LIST_RETRY_MS = 6 * 60 * 60 * 1000;
  // storage.local: outcome of the downloads, shown on the options page
  const MAIN_LIST_STATUS_KEY = "main_list_status";

  // Page Firefox opens after 3Blocker is removed (docs/index.html on GitHub Pages).
  // No query string, so nothing about the user is sent.
  const UNINSTALL_URL = "https://hb-ruby.github.io/3Blocker/";

  // Hostname regex allowing standard domain labels: letters, digits, hyphens, underscores (used in subdomains)
  // Each label 1-63 chars, labels separated by dots, at least two labels (domain + TLD)
  const HOSTNAME_LABEL_REGEX = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;
  const IP_V4_REGEX = /^(?:\d{1,3}\.){3}\d{1,3}$/;

  /**
   * Validate if a string is a clean, valid internet hostname.
   * Disallows IP addresses and localhost as per specification.
   */
  function isValidHostname(str) {
    if (!str || typeof str !== "string") return false;
    if (str.length === 0 || str.length > 253) return false;
    if (str === "localhost" || str.endsWith(".localhost")) return false;
    if (IP_V4_REGEX.test(str)) return false;

    // Reject URLs with protocols or slashes or ports
    if (str.includes("/") || str.includes(":") || str.includes("?") || str.includes("@")) {
      return false;
    }

    const labels = str.split(".");
    // Must have at least two labels (e.g. domain.tld)
    if (labels.length < 2) return false;

    for (let i = 0; i < labels.length; i++) {
      const label = labels[i];
      if (!label || label.length > 63) return false;
      if (!HOSTNAME_LABEL_REGEX.test(label)) return false;
    }

    // Top-level domain (last label) should not be all-numeric
    const tld = labels[labels.length - 1];
    if (/^\d+$/.test(tld)) return false;

    return true;
  }

  /**
   * Parse plain text blocklist.
   * Format: plain text, one domain per line, '#' comments, no localhost/IP prefixes.
   * Trims whitespace, lowercases, skips comments & blank lines, validates hostnames, dedupes.
   *
   * @param {string} rawText
   * @returns {{ domains: string[], invalidLines: string[], stats: { total: number, comments: number, empty: number, valid: number, invalid: number } }}
   */
  function parseBlocklist(rawText) {
    if (typeof rawText !== "string") {
      throw new TypeError("parseBlocklist expects a string input");
    }

    const domainSet = new Set();
    const invalidLines = [];
    let comments = 0;
    let empty = 0;
    let total = 0;

    // Split on CRLF or LF
    const lines = rawText.split(/\r?\n/);
    total = lines.length;

    for (let i = 0; i < lines.length; i++) {
      let line = lines[i].trim().toLowerCase();

      if (line.length === 0) {
        empty++;
        continue;
      }

      if (line.startsWith("#")) {
        comments++;
        continue;
      }

      // Strip unwanted leading prefixes if encountered (e.g. 127.0.0.1 or 0.0.0.0)
      if (line.startsWith("127.0.0.1 ") || line.startsWith("0.0.0.0 ")) {
        line = line.replace(/^(?:127\.0\.0\.1|0\.0\.0\.0)\s+/, "").trim();
      }

      if (isValidHostname(line)) {
        domainSet.add(line);
      } else {
        if (invalidLines.length < 50) {
          invalidLines.push(line);
        }
      }
    }

    const validCount = domainSet.size;
    const invalidCount = total - empty - comments - validCount;

    return {
      domains: Array.from(domainSet),
      invalidLines,
      stats: {
        total,
        comments,
        empty,
        valid: validCount,
        invalid: Math.max(0, invalidCount)
      }
    };
  }

  /**
   * Validation before swap: reject a list that is empty or contains non-hostname junk
   * (e.g. an HTML error page or a high invalid line ratio). Shrinking is allowed.
   *
   * @param {{ domains: string[], stats: object }} parsedResult
   * @returns {{ valid: boolean, error: string | null }}
   */
  function validateBlocklistCandidate(parsedResult) {
    if (!parsedResult || !parsedResult.domains) {
      return { valid: false, error: "Candidate is missing domains data" };
    }

    const count = parsedResult.domains.length;

    // 1. Must not be empty
    if (count === 0) {
      return { valid: false, error: "Blocklist candidate is completely empty (0 valid domains)" };
    }

    // 2. Junk validation: check if non-empty, non-comment lines have excessive error rate
    const nonCommentTotal = parsedResult.stats.total - parsedResult.stats.empty - parsedResult.stats.comments;
    if (nonCommentTotal > 0) {
      const invalidRatio = parsedResult.stats.invalid / nonCommentTotal;
      // If > 2% of substantive lines are junk, or if invalid lines look like HTML tags
      if (invalidRatio > 0.02 && parsedResult.stats.invalid > 50) {
        return {
          valid: false,
          error: `Candidate contains excessive non-hostname junk (${(invalidRatio * 100).toFixed(2)}% invalid lines)`
        };
      }
    }

    // Quick check on invalid sample lines for HTML / 404 signatures
    if (parsedResult.invalidLines && parsedResult.invalidLines.length > 0) {
      for (const sample of parsedResult.invalidLines) {
        if (sample.includes("<!doctype") || sample.includes("<html") || sample.includes("<head") || sample.includes("404 not found")) {
          return { valid: false, error: "Candidate appears to be an HTML error page rather than a plain text blocklist" };
        }
      }
    }

    return { valid: true, error: null };
  }

  /**
   * Read the "# Key: value" header of a HaGeZi list.
   * @returns {{ title: string, version: string, modified: string|null, entries: number|null }}
   *   modified is an ISO date string; version looks like "2026.1127.0854.04"
   */
  function parseListHeader(rawText) {
    const header = { title: "", version: "", modified: null, entries: null };
    if (typeof rawText !== "string") return header;
    const lines = rawText.slice(0, 4000).split(/\r?\n/);
    for (const line of lines) {
      if (!line.startsWith("#")) {
        if (line.trim()) break;
        continue;
      }
      const m = line.match(/^#\s*([^:]+):\s*(.*)$/);
      if (!m) continue;
      const key = m[1].trim().toLowerCase();
      const value = m[2].trim();
      if (key === "title") header.title = value;
      else if (key === "version") header.version = value;
      else if (key === "number of entries") header.entries = /^\d+$/.test(value) ? Number(value) : null;
      else if (key === "last modified") {
        const t = Date.parse(value);
        header.modified = Number.isNaN(t) ? null : new Date(t).toISOString();
      }
    }
    return header;
  }

  /**
   * Compare two list versions ("2026.1127.0854.04") part by part as numbers.
   * A missing or empty version is older than any real one.
   * @returns {number} negative if a < b, 0 if equal, positive if a > b
   */
  function compareListVersions(a, b) {
    const pa = String(a || "").split(".").filter(Boolean).map(Number);
    const pb = String(b || "").split(".").filter(Boolean).map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const x = pa[i] || 0;
      const y = pb[i] || 0;
      if (x !== y) return x - y;
    }
    return 0;
  }

  /**
   * Parse and check a main list (downloaded or bundled): a HaGeZi NSFW header, clean domain lines,
   * and no fewer domains than the header announces (allowing 2% for lines we reject), so a cut-off
   * download is refused.
   * @returns {{ valid: true, domains: string[], header: object } | { valid: false, error: string }}
   */
  function validateMainList(rawText) {
    if (typeof rawText !== "string" || !rawText.trim()) return { valid: false, error: "Empty download" };
    const header = parseListHeader(rawText);
    if (!/hagezi/i.test(header.title) || !/nsfw/i.test(header.title)) {
      return { valid: false, error: "Not HaGeZi's NSFW list" };
    }
    const parsed = parseBlocklist(rawText);
    const check = validateBlocklistCandidate(parsed);
    if (!check.valid) return { valid: false, error: check.error };
    if (header.entries !== null && parsed.domains.length < header.entries * 0.98) {
      return { valid: false, error: `Incomplete list: ${parsed.domains.length} of ${header.entries} domains` };
    }
    return { valid: true, domains: parsed.domains, header };
  }

  /**
   * How many domains a new list adds and removes compared with the current one.
   * @param {Set<string>} oldSet
   * @param {string[]} newDomains
   * @returns {{ added: number, removed: number }}
   */
  function diffDomainLists(oldSet, newDomains) {
    const newSet = newDomains instanceof Set ? newDomains : new Set(newDomains || []);
    const old = oldSet instanceof Set ? oldSet : new Set(oldSet || []);
    let added = 0;
    for (const d of newSet) if (!old.has(d)) added++;
    let removed = 0;
    for (const d of old) if (!newSet.has(d)) removed++;
    return { added, removed };
  }

  /**
   * Break a hostname into itself and all parent domains.
   * e.g. "a.b.c.example.com" -> ["a.b.c.example.com", "b.c.example.com", "c.example.com", "example.com"]
   * Does not return single TLD labels (e.g. "com").
   *
   * @param {string} hostname
   * @returns {string[]}
   */
  function getParentDomains(hostname) {
    if (!hostname || typeof hostname !== "string") return [];
    const cleanHost = hostname.trim().toLowerCase();
    const parts = cleanHost.split(".");
    if (parts.length < 2) return [cleanHost];

    const results = [];
    for (let i = 0; i <= parts.length - 2; i++) {
      results.push(parts.slice(i).join("."));
    }
    return results;
  }

  /**
   * Safe URL parser that works in both standard browser WebExtension environments
   * and standalone JS runtimes (for automated testing).
   */
  function parseUrlParts(urlString) {
    if (!urlString || typeof urlString !== "string") return null;
    if (typeof URL !== "undefined") {
      try {
        const u = new URL(urlString);
        return {
          protocol: u.protocol,
          hostname: u.hostname.toLowerCase(),
          pathname: u.pathname || "/",
          search: u.search || ""
        };
      } catch (e) {
        return null;
      }
    }
    // Standalone fallback regex parser
    const match = urlString.match(/^([a-z0-9+.-]+:)\/\/([^/?#:]+)(?::\d+)?(\/[^?#]*)?(\?[^#]*)?/i);
    if (!match) return null;
    return {
      protocol: match[1].toLowerCase(),
      hostname: match[2].toLowerCase(),
      pathname: match[3] || "/",
      search: match[4] || ""
    };
  }

  /**
   * Clean up a rule typed or pasted by the user: lowercase, trim, drop a leading scheme
   * (`https://`) and a trailing `#fragment`. Returns null if nothing usable is left: empty,
   * containing whitespace, or with no `.` or `*` (a bare word like `com` can never match).
   *
   * @param {string} input
   * @returns {string|null}
   */
  function normalizeRule(input) {
    if (typeof input !== "string") return null;
    const rule = input.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/#.*$/, "");
    if (!rule || /\s/.test(rule) || !/[.*]/.test(rule)) return null;
    return rule;
  }

  /**
   * The two rules the popup offers for a tab's URL, or null if the page can't be blocked
   * (not http(s), or a host without a dot such as `localhost`).
   *   site: the host with a leading `www.` stripped, so `www.reddit.com` -> `reddit.com`
   *         (a host rule also covers every subdomain); other subdomains stay as they are.
   *   page: the exact `host/path?query` (query kept, fragment dropped).
   *
   * @param {string} urlString
   * @returns {{site: string, page: string}|null}
   */
  function popupRulesForUrl(urlString) {
    const u = parseUrlParts(urlString);
    if (!u || (u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname.includes(".")) return null;
    const host = u.hostname;
    const stripped = host.startsWith("www.") ? host.slice(4) : host;
    const site = normalizeRule(stripped.includes(".") ? stripped : host);
    const page = normalizeRule(`${host}${u.pathname}${u.search}`);
    return site && page ? { site, page } : null;
  }

  const wildcardCache = new Map();

  // "reddit.com*type=media*" -> /^reddit\.com.*type=media.*$/
  function wildcardToRegExp(rule) {
    let re = wildcardCache.get(rule);
    if (!re) {
      const escaped = rule.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
      re = new RegExp(`^${escaped.join(".*")}$`);
      wildcardCache.set(rule, re);
    }
    return re;
  }

  /**
   * Find the first rule that matches a page. A rule matches as an exact `host/path?query`
   * string, as the host or any parent domain, or, if it contains `*`, as a wildcard pattern
   * tested against `domain/path?query` for the host and each parent domain (so
   * `reddit.com/register*` also covers www.reddit.com and old.reddit.com).
   *
   * @returns {string|null} the matching rule
   */
  function findMatchingRule(rules, exactPageUrl, parentDomains, pathAndQuery) {
    if (rules.has(exactPageUrl)) return exactPageUrl;
    for (const d of parentDomains) {
      if (rules.has(d)) return d;
    }
    for (const rule of rules) {
      if (!rule.includes("*")) continue;
      const re = wildcardToRegExp(rule);
      for (const d of parentDomains) {
        if (re.test(d + pathAndQuery)) return rule;
      }
    }
    return null;
  }

  /**
   * Check a URL against the User Allowlist, Main Blocklist Set, and User Custom Blocks, in that order.
   * The allowlist comes first, so the user can allow any site, including main-listed ones.
   *
   * @param {string} urlString
   * @param {object} stores
   * @param {Set<string>|Array<string>} stores.allowlist - domains, exact URLs or wildcard rules allowed by user
   * @param {Set<string>|Array<string>} stores.customBlocks - domains, exact URLs or wildcard rules blocked by user
   * @param {Set<string>} stores.mainBlocklistSet - fast Set containing the main blocklist domains
   * @returns {{ blocked: boolean, reason: "allowlisted"|"custom_block"|"main_blocklist"|"allowed", matchedRule: string|null }}
   */
  function checkUrlPrecedence(urlString, stores) {
    const urlObj = parseUrlParts(urlString);
    if (!urlObj) {
      return { blocked: false, reason: "allowed", matchedRule: null };
    }

    // Only process http/https protocols
    if (urlObj.protocol !== "http:" && urlObj.protocol !== "https:") {
      return { blocked: false, reason: "allowed", matchedRule: null };
    }

    const host = urlObj.hostname;
    const pathAndQuery = `${urlObj.pathname}${urlObj.search || ""}`.toLowerCase();
    const exactPageUrl = `${host}${pathAndQuery}`;
    const parentDomains = getParentDomains(host);

    const toSet = (rules) => (rules instanceof Set ? rules : new Set(rules || []));
    const mainSet = toSet(stores.mainBlocklistSet);

    // 1. User allowlist: wins over both blocklists
    const allowed = findMatchingRule(toSet(stores.allowlist), exactPageUrl, parentDomains, pathAndQuery);
    if (allowed) {
      return { blocked: false, reason: "allowlisted", matchedRule: allowed };
    }

    // 2. Main blocklist (host and parent domains)
    for (const d of parentDomains) {
      if (mainSet.has(d)) {
        return { blocked: true, reason: "main_blocklist", matchedRule: d };
      }
    }

    // 3. User custom blocks
    const blockedBy = findMatchingRule(toSet(stores.customBlocks), exactPageUrl, parentDomains, pathAndQuery);
    if (blockedBy) {
      return { blocked: true, reason: "custom_block", matchedRule: blockedBy };
    }

    // 4. Not blocked
    return { blocked: false, reason: "allowed", matchedRule: null };
  }

  // Block page headline: the user's own message (storage.local BLOCK_MESSAGE_KEY) or the default.
  // Text wrapped in asterisks, e.g. "*here*", is shown in the accent (yellow) colour.
  const BLOCK_MESSAGE_KEY = "block_message";
  const BLOCK_MESSAGE_MAX = 80;
  const DEFAULT_BLOCK_MESSAGE = "Not *here.*";

  /**
   * Split a block-page message into plain and accented parts. A blank message falls back to the
   * default; an unpaired "*" stays as a literal character; whitespace runs collapse to one space.
   *
   * @param {string} message
   * @returns {{ text: string, accent: boolean }[]}
   */
  function parseBlockMessage(message) {
    let text = typeof message === "string" ? message.replace(/\s+/g, " ").trim().slice(0, BLOCK_MESSAGE_MAX) : "";
    if (!text) text = DEFAULT_BLOCK_MESSAGE;
    const parts = [];
    const re = /\*([^*]*[^*\s][^*]*)\*/g;
    let last = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) parts.push({ text: text.slice(last, m.index), accent: false });
      parts.push({ text: m[1], accent: true });
      last = re.lastIndex;
    }
    if (last < text.length) parts.push({ text: text.slice(last), accent: false });
    return parts;
  }

  // Loosening challenge: allowing a site or removing a custom block first needs a paragraph typed
  // out exactly, then a reason that goes into the unblock log. The default paragraph names the
  // site; the user can set a longer one of their own (storage.local CHALLENGE_KEY).
  const CHALLENGE_KEY = "challenge_paragraph";
  const CHALLENGE_URL_TOKEN = "[url]";
  const DEFAULT_CHALLENGE = "I am willingly disabling [full website url]";
  const CHALLENGE_MAX = 2000;
  const REASON_MAX = 500;
  const UNBLOCK_LOG_KEY = "unblock_log";
  const UNBLOCK_LOG_MAX = 1000;

  // Grace period: a custom block can be removed without the challenge for RULE_GRACE_MS after it
  // was first added (to undo a mistake or a test). Times live in storage.local RULE_ADDED_KEY as
  // { rule: ms }; rules without a time (added before the grace period existed) never get it.
  const RULE_GRACE_MS = 30 * 60 * 1000;
  const RULE_ADDED_KEY = "custom_block_added";

  /**
   * When a rule added at `addedAt` stops being freely removable, or 0 if it isn't (no time,
   * already past, or the clock reads earlier than `addedAt`, i.e. it was set back).
   */
  function graceUntil(addedAt, now) {
    if (!Number.isFinite(addedAt) || !Number.isFinite(now)) return 0;
    if (now < addedAt) return 0;
    const until = addedAt + RULE_GRACE_MS;
    return now < until ? until : 0;
  }

  // Whitespace runs collapse to one space, so line breaks and double spaces never count as mistakes
  function cleanText(text) {
    return typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  }

  /**
   * Check a custom paragraph from the options page: it must be longer than the default one.
   * @returns {{ valid: boolean, text: string, error?: string }}
   */
  function validateChallengeParagraph(input) {
    const text = cleanText(input);
    if (text.length <= DEFAULT_CHALLENGE.length) {
      return { valid: false, text, error: `Make it longer than the default (more than ${DEFAULT_CHALLENGE.length} characters).` };
    }
    if (text.length > CHALLENGE_MAX) {
      return { valid: false, text, error: `Keep it under ${CHALLENGE_MAX} characters.` };
    }
    return { valid: true, text };
  }

  /**
   * The paragraph to type before loosening `target` (the full URL on the block page, else the rule).
   * A valid custom paragraph replaces the default; "[url]" in it is replaced with the target.
   */
  function challengeText(target, customParagraph) {
    const site = cleanText(target);
    const custom = validateChallengeParagraph(customParagraph);
    if (custom.valid) return custom.text.split(CHALLENGE_URL_TOKEN).join(site);
    return `I am willingly disabling ${site}`;
  }

  // Exact match, case-sensitive; only whitespace is forgiven
  function challengeMatches(typed, expected) {
    return cleanText(typed) === expected;
  }

  /**
   * How far the typing is correct, for live feedback while typing.
   * @returns {{ correct: number, mistake: boolean, done: boolean }}
   *   correct = length of the matching start of `expected`; mistake = a wrong character follows it
   */
  function challengeProgress(typed, expected) {
    const t = (typeof typed === "string" ? typed : "").replace(/\s+/g, " ").replace(/^ /, "");
    let i = 0;
    while (i < t.length && i < expected.length && t[i] === expected[i]) i++;
    const done = challengeMatches(t, expected);
    return { correct: i, mistake: i < t.length && !done, done };
  }

  function cleanReason(reason) {
    return cleanText(reason).slice(0, REASON_MAX);
  }

  // The site the paragraph names: the page URL without its #fragment
  function challengeTargetFromUrl(urlString) {
    try {
      const url = new URL(urlString);
      url.hash = "";
      return url.href;
    } catch (e) {
      return "";
    }
  }

  // Export module for both browser and Node/CJS environments
  const CoreModule = {
    MAIN_LIST_HOMEPAGE,
    MAIN_LIST_BUNDLED,
    MAIN_LIST_URLS,
    MAIN_LIST_REFRESH_MS,
    MAIN_LIST_RETRY_MS,
    MAIN_LIST_STATUS_KEY,
    UNINSTALL_URL,
    isValidHostname,
    parseBlocklist,
    validateBlocklistCandidate,
    parseListHeader,
    compareListVersions,
    validateMainList,
    diffDomainLists,
    getParentDomains,
    normalizeRule,
    popupRulesForUrl,
    checkUrlPrecedence,
    BLOCK_MESSAGE_KEY,
    BLOCK_MESSAGE_MAX,
    DEFAULT_BLOCK_MESSAGE,
    parseBlockMessage,
    CHALLENGE_KEY,
    CHALLENGE_URL_TOKEN,
    DEFAULT_CHALLENGE,
    CHALLENGE_MAX,
    REASON_MAX,
    UNBLOCK_LOG_KEY,
    UNBLOCK_LOG_MAX,
    RULE_GRACE_MS,
    RULE_ADDED_KEY,
    graceUntil,
    validateChallengeParagraph,
    challengeText,
    challengeMatches,
    challengeProgress,
    cleanReason,
    challengeTargetFromUrl
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = CoreModule;
  }
  if (typeof global !== "undefined") {
    global.BlocklistCore = CoreModule;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
