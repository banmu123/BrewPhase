# BrewPhase — English Launch Assets (single source of truth)

Prepared: 2026-12-18. All claims below are checked against `README.md`, the App Store listing, GitHub Releases and commitbrew.com on this date. Do not add claims that are not in this file.

## Accuracy boundaries (read before publishing)

- **Shipped to the public:** iOS App Store build **2.0** (released 2026-11-17; Coffee + Records + Canvas, stock ledger, quick log, on-device insights, Ask, export and full backup — iPhone, iOS 18+, free, US storefront, English + Simplified Chinese) and **Desktop 0.2.5** on GitHub Releases (wide-screen workspace, Local MCP, LAN sync over TLS v2). Verified on the public App Store product page 2026-12-18.
- **Corrected 2026-12-18:** earlier copy in this file wrongly said iOS shipped only 1.1 / Coffee and that 2.0 was unreleased. That was based on a stale README and is no longer true — the full three-space workspace is available on iPhone today.
- **Do NOT claim as generally available:** Remote MCP, OAuth, cross-model connections, cloud sync, accounts, social feed, AI auto-organising your library.
- **AI framing:** AI access is an *optional, explicitly authorised* door on the desktop. The app is useful with AI off. Do not describe it as an "AI app" you must enable.
- **Licence:** no licence declared. Do NOT call BrewPhase open source or MIT.
- **Platform limits:** Desktop macOS is arm64 only (signed, notarized, stapled). Windows x64 is unsigned (SmartScreen warning). No Intel Mac build, no Linux build, no watchOS app.
- **No invented numbers:** no user counts, revenue, ratings, rankings or testimonials. The only quoted line on commitbrew.com is from an early beta user of BrewPing, not BrewPhase — do not reuse it for BrewPhase.
- **Local-first ≠ offline-only:** data lives on your device; there is no account, no hosted database, no project-run sync server. Some optional features use the network (link previews, remote thumbnails, embedded players, optional Ollama, LAN sync). Say this precisely.

---

## 1. Product Name
BrewPhase

## 2. Tagline
A quiet place for coffee — and everything around it.

## 3. One-line Description
A local-first personal workspace that starts with coffee and grows into a home for your notes, links and ideas — with AI collaboration as an optional, authorised add-on.

## 4. Short Description
BrewPhase is a local-first personal workspace. It begins as a coffee journal: log every bag, watch flavour change over time, and learn from your own brews. On the desktop it grows into a space for records and an infinite canvas, so the notes, links and images you collect can live together. Your data stays on your device — no account, no cloud, no server run by the project. AI tools can be invited in later, with your explicit permission.

## 5. Long Description
BrewPhase is a quiet, local-first workspace built around a simple belief: the things you write, notice and make should stay yours.

It started as a coffee journal. You log a bag from its roast date, follow it through rest, opening, golden window and decline, and record each brew and tasting. Rules for the phases are yours to tune. Over time the app stops giving generic advice and starts reflecting your own patterns — which cups scored highest, which variables moved, what to change in the next one.

On the desktop, the same idea extends beyond coffee. Records hold links, images, video and text with tags and full-text search. An infinite canvas lets you lay those records out and see how they relate — not as a flowchart you have to maintain, just a space that keeps what you put into it. A desktop companion can sync a chosen set of content between your own devices over your LAN, with TLS, pairing codes and device revocation.

BrewPhase is local-first in the precise sense: your data lives on your device, in an app sandbox on iPhone or a local database on desktop. There is no account, no hosted database and no sync server operated by the project. It is not offline-only — optional features such as link previews, remote thumbnails, embedded players, an Ollama server you configure yourself, and LAN sync do use the network.

AI is a door, not the foundation. On the desktop, an optional local gateway lets an authorised AI client read, and in limited ways write, a slice of your data — with per-client tokens, scopes, an operation log, no SQL and no delete tool. The app works, and is worth using, with that door closed.

