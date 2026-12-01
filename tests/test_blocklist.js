/**
 * 3Blocker Automated Test Suite
 * Tests parser, validation before swap, parent domain resolution,
 * multi-tier precedence, and atomic storage.
 */

// Load BlocklistCore module
const isGjs = typeof imports !== "undefined" && imports.gi;
if (isGjs) {
  const [okCore, bytesCore] = imports.gi.GLib.file_get_contents("./src/background/blocklist-core.js");
  eval(new TextDecoder().decode(bytesCore));

  const [okDb, bytesDb] = imports.gi.GLib.file_get_contents("./src/background/db.js");
  eval(new TextDecoder().decode(bytesDb));
}

const Core = globalThis.BlocklistCore || require("../src/background/blocklist-core.js");
const DB = globalThis.BlocklistDB || require("../src/background/db.js");

let totalTests = 0;
let passedTests = 0;
let failedTests = [];

function assert(condition, message) {
  totalTests++;
  if (!condition) {
    failedTests.push(message);
    print(`  FAIL: ${message}`);
  } else {
    passedTests++;
    print(`  PASS: ${message}`);
  }
}

function assertEqual(actual, expected, message) {
  assert(actual === expected, `${message} (expected: ${expected}, got: ${actual})`);
}

async function runTests() {
  print("\n==========================================");
  print("   3Blocker Unit & Integration Tests      ");
  print("==========================================\n");

  testHostnameValidation();
  testBlocklistParser();
  testValidationBeforeSwap();
  testParentDomainTraversal();
  testPrecedenceRules();
  testMainListSource();
  testAtomicSwap();
  testWildcardRules();
  testNormalizeRule();
  testBlockMessage();
  testPopupRules();
  testChallenge();
  testGracePeriod();
  await testUnblockLog();
  await testRuleAddedTimes();

  print("\n==========================================");
  print(`Results: ${passedTests}/${totalTests} tests passed.`);
  if (failedTests.length > 0) {
    print(`FAILURES (${failedTests.length}):`);
    failedTests.forEach((f) => print(`  - ${f}`));
    if (typeof process !== "undefined") process.exitCode = 1;
  } else {
    print("ALL TESTS PASSED SUCCESSFULLY!");
  }
  print("==========================================\n");
}

function testHostnameValidation() {
  print("\n--- 1. Hostname Validation Tests ---");

  assert(Core.isValidHostname("example.com"), "Valid simple domain");
  assert(Core.isValidHostname("sub.example.co.uk"), "Valid domain with multiple labels");
  assert(Core.isValidHostname("my-blog.tumblr.com"), "Valid domain with hyphen");
  assert(Core.isValidHostname("sub_domain.jouwpagina.nl"), "Valid domain with underscore label");

  // Invalid cases
  assert(!Core.isValidHostname("localhost"), "Reject localhost");
  assert(!Core.isValidHostname("sub.localhost"), "Reject .localhost");
  assert(!Core.isValidHostname("127.0.0.1"), "Reject IPv4 127.0.0.1");
  assert(!Core.isValidHostname("192.168.1.1"), "Reject private IPv4");
  assert(!Core.isValidHostname("https://example.com"), "Reject full URL with protocol");
  assert(!Core.isValidHostname("example.com/path"), "Reject domain with path");
  assert(!Core.isValidHostname("example.com:8080"), "Reject domain with port");
  assert(!Core.isValidHostname("example..com"), "Reject empty label double dot");
  assert(!Core.isValidHostname("com"), "Reject bare TLD single label");
  assert(!Core.isValidHostname(""), "Reject empty string");
  assert(!Core.isValidHostname(null), "Reject null");
}

