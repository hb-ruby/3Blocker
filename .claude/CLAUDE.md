# 3Blocker (Bolton Browser Blocker)

Firefox MV3 extension (`browser.*` API, `gecko` id `3blocker@hb-ruby`, `background.scripts`, Firefox ≥ 140) that blocks adult sites from HaGeZi's NSFW domain list (bundled, re-downloaded weekly), plus the user's own block/allow rules. **Firefox compatibility comes first.** Scope is deliberately just blocking sites (time limits were tried and removed); keep it simple. Chrome is out of scope.

## Firefox event-page rules

Firefox unloads the background after ~30 s idle, dropping the in-memory Sets until the next event.

- Register every listener synchronously at the top level of `background.js` (never after an `await`), or Firefox can't wake the page for it.
- Anything reading lists or rules (blocking listener, `handleMessage`) awaits `backgroundReady` first; writing rules before they load would overwrite the stored ones.
- The weekly download is an `alarms` alarm (`refresh-main-list`, one-shot `when`, rescheduled after every attempt); `onAlarm` is registered at the top level and the alarm is re-created at startup if missing.
- Blocking is `webRequest.onBeforeRequest` with `["blocking"]` on `main_frame`: Firefox holds the request through a wake-up, so nothing reaches the site (~0.65 s to the block page after a wake).
- `data_collection_permissions: none` is required by AMO.
- `runtime.setUninstallURL` is called at the top level too, so every start re-registers it.
- Private windows: Firefox only supports spanning mode, so one background and one `storage.local` serve both; rules are shared.

## Layout

`src/` is the only packaged folder; paths in `manifest.json` and `runtime.getURL()` are relative to it. Top level holds only README, LICENSE, npm files and `docs/`.

| Path | Role |
|---|---|
| `src/manifest.json` | Background loads `background/blocklist-core.js` → `db.js` → `background.js` (shared globals). |
| `background/blocklist-core.js` | Pure logic, no browser APIs (`BlocklistCore`, global + CommonJS): hostname/list validation and parsing, main list constants (`MAIN_LIST_URLS`, refresh/retry intervals, `MAIN_LIST_STATUS_KEY`), `parseListHeader`, `compareListVersions`, `validateMainList`, `diffDomainLists`, `normalizeRule`, parent-domain expansion, `checkUrlPrecedence`, `popupRulesForUrl`, `parseBlockMessage` (`BLOCK_MESSAGE_KEY`, max 80 chars, default `Not *here.*`), challenge helpers (`challengeText`, `challengeMatches`, `challengeProgress`, `validateChallengeParagraph`, `cleanReason`). |
| `background/db.js` | `BlocklistDB`: IndexedDB `3BlockerDB` caches the parsed main list (chunked, atomic version swap; meta `source` bundled/fetched, `listVersion`, `listModified`, `extVersion`); user rules in `storage.local` (`user_allowlist`, `user_custom_blocks`), `unblock_log`, `custom_block_added` (grace times), reads `challenge_paragraph`. Mock DB for tests. |
| `background/background.js` | In-memory Sets, the blocking listener, redirect to `blocked/blocked.html?url=&reason=&match=`, message API, weekly download. Loads the list from the IndexedDB cache; when the cache's `extVersion` differs from the manifest (install/update), the bundled copy replaces it only if its header `Version` is newer; a cache without `source` (pre-HaGeZi) is replaced by the bundled copy. |
| `challenge/` | Shared loosening challenge UI (`LoosenChallenge.start`), used by the block page (inline) and options (in a `<dialog>`). Step 1: type the paragraph (paste/drop/replacement blocked, text unselectable, live typo mark, fix-and-continue). Step 2: reason. |
| `popup/` | "Block site" / "Block page" for the current tab, then reloads it onto the block page. Only adds blocks. Header button (next to "Active") opens options. |
| `options/` | Options page in a tab: custom blocklist and allowlist (add/remove, live-updates via `storage.onChanged`); main list card (domain count; last successful fetch, ▲ added / ▼ removed in that fetch, list version, next check, last error; "Check now"; follows `main_list_status` via `storage.onChanged`); collapsible "Block page message" (closed by default, Save / Reset / live preview, writes `storage.local.block_message` directly; Reset removes the key); collapsible "Unblock paragraph" (same pattern, `challenge_paragraph`, must be longer than the default); collapsible "Unblock log" (newest first, no clear button). Allowlist add and custom-block Remove open the challenge dialog. |
| `blocked/` | Block page: headline from `block_message` or default, `*text*` in the yellow `.title-accent`, same font, smaller over 24 chars, hidden until read (no default flash). Shows URL, reason, matched rule, "Go back", "Undo block" (custom block in its grace period), "Allow this site" (custom and main-list blocks). |
| `docs/index.html` (top level, not packaged) | Removal page: `runtime.setUninstallURL(UNINSTALL_URL)` (top level of `background.js`, no permission) makes Firefox open `https://hb-ruby.github.io/3Blocker/` after uninstall. Served by GitHub Pages from `main` `/docs`. Static and self-contained (CSP blocks scripts and outside requests), no query params so nothing about the user is sent. Firefox gives no hook before removal or on disable. |
| `lists/hagezi-nsfw.txt` | Bundled HaGeZi NSFW copy (~1.3 MB, ~80k domains; first-run seed until the first download). `lists/LICENSE-hagezi.txt` is its GPL-3.0 license, which must ship with it. Not web-accessible. |
| `tests/` | `test_blocklist.js` (unit, runs under Node or `gjs`), `firefox_e2e.js` (real headless Firefox). |
| `dev/web-ext-config.mjs` | `sourceDir: src`, `artifactsDir: dist` (gitignored), `channel: unlisted`. npm scripts pass `--config` since web-ext only auto-finds it in the cwd. |

