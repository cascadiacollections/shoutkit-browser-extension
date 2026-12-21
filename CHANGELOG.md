# Changelog

All notable changes to the ShoutKit browser extension (formerly the S.I.R Chrome extension) are
documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Stations whose stream URL is a playlist now play. A `.pls`, `.m3u`, `.xspf`, or `.asx` URL, or one
  served as `audio/x-scpls`, `audio/x-mpegurl`, `application/xspf+xml`, or `video/x-ms-asf`, is
  fetched by the audio player (the offscreen document on Chromium, the background page on Firefox)
  and its entries are tried in order. Each entry must pass the station stream rules: `http:` or
  `https:`, no user name or password. Limits: a 64 KiB body, 8 seconds for the whole lookup, two
  levels of nested playlists, five entries tried in all, and a playlist that points to itself is
  skipped. URLs with no extension are checked by Content-Type for at most 3 seconds; if that check
  fails they play as before. Audio files (`.mp3`, `.aac`, `.ogg`, …) are not checked.
- Playlist failures say what went wrong in the popup: no playable entry, an HLS-only station, a
  playlist that is too large, or one that could not be loaded. The first three are not retried.
- HLS is still refused. A station URL ending in `.m3u8` is still skipped by name; an `.m3u8` entry
  inside a playlist is read and refused only if it is HLS (`#EXT-X-` tags), so a plain M3U saved as
  `.m3u8` plays.

### Changed

- **Oxlint 1.99.0** and **Oxfmt 0.84.0**. `oxlint-tsgolint` stays at **7.1.2000**; Oxlint 1.99.0
  still accepts `>=7.0.2008`.
- **TypeScript 7.1.2** and **ts-loader 10.0.0-rc.2**. The compiler moves off the 7.1.1 release
  candidate onto the 7.1 stable release. ts-loader 10.0.0 stable is not published yet; rc.2 is the
  loader that typechecks through the 7.1 native API (`typescript/sync`). `oxlint-tsgolint` is
  **7.1.2000**, which embeds TypeScript 7.1. Oxlint 1.98.0 accepts `>=7.0.2008`.
- **Oxlint 1.98.0** and **Oxfmt 0.83.0**. Oxfmt replaces Prettier for `format`, `format:check`, and
  `pre-commit`, covering the same `.js`, `.ts`, `.json`, and `.md` files. Prettier options now live
  in `.oxfmtrc.json`.
- The extension is now ShoutKit, a Radio Browser client, instead of a one-station player for
  SModcast Internet Radio. Manifest and package version are **2.0.0**. No git tag or Web Store
  publish is part of this change.
- Playback uses a Manifest V3 offscreen document on Chromium so audio continues after the toolbar
  popup closes. `app/manifest.firefox.json` is a Firefox variant whose background page plays audio
  directly and does not request the Chromium-only `offscreen` permission.
- Favorites and the last station are stored in `chrome.storage.local`. Nothing plays on install. If
  stored favorites cannot be read, they are left untouched: hearts are disabled and the popup says
  saving is off until a later read works. Before, the next heart replaced them all.
- Stream reconnects are unchanged in spirit: three retries after the first failure, now waiting 2s,
  4s, and 8s. A reconnect does not send another Radio Browser play report.
- The toolbar badge still uses `OFF`, `...`, `ON`, and `ERR`. The colors are darkened so the white
  badge text stays readable.
- Icons are the ShoutKit mark, resized from `site/assets/app-icon-256.png` in
  `cascadiacollections/shoutkit`. Popup colors follow that app's blue accent and coral highlight
  (`ShoutKitTheme.swift`). The Android module still comments an older amber "SIR" palette; this UI
  follows the iOS theme.

### Fixed

- A station a Radio Browser mirror listed twice showed as two rows. Each station is listed once, the
  first kept (matching ShoutKit for iOS and Android).
- Playlists: a hostile `.asx` body could stall the audio player. The ASX tag regex rescanned up to
  2000 characters from every `<ref `, about 50 ms per 64 KiB body on a desktop CPU and more on slow
  ones. ASX and XSPF tags are now found with linear scans that read the same entries.
- Song titles: unquoted values with spaces or commas (`StreamTitle=Earth, Wind & Fire - September;`)
  were cut at the first space; `' - Title'` showed a leading dash; iHeart's nested cue block was
  shown as the song; Triton `text="Artist - Song"` cues were dropped; Latin-1 metadata showed `�`.
  The parser now follows the Android and iOS apps.