BrewPhase is free. The iPhone app ships the coffee journal; the fuller workspace lives in the desktop builds. Everything you put in can be exported as JSON or CSV, and backed up in full, including images.

## 6. Product Features
- **Coffee, tracked properly.** Per-bag roast dates, editable phase rules, brew and tasting logs, a 30-second quick log, and flavour windows inferred from your own settings.
- **Your own patterns.** On-device insights from your high-rated cups and parameter ranges. "Ask" searches a sourced knowledge base plus your own records; no upload, no account. Optional local Ollama if you provide the server.
- **Records.** Links, images, video and text in one library, with tags, full-text search, platform-aware cards (GitHub, YouTube, Bilibili, X, web pages, local media) and honest fallbacks when metadata is missing.
- **Canvas.** An infinite, pannable canvas. Nodes keep world coordinates, a record can appear on more than one canvas, and a node is a placement, not a copy.
- **Portable data.** JSON and CSV export, full backup including images, and verified restore.
- **Desktop companion.** Coffee, Records and Canvas on a wide screen, with a local SQLite database and English/Simplified Chinese UI.
- **LAN sync between your own devices.** Pairing code, incremental change log, chunked media transfer with checksums, resumable transfers, conflict reporting, device revocation, and TLS in current builds.
- **Optional, authorised AI gateway.** A local MCP gateway on desktop with per-client authorisation, scopes, one-time tokens, an audit log, idempotent writes, no SQL, no filesystem access and no delete tool. Writes stay desktop-local.

## 7. Target Audience
- Coffee people who want to understand their own brews instead of following generic recipes.
- Anyone who wants a private, local-first place for notes, links and images without signing up for a service.
- Personal knowledge management users who are tired of maintaining a knowledge base for its own sake.
- Indie developers and AI-tool users who want their own data available to their tools on their terms, with a clear off switch.

## 8. Problem & Solution
**Problem.** Coffee notes scatter across apps and notes. Generic brew advice ignores what *you* tasted. Meanwhile, the articles, links and images you collect end up in a different tool from your thinking, and most "AI notes" apps ask you to upload everything to someone else's cloud first.

**Solution.** One local-first workspace that starts with the thing you actually do often — making coffee — then gives your records and ideas a home next to it. Insights come from your own logged cups. AI collaboration, when you want it, is an authorised local gateway rather than a mandatory cloud account.

## 9. Why I Built BrewPhase
I wanted a place for the small things I was already recording: which bag is on the shelf today, what changed in the last cup, a link worth keeping, a thought that didn't belong anywhere else. Existing tools either pushed everything to a cloud service, or asked me to become a librarian for my own notes.

Coffee was the natural start — it's a repeatable habit with real data in it. Once the coffee part worked, the same question kept coming up: where should the rest of this kind of material live? So BrewPhase grew into records and a canvas, still on the same principle that the data stays with the person who wrote it.

## 10. What Makes BrewPhase Different
- **Local-first, actually.** No account, no hosted database, no project-run sync server. Your device is the home of your data.
- **Useful before AI.** The coffee journal and the workspace work on their own. AI is optional and explicitly authorised, not a prerequisite.
- **Personal baseline, not generic advice.** The app learns from your own high-rated cups and your own parameters.
- **A workspace that doesn't demand maintenance.** Records and Canvas are for keeping and viewing relationships between things you saved, not for building a perfect taxonomy.
- **Honest about its edges.** Phase windows are brewing guides, not shelf life. Metadata that can't be found is left blank, not invented. Limits are written in the README.

## 11. Pricing Information
Free. The iPhone app is free on the US App Store; desktop builds are free to download from GitHub Releases. There are no paid tiers, subscriptions or in-app purchases. The repository has no declared licence, so BrewPhase should not be described as open source.

## 12. Frequently Asked Questions
**Is BrewPhase open source?** The source is public on GitHub, but no licence has been declared yet, so it is not accurate to call it open source at the moment.

