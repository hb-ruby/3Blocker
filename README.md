# 3Blocker

A simple Firefox extension that blocks adult websites, plus any other sites you add yourself.
It only blocks: there are no timers, schedules or statistics.

## Usage

The main blocklist is [HaGeZi's NSFW list](https://github.com/hagezi/dns-blocklists)
(about 80,000 adult domains). It's always on and is updated automatically once a week.

On top of that you have two lists of your own:

- **Your blocklist** for any other site or page you want blocked. Click the toolbar button on
  the site and choose **Block site** (the whole site, e.g. `reddit.com` and all its subdomains) or
  **Block page** (just that exact address).
- **Your allowlist** for exceptions to any block, your own or the main list's, e.g. block
  `reddit.com` but allow `reddit.com/r/science*`, or allow a site the main list blocks by mistake.
  Use **Allow this site** on the block page, or add it on the options page.

Both lists can be viewed and edited on the options page (the list button in the popup).

Blocking is instant, but loosening is not: to **allow a site** or **remove a block** you first
type out a sentence by hand (no pasting), by default `I am willingly disabling <the site>`, then
give a reason. On the options page you can replace that sentence with a longer paragraph of your
own (put `[url]` in it to name the site), and see the **unblock log** of everything you've
unblocked and why.

Made a mistake, or just testing? For **30 minutes** after you add a block, you can remove it
without the sentence: "Undo block" on its block page, or "Remove" on the options page (marked
"Free to remove"). Re-adding a block that's already there doesn't restart the 30 minutes.

The block page can also display a custom message, set on the options page.

If 3Blocker is removed, Firefox opens a short page ([hb-ruby.github.io/3Blocker](https://hb-ruby.github.io/3Blocker/))
asking you to take a minute and explaining how to put it back. The page sends and stores nothing.

### How it works

Every time you open a page, Firefox holds the request while 3Blocker checks the address. The first
match decides:

1. **Your allowlist**: the page loads.
2. **Main blocklist**: blocked.
3. **Your blocklist**: blocked.
4. **No match**: the page loads.

A blocked page never reaches the site. You're sent straight to 3Blocker's block page, which shows
the address, the reason and the rule that matched.

Rules on your own lists match like this:

| Rule | Matches |
|---|---|
| `example.com` | The whole site and all its subdomains (`www.example.com`, `m.example.com`, …) |
| `www.example.com` | That subdomain only (and anything under it) |
| `example.com/page?id=1` | That exact address only |
| `example.com/videos*` | Anything that fits the pattern, on any subdomain; `*` matches any text |

The main blocklist only contains domains, so it always blocks whole sites (and their subdomains).
A copy comes with the extension, and once a week 3Blocker downloads the latest version from GitHub
(or the jsDelivr mirror if GitHub fails) and replaces it, even if the new list is shorter. Only the
list file is downloaded; nothing about you is sent. The options page shows the list's size and
version, when it was last downloaded, how many domains that download added (▲) and removed (▼),
when the next check is, and has a **Check now** button.

- Only full page loads over `http`/`https` are checked, not images or scripts inside a page.
- Sites that change their address without reloading the page (common on modern web apps)
  are checked too, and redirected to the block page if needed.
- Pop-ups inside a page that don't change the address can't be blocked.

## Install

To install, clone the repo and build a signed `.xpi` (needs Firefox 140+ and Node 20+):

1. `git clone https://github.com/hb-ruby/3Blocker.git && cd 3Blocker && npm install`
2. Put your [AMO API keys](https://addons.mozilla.org/developers/addon/api/key/) in a `.env` file as
   `WEB_EXT_API_KEY=…` and `WEB_EXT_API_SECRET=…`. If you're not the owner of this add-on, also change
   the add-on ID (`browser_specific_settings.gecko.id`) in `src/manifest.json` to one of your own.
3. Run `npm run sign`. Mozilla signs it privately (it isn't published on addons.mozilla.org)
   and the signed `.xpi` lands in `dist/`.
4. In Firefox, open `about:addons` → gear icon → **Install Add-on From File…** and pick the `.xpi`.

Updating works the same way: raise `version` in `src/manifest.json`, sign again and install over
the old one. Your own rules are kept.

### Development and license

The extension itself is everything in `src/` and has no dependencies; the npm packages are only
for testing and building.

```
npm install          # once
npm start            # open Firefox with the extension loaded (temporary, from src/)
npm test             # unit tests, web-ext lint, then end-to-end tests in headless Firefox
npm run update-list  # refresh the bundled copy of the main blocklist before a release
npm run build        # zip src/ into dist/ (unsigned)
npm run sign         # signed .xpi in dist/ (see install above)
```

The end-to-end tests need Firefox 140+ on `PATH` (or set `FIREFOX_BIN`) and network access.

3Blocker itself is released under the [MIT License](LICENSE). The main blocklist is
[HaGeZi's DNS Blocklists](https://github.com/hagezi/dns-blocklists) NSFW list, licensed under the
GNU GPL v3; the bundled copy (`src/lists/hagezi-nsfw.txt`) is shipped with its license in
`src/lists/LICENSE-hagezi.txt`.