function testBlocklistParser() {
  print("\n--- 2. Blocklist Parser Tests ---");

  const rawList = `
# Title: Test Blocklist
# Description: Sample adult list
# Entries: 5

example.com
  TRIM-ME.ORG  
# Comment in between
EXAMPLE.COM
127.0.0.1 bad-hosts-prefix.net
0.0.0.0 zero-prefix.org
sub_domain.test.co

# Some junk lines that should be filtered
localhost
192.168.1.1
invalid..domain
https://not-a-domain.com/path
`;

  const parsed = Core.parseBlocklist(rawList);

  assertEqual(parsed.stats.comments, 5, "Parsed 5 comment lines");
  assert(parsed.domains.includes("example.com"), "Included trimmed lowercased example.com");
  assert(parsed.domains.includes("trim-me.org"), "Included trimmed lowercased trim-me.org");
  assert(parsed.domains.includes("bad-hosts-prefix.net"), "Stripped 127.0.0.1 prefix correctly");
  assert(parsed.domains.includes("zero-prefix.org"), "Stripped 0.0.0.0 prefix correctly");
  assert(parsed.domains.includes("sub_domain.test.co"), "Included valid underscore subdomain");

  // Deduping check
  const exampleCount = parsed.domains.filter((d) => d === "example.com").length;
  assertEqual(exampleCount, 1, "Deduplicated repeated example.com");

  // Rejection check
  assert(!parsed.domains.includes("localhost"), "Excluded localhost");
  assert(!parsed.domains.includes("192.168.1.1"), "Excluded IP address");
}

function testValidationBeforeSwap() {
  print("\n--- 3. Validation Before Swap Tests ---");

  // 1. Empty download
  const emptyRes = Core.validateBlocklistCandidate({ domains: [], stats: { total: 0, valid: 0, invalid: 0, empty: 0, comments: 0 } });
  assert(!emptyRes.valid, "Reject empty download candidate");

  // 2. The list may shrink: a much smaller list is still accepted
  const smallRes = Core.validateBlocklistCandidate({ domains: new Array(40000).fill("test.com"), stats: { total: 40000, valid: 40000, invalid: 0, empty: 0, comments: 0 } });
  assert(smallRes.valid, "Accept a list far smaller than the current one (shrinking is allowed)");

  // 3. Small valid list
  const initialRes = Core.validateBlocklistCandidate({ domains: ["site1.com", "site2.com"], stats: { total: 2, valid: 2, invalid: 0, empty: 0, comments: 0 } });
  assert(initialRes.valid, "Accept a small valid list");

  // 5. HTML error page junk detection
  const htmlJunk = {
    domains: ["site.com"],
    invalidLines: ["<!doctype html>", "<html lang='en'>", "404 not found"],
    stats: { total: 10, valid: 1, invalid: 9, empty: 0, comments: 0 }
  };
  const htmlRes = Core.validateBlocklistCandidate(htmlJunk, 1);
  assert(!htmlRes.valid, "Reject HTML 404 error page as junk");
}

function testParentDomainTraversal() {
  print("\n--- 4. Parent Domain Traversal Tests ---");

  const parents1 = Core.getParentDomains("video.cdn.reddit.com");
  assertEqual(parents1.length, 3, "video.cdn.reddit.com has 3 parent steps");
  assertEqual(parents1[0], "video.cdn.reddit.com", "Level 0: full host");
  assertEqual(parents1[1], "cdn.reddit.com", "Level 1: parent");
  assertEqual(parents1[2], "reddit.com", "Level 2: root domain");
  assert(!parents1.includes("com"), "Does not include bare TLD com");

  const parents2 = Core.getParentDomains("example.com");
  assertEqual(parents2.length, 1, "example.com has 1 step");
  assertEqual(parents2[0], "example.com", "Only returns example.com");
}

