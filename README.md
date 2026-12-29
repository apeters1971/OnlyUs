# MApp

Private, End-to-End Encrypted, Point-to-Point Messenger built with one Go controller binary, SQLite, WebSockets, WebRTC DataChannels, and an installable iPhone/Android PWA web client.

| Endpoint | URL |
| --- | --- |
| Messenger App (PWA) | [http://localhost:8080/](http://localhost:8080/) |
| Controller Dashboard | [http://localhost:8080/controller](http://localhost:8080/controller) |

## Highlights

- **Direct Point-to-Point (P2P) Bypass**: When two users are online, MApp establishes a direct **WebRTC DataChannel** (`mapp-p2p`). Encrypted text messages, reactions, typing indicators, read receipts, edits, deletes, and chunked encrypted media/attachments flow directly browser-to-browser — bypassing the Go controller completely. Tap the transport pill in any chat header to inspect live ICE candidate types, latency, and P2P bytes transferred.
- **End-to-End Encryption (ECDH P-256 + HKDF-SHA256 + AES-256-GCM)**: Every user generates a local identity keypair via the Web Crypto API, with PBKDF2-wrapped private key backup for seamless second-device unlock and 60-digit Safety Numbers for key verification. Relayed offline messages and media are stored strictly as opaque ciphertext.
- **Automated Virtual Demo Account (`@nova`)**: Built directly into the Go controller with its own real ECDH P-256 keypair so you can immediately test E2EE chats, emoji reactions, generated encrypted photos (`/photo`), synthesized voice notes (`/voice`), sample attachments (`/file`), and local call loopback.
- **Rich Media — Zero Animated GIFs**: In-app camera for photos & videos, voice messages with live Web Audio waveform & voice-to-text transcription (on-device Web Speech API + optional Cloudflare Whisper), file attachments with drag-and-drop & clipboard paste, curated native emoji picker, and 1:1 WebRTC HD audio/video calls.
- **iPhone & Android App Install (PWA)**: Tap **Add App** in the client (iOS Safari: Share → Add to Home Screen; Android Chrome: Install app). HTTPS is recommended for mobile camera/microphone access and home-screen install.
- **Local AI Support (PocketAI · Ministral 3 3B)**: Optional local LLM assistant for **reply proposals**, **inline message completion** (`✨` or `Alt+Space`), and **one-tap chat summaries** (including voice note transcripts). Connects either **directly from the browser to your local PocketAI / PocketPal / Ollama endpoint** (zero plaintext sent to the MApp controller!) or via the optional **Controller Local AI Proxy** (solving HTTPS mixed-content on iOS Safari).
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
make build    # bin/mapp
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
internal/store/     SQLite persistence (users, E2EE keys, conversations, ciphertext envelopes)
internal/hub/       WebSocket presence & WebRTC P2P/call signaling hub
internal/demo/      Automated E2EE virtual demo user (@nova) + Go crypto & media generators
internal/api/       REST API, WebSocket signaling, optional Whisper transcription
web/client/         Installable PWA Messenger UI (embedded via go:embed)
web/controller/     Controller admin dashboard (embedded via go:embed)
```