Style: minimal graffiti look on popup and block page (grainy black, spray yellow, chalk white; squiggle, torn edge, paint drips). Use `textContent`, not `innerHTML`.

LICENSE is MIT (hb-ruby) for the code only. The bundled list is GPL-3.0 (HaGeZi), shipped as a separate file with its license (mere aggregation).

README is user-facing (install, usage, how it works, development); technical notes belong here.

## Blocking rules

Precedence (`checkUrlPrecedence`, first match wins): **user allowlist > main blocklist > user custom blocks**. The user can allow any site, main-listed ones included (through the loosening challenge). Allowing a parent domain also frees main-listed subdomains.

Only `http(s)`. User rules match an exact `host/path?query`, the host or any parent domain (never a bare TLD), or, if the rule contains `*`, a wildcard tested against `domain/path?query` for the host and each parent (`reddit.com/register*` covers `old.reddit.com`, not `notreddit.com`). The main list is domains only.

`webNavigation.onHistoryStateUpdated` catches SPA `pushState` URL changes and redirects the tab; in-page modals that don't change the URL can't be caught.

Popup (`popupRulesForUrl`): **Block site** = host minus a leading `www.` (`www.bbc.co.uk` → `bbc.co.uk`; `old.reddit.com` stays, so it blocks only that subdomain). **Block page** = exact `host/path?query` (fragment dropped). Disabled on non-http(s) pages and on the block page. Warns if an allowlist rule still overrides the new block.