function testPrecedenceRules() {
  print("\n--- 5. Multi-Tier Precedence Tests ---");

  const stores = {
    allowlist: new Set([
      "safe.com",
      "allowed.adult-hub.com",
      "evil.com/safe-portal"
    ]),
    customBlocks: new Set([
      "custom-distraction.com",
      "reddit.com/r/all"
    ]),
    mainBlocklistSet: new Set([
      "adult-hub.com",
      "evil.com"
    ])
  };

  // 1. Main Blocklist match
  const r1 = Core.checkUrlPrecedence("https://adult-hub.com/videos", stores);
  assert(r1.blocked, "adult-hub.com is blocked by main blocklist");
  assertEqual(r1.reason, "main_blocklist", "Reason is main_blocklist");

  // 2. Parent domain match in Main Blocklist
  const r2 = Core.checkUrlPrecedence("https://sub.deep.adult-hub.com/watch", stores);
  assert(r2.blocked, "sub.deep.adult-hub.com is blocked by parent adult-hub.com");
  assertEqual(r2.matchedRule, "adult-hub.com", "Matched parent rule");

  // 3. The allowlist overrides the main blocklist
  const r3 = Core.checkUrlPrecedence("https://allowed.adult-hub.com/home", stores);
  assert(!r3.blocked, "allowed.adult-hub.com is allowed although its parent is main-listed");
  assertEqual(r3.reason, "allowlisted", "Reason is allowlisted");
  assertEqual(r3.matchedRule, "allowed.adult-hub.com", "Matched the allowlist rule");
  const r3b = Core.checkUrlPrecedence("https://adult-hub.com/home", stores);
  assert(r3b.blocked && r3b.reason === "main_blocklist", "Allowing a subdomain leaves the listed parent blocked");

  // 4. An exact-page allowlist rule frees only that page
  const r4 = Core.checkUrlPrecedence("https://evil.com/safe-portal", stores);
  assert(!r4.blocked && r4.reason === "allowlisted", "evil.com/safe-portal is allowed by a page rule");
  const r4b = Core.checkUrlPrecedence("https://evil.com/other", stores);
  assert(r4b.blocked && r4b.reason === "main_blocklist", "Other pages of evil.com stay blocked");

  // 4b. Wildcard allowlist rules work on main-listed sites too
  const wild = { ...stores, allowlist: new Set(["adult-hub.com/docs*"]) };
  assert(!Core.checkUrlPrecedence("https://www.adult-hub.com/docs/help", wild).blocked, "A wildcard allowlist rule overrides the main blocklist");
  assert(Core.checkUrlPrecedence("https://adult-hub.com/videos", wild).blocked, "Pages outside the wildcard stay blocked");

  // 4c. The allowlist still carves exceptions out of custom blocks
  const carve = { allowlist: new Set(["reddit.com/r/science"]), customBlocks: new Set(["reddit.com"]), mainBlocklistSet: new Set(["nsfw.reddit.com"]) };
  const c1 = Core.checkUrlPrecedence("https://www.reddit.com/r/science", carve);
  assert(c1.blocked && c1.reason === "custom_block", "Page allow rule doesn't match another host (www.)");
  const c2 = Core.checkUrlPrecedence("https://reddit.com/r/science", carve);
  assert(!c2.blocked && c2.reason === "allowlisted", "Allowlist overrides a custom block");
  const carveSite = { ...carve, allowlist: new Set(["reddit.com"]) };
  assert(!Core.checkUrlPrecedence("https://old.reddit.com/", carveSite).blocked, "Allowlisting a site lifts its custom block");
  const c3 = Core.checkUrlPrecedence("https://nsfw.reddit.com/", carveSite);
  assert(!c3.blocked && c3.reason === "allowlisted", "Allowlisting a parent domain also frees a main-listed subdomain");
  const c4 = Core.checkUrlPrecedence("https://nsfw.reddit.com/", carve);
  assert(c4.blocked && c4.reason === "main_blocklist", "Main list beats custom blocks when nothing is allowed");

  // 5. Custom Blocklist works for unlisted domain
  const r5 = Core.checkUrlPrecedence("https://custom-distraction.com/feed", stores);
  assert(r5.blocked, "custom-distraction.com is blocked by user custom block");
  assertEqual(r5.reason, "custom_block", "Reason is custom_block");

  // 6. Custom Blocklist for exact path
  const r6 = Core.checkUrlPrecedence("https://reddit.com/r/all", stores);
  assert(r6.blocked, "reddit.com/r/all path is blocked by custom rule");

  const r7 = Core.checkUrlPrecedence("https://reddit.com/r/science", stores);
  assert(!r7.blocked, "reddit.com/r/science is allowed when only /r/all was blocked");

  // 7. General allowed site
  const r8 = Core.checkUrlPrecedence("https://wikipedia.org", stores);
  assert(!r8.blocked, "wikipedia.org is allowed");
  assertEqual(r8.reason, "allowed", "Reason is allowed");
}