- Song titles: `key='` text left in a `title=` or `artist=` field, or in an artist with no title
  (`StreamTitle='Ada='x - ';`), was shown as the song.
- Enabling song titles after two failed reads showed one title and never updated it again.
- A service worker restarted while a stream was still connecting left the offscreen document open,
  so audio could start while the popup showed Stopped.
- A failed storage save after a stream started showed "Couldn't reach Radio Browser" over live
  audio.
- A stream that dropped while Chrome had stopped the idle service worker stopped for good: the drop
  message woke the worker before storage loaded and was ignored, and the load then closed the
  offscreen document. It now reconnects. A song title that woke the worker is shown too.
- Reconnects follow ShoutKit for Android: once a playlist entry has played, a reconnect goes to that
  entry only, and Play reads the playlist again. Before anything plays, an entry that does not start
  within 8 seconds falls over to the next one without spending a reconnect. A stream that never
  starts gives up after 25 seconds; on Firefox it used to stay "Connecting" for good.
- After a worker restart, the playing playlist entry, which can carry a session token, replaced the
  station's URL and was saved with the station and any favorite made from it.
- The popup now loads a station list that failed again when the browser comes back online or the
  popup is shown again, instead of keeping the error up.
- `icy-metaint` and the directory's `Content-Length` are read as plain decimal counts. `0x10`, `+16`
  or `1.6e1` used to mean 16, and a title was read from the wrong bytes.
