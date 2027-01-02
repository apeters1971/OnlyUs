# OnlyUs

**OnlyUs** is a self-hosted, private, end-to-end encrypted communication and personal workspace hub — **built as a single Go binary** with zero external database or runtime dependencies.

It combines direct **WebRTC Point-to-Point (P2P)** encrypted messaging, HD audio/video calls, live streams, ephemeral statuses, a privacy-first **Friends Location Map** (P2P online beacons, Controller offline sync, and manual sticky Tag Mode), an encrypted **Email Reader**, **Social Pages**, an **iCal Calendar**, **Private Brave Search**, **WebAuthn Biometric Lock** (Touch ID / Face ID / Android Fingerprint), **Client-Side Encrypted Backups**, and optional **Local AI** — all delivered as an installable **iPhone, Android & Desktop PWA**.

<p align="center">
  <img src="docs/demo.jpg" width="320" alt="OnlyUs mobile app demo" />
</p>

| Endpoint | Default URL (HTTP) | Default URL (HTTPS / TLS) |
| --- | --- | --- |
| **OnlyUs App (PWA)** | `http://localhost:8080/` | `https://localhost:8443/` |
| **Controller Admin Dashboard** | `http://localhost:8080/controller` | `https://localhost:8443/controller` |

---

## What OnlyUs Does

### Encrypted Messaging & Direct P2P
- **End-to-End Encryption (ECDH P-256 + HKDF-SHA256 + AES-256-GCM)**: Every user generates a local identity keypair via the browser Web Crypto API, with a password-protected PBKDF2 private-key backup for multi-device unlock and 60-digit Safety Numbers / Group Key Fingerprints.
- **Direct WebRTC P2P Bypass**: Whenever peers are online, OnlyUs opens a direct WebRTC DataChannel (`mapp-p2p`). Encrypted messages, reactions, typing indicators, delivery/read receipts, edits, deletes, and chunked encrypted attachments travel browser-to-browser without touching the server. Click the transport badge in any chat header to inspect live ICE candidates, latency, and P2P bytes transferred.
- **Per-Chat Zero-Relay Mode (`P2P-Only`)**: Toggle **Disable Server Relay** on any 1:1 DM or Group so messages and media never touch the Controller (enforced client-side and with `403 Forbidden` server-side). Offline messages queue encrypted in IndexedDB and flush automatically when peers reconnect.
- **Encrypted Groups, Polls & Delivery Timelines**: AES-256-GCM group keys wrapped per member via ECDH, interactive **E2EE Group Polls** (live votes over direct P2P and encrypted relay), compact per-member delivery avatars, and an expandable **3-stage `Server → Device → Seen` timeline** showing exact timestamps and transport (`⚡ Direct P2P` vs `☁ Server Relay` vs `⏳ Queued`).
- **Timebomb Messages & Ephemeral Media**: Send any message with the **Timebomb** button (`💣`) to start a live **10-second countdown** only after every receiving member has viewed it, ending with a visual shockwave/sparks explosion and permanent message scrub. Also includes in-app camera (photos & videos), voice notes with live Web Audio waveforms & transcription (on-device Web Speech API + optional Cloudflare Whisper), drag-and-drop/paste files, and **view-limited (`1×`, `3×`) / TTL self-destructing (`1d` – `12m`)** attachments.
- **Virtual Chat Folders & Built-in Archived Folder**: Toggle **Folder Mode** in the chat sidebar to organize chats into custom folders (drag & drop, in-folder `+ Add chat`, or long-click/right-click move) plus a built-in **Archived** folder that hides archived chats from `All` and `Unread` until opened.

### Public Endpoint Mode, Email Verification & In-Person QR Verification
- **Closed by Default, Toggleable Public Endpoint**: By default, OnlyUs runs as a **Closed Endpoint** where all members of a private instance can see and message each other immediately. Admins can flip **Public Endpoint Mode** on in `/controller` to run an open server where registered users are hidden from one another by default.
- **Email Ownership Verification (Controller SMTP)**: On a Public Endpoint, new accounts must verify possession of their registration email before signing in. Configure SMTP settings (Host, Port, From, Credentials, STARTTLS/TLS, plus a **Send Test Email** button) in `/controller`; OnlyUs sends a 24-hour confirmation link (`GET /api/auth/verify-email?token=...`) and activates the account only once confirmed (with manual admin verification also available in `/controller`).
- **Contact Discovery by Email (Accept / Ignore)**: On a Public Endpoint, users add each other by entering the other person's registration email in **Contacts & QR**. The recipient receives a live request notification and can **Accept** (unlocking DMs and group invites) or **Ignore** it.
- **In-Person QR Code Add & Cryptographic Identity Shield**: Every user has a self-hosted QR code encoding their account ID, handle, and deterministic SHA-256 **ECDH P-256 public key fingerprint** (`onlyus://contact?...`). Scanning another user's QR code in person (live camera, photo upload, or manual code paste) immediately connects both users without an email request **and** verifies their cryptographic identity — also usable on **existing chat partners** — displaying a crisp green **verified shield badge** next to their name for you across chats, headers, and group member lists.