function testMainListSource() {
  print("\n--- 6. Main list source (HaGeZi NSFW, weekly download) ---");
  assert(Core.MAIN_LIST_URLS.length === 2 && Core.MAIN_LIST_URLS.every((u) => u.startsWith("https://") && u.endsWith("/wildcard/nsfw-onlydomains.txt")),
    "Downloads HaGeZi's wildcard NSFW list, with a mirror");
  assertEqual(Core.MAIN_LIST_REFRESH_MS, 7 * 24 * 60 * 60 * 1000, "Downloads weekly");
  assertEqual(Core.MAIN_LIST_BUNDLED, "lists/hagezi-nsfw.txt", "Bundled copy path");
  assertEqual(Core.MAIN_LIST_STATUS_KEY, "main_list_status", "Download status in storage.local main_list_status");
  assert(/^https:\/\/[^?#]+\/$/.test(Core.UNINSTALL_URL), "Uninstall page is https with no query string or fragment");

  const header = (n) => [
    "# Title: HaGeZi's NSFW - blocks adult content!",
    "# Last modified: 26 Nov 2026 23:50 UTC",
    "# Version: 2026.1126.2350.30",
    "# Syntax: Domains (without subdomains)",
    `# Number of entries: ${n}`,
    "#"
  ].join("\n");
  const list = (n, count = n) => header(n) + "\n" + Array.from({ length: count }, (_, i) => `site${i}.com`).join("\n") + "\n";

  const h = Core.parseListHeader(list(3));
  assertEqual(h.title, "HaGeZi's NSFW - blocks adult content!", "Header title");
  assertEqual(h.version, "2026.1126.2350.30", "Header version");
  assertEqual(h.modified, "2026-11-26T23:50:00.000Z", "Header date as ISO");
  assertEqual(h.entries, 3, "Header entry count");
  assertEqual(Core.parseListHeader("example.com\n# Title: late").title, "", "Header stops at the first entry");

  assert(Core.compareListVersions("2026.1127.0854.04", "2026.1126.2350.30") > 0, "Newer version compares greater");
  assert(Core.compareListVersions("2026.1126.2350.30", "2026.1126.2350.30") === 0, "Same version is equal");
  assert(Core.compareListVersions("2026.1126.2350.9", "2026.1126.2350.10") < 0, "Parts compare as numbers");
  assert(Core.compareListVersions("2026.1126.2350.30", null) > 0, "Any version beats a missing one");

  const ok = Core.validateMainList(list(100));
  assert(ok.valid && ok.domains.length === 100 && ok.header.version === "2026.1126.2350.30", "A complete list is accepted");
  assert(!Core.validateMainList(list(100, 50)).valid, "A cut-off download (fewer domains than the header says) is refused");
  assert(Core.validateMainList(list(100, 99)).valid, "A couple of rejected lines are tolerated");
  assert(!Core.validateMainList("site.com\nother.com").valid, "A list without HaGeZi's NSFW header is refused");
  assert(!Core.validateMainList("<!DOCTYPE html><html>404</html>").valid, "An HTML page is refused");
  assert(!Core.validateMainList("").valid, "An empty download is refused");
  assert(!Core.validateMainList(header(0) + "\n").valid, "A list with no domains is refused");

  const diff = Core.diffDomainLists(new Set(["a.com", "b.com", "c.com"]), ["b.com", "c.com", "d.com", "e.com"]);
  assertEqual(JSON.stringify(diff), JSON.stringify({ added: 2, removed: 1 }), "Diff counts added and removed domains");
  assertEqual(JSON.stringify(Core.diffDomainLists(new Set(), ["a.com"])), JSON.stringify({ added: 1, removed: 0 }), "Diff from an empty list");

  // The bundled copy itself must pass the same checks as a download
  let bundledText = null;
  if (typeof require === "function") {
    bundledText = require("fs").readFileSync(require("path").join(__dirname, "..", "src", Core.MAIN_LIST_BUNDLED), "utf8");
  } else if (isGjs) {
    bundledText = new TextDecoder().decode(imports.gi.GLib.file_get_contents("./src/" + Core.MAIN_LIST_BUNDLED)[1]);
  }
  const bundled = Core.validateMainList(bundledText);
  assert(bundled.valid && bundled.domains.length > 50000, `Bundled list is a valid HaGeZi NSFW list (${bundled.domains ? bundled.domains.length : bundled.error})`);
  assert(bundled.valid && bundled.domains.includes("pornhub.com") && bundled.domains.includes("xvideos.com"), "Bundled list has the sites the e2e test visits");
}

function testAtomicSwap() {
  print("\n--- 7. Atomic Swap & Metadata Tests ---");

  assert(typeof DB.saveBlocklistAtomic === "function", "DB.saveBlocklistAtomic is defined");
  assert(typeof DB.loadActiveBlocklist === "function", "DB.loadActiveBlocklist is defined");
  assert(typeof DB.getMetadata === "function", "DB.getMetadata is defined");
  assert(typeof DB.setMetadata === "function", "DB.setMetadata is defined");
  assert(typeof DB.CHUNK_SIZE === "number" && DB.CHUNK_SIZE > 0, "DB.CHUNK_SIZE is positive number");
}

function testWildcardRules() {
  print("\n--- 8. Wildcard Rule Tests ---");

  const customBlocks = new Set(["reddit.com/register*", "reddit.com*type=media*", "reddit.com/account/register*"]);
  const stores = { allowlist: new Set(), customBlocks, mainBlocklistSet: new Set() };
  const blocked = (url) => Core.checkUrlPrecedence(url, stores);

  assert(blocked("https://www.reddit.com/register/").blocked, "www.reddit.com/register/ is blocked");
  assert(blocked("https://old.reddit.com/register?dest=https%3A%2F%2Fold.reddit.com%2F").blocked, "old.reddit.com/register?dest=... is blocked");
  assert(blocked("https://reddit.com/account/register/").blocked, "reddit.com/account/register/ is blocked");
  assertEqual(blocked("https://www.reddit.com/register/").reason, "custom_block", "Wildcard rules report custom_block");
  assertEqual(blocked("https://www.reddit.com/register/").matchedRule, "reddit.com/register*", "Matched rule is the wildcard rule");

  assert(blocked("https://www.reddit.com/search/?q=cats&type=media").blocked, "Reddit media search is blocked");
  assert(blocked("https://www.reddit.com/r/pics/search/?q=x&type=media&sort=new").blocked, "Subreddit media search is blocked");
  assert(blocked("https://www.reddit.com/search/?q=cats&TYPE=MEDIA").blocked, "Matching is case-insensitive");

  assert(!blocked("https://www.reddit.com/").blocked, "Reddit front page is allowed");
  assert(!blocked("https://www.reddit.com/r/technology/").blocked, "Subreddits are allowed");
  assert(!blocked("https://www.reddit.com/search/?q=cats&type=link").blocked, "Post search is allowed");
  assert(!blocked("https://www.reddit.com/login/").blocked, "Login page is allowed");
  assert(!blocked("https://notreddit.com/register").blocked, "Wildcard does not match a different domain ending in reddit.com");
  assert(!blocked("https://example.com/?u=reddit.com&type=media").blocked, "Wildcard must start at a domain boundary");

  // YouTube Shorts: one path rule covers www., m. and the bare domain, not the rest of YouTube
  const shorts = (url) => Core.checkUrlPrecedence(url, { customBlocks: new Set([Core.normalizeRule("youtube.com/shorts/*")]) });
  assert(shorts("https://www.youtube.com/shorts/rYmRDYC1N1A").blocked, "youtube.com/shorts/* blocks a short on www.youtube.com");
  assert(shorts("https://m.youtube.com/shorts/rYmRDYC1N1A?feature=share").blocked, "youtube.com/shorts/* blocks a short on m.youtube.com");
  assert(shorts("https://www.youtube.com/shorts/").blocked, "youtube.com/shorts/* blocks the Shorts feed");
  assert(!shorts("https://www.youtube.com/watch?v=rYmRDYC1N1A").blocked, "youtube.com/shorts/* leaves normal videos alone");
  assert(!shorts("https://www.youtube.com/").blocked, "youtube.com/shorts/* leaves the YouTube home page alone");

  const dots = Core.checkUrlPrecedence("https://exampleXcom/", { customBlocks: new Set(["example.com*"]) });
  assert(!dots.blocked, "Dots in wildcard rules are literal");

  // User allowlist still wins, and can hold wildcard rules too
  stores.allowlist = new Set(["reddit.com*type=media*"]);
  const allowed = blocked("https://www.reddit.com/search/?q=cats&type=media");
  assert(!allowed.blocked && allowed.reason === "allowlisted", "Allowlisted wildcard overrides a wildcard block");
}

function testNormalizeRule() {
  print("\n--- User rule normalization ---");
  assertEqual(Core.normalizeRule("  Example.COM "), "example.com", "Trims and lowercases");
  assertEqual(Core.normalizeRule("https://www.example.com/path?q=1#top"), "www.example.com/path?q=1", "Drops scheme and fragment");
  assertEqual(Core.normalizeRule("http://example.com/"), "example.com/", "Keeps the path, so a page rule stays a page rule");
  assertEqual(Core.normalizeRule("Reddit.com/register*"), "reddit.com/register*", "Keeps wildcard rules");
  assertEqual(Core.normalizeRule(""), null, "Rejects empty input");
  assertEqual(Core.normalizeRule("   "), null, "Rejects whitespace-only input");
  assertEqual(Core.normalizeRule("exa mple.com"), null, "Rejects rules containing spaces");
  assertEqual(Core.normalizeRule("com"), null, "Rejects a bare word that can never match");
  assertEqual(Core.normalizeRule(null), null, "Rejects non-strings");
}

function testPopupRules() {
  print("\n--- Popup block site / block page rules ---");
  const r = (url) => JSON.stringify(Core.popupRulesForUrl(url));
  const rules = (site, page) => JSON.stringify({ site, page });
  assertEqual(r("https://www.reddit.com/r/foo?sort=new#top"), rules("reddit.com", "www.reddit.com/r/foo?sort=new"),
    "www. is stripped for the site; the page keeps the query and drops the fragment");
  assertEqual(r("https://old.reddit.com/"), rules("old.reddit.com", "old.reddit.com/"), "Other subdomains are kept as is");
  assertEqual(r("https://x.com/home"), rules("x.com", "x.com/home"), "A bare domain stays the same");
  assertEqual(r("https://www.bbc.co.uk/news"), rules("bbc.co.uk", "www.bbc.co.uk/news"), "Multi-part suffixes are never cut down to the suffix");
  assertEqual(r("https://www.YouTube.com/watch?v=AbC"), rules("youtube.com", "www.youtube.com/watch?v=abc"), "Rules are lowercased like typed rules");
  assertEqual(r("http://www.com/"), rules("www.com", "www.com/"), "www. is not stripped if only a TLD would be left");
  assertEqual(r("about:newtab"), "null", "Non-web pages can't be blocked");
  assertEqual(r("moz-extension://abc/popup/popup.html"), "null", "Extension pages can't be blocked");
  assertEqual(r("http://localhost:8080/"), "null", "Hosts without a dot can't be blocked");

  const stores = { allowlist: [], customBlocks: ["reddit.com", "www.youtube.com/watch?v=abc"], mainBlocklistSet: new Set() };
  assert(Core.checkUrlPrecedence("https://old.reddit.com/r/x", stores).blocked, "A site rule blocks the other subdomains");
  assert(Core.checkUrlPrecedence("https://www.youtube.com/watch?v=abc", stores).blocked, "A page rule blocks that page");
  assert(!Core.checkUrlPrecedence("https://www.youtube.com/watch?v=xyz", stores).blocked, "A page rule leaves other queries open");
}

function testBlockMessage() {
  print("\n--- Block page message ---");
  const show = (msg) => Core.parseBlockMessage(msg).map((p) => (p.accent ? `[${p.text}]` : p.text)).join("");
  assertEqual(show(""), "Not [here.]", "Blank message shows the default 'Not here.'");
  assertEqual(show("   "), "Not [here.]", "Whitespace-only message shows the default");
  assertEqual(show(undefined), "Not [here.]", "Missing message shows the default");
  assertEqual(show("Go *outside*"), "Go [outside]", "*word* is accented");
  assertEqual(show("*Not* now, *maybe* never"), "[Not] now, [maybe] never", "Several accented words");
  assertEqual(show("Read a *good book* instead"), "Read a [good book] instead", "Accent can span words");
  assertEqual(show("5 * 3 = 15"), "5 * 3 = 15", "Lone asterisks stay literal");
  assertEqual(show("a ** b"), "a ** b", "Empty pair stays literal");
  assertEqual(show("*one* and *two"), "[one] and *two", "Unpaired trailing asterisk stays literal");
  assertEqual(show("Take\n  a   *break*"), "Take a [break]", "Whitespace and line breaks collapse");
  assertEqual(show("x".repeat(200)).length, Core.BLOCK_MESSAGE_MAX, "Message is capped at BLOCK_MESSAGE_MAX");
  assertEqual(Core.BLOCK_MESSAGE_KEY, "block_message", "Stored under storage.local block_message");
}

function testChallenge() {
  print("\n--- Loosening challenge paragraph ---");
  const url = "https://www.example.com/some/page?x=1";
  assertEqual(Core.challengeText(url, ""), "I am willingly disabling https://www.example.com/some/page?x=1", "Default paragraph names the full URL");
  assertEqual(Core.challengeText("example.com", undefined), "I am willingly disabling example.com", "Default paragraph can name a rule");
  assertEqual(Core.DEFAULT_CHALLENGE, "I am willingly disabling [full website url]", "Default as shown on the options page");
  assertEqual(Core.CHALLENGE_KEY, "challenge_paragraph", "Stored under storage.local challenge_paragraph");

  const short = Core.validateChallengeParagraph("x".repeat(Core.DEFAULT_CHALLENGE.length));
  assert(!short.valid && /longer/.test(short.error), "A custom paragraph as long as the default is refused");
  assert(Core.validateChallengeParagraph("x".repeat(Core.DEFAULT_CHALLENGE.length + 1)).valid, "One character longer than the default is accepted");
  assert(!Core.validateChallengeParagraph("   " + "a ".repeat(21) + "   ").valid, "Length is counted after collapsing whitespace");
  assert(!Core.validateChallengeParagraph("x".repeat(Core.CHALLENGE_MAX + 1)).valid, "Over CHALLENGE_MAX is refused");

  const custom = "I promised myself I would stay away from this. Opening [url] anyway, on purpose.";
  assertEqual(Core.challengeText("x.com", custom), "I promised myself I would stay away from this. Opening x.com anyway, on purpose.",
    "A valid custom paragraph replaces the default; [url] names the site");
  const noToken = "I am choosing this, knowing exactly why I set up the block in the first place.";
  assertEqual(Core.challengeText("x.com", noToken), noToken, "A custom paragraph without [url] is used as is");
  assertEqual(Core.challengeText("x.com", "too short"), "I am willingly disabling x.com", "A too-short stored paragraph falls back to the default");

  const expected = "I am willingly disabling x.com";
  assert(Core.challengeMatches("I am willingly disabling x.com", expected), "Exact text matches");
  assert(Core.challengeMatches("  I am   willingly\ndisabling x.com ", expected), "Extra whitespace is forgiven");
  assert(!Core.challengeMatches("i am willingly disabling x.com", expected), "Case matters");
  assert(!Core.challengeMatches("I am willingly disabling x.co", expected), "A missing character fails");
  assert(!Core.challengeMatches(undefined, expected), "Nothing typed fails");

  const p = (t) => JSON.stringify(Core.challengeProgress(t, expected));
  assertEqual(p(""), JSON.stringify({ correct: 0, mistake: false, done: false }), "Progress starts at zero");
  assertEqual(p("I am will"), JSON.stringify({ correct: 9, mistake: false, done: false }), "Correct start counts as progress");
  assertEqual(p("I am wul"), JSON.stringify({ correct: 6, mistake: true, done: false }), "A wrong character is a mistake at its position");
  assertEqual(p("I am  will"), JSON.stringify({ correct: 9, mistake: false, done: false }), "A double space is not a mistake");
  assertEqual(p(expected + " "), JSON.stringify({ correct: expected.length, mistake: false, done: true }), "A trailing space still counts as done");
  assertEqual(p(expected + "x"), JSON.stringify({ correct: expected.length, mistake: true, done: false }), "Extra characters are a mistake");

  assertEqual(Core.cleanReason("  bored \n again "), "bored again", "Reason whitespace collapses");
  assertEqual(Core.cleanReason("   "), "", "A blank reason is empty");
  assertEqual(Core.cleanReason("r".repeat(900)).length, Core.REASON_MAX, "Reason is capped at REASON_MAX");
  assertEqual(Core.challengeTargetFromUrl("https://example.com/a?b=1#frag"), "https://example.com/a?b=1", "Target URL drops the fragment");
  assertEqual(Core.challengeTargetFromUrl("not a url"), "", "A bad URL gives no target");
}

function testGracePeriod() {
  print("\n--- Grace period for new custom blocks ---");
  const t = 1_000_000;
  assertEqual(Core.RULE_GRACE_MS, 30 * 60 * 1000, "Grace period is 30 minutes");
  assertEqual(Core.RULE_ADDED_KEY, "custom_block_added", "Added times live in storage.local custom_block_added");
  assertEqual(Core.graceUntil(t, t), t + Core.RULE_GRACE_MS, "A rule just added is free to remove");
  assertEqual(Core.graceUntil(t, t + Core.RULE_GRACE_MS - 1), t + Core.RULE_GRACE_MS, "Still free a moment before 30 minutes");
  assertEqual(Core.graceUntil(t, t + Core.RULE_GRACE_MS), 0, "Not free after 30 minutes");
  assertEqual(Core.graceUntil(undefined, t), 0, "A rule with no added time (older rule) gets no grace");
  assertEqual(Core.graceUntil(t, t - 1000), 0, "A clock set back before the add gives no grace");
}

async function testUnblockLog() {
  print("\n--- Unblock log (memory fallback) ---");
  await DB.appendUnblockLog({ at: 1, action: "allow", rule: "a.com", reason: "one" });
  const log = await DB.appendUnblockLog({ at: 2, action: "unblock", rule: "b.com", reason: "two" });
  assertEqual(log.map((e) => e.rule).join(), "a.com,b.com", "Entries are kept oldest first");
  assertEqual(Core.UNBLOCK_LOG_KEY, "unblock_log", "Stored under storage.local unblock_log");
}

async function testRuleAddedTimes() {
  print("\n--- Rule added times (memory fallback) ---");
  assertEqual(JSON.stringify(await DB.getRuleAddedTimes()), "{}", "No added times at first");
  await DB.setRuleAddedTimes({ "a.com": 5 });
  assertEqual((await DB.getRuleAddedTimes())["a.com"], 5, "Added times are stored and read back");
}

// Execute tests
runTests();