**Does it need an account or the cloud?** No account, no hosted database and no project-run sync server. Data lives on your device. Some optional features use the network — see "local-first is not offline-only" in the README.

**Can I use the full workspace on iPhone today?** Yes — the App Store build (2.0) ships all three spaces: Coffee, Records and Canvas, with stock ledger, quick log, export and backup. LAN sync and the Local MCP gateway are desktop-only.

**Does it work offline?** Core coffee logging works offline. Link previews, remote thumbnails, embedded players, optional Ollama and LAN sync need network access.

**What does the AI gateway let an AI do?** With your permission, an authorised client can read Records and Coffee and make limited, logged writes to Records and Canvas. There is no SQL access, no filesystem access and no delete tool. It runs locally; there is no public endpoint.

**Which platforms are supported?** iPhone on iOS 18+ (App Store 2.0). Desktop 0.2.5 for macOS arm64 (signed and notarized) and Windows x64 (unsigned, SmartScreen will warn). No Intel Mac build, no Linux build, no watchOS app.

**How do I get my data out?** JSON and CSV export, plus a full backup including images with a verified restore path.

## 13. Maker Introduction
I'm the developer behind CommitBrew. I build small, quiet tools for people who want to keep their own data and their own workflows. BrewPhase grew out of my own coffee notes and the links and thoughts that kept landing next to them. I'm shipping it gradually and writing down the limits as honestly as the features.

## 14. GitHub Introduction
Source, releases and documentation: https://github.com/banmu123/BrewPhase
The README documents the shipped iOS 2.0 workspace (Coffee, Records, Canvas) and the desktop 0.2.5 companion with its Local MCP gateway, including platform status, known limitations and historical release notes.

Official site: https://commitbrew.com/
App Store: https://apps.apple.com/us/app/brewphase/id6815591631
Desktop 0.2.5: https://github.com/banmu123/BrewPhase/releases/tag/desktop-v0.2.5

---

## Product Hunt — Maker Story (draft, to paste as first comment)

Hey Product Hunt — I'm the maker of BrewPhase, and this is a self-post.

**Why I built it.** I had coffee notes in one place, links in another, and thoughts in a third. The coffee notes were the only thing I actually kept up with, because they had a rhythm: a bag, a roast date, a few cups, a verdict. So I started there. BrewPhase began as a coffee journal and grew into a quiet place for the other things I was collecting along the way.

**Why local-first.** Most note apps want your material on their servers before they'll do anything useful with it. I wanted the opposite: the data should live on the device where it was written. In BrewPhase that means an app sandbox on iPhone and a local SQLite database on desktop — no account, no hosted database, no sync server that I run. It's not offline-only, and the README says so: link previews, embedded players, an Ollama server you set up yourself, and LAN sync between your own devices do use the network. Local-first is about where the data lives and who controls it.

**Why data ownership matters to me.** A record of how you took your coffee over a year, or a note you wrote to yourself, is a small but real piece of your life. It should be exportable, back-up-able, and readable without asking anyone. That's why JSON/CSV export and a full backup including images are first-class features, and why missing metadata is left blank instead of invented.

**Why bring AI in at all, and why keep it optional.** The useful part of AI here isn't a chatbot sitting in the corner. It's that, with your permission, a tool you already use can read your own records and help you think with them. On the desktop there's a local gateway for that: per-client authorisation, scopes, one-time tokens, an operation log, and no SQL, filesystem access or delete tool. The app is useful with that door closed — AI isn't the price of admission.

**Where it stands.** The App Store build (2.0) ships all three spaces on iPhone — Coffee, Records and Canvas — with the stock ledger, quick log, export and full backup. The desktop companion (0.2.5) adds the wide-screen workspace, LAN sync and the optional local AI gateway. I've written the limits in the README rather than smoothing them over.

I'd love to hear from people who keep their own notes or track their own brews: what would make you trust a tool like this with the things you write down? Happy to answer anything about the local-first design or the MCP gateway.

---

