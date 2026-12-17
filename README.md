<p align="center">
  <img src="docs/logo.svg" width="96" height="96" alt="Svorrent Logo" />
</p>

<h1 align="center">Svorrent</h1>

<p align="center">
  <b>A cross-platform Torrent engine and personal media mesh for macOS, Windows, Linux, Android, and iOS — with federated search, multi-network bonding, local playback, and Watch Anywhere streaming.</b>
</p>

<p align="center">
  <a href="https://github.com/sovopr/svorrent/actions/workflows/ci.yml"><img src="https://github.com/sovopr/svorrent/actions/workflows/ci.yml/badge.svg" alt="CI Status" /></a>
  <a href="https://github.com/sovopr/svorrent/actions/workflows/codeql.yml"><img src="https://github.com/sovopr/svorrent/actions/workflows/codeql.yml/badge.svg" alt="CodeQL Security Scan" /></a>
  <a href="https://github.com/sovopr/svorrent/releases/latest"><img src="https://img.shields.io/github/v/release/sovopr/svorrent?style=flat-square&color=0284c7" alt="Latest Release" /></a>
  <a href="https://github.com/sovopr/svorrent/releases"><img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20Android%20%7C%20iOS-0284c7?style=flat-square" alt="Platform" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0284c7?style=flat-square" alt="MIT License" /></a>
</p>

---

## Downloads & Supported Platforms

Svorrent runs across desktop and mobile with a shared encrypted **Devices Mesh**, so media downloaded on one device can be streamed or saved to any other paired device over local Wi-Fi/Hotspot or across different networks.

