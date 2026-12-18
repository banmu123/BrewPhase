# Project Status

Objective status of the BrewPhase repository. Every statement below belongs to one of three kinds,
and the kind matters:

1. **Repository state** — visible in the files, code and git history of this repository.
2. **Reproducible results** — produced by the build / test / verification commands listed below.
3. **External or maintainer-held facts** — App Store listings, GitHub Releases, GitHub Pages,
   repository secrets, signing identities and local test runs. These cannot be re-derived from the
   source tree alone; the checking method and date are stated where they are used.

**This document is the single source of truth** for platform requirements, distribution status,
test counts, signing state and known limitations. `README.md` and `README.zh-CN.md` link here instead
of repeating numbers. If two files disagree, fix the other one.

**No adoption metrics are claimed.** Install counts, ratings, download counts and tester numbers live
in App Store Connect / GitHub and are not verifiable from this repository.

**Last reviewed: 2026-11-16** (Asia/Shanghai). Repository is public; default branch `main`.

---

## 1. Development status

| | |
|---|---|
| Status | **Actively developed.** The iPhone app ships **2.0** on the App Store with Coffee + Records + Canvas; the desktop app ships `desktop-v0.2.5` on GitHub Releases. |
| Main branch | `main`; all work lands here, no maintenance branches |
| Latest shipped release | **iOS 2.0**, App Store, released **2026-11-17** (verified on the public App Store product page, 2026-12-18). Desktop: `desktop-v0.2.5`, published 2026-11-29 (GitHub Releases API). |
| Version in `main` | iOS `MARKETING_VERSION = 2.0`, `CURRENT_PROJECT_VERSION = 1`; Desktop version per `Desktop/package.json`. |
| Repository visibility | **Public** (verified via `GET /repos/banmu123/BrewPhase`, 2026-11-16) |
| Maintainers | 1 active maintainer (`banmu123`) — see [Maintenance](#9-maintenance) |
| Languages | English + Simplified Chinese in the UI; 1,141 localisation keys |

> **Correction 2026-12-18:** this document previously recorded the shipped iOS build as **1.1**
> (Coffee only) and called 2.0 "in development — not published". That is stale. The **public App
> Store product page now shows Version 2.0, released 2026-11-17**, with Records and Canvas shipped
> alongside Coffee. Xcode `MARKETING_VERSION = 2.0` therefore matches the shipped version. Where
> older sections below still say "1.1" or "unreleased 2.0", read them as historical snapshots and
> defer to the App Store product page for current iOS status. Desktop details should be read against
> the latest GitHub Release (`desktop-v0.2.5`), not the older `0.1.x` entries retained below.

### 1.1 Distribution status

*Built* means an artifact can be produced from this repository. It does **not** mean it is publicly
available.

| Surface | Stage | What exists today | How to get it | Evidence |
|---|---|---|---|---|
| iPhone app | **Available** | App Store **2.0**, `com.brewphase.ios`, free, US storefront, EN + ZH. Ships Coffee + Records + Canvas, stock ledger, quick log, on-device insights, Ask, export and full backup | [App Store](https://apps.apple.com/us/app/brewphase/id6815591631) | Public App Store product page, Version 2.0 / 2026-11-17, verified 2026-12-18 |
| iPhone app, `main` | **Tracks shipped 2.0** | Coffee + Records + Canvas are in the App Store build; LAN sync remains desktop-only unless stated otherwise | Build from source, or App Store 2.0 | `BrewPhase.xcodeproj/project.pbxproj`, public App Store product page |
| macOS Desktop | **Published (prerelease)** | arm64 `.dmg` + `.zip` with `.sha256` sidecars. `desktop-v0.1.4` (published 2026-11-16): per-card AI workspaces, right-rail workspace layout, local reply intelligence; Developer ID signed with hardened runtime, Apple notarization **Accepted** (`d91fd530-c41c-447a-8322-490bb6ad7429`), ticket stapled to the app; the dmg was signed afterwards but not submitted to notary on its own — the app inside is already stapled, so `spctl` on the mounted app reports `accepted / Notarized Developer ID`. `desktop-v0.1.3` (2026-11-15) is the previous notarized + stapled macOS build and introduced update awareness (check + notify + manual download). `desktop-v0.1.2` (signed only, **not notarized**) is superseded — it caused the Gatekeeper warning on first launch. No Intel build. | Anonymous download from the Releases page | GitHub Releases API, 2026-11-16; `Desktop/release/` is gitignored |
| Windows Desktop | **Published (prerelease), unsigned** | NSIS x64 `.exe` + `.sha256` in `desktop-v0.1.4` (2026-11-16, CI-built from `main`; earlier in `desktop-v0.1.3` / `0.1.2` / `0.1.0`); includes update awareness (check + notify, manual download); no Authenticode certificate, never installed on real hardware; no MCP bridge | Anonymous download from the Releases page | GitHub Releases API, 2026-11-16 |
| Linux Desktop | **Not supported yet** | `AppImage` target kept in config; no build, no verification | — | `Desktop/electron-builder.yml` |
| MCP / AI Action Gateway | **Built, not published** | Ships with the desktop app on macOS; 27 tools, 8 scopes. Not available on Windows | Run from source, or point a client at the packaged `Resources/mcp/stdio.mjs` | `Desktop/docs/MCP_TOOLS.md`, `Desktop/src/mcp/` |

There are **five published GitHub Releases** (all prerelease, anonymously downloadable):
`desktop-v0.1.0` (2026-11-10, tag at `f9fee39`), `desktop-v0.1.1` (2026-11-11, signed +
notarized macOS), `desktop-v0.1.2` (2026-11-15, signed-only macOS arm64 + unsigned Windows x64),
`desktop-v0.1.3` (2026-11-15, notarized + stapled macOS arm64, unsigned Windows x64, update
awareness) and `desktop-v0.1.4` (2026-11-16, notarized + stapled macOS arm64 with AI card
workspaces and reply intelligence, plus an unsigned Windows x64 NSIS `.exe` built by CI). The iOS
app's download entry
(`AppLinks.desktopDownload`) points at the Releases page; the previously planned
`commitbrew.com/brewphase` page (HTTP 404) is no longer required for downloads.

## 2. Supported platforms & minimum requirements

| Platform | Requirement | Notes | Evidence |
|---|---|---|---|
| iPhone (App Store) | **iOS 18.0+**, iPhone only | Bundle `com.brewphase.ios`; `TARGETED_DEVICE_FAMILY = 1`; Swift 5.0 | `BrewPhase.xcodeproj/project.pbxproj`; iTunes `minimumOsVersion: 18.0` |
| macOS Desktop | **Not declared in the repository** | Only arm64 has been built. No minimum macOS version is specified in config or docs, so it **cannot be confirmed** here | `Desktop/electron-builder.yml`, `Desktop/README.md` |
| Windows Desktop | **Cannot be confirmed** | Config targets NSIS x64; an unsigned installer is published, but no install or device test has occurred | `.github/workflows/desktop-release.yml`, GitHub Releases API |
| Linux Desktop | **Not supported** | `AppImage` target retained in config only | `Desktop/electron-builder.yml` |
| MCP | macOS / Linux (Unix domain socket) | Windows Named Pipe ACL unverified; no TCP fallback; V1 explicitly does not support Windows | `Desktop/docs/MCP_ARCHITECTURE.md`, `Desktop/docs/MCP_SECURITY.md` |
| LAN sync | Both devices on the same local network | Plain HTTP, preferred port 47821; no TLS, no public relay | `Desktop/docs/SYNC_PROTOCOL.md`, `BrewPhase/Sync/SyncNetworkClient.swift` |
| Development toolchain | Node 22, pnpm 10.34.5, Xcode for iOS | CI pins Node 22 and pnpm 10.34.5 | `.github/workflows/desktop-release.yml` |

App Store availability was confirmed on the **US** storefront. The `country=cn` iTunes lookup
returned no result on 2026-11-10; whether the app is available in other storefronts is a
maintainer-side fact (see [§10](#10-items-requiring-maintainer-confirmation)).

## 3. Implemented features

**Shipped in iOS 2.0** (from the App Store 2.0 "What's New" and product page, verified 2026-12-18):
three spaces — Coffee, Records and Canvas; bean lifecycle with roast/opening dates and a stock
ledger that deducts grams per brew; editable flavour-phase rules and reminders; brew and tasting
records with a 30-second quick log; **Records** with four carriers (link/image/video/text), tags,
full-text search and platform-aware cards; **Canvas** as a pannable, zoomable board where one record
can sit on several canvases; on-device insights and Ask over a bundled coffee knowledge base;
optional user-configured Ollama endpoint; JSON/CSV export and full backup with integrity-checked
restore. (Historical 1.1 shipped only the Coffee notebook; 2.0 added Records and Canvas on
2026-11-17.)

**Implemented in `main`/desktop, not shipped on iOS**:
- **Records** — four carriers (`link`, `image`, `video`, `text`), local media persistence,
  many-to-many tags, search and filters, platform-aware cards (`BrewPhase/Features/Records/`,
  `BrewPhase/Services/Link/`).
- **Canvas** — infinite canvas, world-coordinate nodes, multiple canvases, node notes
  (`BrewPhase/Features/Canvas/`, `Desktop/docs/CANVAS_SPEC.md`).
- **LAN sync** — pairing QR, snapshot + change log, chunked media with SHA-256 and resume, conflict
  reporting, device revocation, scoped wipe (`BrewPhase/Sync/`, `Desktop/docs/SYNC_PROTOCOL.md`).
- **Desktop companion** — Coffee / Records / Canvas on Electron with local SQLite, guarded link
  metadata resolution, derived-metadata table that cannot create sync conflicts
  (`Desktop/README.md` §已实现).
- **MCP V1** — 27 tools, 8 scopes, per-client tokens, stdio server + Unix socket bridge, write
  audit and idempotency (`Desktop/docs/MCP_*.md`).

**Explicitly not implemented**: bidirectional sync, TLS for LAN sync, Bonjour auto-discovery,
desktop video playback and system reminder scheduling, Canvas drawing tools, automatic updates,
Windows MCP support. `Desktop/README.md` §未实现 is the authoritative list.

## 4. Test & CI status

Unit, integration and e2e tests live next to the code. The iOS suite runs in the simulator; Desktop
unit/integration tests run without a device; Playwright e2e drives a real Electron app and needs a
graphical session.

| Suite | Where | Count | How counted | Last known execution |
|---|---|---|---|---|
| iOS XCTest | `BrewPhaseTests/` | **40 files / 702 test methods** (44 `XCTestCase` subclasses) | Static: `find … -name '*.swift' \| wc -l`; `grep -rhoE 'func test[A-Za-z0-9_]*\(' \| wc -l` | 702 passed, 0 failures — maintainer's local `xcodebuild test` run, 2026-11-09 |
| Desktop Vitest | `Desktop/tests/unit/`, `Desktop/tests/integration/` | **887 passed**, 68 test files | `pnpm test` (config includes unit + integration only); file count from `ls tests/unit/*.test.ts tests/integration/*.test.ts \| wc -l` | Local run, 2026-11-16 |
| Desktop e2e | `Desktop/tests/e2e/` | **13 passed / 2 skipped** | `pnpm e2e` (Playwright + real Electron) | Local run, 2026-11-09 |
| Localisation | `Tools/Localization/` | **1,141 keys** in both `.lproj` tables | `python3 Tools/Localization/check.py` | Local run, 2026-11-10 |
| Typecheck / build | `Desktop/` | passed | `pnpm typecheck`, `pnpm build` | Local run, 2026-11-10 |

> **Honesty note on these numbers.** The execution counts are maintainer-side local records (kept in
> `.workbuddy/memory/`, which is not tracked by git), not CI badge results. Static method counts are
> reproducible with the commands above. The same suite runs in CI on `macos-latest` and
> `windows-latest`; on 2026-11-16 the macOS leg failed one assertion in
> `tests/unit/local-workspace-service.test.ts` — it compared a `realpath`-normalised path against the
> raw `tmpdir` path, and `/var` is a symlink to `/private/var` on macOS. Fixed in `133ac12`.

**CI.** [`.github/workflows/desktop-release.yml`](../.github/workflows/desktop-release.yml) is the
only workflow in the repository. `name: Desktop Release`; triggers are `push` on `desktop-v*` tags
and `workflow_dispatch`. Two build jobs (`macos-latest`, `windows-latest`) run install → typecheck →
unit tests → build → packaging → artifact upload (14-day retention); a third job creates a **draft**
`--prerelease` GitHub Release on tag builds. e2e is deliberately not in CI.

- First executed 2026-11-10 via `workflow_dispatch` (run `42761926389`): **both jobs green**,
  unsigned macOS/Windows artifacts produced. The tag-triggered run `42757128255` (fired by the
  `desktop-v0.1.0` release publishing its tag) failed on tests before the fixes landed on `main`.
- `GET /actions/secrets` → **total_count: 0**. None of the seven signing/notarisation secrets are
  configured, so CI packages stay unsigned.
- There is **no pull-request CI, no test-on-push workflow, and no nightly job**. The README badge
  points to the packaging workflow only.
- The 97 historical Actions runs in this repository are all `pages build and deployment` (latest
  2026-10-28). `GET /repos/.../pages` currently returns **404**, i.e. Pages is not active now.

## 5. Build & release

| Step | Command / mechanism | Source |
|---|---|---|
| Desktop dev | `pnpm install` → `pnpm dev` | `Desktop/package.json` |
| Desktop verification | `pnpm typecheck && pnpm test && pnpm build && pnpm e2e` | `Desktop/package.json` |
| Desktop packaging | `pnpm dist` (`electron-vite build && electron-builder`), or `pnpm exec electron-builder --mac --arm64` | `Desktop/package.json`, `Desktop/README.md` |
| MCP server | `pnpm mcp:build` → `pnpm mcp:start` | `Desktop/package.json` |
| iOS | `Tools/run.sh` (build → install → simulator → screenshots → OSLog); `xcodebuild test` for the suite | `Tools/run.sh`, `BrewPhase.xcodeproj/` |
| Localisation | `python3 Tools/Localization/generate.py` then `check.py` | `Tools/Localization/` |
| CI release | `desktop-v*` tag → draft prerelease with dmg/zip/exe | `.github/workflows/desktop-release.yml` |

Artifact names follow `BrewPhase-${version}-${os}-${arch}.${ext}`. Targets: macOS `dmg + zip`,
Windows NSIS `exe`, Linux `AppImage` (config only). `npmRebuild: false` + `asarUnpack` are used
because `better-sqlite3` 13 loads platform N-API prebuilds shared between Node and Electron.

**Release state (2026-11-16):** five published prereleases — `desktop-v0.1.0`, `0.1.1`, `0.1.2`,
`0.1.3`, `0.1.4` — each anonymously downloadable with `.sha256` sidecars:
`desktop-v0.1.4` carries `BrewPhase-0.1.4-mac-arm64.dmg` / `.zip` (signed, notarized, stapled) and
`BrewPhase-0.1.4-win-x64.exe` (unsigned, CI-built). Windows assets for 0.1.0/0.1.2/0.1.3 were also
built by CI; the macOS assets were built and notarized locally, because CI holds **no** signing
secrets. Automatic installation of updates (`electron-updater`) is not implemented; update awareness
(reads GitHub Releases, notifies in Settings → General, opens the download page) is — it sends no
device or journal data. Install steps are in [`INSTALL.md`](INSTALL.md).

## 6. Code signing & notarization

| Artifact | State | Evidence |
|---|---|---|
| macOS arm64 `.app` | Signed with `Developer ID Application: Zhenkang Chen (TGA82PM3DZ)`, hardened runtime (`flags=0x10000(runtime)`), secure timestamp | `codesign -dv --verbose=4`, `codesign --verify --deep --strict` |
| macOS arm64 `.app` | Apple notarization **Accepted**, ticket stapled | submission `19c5f8b2-76f7-49ad-beaa-a02e670cee04`; `xcrun stapler staple/validate` |
| macOS arm64 `.dmg` | Signed separately, Apple notarization **Accepted**, ticket stapled | submission `fb79888c-0612-4649-81d5-fdfcb85c1e23`; `codesign -dv`, `stapler validate` |
| Gatekeeper | `spctl --assess` → `accepted / source=Notarized Developer ID` for both app and dmg | Local verification, 2026-11-10 |
| Release `.zip` | Rebuilt from the stapled `.app` with `ditto -c -k --keepParent`; `.zip` itself cannot be stapled | Local verification, 2026-11-10 |
| SHA-256 | Two `.sha256` files, `shasum -a 256 -c` passes | `Desktop/release/` (gitignored) |
| Windows | No Authenticode signature; no certificate, no `signtool` run | Published `.exe` assets in `desktop-v0.1.0` … `desktop-v0.1.4` (GitHub Releases API) |
| CI signing | **Not configured** — 0 repository secrets | `GET /actions/secrets`, 2026-11-29 |

**0.2.5 (2026-11-29):** rebuilt locally with `APPLE_KEYCHAIN_PROFILE=BrewPingNotary`; the `.app`
submission `14562dba-c98c-4e62-a553-7ea078b51922` was Accepted and stapled. The `.dmg` was signed
separately, notarized under `3947aabe-c3bc-490c-b2d8-710e0dbdbd08` (Accepted), and stapled.
`spctl --assess` returns `accepted / source=Notarized Developer ID` for both the app and the DMG.

Notarization was performed **locally** with the keychain profile `BrewPingNotary` (same Apple Team
ID, inherited from the maintainer's other project) using `xcrun notarytool submit` +
`notarytool info` polling, not through electron-builder's `mac.notarize` or an App Store Connect API
key. No `.p8` file is required for this local path. CI would need the seven secrets listed in
`Desktop/README.md` (`MAC_CERT_P12_B64`, `MAC_CERT_PASSWORD`, `APPLE_API_KEY_P8_B64`,
`APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, `WIN_CERT_P12_B64`, `WIN_CERT_PASSWORD`).

Signed and notarized do **not** by themselves mean published — 0.1.0 spent a day as an unpublished
draft. All five `desktop-v*` releases are public now, and 0.1.3 / 0.1.4 were each signed, notarized
and stapled before upload (0.1.4 app submission `d91fd530-c41c-447a-8322-490bb6ad7429`).

## 7. Privacy & security status

- No account system, no telemetry, no analytics / advertising / crash-reporting SDK in either target
  (verified against `project.pbxproj` framework lists and `Desktop/package.json` dependencies).
- Data at rest: iOS SwiftData in the app sandbox; Desktop `brewphase.db` (SQLite) plus a media
  directory under Electron `userData`. iOS pairing token in Keychain; Desktop stores only
  `sha256(token)`. MCP token is shown once, passed via `BREWPHASE_MCP_TOKEN`, and stored hashed.
- MCP boundary: 8 scopes, per-request validation in Electron main, write-only audit in
  `mcp_operation_log`, no SQL / filesystem / delete / media-upload tool, no TCP listener. Writes are
  `desktop_local_only` and are not pushed back to iOS.
- Electron boundary: `contextIsolation`, sandbox, no Node integration, Zod-validated IPC with sender
  checks, custom media protocol, CSP restricting embeds to YouTube and Bilibili player domains.
- **LAN sync is unencrypted HTTP**, without TLS. Bearer identity plus timestamp/nonce/HMAC-SHA256
  provide authentication, integrity and replay protection — **not confidentiality**. The pairing
  code, token, sync JSON and media chunks travel in plaintext on the LAN.
- **Optional external egress exists**: link metadata resolution (SSRF-guarded with DNS and redirect
  checks), remote preview images, YouTube/Bilibili embeds, and a user-configured Ollama server.
  Core coffee logging works offline, but the app is not "fully offline" in the current `main`.
- Privacy policy source: [`docs/privacy.html`](privacy.html) (bilingual). Its public URL
  `https://banmu123.github.io/BrewPhase/privacy.html` returned **HTTP 404** on 2026-11-10 because
  GitHub Pages is not enabled. The policy also predates Records / Canvas / LAN sync and still states
  that core features make no network requests — it needs an update before those features ship.

## 8. Known limitations

1. **iOS and desktop ship at different version numbers and with different scopes.** App Store 2.0
   ships Coffee + Records + Canvas on iPhone; the desktop `desktop-v0.2.5` adds the wide-screen
   workspace, LAN sync and the optional Local MCP gateway. MCP is not in the iOS build.
2. **Desktop distribution is prerelease-only.** Five `desktop-v*` releases are public and anonymously
   downloadable, but none is a stable "1.0", all are marked prerelease, and there is no download page
   outside GitHub Releases.
3. **No LICENSE file.** `GET /repos/.../license` → 404; GitHub reports `license: None`. Until one is
   added, the repository is all-rights-reserved by default.
4. **No `CONTRIBUTING.md`, `SECURITY.md`, PR CI or test-on-push workflow.**
5. **GitHub Pages is not enabled**, so the privacy policy URL embedded in the app is a 404; the
   policy text is also out of date relative to `main`.
6. **Windows installers are unsigned** — no Authenticode certificate, so SmartScreen warns on every
   fresh download. The release is built by CI, the checksum is published, but no certificate.
7. **LAN sync has no TLS** and is one-way (iOS → Desktop). MCP writes stay on the desktop.
8. **Real-device end-to-end sync validation is incomplete.** Coverage is integration-level (real
   HTTP + real SQLite); the iPhone ↔ Mac pass is still in progress
   (`Desktop/docs/REAL_DEVICE_SYNC_GUIDE.md`).
9. **The Windows build has never been installed on real Windows hardware** — packaging and CI pass,
   but install, first-run and MCP behaviour are unverified. MCP V1 does not support Windows Named
   Pipes at all. Linux has no build or verification.
10. **macOS is arm64 only** — no Intel or universal build.
11. **No automatic updates** for the desktop app.
12. **Unfinished capabilities**: Bonjour auto-discovery, TLS, bidirectional sync, Canvas drawing,
    desktop video playback, system reminder scheduling
    (`Desktop/README.md` §未实现, `Desktop/docs/ROADMAP.md`).
13. **Version numbers differ by surface but are no longer "unreleased"**: Xcode
    `MARKETING_VERSION = 2.0` matches the shipped **App Store 2.0** (2026-11-17); desktop ships on
    its own `desktop-v0.2.5` cadence (2026-11-29). Earlier notes claiming an "unreleased 2.0" are
    stale and were corrected 2026-12-18.
14. **Screenshot coverage is uneven.** `docs/screenshots/` holds three groups:
    - `appstore-0*.jpg` — official App Store frames captured from the earlier iOS 1.1 build (historical; current App Store release is 2.0);
    - `desktop-{studio,coffee,records,canvas}-{en,zh}.jpg` — Desktop 0.1.4, 1440×900, seeded demo
      library, regenerated with `README_SHOTS=1 npx playwright test readme-shots` (see
      `Desktop/tests/e2e/readme-shots.spec.ts`);
    - `01-…-10-*.png` — simulator captures from 2026-09 that predate the three-tab UI; kept as
      verification evidence, **not** product imagery.

    There is **no Windows screenshot** (the build has never run on Windows hardware), no dedicated
    Records / Canvas imagery from the iOS 2.0 release, and no MCP screenshot. Desktop 0.2.5 captures
    do show Coffee / Records / Canvas.
15. **Single maintainer** — bus factor 1; response times depend on one person.
16. **App Store metrics and regional availability are not in the repository** and are not claimed.

## 9. Maintenance

| Process | How it works |
|---|---|
| Maintainer | One active maintainer (`banmu123`): reviews PRs, builds and signs packages, handles releases |
| iOS release | Built and submitted from Xcode / App Store Connect; repository has no iOS release workflow |
| macOS release (actual) | Built locally with `electron-builder` (on this machine `NODE_TLS_REJECT_UNAUTHORIZED=0` is needed for the proxy certificate), signed with the keychain Developer ID, then `notarytool submit --keychain-profile BrewPingNotary` + `stapler staple`; dmg signed as well. The HTTP 403 "a required agreement is missing or has expired" that blocked 0.1.2 no longer reproduces — 0.1.3 shipped signed + notarized + stapled. Release and assets are created/uploaded through the GitHub API |
| macOS / Windows release (configured) | `desktop-v*` tag → `.github/workflows/desktop-release.yml` → artifacts + draft prerelease. First executed 2026-11-10, both jobs green (unsigned); secrets still not configured |
| Issue / PR process | GitHub Issues / PRs; no templates and no required CI checks yet |
| Security reports | No `SECURITY.md`; use a private GitHub Security Advisory or an issue |
| Repository conventions | Localised strings via `L()` + `Tools/Localization/`; no destructive SwiftData schema changes without a migration plan; changes land on `main` |

## 10. Items requiring maintainer confirmation

These cannot be derived from the source tree. They are deliberately **not** asserted above.

| Item | Why it cannot be confirmed here | Where to check |
|---|---|---|
| App Store availability outside the US storefront; whether 2.0 has been submitted; TestFlight status | Store distribution is managed in App Store Connect, not in git | App Store Connect |
| ~~Draft release `439332432` published?~~ Resolved 2026-11-10: published as `desktop-v0.1.0` (prerelease) | Was a publishing decision; now a repository fact (§1) | GitHub Releases |
| Whether GitHub Pages will be enabled for `docs/`, and when the privacy policy will be rewritten | Pages config returns 404; policy text is stale | Repository Settings → Pages; `docs/privacy.html` |
| Whether a separate `commitbrew.com` download page is still wanted | Optional since 2026-11-10: the iOS download entry points at GitHub Releases | Site deployment |
| Choice of open-source license | No LICENSE file exists | Maintainer decision |
| Whether signing secrets will be added to CI, and whether a Windows code-signing certificate exists | `GET /actions/secrets` → 0; certificates are external | Repository Settings → Secrets; Apple Developer / certificate provider |
| Developer ID certificate expiry and Apple notary credential validity | Keychain / Apple account state, not tracked in git | Local Keychain, Apple Developer account |

## 11. Reproducing this status

```bash
# Repository state
git status --short
git ls-files | grep -E '(^|/)(node_modules|out|release|DerivedData)/' || echo "no build artifacts tracked"
test -f LICENSE && echo "license present" || echo "no LICENSE"
test -f README.md && test -f README.zh-CN.md && test -f docs/PROJECT_STATUS.md && echo "docs present"

# iOS project settings
grep -nE 'IPHONEOS_DEPLOYMENT_TARGET|MARKETING_VERSION|PRODUCT_BUNDLE_IDENTIFIER|TARGETED_DEVICE_FAMILY' BrewPhase.xcodeproj/project.pbxproj

# iOS test method count (static)
find ./BrewPhaseTests -type f -name '*.swift' | wc -l
grep -rhoE 'func test[A-Za-z0-9_]*\(' ./BrewPhaseTests --include='*.swift' | wc -l

# Localisation
python3 Tools/Localization/check.py

# Desktop verification
cd Desktop && pnpm install --frozen-lockfile && pnpm typecheck && pnpm test && pnpm build && pnpm e2e

# Local packaging (unsigned unless a Developer ID identity is available)
cd Desktop && pnpm dist

# macOS artifact verification
codesign --verify --deep --strict --verbose=2 release/mac-arm64/BrewPhase.app
xcrun stapler validate release/mac-arm64/BrewPhase.app
xcrun stapler validate release/BrewPhase-0.1.0-mac-arm64.dmg
spctl --assess --type execute --verbose=4 release/mac-arm64/BrewPhase.app

# External state (requires a token with repo scope)
# GET /repos/banmu123/BrewPhase                       — visibility, license
# GET /repos/banmu123/BrewPhase/releases             — draft / published state
# GET /repos/banmu123/BrewPhase/actions/secrets      — secret names only
# GET /repos/banmu123/BrewPhase/actions/workflows/<id>/runs
# GET /repos/banmu123/BrewPhase/pages                — Pages status
# https://itunes.apple.com/lookup?bundleId=com.brewphase.ios&country=us
```