### Calls, Live Streams & Statuses
- **1:1 Direct P2P & Group Audio/Video Calls**: WebRTC HD audio/video calls with mute, camera toggle, screen sharing, and call history. Group calls route E2EE media through the Controller room relay.
- **Live & Planned Streams**: Schedule upcoming streams or go live immediately with live viewers and stream chat.
- **24-Hour Statuses**: Text, photo, and video statuses (up to 10 active per user) with segmented avatar rings and automatic 24-hour expiry.

### Friends Location Map (Privacy-First)
- **Off by Default**: Click your avatar (**Profile** pop-up) to choose from 4 modes:
  1. **🚫 Off (Default)** — Never shares location; clears any stored coordinates.
  2. **⚡ Share Online (P2P)** — Exchanges live GPS / Wi-Fi / IP coordinates **directly over WebRTC P2P DataChannels** while online. Coordinates are **never stored on the Controller** and disappear the instant you go offline.
  3. **☁️ Share Offline (Controller)** — Shares live P2P while online and saves your last position on the Controller so friends can see where you were while offline.
  4. **📌 Tag Mode (Manual Pin)** — Zero background tracking. In the **Map** submenu, press **`📌 Tag`** to click anywhere on the map (or tag your current GPS/IP position once). The sticky pin stays until your next **Tag** or **`🗑️ Delete`**.
- **Automatic IP Fallback**: If browser GPS/Wi-Fi is disabled or denied while sharing is on, OnlyUs resolves an approximate city-level location via IP (`GET /api/locations/ip-approx`) and upgrades automatically if GPS/Wi-Fi becomes available.
- **Zero-Dependency Interactive Map**: Auto-scales to fit all currently advertising friends, with navigation controls (`+` / `−`, `⌖ Fit All`, `◎ Center on Me`, drag/wheel/pinch zoom) and 3 built-in styles (**Dark**, **Street**, and offline **Simple** vector world map).

### Email, Social, Calendar & Private Search
- **Email Reader**: Connect Gmail (Google Identity Services + Gmail REST API), Outlook (MSAL.js + Microsoft Graph), or native IMAP/SMTP accounts with optional local IndexedDB caching.
- **Social Pages & Feed**: Create channels/pages, publish text & media posts, react, and comment.
- **Calendar & iCal Subscriptions**: Subscribe to any `.ics` / `webcal://` feed or import local `.ics` files, rendered in Month Grid + Agenda views with pure-Go RFC 5545 `RRULE` recurrence expansion.
- **Private Web Search**: Powered exclusively by **Brave Search** (`search.brave.com`) — launches Brave directly in a new tab by default, or renders native inline results inside OnlyUs when `BRAVE_API_KEY` is configured.

### Security, Encrypted Backups & Biometric Lock
- **WebAuthn Biometrics**: Enroll Touch ID, Face ID, or Android Fingerprint to sign off encrypted backups and optionally lock OnlyUs on startup (with account password fallback).
- **Encrypted Chat Backups (Local & Controller)**: Encrypts E2EE identity keys, all decrypted chats (including P2P-only IndexedDB history), email channels, and calendars client-side with **AES-256-GCM + PBKDF2-SHA256 (310,000 iterations)**. Choose **`💾 Download Locally`** or **`☁️ Push to Controller`** (the Controller only ever stores opaque encrypted archives), and restore from either source.

### Local AI & Demo Bot
- **In-Browser WebGPU AI (`WebLLM`) & PocketAI / Ollama**: Run LLMs completely locally inside the browser via WebGPU (with mobile-friendly low-VRAM models like Qwen 2.5 0.5B and GPU device-loss recovery) or connect an OpenAI-compatible local AI server (e.g., Ministral 3 3B via PocketAI / Ollama) for reply suggestions, inline completion (`✨` / `Alt+Space`), and one-tap chat summaries.
- **Automated E2EE Demo Account (`@nova`)**: Built into the server with a real ECDH P-256 keypair so you can test 1:1 DMs, encrypted groups, receipts, `/photo`, `/voice`, `/file`, and call loopback right out of the box.

---

## How It Works

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                       OnlyUs Clients (Browser / PWA)                    │
│  Web Crypto (ECDH P-256 + AES-256-GCM) · IndexedDB · WebAuthn · Map UI  │
└───────────────┬─────────────────────────────────────────┬───────────────┘
                │ Direct WebRTC DataChannel & Media       │ HTTPS + WSS
                │ (P2P chats, media, typing, receipts,    │ (Auth, signaling,
                │  1:1 calls, Online P2P locations)       │  encrypted relay,
                ▼                                         ▼  offline/tag locs)