- Station addresses follow the same host rules as ShoutKit for iOS and Android
  (cascadiacollections/shoutkit#331), in every place one is read: the directory, click reports,
  playlist entries, and stored favorites. A new differential test (`test/url-rules.test.mjs`) feeds
  one address to all of them and fails when they disagree. Refused now:
  - A host with a percent escape (`http://%41.example`, `http://İ%6B`). The browser decoded it to
    another name, `a.example` or `xn--ik-rub`. An IPv6 zone (`%25en0`), which iOS allows, was
    already refused by every browser.
  - An internationalized label whose punycode does not decode (`xn--a.example`, `xn--`). Chrome
    keeps these as written. A label that decodes to something odd, such as `xn--l(-0fu`, still
    plays, as on iOS. A label that starts `xn--xn--` is refused, because Chrome takes it and Node's
    URL parser, which runs the tests, does not.
  - A host that IDNA maps into a quote or backtick (`http://＂` is `http://"/`). A playlist entry
    with that host was refused when it was read again.
  - A host Chrome writes with `%20` (`http://` and a no-break space).
  - A byte-order mark inside a host (`http://1.` and U+FEFF, then `/live`), which IDNA drops. At the
    end of an address it is padding and is trimmed, as before.
  - Anything written beside an IPv6 literal's brackets, which Chrome drops and Node refuses.
- A stream URL over 2000 characters from the directory or storage was cut to 2000 and could become
  another address that still passed. It is now refused, as a playlist entry that long already was.
  Click reports are trimmed as directory records are.

### Removed

- Prettier is no longer a dependency. Format-on-save uses the Oxc extension (`oxc.oxc-vscode`).
- The hard-coded S.I.R stream is not the default and is not an optional preset. Checked
  **2026-11-28**:
  - `GET https://broadcast.shoutcheap.com/proxy/willradio/stream` (the URL v1.4.3 played) returned
    **HTTP 502 Bad Gateway**, `Server: cc-web/1.6.3`, `Content-Type: text/html`,
    `Content-Length: 117`, body
    `Sorry, an error occurred while attempting to load the requested page.` The same 502 was
    returned for `/proxy/willradio`, `/proxy/willradio/`, the `http://` URL, and with
    `Icy-MetaData: 1`. DNS for `broadcast.shoutcheap.com` resolved (`209.133.221.250`); `GET /` on
    that host returned 200 and redirected to a login page. The station proxy is what failed.
  - `https://www.smodcast.com/sir` still links to
    `https://cp12.shoutcheap.com:2199/tunein/willradio.pls`. Requesting the `http://` playlist
    returned **302** to that HTTPS URL. The certificate is `CN=radio.shoutcheap.com` with SAN
    `DNS:radio.shoutcheap.com` only, so the hostname does not match. With verification disabled the
    body was `Unable to access account for willradio: Invalid username or password`.
  - `GET https://all.api.radio-browser.info/json/stations/search?name=smodcast&hidebroken=false&limit=5`
    returned `[]`.
- A preset of either URL would only surface an error, including if someone tapped it "in case it
  returns." If S.I.R comes back, add a curated station or let Radio Browser list it.

### Fixed

These match the same fixes in ShoutKit for Android (#382) and iOS (#324).

- A station that hung up a few seconds after every rejoin was retried forever, because reaching Live
  refunded all three reconnect attempts. The budget now comes back only after the stream stays up
  for 30 seconds. A quicker drop spends from the same three attempts, and then the error with Retry
  shows. Pressing play still starts a fresh budget.
- Radio Browser: an HTML page, plain text or an empty body served with status 200 (a proxy error
  page, a parked mirror) ended the request. It now fails over to the next mirror. JSON that is not a
  station list still fails once.
- Radio Browser: response bodies had no size limit. They are now read as a stream and a body over 4
  MiB fails over without being read further, or unread if `Content-Length` is already too large. A
  connection that drops mid-body also fails over now.
- Radio Browser: with three or more discovered mirrors, the last-resort mirror
  `all.api.radio-browser.info` was never tried. The last of the three attempts now goes there.
- Radio Browser: the fallback mirrors `at1` and `nl1` no longer resolve (checked 2026-12-15), so
  each cost a failover attempt. They are dropped; `de1`, `de2` and `all.api` remain.
- Radio Browser: a clock set back kept the mirror list and the one-minute Popular cache fresh for
  the whole jump. An entry dated in the future is now stale.
- Already correct, now covered by tests: a mistyped or `null` field or a `null` record skips that
  record only; padded `url`, `url_resolved` and station IDs are trimmed; a `"name": null` entry in
  the server list is skipped without losing the rest; stations with a blank name or no station ID
  are not listed.

### Changed (earlier unreleased maintenance)

- **Modernized Chrome type definitions**: Migrated from deprecated `@types/chrome` (0.1.34) to
  official Google-maintained `chrome-types` (0.1.414)
- **Updated TypeScript target**: Upgraded from ES2020 to ES2023 for latest JavaScript features
- **Improved module resolution**: Changed from `node` to `bundler` for better modern bundling
  support
- **Updated ESLint configuration**: Updated ecmaVersion from 2022 to 2023 to match TypeScript target
- **Updated webpack ts-loader**: Configured explicit ES2023 target for consistent compilation
- **Updated dependencies**: Updated @typescript-eslint packages to 8.53.1 and prettier to 3.8.1

### Fixed

- Fixed webpack configuration to properly detect and apply production mode minification
- Fixed npm package script to create zip with correct structure (manifest.json at root)

### Technical Improvements

- Production builds now properly minified (~2.5KB vs ~4KB previously)
- Package script now matches CI workflow structure for consistency
- Webpack config now uses `argv.mode` instead of `process.env.NODE_ENV` for mode detection
- Added triple-slash reference directive for chrome-types integration

## [1.4.3] - 2025-06-02

### Added

- Enhanced error handling with automatic retry logic
- Visual feedback improvements with color-coded badges
- Loading state indicator
- TypeScript strict mode configuration
- Comprehensive test suite
- ESLint configuration for code quality
- GitHub Actions CI/CD pipeline
- Contributing guidelines
- Detailed README with usage instructions

### Changed

- Refactored MediaPlayer class with better architecture
- Improved state management with explicit state tracking
- Enhanced badge system with multiple states (OFF/ON/Loading/Error)
- Updated build system with better webpack configuration
- Modernized TypeScript configuration with strict settings
- Updated package.json with comprehensive scripts

### Fixed

- Version synchronization between package.json and manifest.json
- Badge text and color updates for all states
- Proper error handling for stream disconnections
- Memory leaks from event listeners

### Technical Improvements

- Added private class fields for better encapsulation
- Implemented proper TypeScript interfaces
- Added retry mechanism with configurable parameters
- Enhanced audio event handling
- Improved Chrome extension lifecycle management

## [1.4.1] - Previous Release

### Added

- Basic Chrome extension functionality
- Simple play/pause toggle
- Badge status indicator
- SModcast Internet Radio streaming

### Features

- One-click play/pause functionality
- Basic error handling
- Chrome extension badge status