Main list source: HaGeZi `wildcard/nsfw-onlydomains.txt` (GPL-3.0, rebuilt several times a day; header has `Title`, `Last modified`, `Version`, `Number of entries`). Downloaded weekly from GitHub raw, falling back to jsDelivr (`cache: no-store`, `credentials: omit`, covered by `<all_urls>`); on failure retried after 6 h. A download replaces the list even if it is smaller; it must pass `validateMainList` (HaGeZi NSFW title, ≤2% junk, not HTML, ≥98% of the header's entry count). Status `{lastAttemptAt, lastSuccessAt, lastError, added, removed, previousCount, previousVersion, count, listVersion, listModified, nextCheckAt}` in `storage.local.main_list_status`; `added`/`removed` compare with the list active before that download (bundled or previous fetch). `npm run update-list` refreshes the bundled copy before a release.

## Loosening challenge

Allowing (`ADD_ALLOWLIST`) and removing a custom block (`REMOVE_CUSTOM_BLOCK`) need `typed` (the paragraph) and `reason`; the background checks both, so the UI isn't the lock. Tightening (add block, remove allow) stays instant. No delay afterwards.

**Grace period:** for `RULE_GRACE_MS` (30 min) after a custom block is first added, `REMOVE_CUSTOM_BLOCK` needs no `typed`/`reason` and isn't logged (answer has `grace: true`). Added times are `{rule: ms}` in `storage.local.custom_block_added` (`RULE_ADDED_KEY`), pruned to rules still in grace on every write; `graceUntil(addedAt, now)` gives 0 without a time (rules from before), after 30 min, or if the clock reads earlier than the add. Re-adding a rule that's already there keeps its old time (no reset loophole). The block page shows "Undo block (N min left)" for a custom block in grace; options marks it "Free to remove · N min" (refreshes every 30 s) and removes it without the dialog, falling back to the dialog if the grace ran out. Only custom blocks get it: allowing is the loosening step, and removing an allow is already free.

- Default paragraph: `I am willingly disabling <target>`; target = the blocked page's full URL (fragment dropped) when allowing from the block page and the URL really is blocked by that rule (custom or main list), else the rule.
- Custom paragraph (`storage.local.challenge_paragraph`, written by options): used only if longer than `DEFAULT_CHALLENGE` ("I am willingly disabling [full website url]", 43 chars) and ≤ 2000; `[url]` is replaced by the target. A too-short stored value falls back to the default.
- Match: exact and case-sensitive, whitespace runs collapsed. Reason: required, ≤ 500 chars.
- Each success appends `{at, action: "allow"|"unblock", rule, url?, reason}` to `storage.local.unblock_log` (capped at 1000).
- Stateless (no challenge ids), so it survives the event page unloading.

## Message API (`runtime.sendMessage`)

`GET_STATUS` (→ `domainCount`, `source`, `listVersion`, `listModified`, `fetch` = `main_list_status`, rule counts), `REFRESH_MAIN_LIST` (download now; → `{success, added, removed, count}` or `{success:false, error}`; shared with the alarm, one at a time), `CHECK_URL {url}`, `GET_USER_RULES` (→ sorted `allowlist`, `customBlocks`, `customBlockGrace` = `{rule: graceEndsMs}`), `ADD_CUSTOM_BLOCK {rule}` (→ `graceUntil` or null) / `ADD_ALLOWLIST {rule, url?, typed, reason}` (each removes the same rule from the other list), `REMOVE_CUSTOM_BLOCK {rule, typed, reason}` (`typed`/`reason` not needed in the grace period), `REMOVE_ALLOWLIST {rule}`, `GET_CHALLENGE {action: "allow"|"unblock", rule, url?}` (→ `text`, `rule`, `target`), `GET_UNBLOCK_LOG` (→ `entries`, newest first). A wrong paragraph → `{success:false, error, challenge: <expected>}`; no reason → `{success:false, error, reasonRequired:true}`.

Adds go through `normalizeRule` (lowercase, trim, strip `scheme://` and `#fragment`; reject empty, whitespace, or no `.`/`*`) → `{success:false, error:"Not a valid rule"}` on failure. Removes take the stored string as-is.

## Status and ideas

- Version **1.0.4** (adds the 30-minute grace period for removing a fresh custom block; 1.0.3 added the loosening challenge: typed paragraph + logged reason; time delays were considered and left out). The dev decides when to bump and sign.
- Idea: add confirm button when blocking a site (the 30-minute grace period for removing a fresh block is done)

## Testing

**Run the suite after every change; extend the test files for new behavior instead of writing throwaway scripts.**

```
npm install          # once
npm test             # unit -> web-ext lint -> Firefox e2e
npm run test:unit | npm run lint | npm run test:firefox
npm run update-list  # refresh src/lists/hagezi-nsfw.txt, then unit tests
npm start            # launch Firefox with the extension
npm run build        # zip src/ into dist/
npm run sign         # AMO unlisted signing -> signed .xpi in dist/
```

- Dev machine: Node 22 / npm 10 (NodeSource; web-ext needs Node ≥ 20, Ubuntu's apt only has 18), Firefox 158 at `/usr/bin/firefox`. `npm test` needs no env vars.
- E2E needs network. `FIREFOX_BIN` picks the binary (default `firefox` on PATH); `SCREENSHOT_DIR` saves screenshots. Each run uses a fresh ~70 MB temp profile, deleted at the end; leftovers can fill a small `/tmp` tmpfs and crash Firefox (set `TMPDIR` elsewhere).
- Firefox WebDriver can't screenshot extension pages (`SCREENSHOT_DIR` shots are skipped); to see a page, copy it with a stub `browser` object and use `firefox --headless --screenshot` (drive it from `DOMContentLoaded`, timers run too late).
- E2E covers every feature above (including a real "Check now" download), no console errors, and blocking after Firefox unloads the idle event page. Not covered by e2e: the update path (fetched cache vs newer bundled copy after a version change).
- WebDriver BiDi quirks: scripting extension pages needs `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1`; no direct navigation to `moz-extension://` (hop via web-accessible `blocked.html`); a tab showing an extension page can't navigate away (new tab per step); `page.url()` misses extension redirects (read `location.href`).

## Signing / private install

- Add-on ID `3blocker@hb-ruby` is permanent: user rules are tied to it and AMO owns it under the user's account.
- `npm run sign` uses credentials from `.env` (gitignored, dev machine only) via `node --env-file`. **Never read or print `.env`.**
- Each signing needs a new `version` in `src/manifest.json`. Install the `.xpi` via `about:addons` → gear → Install Add-on From File; the same ID keeps the user's rules.