| Platform | Package | Size | Description |
| :--- | :--- | :--- | :--- |
| **macOS (Apple Silicon)** | [**`Svorrent.dmg`**](https://github.com/sovopr/svorrent/releases/latest/download/Svorrent.dmg) | ~47.4 MB | Native Apple Silicon disk image. Drag `Svorrent.app` into `/Applications`. |
| **Windows (x64)** | [**`Svorrent-Setup.exe`**](https://github.com/sovopr/svorrent/releases/latest/download/Svorrent-Setup.exe) · [Portable `.zip`](https://github.com/sovopr/svorrent/releases/latest/download/Svorrent-Windows-x64-Portable.zip) | ~42.7 MB | NSIS installer with Desktop & Start Menu shortcuts, plus portable ZIP build. |
| **Linux (x64 / arm64)** | [Run from Source (`Node.js 22+`)](#linux) | Source | Full backend + Web UI (`http://localhost:3001`), multi-interface socket bonding, VLC launch, and Devices Mesh. |
| **Android** | [**`Svorrent.apk`**](https://github.com/sovopr/svorrent/releases/latest/download/Svorrent.apk) · [Rolling `main-latest`](https://github.com/sovopr/svorrent/releases/download/main-latest/Svorrent.apk) | ~47.3 MB | Native Jetpack Compose + `libtorrent4j` C++ app with Wi-Fi + 5G/LTE bonding, camera QR pairing, and in-app updates. |
| **iOS / iPadOS (16.0+)** | [**`Svorrent.ipa`**](https://github.com/sovopr/svorrent/releases/latest/download/Svorrent.ipa) · [Rolling `ios-main`](https://github.com/sovopr/svorrent/releases/download/ios-main/Svorrent.ipa) | ~1.6 MB | Unsigned `arm64` native SwiftUI IPA for SideStore, AltStore, Sideloadly, or TrollStore — AirDrop P2P (`AWDL`) Remux streaming, full Mesh, VLC/Infuse handoff, Send-to-Mac/PC, and in-app updates. |

Tagged releases include `SHA256SUMS.txt` and support SHA-256-verified in-app updates from GitHub Releases as well as continuous repository code integration from `main` (staged self-testing before prompting **Restart & Integrate** on desktop, rolling `main-latest` APK builds on Android, and rolling `ios-main` IPA builds on iOS).

### Platform Setup Notes

#### macOS
- Apple Silicon (`arm64`) disk image (`Svorrent.dmg`); Intel Macs can run directly from source using the Node.js workflow below.
- Drag `Svorrent.app` into `/Applications` and launch it. Because builds are ad-hoc signed rather than notarized, if macOS blocks first launch, right-click `Svorrent.app` -> **Open** (or run `xattr -dr com.apple.quarantine /Applications/Svorrent.app`).
- Runs locally on `http://localhost:3001`, opens in your default browser, and supports native Android USB tethering (`svorrent-tetherd`), iPhone USB Hotspot bonding, and the native Apple Peer-to-Peer Wi-Fi bridge (`svorrent-awdl`) for direct Mac-to-iPhone/iPad streaming.

#### Windows
- Install via `Svorrent-Setup.exe` or extract `Svorrent-Windows-x64-Portable.zip` and run `Svorrent.exe`.
- Bundles a standalone Node.js runtime with zero Electron overhead and a native Win32 launcher (`launcher.c`) that supervises the local daemon and applies verified in-app updates automatically.
- If Windows SmartScreen warns on the unsigned installer, click **More info -> Run anyway**.

#### Linux
- Svorrent is tested on `ubuntu-latest` in CI and runs natively on Linux (`x64` and `arm64`) with **Node.js 22.12+**:
  ```bash
  git clone https://github.com/sovopr/svorrent.git
  cd svorrent
  (cd frontend && npm ci && npm run build)
  (cd backend && npm ci && npm start)
  ```
- Open `http://localhost:3001` in your browser. Install `vlc` and `ffmpeg` (`sudo apt install vlc ffmpeg` or equivalent) for one-click media playback, container inspection, and adaptive HLS transcoding over the Devices Mesh.
- Supports multi-interface socket bonding across Ethernet, Wi-Fi, USB tethering (`usb0` / `enx*`), and WireGuard/Tailscale interfaces (`wg0` / `tailscale0`).

#### Android
- Download the stable [`Svorrent.apk`](https://github.com/sovopr/svorrent/releases/latest/download/Svorrent.apk) or the latest rolling [`main-latest` APK](https://github.com/sovopr/svorrent/releases/download/main-latest/Svorrent.apk) and install directly on Android 8.0+.
- Standalone native Jetpack Compose + `libtorrent4j` C++ client with simultaneous Wi-Fi + Mobile Data (5G/LTE) socket bonding, persistent foreground service downloads, camera QR pairing, VLC/MX Player streaming, and in-app updates.

#### iOS / iPadOS (Unsigned `.ipa` Sideloading & Auto-Updates)
- Download [**`Svorrent.ipa`**](https://github.com/sovopr/svorrent/releases/download/ios-main/Svorrent.ipa) (unsigned `arm64` build for iOS/iPadOS 16.0+) or build it locally on macOS with `bash scripts/build-ipa.sh`.
- **SideStore / AltStore (with Automatic Updates)**: Add the official Svorrent Source URL `https://github.com/sovopr/svorrent/releases/download/ios-main/altstore-source.json` in SideStore/AltStore (or tap **Networks -> Add to SideStore / AltStore** inside the app) so every new `main` build appears as a 1-tap update automatically — or AirDrop `Svorrent.ipa` -> **Share -> SideStore / AltStore**.
- **Sideloadly**: Connect your iPhone/iPad to macOS or Windows, drag `Svorrent.ipa` into Sideloadly, enter your Apple ID, and click **Start**.
- **TrollStore**: Open `Svorrent.ipa` directly in TrollStore (permanent install, no 7-day refresh required).
- On first launch, allow **Local Network** (for same-Wi-Fi/Hotspot direct streaming) and **Camera** (for scanning pairing QR codes).
- Full feature parity across 5 tabs (**Homepage**, **Search**, **Downloads**, **Devices**, **Networks**): crisp Retina Spotlight + Trending Releases, poster-first Search, persistent Download History, full Devices Mesh (**AirDrop P2P / AWDL**, LAN, P2P UDP, and self-healing Cloud E2EE TLS) with **`Force local`** mode defaulting to untouched **Original (Native)** Remux playback in **VLC / Infuse / Outplayer / AVPlayer**, instant QR capture with haptics & sound, **Save to iOS Files**, **Remote Cast**, **Send to Mac/PC**, pure-Swift on-device BitTorrent engine, and in-app update notifications with 1-tap SideStore/AltStore/TrollStore handoff.

---

## Features & Interface Workflow

### 1. Homepage & Trending Discovery
Clicking **Homepage** or the **svorrent** brand mark opens the curated trending workspace, aggregating editorial and swarm telemetry across **Movies**, **TV**, and **Anime** over **Day (`1D`)**, **Week (`7D`)**, and **Month (`30D`)** windows:
- **Spotlight Poster Carousel**: Pulls real artwork from IMDb suggestions, Apple iTunes RSS, and AniList GraphQL with strict HTTPS CDN validation and local poster caching. Clicking any poster card searches all indexers for that title automatically.
- **Multi-Source Consensus Ranking**: Races `extto.org`, **Knaben**, **The Pirate Bay**, **EZTV**, and **Nyaa** concurrently, merging duplicate hashes/titles across providers, applying NSFW and CAM quality penalties, and balancing swarm velocity with timeframe freshness.
- **Deferred Magnet Resolution & Quick Filters**: Resolves deferred detail-page magnets on demand when clicking **Download**, and provides inline quality pills (`4K`, `1080p`, `720p`, `SD`), release tag chips (`Remux`, `BluRay`, `WEB-DL`, `HDR`, `Dolby Vision`, `HEVC`), source filtering, and **Reset filters**.

![Homepage Trending Interface](docs/screenshots/homepage.webp)

### 2. Poster-First & Federated Torrent Search Engine
The search interface combines a clean **Poster-First Movie & TV picker** with concurrent multi-indexer scraping, live tracker verification, and DNS-over-HTTPS (DoH) fallback:
- **Poster-First Movie & TV Discovery**: Searching a movie or TV title first displays matching poster cards with release year and media type; clicking a title reveals all verified releases for that title, while technical queries (e.g., `2160p remux`, `S01E01`, hashes) jump straight to torrents (with a **Search torrents directly** shortcut anytime).
- **Live Tracker Health Verification & Dead/Fake Filtering**: Runs live BEP-15 UDP tracker scrapes (`tracker-scrape.js`) to confirm real peer counts and automatically hides dead 0-seeder releases and suspected fake/malware uploads, keeping results clean and monochrome.
- **Intelligent Movie-First Relevance Ranking**: Ranks genuine video releases and movies ahead of game repacks, cracks, and small scrap files, with resolution-aware scoring (`2160p` / `1080p`).
- **Progressive Streaming & Dual DoH Racing**: Results stream into the UI progressively as each provider responds. Pre-warmed dual DNS-over-HTTPS (Cloudflare `1.1.1.1` and Google `8.8.8.8`) with Happy-Eyeballs socket racing and host circuit breakers bypasses ISP blocking with minimal latency.
- **Federated Multi-Source Indexers**: Concurrently queries **BitSearch**, **The Pirate Bay**, **Knaben**, **Torrents.csv**, and **Nyaa** RSS.
- **Inline Quality, Tag & Source Filters**: Narrow live results by resolution (`All`, `4K`, `1080p`, `720p`, `SD`), release tags (`Remux`, `BluRay`, `WEB-DL`, `HDR`, `Dolby Vision`, `HEVC`), or upstream provider with dynamic match counts and **Reset filters**.
- **Un-Capped Exhaustive Results**: Search results support pagination controls (20, 25, 50, 100 per page) and windowed page selectors.
- **Title & Release Deduplication**: Duplicate releases across indexers are merged by info hash and normalized titles, preserving the highest seed/leech counts while filtering scraper fragments.
- **Persistent Downloaded Status & One-Click Re-Download**: Tracks completed downloads indefinitely in `~/.svorrent/download-history.json`, surviving app restarts and manual file deletions. Homepage and Search results automatically tag previously downloaded releases with a dedicated **Downloaded** badge and provide a single-click **Download again** button with automatic magnet and hash recovery.

![Poster-First Search Interface](docs/screenshots/search.webp)

### 3. Downloads Manager & Streaming Controls
The downloads dashboard manages active and completed transfers, supports an **Auto-stop seeding** toggle directly in the header, and can open a playable local video in VLC or your system's default media player.

![Downloads Manager](docs/screenshots/downloads.webp)

#### 3.1 Sequential Piece Scheduling, Swarm Pipeline Acceleration & Crash Recovery
- **Rolling Critical Frontier**: Forces sequential piece acquisition (from piece 0 to piece N) and continuously keeps a rolling window of the next 16 unverified pieces after the sequential playback frontier marked critical so immediate streaming never stalls.
- **Swarm Pipeline Accelerator**: Dynamically scales the per-wire block request pipeline (`reqq`) 2.5× with live peer throughput (with a 256 KB/s floor up to 8 MB/s equivalent) so high-RTT internet and cellular peers never stall waiting for block request ACKs.
- **Fast MP4 Head/Tail Inspection**: Inspects MP4 `ftyp`/`moov` atoms (`hasMoovAtBeginning`) so non-faststart MP4 containers automatically verify tail pieces before enabling playback.
- **Instant Pause / Resume Swarm Recovery**: Preserves known peer addresses (`remoteAddress:remotePort`) across manual pauses, clears stale pending queues, and immediately redials known peers and re-announces to trackers on resume.
- **Atomic Session Checkpointing & Orphan Scanner**: Stores torrent metadata and verified-piece bitfields in `~/.svorrent/session.json` and scans `~/Downloads/Svorrent` to detect halfway downloads for one-click resumption.
- **Seamless Browser Download Adoption**: Automatically detects in-progress or interrupted browser downloads across all major web browsers (Safari `.download` bundle packages, Chrome/Chromium/Edge/Brave `.crdownload`, Firefox `.part`, and direct files in `~/Downloads/`). When adding matching magnet links or torrent files, Svorrent leverages instant Copy-on-Write (CoW) APFS/reflink cloning (< 15 ms, 0 additional disk space) to adopt existing bytes, verifies SHA-1 piece hashes via WebTorrent's bitfield rescan, and seamlessly downloads only the missing pieces from the BitTorrent swarm.

#### 3.2 In-App Storage & Manual File Deletion Reconciliation
- Custom in-app confirmation modal prevents accidental deletions, with options to remove torrent metadata only or delete all downloaded files and folders from `~/Downloads/Svorrent/`.
- **Manual Disk Deletion Reconciliation**: If downloaded files are deleted manually outside the app (Finder, Windows Explorer, terminal, or Android Files app), Svorrent detects the missing payload on disk (while guarding disconnected external drives and unstarted magnets), immediately closes open file handles so disk space is released immediately, removes the stale queue item so it does not re-download, and preserves the historical **Downloaded** badge in Search/Homepage.
- Invalidation hooks immediately clear file scanner caches and purge persisted session checkpoints.

#### 3.3 Playback Readiness & Estimated Time to Play
Before enabling playback of an incomplete file, Svorrent continuously evaluates whether the remaining download can finish ahead of playback consumption:
$$\text{SafeDownloadedTarget} = \text{TotalLength} - \frac{\text{EffectiveSpeed} \times \text{Duration}}{\text{SafetyMargin}}$$

- **Dynamic Buffer Evaluation**: Computes the exact buffer required so playback never starves before the video finishes, incorporating container header validation and a 20% safety margin against connection fluctuations.
- **Estimated Time to Play on Hover**: Hovering over the Play button or buffering hint displays the estimated time until safe streaming begins (e.g. `Estimated time to play: ~35m (need 4.2 GB more buffer to stream smoothly)`).
- **Throughput Smoothing (EMA)**: Exponential moving average smoothing stabilizes the playability timer against momentary 1-second torrent chunk writing dips.
- **Media Player Integration**: Once the buffer threshold passes, one-click launches the growing file in VLC or your system's default media player.

#### 3.4 Swarm Telemetry Matrix & Peer Inspector
Every download row includes a Swarm button opening a per-torrent inspector with a `Pieces` / `Map` view switcher:

![Swarm Telemetry Matrix and Peer Inspector](docs/screenshots/swarm_modal.webp)

- **Piece Map & Sequential Streaming Frontier**: Renders verified chunk blocks on disk alongside active download blocks and the sequential playback frontier cursor.
- **Swarm Availability Bar**: Visualizes piece availability across connected peers from 0% to 100%.
- **Multi-Interface Breakdown & Protocol Metrics**: Inspects remote peer connections broken down by local physical adapter (`Wi-Fi en0`, `Android USB Tethering feth0`, `Ethernet`) with live download/upload speeds, TCP vs. uTP counts, and unchoked peer counts.
- **Connected Peers Table**: Filterable and sortable peer list displaying GeoIP country flags, IPv4/IPv6 addresses, client software, protocol badges, bound interface tags, and live transfer rates.
- **Geographic Distribution (Map View)**: Toggle to the interactive vector SVG world map plotting remote peer coordinates and country contributions via offline `geoip-lite`.

### 4. Multi-Network Pooling, Bandwidth Bonding & In-App Updates
Svorrent distributes outgoing peer connections across multiple local network interfaces and manages application updates from the **Networks** page.

![Network Bonding Interface](docs/screenshots/networks.webp)

- **Throughput-Weighted Multi-Interface Bonding**: Once each active adapter establishes a baseline of 4 peers, new peer connections are weighted proportionally to each adapter's live download speed (`downSpeed`) rather than blind 50/50 round-robin, preventing a slower cellular link from bottlenecking a faster Wi-Fi/Ethernet link.
- **Harmonized Download & Upload Telemetry**: Both incoming and outgoing torrent protocol traffic (piece payloads, piece requests, HAVE notifications, keepalives) are harmonized across active interfaces, keeping per-adapter download/upload speeds, traffic share percentages, and session counters accurate.
- **Responsive 2x2 KPI Grid & Interface Row Priority**: Clean quadrant symmetry across all viewport dimensions with dual download and upload sparkline telemetry.
- **Self-Healing Desktop Launchers**: Native macOS (`launcher_mac.m`) and Windows (`launcher.c`) launchers inspect port 3001 on startup, querying `/api/updater/status` against `build-info.json`. If a stale, mismatched, or hung process from an older build is running, the launcher automatically terminates it with SIGTERM + SIGKILL fallback and launches the fresh bundled backend.
- **iOS Hotspot UDP Keepalive**: Proactive background UDP heartbeats prevent iOS cellular hotspots from dropping during active peer connections.
- **Android USB Tethering (macOS)**: Native `svorrent-tetherd` service automatically manages RNDIS virtual interface binding and DHCP configuration.
- **Per-Adapter Controls & Live Telemetry**: Toggle routing per interface on the fly with live download and upload sparklines, peak speed tracking, traffic share percentages, and session data counters.
- **In-App Updates & Continuous Code Integration**: The **Application** section displays the bundled release version immediately, checks for both tagged GitHub Releases and recent commits on `main`, streams update archives with live MB/percentage telemetry (automatically recovering missing cache directories and resetting stale progress on failure), compiles macOS native helpers (`svorrent-tetherd` and `svorrent-awdl`), verifies new code in a background staging directory (`node --check` + automated test suite), and prompts **Restart & Integrate** when ready.

#### iPhone USB tethering on macOS

Svorrent can use an iPhone's cellular connection only after macOS has established an **iPhone USB** network service with a usable IPv4 address and router. A self-assigned `169.254.x.x` address is not an internet connection; the Networks page marks it as needing DHCP and does not send torrent peers through it.

With Personal Hotspot enabled on the unlocked iPhone, connect a data-capable USB cable and accept the Trust/Allow prompts. In **System Settings → Network → iPhone USB**, turn off **Disable Unless Needed**, check that TCP/IP uses DHCP, and renew the DHCP lease. If the service remains attached to an old, inactive device, remove it, reconnect the iPhone, and add the iPhone USB service again. After macOS shows a usable address and router, click **Refresh adapters** in Svorrent and pause/resume the download to establish new peer connections on both networks. See [Apple's USB hotspot troubleshooting](https://support.apple.com/en-ie/119837) and [Plexo's network troubleshooting](https://github.com/anmolkapil/plexo#troubleshooting).

### 5. Cross-Device Mesh (Watch Anywhere)
Link your Mac, Windows PC, Linux host, Android phone, and iPhone/iPad into a private, zero-account personal media mesh:

![Cross-Device Mesh Interface](docs/screenshots/devices.webp)

- **Instant QR & Pairing Code Linking**: Scan the QR code shown in **Devices -> Link device** using Svorrent's native camera scanner on iOS or Android — with immediate haptic vibration, confirmation chime, and capture lock so you do not need to keep aiming the camera during pairing — or paste the `SV1-...` pairing code between desktops. Pairing establishes per-device HMAC-SHA256 request authentication and a shared 256-bit mesh secret.

![Device QR and Pairing Code Modal](docs/screenshots/devices_pair.webp)

- **Automatic Multi-Tier Routing & Self-Healing Transport**:
  1. **AirDrop-Grade Apple Peer-to-Peer Wi-Fi (`AWDL`)**: On macOS <-> iOS/iPadOS, the native `svorrent-awdl` bridge and `MeshAwdlTransport` form a direct peer-to-peer Wi-Fi link (`awdl0`, 200–600 Mbps) that bypasses client-isolated campus, office, or hotel Wi-Fi routers completely to stream 4K Blu-ray Remuxes at untouched native bitrate.
  2. **Zero-Copy Direct LAN / Hotspot (`~2 ms`)**: Discovers nearby devices over UDP multicast (`239.255.77.83:51591`) and mints short-lived 256-bit local stream tokens (`POST /mesh/direct/token`) so VLC/Infuse plays directly from the host at full native bitrate with zero proxy buffering delay.
  3. **Direct P2P UDP Hole-Punching (`SVU1`)**: Uses RFC 5389 STUN external endpoint discovery, BEP-15 UDP tracker rendezvous, and ICE-style simultaneous hole-punching (`POST /mesh/p2p/signal`) with selective-repeat NACK recovery across different networks.
  4. **Self-Healing Outbound TLS 1.3 Cloud E2EE Relay (`SVC1`)**: Automatically falls back when 5G CGNAT or strict firewalls block direct LAN/UDP, tunneling AES-256-GCM encrypted frames (`[12B nonce][16B tag][ciphertext]`) outbound over TLS 1.3 (`port 8883`) across redundant brokers (`hivemq`, `emqx`). Protected by a 5-second `PINGRESP` watchdog, instant write-failure tear-down, OS network-switch / wake-from-sleep reconnects, and blocked-LAN cooldowns so AP-isolated UDP beacons never poison the Cloud route cache.
  5. **Custom Remote Endpoint / Relay**: Optional self-hosted HTTPS relay or WireGuard/Tailscale remote URL override.
- **`Force local` Mode**: Toggle **Force local** on Desktop, Android, or iOS to require direct local native streaming (`AWDL` / Wi-Fi / Hotspot) at untouched original bitrate with zero cloud fallback and live transport confirmation toasts.
- **Deterministic Remote Buffering & Adaptive HLS Transcoding**: Streams directly into **VLC**, **Infuse**, **Outplayer**, **MPV**, or the built-in player. Remote links measure sustained throughput, enforce a conservative bitrate ceiling (`<=65%` of sustained link capacity), pre-buffer 4 HLS segments (16s) in parallel before player launch with 8-segment (32s) lookahead, and scale remote original-file read-ahead up to 128 MB.
- **Save Offline, Remote Cast & Send to Mac/PC**: Copy any movie locally (`~/Downloads/Svorrent`, Android Downloads, or iOS Files), cast playback to another paired device's player with cross-device resume sync, or tap **Send to Mac/PC** from iOS search results to queue a magnet directly on your home computer (`POST /mesh/remote/download`).

---

## Architecture

```
svorrent/
├── backend/
│   ├── server.js                # Express REST API and Torrent engine orchestration
│   ├── awdl/                    # Native macOS AirDrop P2P Wi-Fi bridge (svorrent-awdl.swift)
│   ├── bin/                     # Native compiled daemons and shared libraries
│   │   ├── svorrent-awdl        # Compiled macOS AWDL peer-to-peer Bonjour bridge
│   │   ├── svorrent-tetherd     # Native background tethering daemon
│   │   ├── libtetherkit*.dylib  # TetherKit C ABI library and symlinks
│   │   └── libusb-1.0.0.dylib   # USB dependency
│   ├── tether/                  # C++ tether daemon source (RNDIS / libusb)
│   ├── lib/
│   │   ├── indexer.js           # Trending discovery aggregator, poster-first catalog & fake/dead filtering
│   │   ├── tracker-scrape.js    # Live BEP-15 UDP tracker health verification & peer count scraping
│   │   ├── search.js            # Federated scraper engine (BitSearch, TPB, Knaben, Torrents.csv, Nyaa)
│   │   ├── history.js           # Persistent download history store & completed hash/title lookup
│   │   ├── reconcile.js         # Manual disk deletion detection & stale torrent handle cleanup
│   │   ├── networks.js          # Throughput-weighted socket bonding & adapter telemetry
│   │   ├── torrents.js          # Swarm pipeline accelerator, rolling frontier & pause recovery
│   │   ├── updater.js           # In-app release & continuous repo code updater with native helper builds
│   │   ├── playability.js       # Buffer-free streaming math, MP4 atom checks & EMA smoothing
│   │   ├── browser-adoption.js  # Copy-on-Write adoption of interrupted browser downloads
│   │   ├── session.js           # Atomic bitfield checkpointing and recovery
│   │   ├── settings.js          # Persistent user preferences (e.g. auto-stop seeding)
│   │   ├── scanner.js           # Directory scanner for orphaned and halfway files
│   │   ├── local-access.js      # Host firewall & loopback origin protection
│   │   ├── safe-path.js         # Directory traversal containment & path validation
│   │   ├── doh.js               # DNS-over-HTTPS anti-censorship lookup
│   │   ├── trackers.js          # Dynamic public tracker fallback lists
│   │   ├── archive.js           # Torrent metadata storage
│   │   └── mesh-*.js            # Devices Mesh (crypto, AWDL, LAN, P2P UDP, self-healing Cloud E2EE, proxy, HLS)
│   ├── test/                    # 112 unit & regression tests (discovery, scrape, reconcile, mesh, updater)
│   └── scripts/
│       ├── install-tetherd.sh   # Launchd service installer for macOS
│       ├── uninstall-tetherd.sh # Service uninstaller
│       └── e2e-local.js         # Loopback synthetic end-to-end integration test
├── frontend/
│   ├── src/
│   │   ├── App.jsx              # Navigation, update readiness prompt, and global polling loop
│   │   ├── DiscoverPage.jsx     # Homepage curated poster spotlight & trending torrent releases
│   │   ├── SearchPage.jsx       # Poster-first & multi-tracker search interface with quality, tag & source filters
│   │   ├── DevicesPage.jsx      # Cross-device Mesh UI (QR pairing, LAN/P2P/Cloud status, streaming, casting)
│   │   ├── TorrentTable.jsx     # Shared sortable results table with Downloaded badge & age tags
│   │   ├── useTorrentRowActions.js # Shared download/re-download state hook across Homepage & Search
│   │   ├── DownloadsManager.jsx # Download queue, auto-stop seeding toggle, and VLC triggers
│   │   ├── SwarmModal.jsx       # Piece map, interface breakdown, and peer inspector
│   │   ├── SwarmWorldMap.jsx    # SVG vector map with centroid peer plotting
│   │   ├── NetworksPage.jsx     # Network adapter routing, telemetry, and application updater
│   │   ├── TorrentDetails.jsx   # Inspector for trackers, files, and bitfield pieces
│   │   ├── Icon.jsx             # Accessible vector icon rendering component
│   │   ├── countryUtils.js      # GeoIP country codes, names, and flag emojis
│   │   ├── useDialog.js         # Accessible modal dialog state hook
│   │   └── lib.js               # API client, filter predicates, units formatting, and speed helpers
│   └── package.json
├── android/                     # Native Android Client (Jetpack Compose + libtorrent4j)
│   ├── app/src/main/
│   │   ├── java/com/svorrent/app/
│   │   │   ├── MainActivity.kt               # Jetpack Compose UI (Homepage, Search, Downloads, Devices, Networks)
│   │   │   ├── HomepageScreen.kt             # Trending Movies/TV/Anime poster carousel, filters & releases
│   │   │   ├── DevicesScreen.kt              # Devices Mesh UI & CameraX ML Kit QR pairing scanner
│   │   │   ├── MeshManager.kt                # Mesh server, localhost proxy, LAN/P2P/Cloud routing & remote download
│   │   │   ├── MeshP2pUdp.kt                 # Direct P2P UDP hole-punching (SVU1), STUN & BEP-15 rendezvous
│   │   │   ├── MeshCloudRelay.kt             # Zero-config outbound TLS 1.3 E2EE Cloud Relay (SVC1)
│   │   │   ├── MeshProtocol.kt               # HMAC-SHA256 auth, AES-256-GCM envelopes & adaptive stream planner
│   │   │   ├── SvorrentEngine.kt             # Torrent engine orchestration, libtorrent4j & reconciliation
│   │   │   ├── SvorrentEngineService.kt      # Foreground service for persistent background swarms
│   │   │   ├── MultiNetworkBondingManager.kt # ConnectivityManager dual-socket bonding (Wi-Fi + 5G/LTE)
│   │   │   ├── SearchRepository.kt           # Federated scraper engine (TPB, BitSearch, Knaben, CSV, Nyaa) & DoH
│   │   │   ├── DiscoverRepository.kt         # Trending discovery engine, artwork lookup & consensus ranking
│   │   │   ├── DownloadHistoryManager.kt     # Persistent completed-download history & title/hash lookup
│   │   │   ├── ReconcileHelper.kt            # Manual file deletion detection & safe leftover path cleanup
│   │   │   ├── AutoUpdater.kt                # In-app APK update manager with SHA-256 verification
│   │   │   └── Models.kt                     # Data models, formatters & search quality/tag filters
│   │   └── AndroidManifest.xml               # Foreground service, camera & multi-network permissions
│   └── app/src/test/java/                    # Unit test suite (discovery, mesh crypto/P2P/cloud, history, filters)
├── ios/                         # Native iOS / iPadOS Client (SwiftUI + CryptoKit + Network.framework)
│   ├── project.yml                           # XcodeGen spec for Svorrent (iOS 16.0+) & SvorrentTests
│   ├── Svorrent/
│   │   ├── SvorrentApp.swift                 # App entry, 5-tab shell, deep links (svorrent://, magnet:)
│   │   ├── Theme.swift                       # Monochrome dark design tokens & shared UI primitives
│   │   ├── BackgroundKeepAlive.swift         # Silent AVAudioEngine keepalive for background VLC/Infuse proxy
│   │   ├── IosAutoUpdater.swift              # Rolling ios-main & tagged release checker with SideStore/AltStore handoff
│   │   ├── DownloadHistoryStore.swift        # Persistent completed-download history & Downloaded badge sync
│   │   ├── Mesh/
│   │   │   ├── MeshProtocol.swift            # CryptoKit HMAC-SHA256, AES-256-GCM envelopes & stream planner
│   │   │   ├── MeshAwdlTransport.swift       # Apple Peer-to-Peer Wi-Fi (AWDL) pure-awdl0 direct transport
│   │   │   ├── MeshCloudRelay.swift          # Self-healing MQTT over Network.framework TLS 1.3 (SVC1 + watchdog)
│   │   │   ├── MeshP2pUdp.swift              # BSD UDP hole-punching (SVU1), STUN & BEP-15 rendezvous
│   │   │   └── MeshManager.swift             # Peer HTTP server, zero-copy direct stream, Force local, Save & Cast
│   │   ├── Discovery/SearchRepository.swift  # Trending Homepage, IMDb poster-first search & federated scrapers
│   │   ├── Torrent/
│   │   │   ├── Bencode.swift                 # Pure-Swift BEP-3 Bencode parser & encoder
│   │   │   └── SwiftTorrentEngine.swift      # Pure-Swift sequential BitTorrent engine (BEP-3/9/10/15)
│   │   └── UI/                               # HomepageView, SearchView, DownloadsView, DevicesView, NetworksView, QrScannerView, PlayerLauncher
│   └── SvorrentTests/MeshSystemTests.swift   # XCTest suite (HMAC, AES-GCM, SVC1, SVU1 10% loss, STUN, Bencode)
└── scripts/
    ├── build-dmg.sh                 # macOS .app bundle and compressed DMG builder
    ├── build-windows.sh             # Windows Win32 launcher, NSIS installer, and portable ZIP builder
    ├── build-windows-snapshot.ps1   # PowerShell snapshot builder with commit stamping
    ├── build-ipa.sh                 # Unsigned iOS arm64 IPA builder (XcodeGen + xcodebuild)
    ├── launcher_mac.m               # Native macOS Cocoa app launcher with daemon verification & auto-termination
    ├── launcher.c                   # Native Win32 daemon launcher with daemon verification & auto-termination
    ├── launcher.rc                  # Windows icon resource & manifest definition
    ├── manifest.xml                 # Windows DPI awareness and security application manifest
    └── installer.nsi                # Nullsoft NSIS installer configuration (LZMA solid compression)
```

---

## Getting Started from Source

### Prerequisites
- Node.js 22.12 or newer
- Optional: VLC Media Player (`/Applications/VLC.app` or `vlc` in PATH)
- Optional: `ffprobe` for container runtime extraction

### 1. Backend Setup

```bash
cd backend
npm ci
npm start
```

The API service runs on `http://localhost:3001`. Downloads are written to `~/Downloads/Svorrent/`.
For isolated local testing, `SVORRENT_DOWNLOAD_DIR` and `SVORRENT_DATA_DIR` can override those paths. Set `SVORRENT_DISABLE_PUBLIC_DISCOVERY=1` to disable DHT and bundled public trackers while retaining trackers supplied by a magnet link.
With `ffmpeg` installed, run `cd backend && npm run test:e2e` for a synthetic, loopback-only torrent transfer, player launch, and cleanup check. The test uses a temporary download folder and does not touch `~/Downloads/Svorrent`.
Run `cd frontend && npm run test:e2e` for isolated Chromium and WebKit UI tests, including a real loopback torrent download, SHA-256 verification, and deletion. Install both Playwright browsers with `npx playwright install chromium webkit` first. These tests use a temporary download folder.

### 2. Frontend Setup

```bash
cd frontend
npm ci
npm run dev
```

The interface runs on `http://localhost:5173`.

### 3. Packaging Releases

Build packages for each platform from the repository root:

```bash
# Build macOS .dmg (outputs to dist-app/Svorrent.dmg)
cd backend && npm run build:dmg

# Build Windows installer & portable zip (outputs to dist-win/)
cd backend && npm run build:win

# Build Android APK (requires JDK 17 + Android SDK + Gradle 8.10+)
cd android && gradle assembleRelease --no-daemon

# Build unsigned iOS .ipa for SideStore / AltStore / Sideloadly / TrollStore (requires macOS + Xcode + xcodegen)
# Outputs to dist-ios/Svorrent.ipa
bash scripts/build-ipa.sh
```

Tagged public releases publish verified macOS, Windows, Android, and iOS packages after cross-platform tests, along with `SHA256SUMS.txt` for SHA-256 integrity verification and in-app updates. Continuous workflows also publish rolling `main-latest` Android APKs and `ios-main` iOS IPAs from `main`. See [dependency security](docs/dependency-security.md) for current dependency audit details.

---

## System Architecture

The following diagram details the interconnectivity between the client interface, backend coordination subsystems, kernel-level network binding, and external peer connections:

```mermaid
flowchart TD
    subgraph Client["1. Client Presentation Layer (React 19)"]
        UI["<b>Single-Page Web Application</b><br/>Homepage & Trending · Search Engine · Download Manager · Swarm Modal & Map · Networks Monitor"]
    end

    subgraph Gateway["2. Ingress & Security Gateway (Express :3001)"]
        Firewall["<b>Loopback Firewall</b><br/>Host & origin validation (local-access.js)"]
        API["<b>REST API Router</b><br/>/api/discover · /api/search · /api/torrents · /api/history · /api/networks · /api/play"]
        SafePath["<b>SafePath Sandbox</b><br/>Directory traversal containment (safe-path.js)"]
        DoH["<b>DoH Resolver</b><br/>DNS-over-HTTPS anti-censorship lookup (doh.js)"]

        Firewall -->|Validate 127.0.0.1| API
        API -->|Sanitize paths| SafePath
        API -->|Anti-censorship DNS| DoH
    end

    subgraph Core["3. Core Engine Subsystems"]
        WT["<b>Torrent Engine</b><br/>• Rolling critical frontier & sequential assembly<br/>• Manual deletion reconciliation & handle release<br/>• Atomic fast-resume checkpoints"]
        Play["<b>Buffer-Free Playability Engine</b><br/>• ffprobe & MP4 moov atom inspection<br/>• Throughput EMA playback safety gate<br/>• Native VLC player launch controller"]
        Bond["<b>Multi-Network Bonding Layer</b><br/>• Throughput-weighted localAddress routing<br/>• Harmonized download & upload attribution<br/>• Proactive cellular UDP keepalive"]
        Updater["<b>In-App Updater Engine</b><br/>• GitHub Releases & main commit tracking<br/>• Resilient streaming zip download & self-tests<br/>• One-click Restart & Integrate"]
    end

    subgraph OS["4. Operating System & Local Resources"]
        Disk[("<b>Filesystem Storage</b><br/>~/Downloads/Svorrent/")]
        VLC["<b>Native VLC Media Player</b><br/>Direct process execution with stream URL"]
        Nets["<b>Network Hardware Adapters</b><br/>Wi-Fi (en0) · USB Cellular Tether (feth) · Ethernet (en1) · VPN (utun)"]
    end

    subgraph External["5. External Network & Swarm"]
        Trackers["<b>Public Trackers & DHT</b><br/>Announce, scrape & DoH resolution"]
        Peers["<b>Distributed Peer Swarm</b><br/>Multi-homed TCP peer wire transfers"]
    end

    %% Inbound flow
    UI -->|HTTP requests| Firewall

    %% Gateway dispatches to engines
    API -->|Torrent lifecycle & magnets| WT
    API -->|Playability readiness & streaming| Play
    API -->|Interface telemetry & toggles| Bond
    API -->|Release & git updates| Updater

    %% Engines interactions with local resources
    SafePath <-->|Guarded read / write| Disk
    WT <-->|Piece storage & resume| Disk
    Play -->|Inspect media header & bitrate| Disk
    Play -->|Safety gate satisfied: spawn| VLC
    WT -->|Peer TCP sockets| Bond
    Bond -->|Bind socket IP to active adapters| Nets

    %% External connectivity
    DoH -->|Resolve announce hostnames| Trackers
    WT -->|Announce & scrape| Trackers
    Nets -->|Striped peer wire traffic| Peers
```

### Android Native System Architecture

The native Android client mirrors desktop capability through an unmanaged C++ BitTorrent core integrated with modern Android platform primitives:

```mermaid
flowchart TD
    subgraph UI["1. Mobile Presentation Layer (Jetpack Compose)"]
        Screens["<b>Material 3 Composable UI</b><br/>Homepage · Search · Downloads · Devices (Mesh & QR) · Networks"]
    end

    subgraph ServiceLayer["2. Foreground Service & Lifecycle Manager"]
        Service["<b>SvorrentEngineService</b><br/>Sticky foreground service + PARTIAL_WAKE_LOCK"]
        BondMgr["<b>MultiNetworkBondingManager</b><br/>ConnectivityManager dual-network callbacks"]
        SearchRepo["<b>Search & Discover Repositories</b><br/>Concurrent coroutine scrapers · Trending spotlight · DoH"]
        AppUpdater["<b>AutoUpdater</b><br/>In-app APK download + SHA-256 verification"]
    end

    subgraph NativeCore["3. C++ Torrent Engine (libtorrent4j)"]
        Engine["<b>SvorrentEngine</b><br/>SessionManager · ReconcileHelper · DownloadHistory"]
        PiecePrio["<b>Sequential Piece Scheduler</b><br/>Head/Tail priority + deadline requests"]
    end

    subgraph Radios["4. Physical Radio Interfaces"]
        WiFi["<b>Wi-Fi Interface (wlan0)</b><br/>Unmetered high-throughput primary"]
        Cellular["<b>Cellular Radio (rmnet / ccmni)</b><br/>5G/LTE metered secondary bond"]
    end

    subgraph AndroidStorage["5. Local Storage"]
        MediaStore[("<b>Scoped Storage / App Directory</b><br/>Downloads/Svorrent/")]
    end

    UI -->|User intents & state collection| Service
    Service -->|Manage engine lifecycle| Engine
    Service -->|Listen for network transitions| BondMgr
    BondMgr -->|Request unmetered network| WiFi
    BondMgr -->|Request cellular network| Cellular
    SearchRepo -->|DoH query & scrape| UI
    Engine -->|Prioritize streaming pieces| PiecePrio
    PiecePrio -->|Write completed chunks| MediaStore
    Engine -->|Bind sockets to Wi-Fi| WiFi
    Engine -->|Bind sockets to Cellular| Cellular
```

### iOS Native System Architecture

The native iOS/iPadOS client is written in pure Swift (`SwiftUI`, `CryptoKit`, `Network.framework`, `AVFoundation`) with zero third-party CocoaPods/SPM dependencies, producing a compact `~1.6 MB` unsigned `.ipa`:

```mermaid
flowchart TD
    subgraph UI["1. iOS Presentation Layer (SwiftUI)"]
        Tabs["<b>Native Monochrome Dark UI</b><br/>Homepage · Search · Downloads · Devices (Mesh & QR) · Networks & Updater"]
    end

    subgraph MeshLayer["2. Cross-Device Mesh & Streaming Proxy"]
        MeshMgr["<b>MeshManager</b><br/>Peer HTTP Server :51590 · Zero-Copy Local Stream · Force local · Cast & Send-to-Mac/PC"]
        Transports["<b>Multi-Tier Mesh Transports</b><br/>AirDrop P2P (AWDL) · LAN Multicast · Direct P2P UDP (SVU1) · Self-Healing Cloud E2EE (SVC1)"]
        KeepAlive["<b>BackgroundKeepAlive</b><br/>Silent AVAudioEngine session keeping localhost proxy live during external playback"]
    end

    subgraph MediaLayer["3. Discovery, Torrent Engine & Players"]
        Search["<b>SearchRepository</b><br/>Trending Movies/TV/Anime · IMDb Poster Grouping · Federated Indexers"]
        BT["<b>SwiftTorrentEngine</b><br/>Pure-Swift BEP-3/9/10/15 sequential downloader with SHA-1 verification"]
        Players["<b>PlayerLauncher & iOS Files</b><br/>VLC · Infuse · Outplayer · Built-in AVPlayer · Documents/Svorrent"]
    end

    Tabs -->|Browse, scan QR & pair| MeshMgr
    Tabs -->|Search & queue downloads| Search
    Search -->|Download on iPhone| BT
    Search -->|Send to paired Mac/PC/Android| MeshMgr
    MeshMgr <-->|HMAC + AES-256-GCM| Transports
    MeshMgr -->|Keep proxy awake in background| KeepAlive
    MeshMgr -->|Stream localhost URL or Save| Players
    BT -->|Save to On My iPhone/Svorrent| Players
```

---

### Subsystem Architecture

#### 1. Multi-Interface Network Bonding
Combines Wi-Fi, Ethernet, and Mobile Data to pool bandwidth across physical connections:
- **Discrete Socket Binding**: Binds peer connections directly to specific local network adapters on desktop and mobile (`ConnectivityManager` on Android), bypassing single-gateway operating system limits.
- **Throughput-Weighted Routing**: Distributes new peers proportionally to each connection's measured download speed, preventing slower cellular connections from bottlenecking fast Wi-Fi.
- **Smart Interface Classification**: Categorizes Wi-Fi, Ethernet, Cellular, Bridge, and VPN tunnel adapters (`WireGuard`, `Tailscale`, `utun`) with dedicated status badges in the UI.
- **Connection Keepalive**: Sends proactive background heartbeats to prevent mobile hotspots from idling during active downloads.

#### 2. Sequential Streaming & Playability Engine
Prioritizes download pieces to enable instant, buffer-free video playback:
- **Rolling Critical Frontier**: Downloads chunks sequentially (piece 0 to N) while keeping a 16-piece lookahead window marked critical ahead of the video player cursor.
- **Pipeline Acceleration**: Dynamically scales the block request pipeline up to 2.5× with peer speed to prevent stalling on higher-latency connections.
- **Fast Container Inspection**: Checks MP4 headers (`moov` atoms) on the fly to verify index data before starting playback.
- **Buffer Safety Equation**: Continuously calculates when enough buffer exists to play without interruptions, launching VLC or your default player the moment it is safe.

#### 3. Federated Search, Trending Discovery & Anti-Censorship
- **Multi-Source Trending & Spotlight (`Homepage`)**: Aggregates `extto.org`, Knaben, The Pirate Bay, EZTV, and Nyaa across `1D`, `7D`, and `30D` timeframes for Movies, TV, and Anime, with allowlisted HTTPS poster caching and deferred magnet resolution.
- **Multi-Source Search Scraping**: Concurrently queries BitSearch, The Pirate Bay, Knaben, Torrents.csv, and Nyaa with quality/tag filters and un-capped pagination.
- **DNS-over-HTTPS (DoH)**: Resolves tracker and indexer domains over encrypted Cloudflare and Google DoH, bypassing local ISP DNS censorship.
- **Swarm Integrity**: Masks 64-bit tracker counter overflows and sanitizes HTML entities to ensure clean, valid magnet metadata.

#### 4. Security Sandboxing & Origin Protection
- **Loopback Firewall**: Restricts backend API access strictly to `localhost` and `127.0.0.1`, verifying Host and Origin headers against unauthorized cross-site requests.
- **SafePath Directory Containment**: Validates all file targets against canonical real paths, preventing directory traversal outside the `~/Downloads/Svorrent` folder.

#### 5. Session Checkpointing & Crash Recovery
- **Atomic State Persistence**: Saves verified piece bitfields and torrent state atomically to `~/.svorrent/session.json`, preventing corruption during unexpected shutdowns.
- **Halfway File Recovery**: Scans the download directory on launch to recognize partial downloads and resume immediately without re-checking verified blocks.

#### 6. Cross-Device Mesh & Multi-Platform Native Architecture
- **Desktop Process Supervisor (macOS & Windows) & Linux Runtime**: Compiled Cocoa (macOS) and Win32 (Windows) launchers bundle a standalone Node runtime and manage background daemon startup and cleanup; Linux runs the same Node.js 22+ backend and React UI natively from source.
- **Android Foreground Service**: Runs as a persistent foreground service with wake locks to ensure downloads, multi-network bonding, and mesh serving continue reliably in the background.
- **Native SwiftUI iOS App**: Zero-dependency SwiftUI client (`~1.6 MB` `.ipa`) sharing the exact HMAC-SHA256, AES-256-GCM, `SVU1` P2P UDP, and `SVC1` Cloud E2EE TLS wire protocols with Desktop and Android, paired with a background localhost proxy so VLC/Infuse playback continues seamlessly when switching apps.

---

## Technical Specifications

| Component | Implementation |
| :--- | :--- |
| Core Protocol & Swarm | WebTorrent (Desktop/Linux), `libtorrent4j` (Android C++), Pure-Swift BEP-3/9/10/15 engine (iOS), DHT, 2.5× dynamic block pipeline accelerator, rolling critical frontier |
| Desktop & Mobile Clients | macOS `.dmg` (~47 MB) & Windows installer/portable (~43 MB) with bundled Node.js runtime, Linux native Node.js 22+ runtime, Jetpack Compose Android `.apk` (~47 MB), and native SwiftUI iOS `.ipa` (~1.6 MB unsigned) |
| Cross-Device Mesh | Instant haptic QR & `SV1-` pairing, HMAC-SHA256 auth, AES-256-GCM E2EE envelopes, Apple AirDrop P2P Wi-Fi (`AWDL`), zero-copy local stream tokens, `Force local` mode, LAN multicast discovery, Direct P2P UDP (`SVU1` + STUN + BEP-15), self-healing Outbound TLS 1.3 Cloud Relay (`SVC1` + `PINGRESP` watchdog), deterministic HLS pre-buffering, Remote Cast & Send-to-Mac/PC |
| In-App Updater & Rolling Builds | SHA-256 release verification + continuous `main` branch code integration with native macOS helper builds (Desktop), rolling `main-latest` APK with in-app installer (Android), and rolling `ios-main` IPA + SideStore/AltStore JSON feed (iOS) |
| Search & Discovery | Poster-first IMDb title picker + federated multi-source search (BitSearch, The Pirate Bay, Knaben, Torrents.csv, Nyaa) + live BEP-15 tracker verification & fake/dead filtering + Multi-source Trending Homepage (`extto.org`, Knaben, TPB, EZTV, Nyaa) with quality/tag filters, persistent download history & DoH anti-censorship |
| Network Routing & Bonding | Throughput-weighted multi-interface OS socket binding (macOS/Windows/Linux) & Android ConnectivityManager multi-network socket bonding (Wi-Fi + 5G/LTE) |
| Streaming Readiness Engine | ffprobe metadata extraction + MP4 `moov` atom inspection + dynamic buffer equation with EMA smoothing + local VLC / Infuse / Outplayer / AVPlayer handoff |
| Swarm Telemetry | Piece bitfield availability heatmap, per-interface breakdown, and interactive vector SVG map |
| Security & Sandboxing | Host loopback origin firewall, path traversal containment, and safe directory sandboxing |
| GeoIP Resolution | Offline MaxMind GeoLite database via geoip-lite |
| UI Frameworks | React 19 + Vite (Desktop/Linux), Jetpack Compose Material 3 (Android), SwiftUI (iOS/iPadOS) |

---

## License

MIT