## Hacker News — Show HN draft (rewrite in your own voice before posting)

Show HN: BrewPhase – a local-first workspace that started as a coffee journal

I've been building this for a while and it's at the point where the boundaries are honest enough to share.

BrewPhase is local-first: data lives on the device, not on a server I run. It began as a coffee journal — track a bag from roast date, tune the phase rules yourself, log brews and tastings, and get suggestions derived from your own high-rated cups rather than a generic brewing chart. The "Ask" feature searches an on-device index plus a small sourced knowledge base; you can point it at your own Ollama server if you want, but nothing is uploaded by default.

On desktop it extends into Records (links, images, video, text, tags, full-text search) and an infinite Canvas where a record is a placement, not a copy. There's LAN sync between your own devices over TLS in current builds, with pairing codes, resumable chunked transfers and device revocation. No account, no cloud.

The part I'd most like technical feedback on is the local AI gateway. It's a stdio MCP server over a local Unix socket, no TCP listener and no public endpoint. Clients get individual tokens and scopes, tokens are shown once, the desktop stores only a SHA-256 hash, writes are logged with idempotency keys and optimistic concurrency, and there is deliberately no SQL access, no filesystem access and no delete tool. It's desktop-only and off unless you enable it. I'm still not certain the permission model is the right shape, so I'd welcome critique.

Current state: the iOS App Store build is 2.0 — Coffee, Records and Canvas ship on iPhone; desktop 0.2.5 adds LAN sync and the optional local MCP gateway (macOS arm64 signed/notarized, Windows x64 unsigned). No licence declared yet, so I'm not calling it open source.

Repo and detailed README with all known limitations: https://github.com/banmu123/BrewPhase

Happy to answer questions about the on-device search, the sync protocol or the gateway design.

---

## Reddit — r/SideProject draft (adapt per subreddit rules)

**Title:** I built a local-first workspace that started as a coffee journal — no account, data stays on device

**Body:**

I'm the developer, so this is a self-post — not a "found this cool tool" post.

**The problem**
I had coffee notes in one app, links in another, and random thoughts in a third. The coffee notes were the only thing I kept up with, because they had a rhythm: bag, roast date, a few cups, a verdict. But the advice everywhere was generic — it didn't know what *I* tasted or what *my* parameters were. And most note apps wanted me to upload everything to their cloud before doing anything useful.

**What I built**
A local-first workspace that begins with coffee and grows into a home for the rest.

- Log a bag from roast date, tune phase rules yourself (resting → opening → golden → fading), log brews and tastings in ~30 seconds.
- Insights come from your own high-rated cups and parameter ranges — your baseline, not a generic chart. "Ask" searches your own records plus a small sourced knowledge base on-device; no upload, no account. You can point it at your own Ollama server if you want.
- On desktop: Records (links, images, video, text, tags, full-text search) and an infinite Canvas where the same record can appear on several canvases without being copied.
- Data stays on device. No account, no hosted database, no sync server I operate. LAN sync between your own devices is available in current desktop builds, over TLS.

**What it doesn't do yet (please read before installing)**
- App Store build (2.0) ships Coffee, Records and Canvas on iPhone. LAN sync and the AI gateway are desktop-only; there is no watchOS app.
- Local-first isn't offline-only: link previews, remote thumbnails, embedded players, optional Ollama and LAN sync use the network.
- Desktop is macOS arm64 (signed/notarized) and Windows x64 (unsigned — SmartScreen will warn). No Intel, Linux or watchOS build.
- AI access is an optional, authorised gateway on desktop, not a required feature. No licence declared yet, so I'm not calling it open source.

It's free. JSON/CSV export and a full backup including images are there from the start.

**What I want from this sub**
If you keep your own notes or track your own brews: what would make you trust a tool like this with the things you write down? And for the local-first crowd — does the "AI as an optional, authorised door" framing make sense to you, or does it still feel like too much?

Repo in my first comment. Happy to answer anything.