┌───────────────────────────────┐         ┌───────────────────────────────┐
│     Peer Device (Browser)     │         │  OnlyUs Controller (1 Binary) │
│   Zero server in the middle   │         │  Go 1.26 · SQLite · go:embed  │
└───────────────────────────────┘         │  Client UI + /controller UI   │
                                          └───────────────────────────────┘
```

1. **Single Embedded Binary**: Both the Messenger PWA (`web/client/`) and the Admin Dashboard (`web/controller/`) are compiled directly into the Go binary (`bin/onlyus`) via `go:embed`.
2. **Pure-Go SQLite**: All server metadata, ciphertext envelopes, encrypted backups, offline/tag locations, and calendar subscriptions live in a single SQLite database (`data/mapp.db` via `modernc.org/sqlite` — no CGO required).
3. **Zero Plaintext on Server**: Message bodies, attachments, and encrypted chat backups are encrypted in the browser before transmission. The server handles authentication, presence, WebRTC SDP/ICE signaling, and opaque ciphertext storage/relay when peers are offline.

---

## Installing on iPhone, iPad & Android (PWA App)

OnlyUs includes a built-in **Add App** button (`↓` in the top-right sidebar header and **Add App** on the login screen):

1. Open OnlyUs over **HTTPS** on your phone (required by iOS/Android for home-screen PWA install, camera/mic, GPS, and Face ID / Touch ID).
2. Tap the **Add App** (`↓`) icon to open the install dialog — it automatically highlights your platform and includes **Copy Link** / **Share** quick buttons:
   - **🍎 Apple iPhone / iPad (Safari)**: Tap the **Share** button (`↑`) at the bottom of Safari → **Add to Home Screen**.
   - **🤖 Android (Chrome)**: Tap **`📲 Install App Now`** in the dialog (or tap the browser menu `⋮` → **Install app**).
   - **💻 Desktop (Chrome / Edge)**: Click the install icon in the browser address bar.

---

## How to Run It

### Prerequisites
- **Go 1.26+** (`go version`)

### 1. Quick Start (Local Development)

```bash
export CONTROLLER_SECRET=dev-secret
make run
```

Open `http://localhost:8080/` for the app and `http://localhost:8080/controller` for the admin dashboard.

### 2. Run with HTTPS / TLS (Recommended for Phones, PWA, GPS & Biometrics)

```bash
export CONTROLLER_SECRET=your-strong-secret
make run TLS_CERT=/path/to/cert.pem TLS_KEY=/path/to/key.pem
```

When `TLS_CERT` is provided, OnlyUs automatically listens on `:8443` with HTTPS/WSS.

### 3. Build a Standalone Binary & Run Tests

```bash
# Run the full test suite
make test

# Build single self-contained binary -> bin/onlyus
make build

# Run the compiled binary directly
CONTROLLER_SECRET=your-strong-secret ./bin/onlyus
# Or with TLS:
CONTROLLER_SECRET=your-strong-secret ./bin/onlyus -cert /path/to/cert.pem -key /path/to/key.pem
```

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `CONTROLLER_SECRET` | _(empty)_ | Shared secret for `/controller` admin login |
| `ADDR` | `:8080` (`:8443` with TLS) | TCP listen address |
| `DATA_DIR` | `data` | Directory for SQLite database (`mapp.db`) & encrypted media/backup blobs |
| `TLS_CERT` / `TLS_KEY` | _(empty)_ | Optional TLS certificate & private key PEM files for HTTPS |
| `BRAVE_API_KEY` | _(empty)_ | Optional [Brave Search API](https://brave.com/search/api/) key for inline Brave Search results inside OnlyUs |
| `CLOUDFLARE_API_TOKEN` | _(empty)_ | Optional Cloudflare Workers AI token for server-side Whisper voice transcription |
| `CLOUDFLARE_ACCOUNT_ID` | _(auto)_ | Optional Cloudflare account ID override |
| `POCKETAI_URL` | `http://127.0.0.1:8080/v1` | Optional OpenAI-compatible local AI server URL (PocketAI / Ollama) |
| `POCKETAI_MODEL` | `Ministral-3-3B-Instruct-2512` | Local AI model identifier |
| `POCKETAI_API_KEY` | _(empty)_ | Optional Bearer API key for the local AI server |

---

## Project Layout

```text
cmd/server/         Go entry point & HTTP/TLS server
internal/store/     SQLite persistence (users, E2EE keys, chats, backups, locations, calendars, email, social)
internal/hub/       WebSocket presence & WebRTC P2P/call signaling hub
internal/demo/      Automated E2EE virtual demo user (@nova) + crypto & media generators
internal/ai/        Optional PocketAI / local LLM OpenAI-compatible client
internal/api/       REST & WebSocket handlers (chat, calls, streams, statuses, locations, backups, WebAuthn, Brave Search, iCal, email, social)
web/client/         Installable OnlyUs PWA client (embedded via go:embed)
web/controller/     Controller admin dashboard (embedded via go:embed)
docs/               Documentation assets & demo screenshot
```

---

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
