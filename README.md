# OnlyUs

Private, End-to-End Encrypted, Direct Point-to-Point Messenger — **no middleman in the middle** — built with one Go controller binary, SQLite, WebSockets, WebRTC DataChannels, and an installable iPhone/Android PWA web client.

| Endpoint | URL |
| --- | --- |
| Messenger App (PWA) | [http://localhost:8080/](http://localhost:8080/) |
| Controller Dashboard | [http://localhost:8080/controller](http://localhost:8080/controller) |

## Highlights

- **Direct Point-to-Point (P2P) Bypass**: When peers are online, OnlyUs establishes a direct **WebRTC DataChannel** (`mapp-p2p`). Encrypted text messages, reactions, typing indicators, read/delivery receipts, edits, deletes, and chunked encrypted media/attachments flow directly browser-to-browser — bypassing the server completely. Tap the transport pill in any chat header to inspect live ICE candidate types, latency, and P2P bytes transferred.
- **Per-Chat Zero-Relay Mode (`Disable Server Relay / P2P-Only`)**: Any 1:1 DM or Group can disable server relay completely. Messages & media never touch the server (enforced both client-side and with `403 Forbidden` server-side); undelivered messages wait encrypted in your device's IndexedDB outbox and flush automatically over WebRTC P2P the instant peers connect.
- **Encrypted Groups & Per-Member Delivery Visualization**: Create E2EE Groups with AES-256-GCM group keys wrapped per member via ECDH P-256, add or remove contacts, and inspect **per-member delivery status** directly under every outgoing group message — compact color-ringed mini-avatars plus an expandable **3-stage `Server → User Device → Seen` timeline** with exact timestamps and transport (`⚡ Direct P2P` vs `☁ Server Relay` vs `⏳ Queued for P2P`).
- **End-to-End Encryption (ECDH P-256 + HKDF-SHA256 + AES-256-GCM)**: Every user generates a local identity keypair via the Web Crypto API, with PBKDF2-wrapped private key backup for seamless second-device unlock and 60-digit Safety Numbers / Group Key Fingerprints.
- **Automated Virtual Demo Account (`@nova`)**: Built directly into the Go controller with its own real ECDH P-256 keypair — works in both 1:1 DMs and Encrypted Groups (unwrapping group keys, updating `Server → Device → Seen` receipts, and sending E2EE replies, `/photo`, `/voice`, `/file`, and local call loopback).
- **Rich Media — Zero Animated GIFs**: In-app camera for photos & videos, voice messages with live Web Audio waveform & voice-to-text transcription (on-device Web Speech API + optional Cloudflare Whisper), file attachments with drag-and-drop & clipboard paste, curated native emoji picker, and 1:1 WebRTC HD audio/video calls.
- **Local AI Support (PocketAI · Ministral 3 3B)**: Optional local LLM assistant for **reply proposals**, **inline message completion** (`✨` or `Alt+Space`), and **one-tap chat summaries** (including voice note transcripts). Connects either directly browser-to-PocketAI (zero plaintext to the controller) or via the optional Controller Proxy.
- **iPhone & Android App Install (PWA)**: Tap **Add App** in the client (iOS Safari: Share → Add to Home Screen; Android Chrome: Install app). HTTPS is recommended for mobile camera/microphone access and home-screen install.
- **Flexible User Management**: Users can self-register through the app (configurable) or be added/edited/removed in `/controller`.

## Quick Start

Requires Go 1.26+.

```bash
export CONTROLLER_SECRET=dev-secret
make run
```

With HTTPS (recommended for mobile devices & PWA install):

```bash
make run TLS_CERT=/path/to/cert.pem TLS_KEY=/path/to/key.pem
```

Run tests & build:

```bash
make test
make build    # bin/onlyus
```

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `CONTROLLER_SECRET` | _(empty)_ | Shared secret for `/controller` login |
| `ADDR` | `:8080` (`:8443` with TLS) | Listen address |
| `DATA_DIR` | `data` | SQLite & encrypted media blob directory (`data/mapp.db`) |
| `TLS_CERT` / `TLS_KEY` | _(empty)_ | Optional TLS certificate & key PEM files |
| `CLOUDFLARE_API_TOKEN` | _(empty)_ | Optional Cloudflare Workers AI Whisper voice transcription |
| `CLOUDFLARE_ACCOUNT_ID` | _(auto)_ | Optional Cloudflare account ID override |
| `POCKETAI_URL` | `http://127.0.0.1:8080/v1` | Optional PocketAI / PocketPal / Ollama base URL for controller proxy & AI demo replies |
| `POCKETAI_MODEL` | `Ministral-3-3B-Instruct-2512` | Local AI model ID (e.g. `Ministral-3-3B-Instruct-2512` or `ministral-3:3b`) |
| `POCKETAI_API_KEY` | _(empty)_ | Optional Bearer key for PocketAI server |

## Project Layout

```
cmd/server/         Go entry point & HTTP/TLS server
internal/store/     SQLite persistence (users, E2EE keys, DMs & groups, receipts, ciphertext envelopes)
internal/hub/       WebSocket presence & WebRTC P2P/call signaling hub
internal/demo/      Automated E2EE virtual demo user (@nova) + Go crypto & media generators
internal/ai/        Optional PocketAI / Ministral 3 3B OpenAI-compatible client
internal/api/       REST API, Group & Receipt endpoints, WebSocket signaling, Whisper transcription
web/client/         Installable OnlyUs PWA Messenger UI (embedded via go:embed)
web/controller/     Controller admin dashboard (embedded via go:embed)
```

## License

Licensed under the [Apache License, Version 2.0](LICENSE).

