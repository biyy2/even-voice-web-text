# G2 WebChat Bridge

Open-source, cross-platform (Windows / macOS / Linux), MIT-licensed bridge and Even G2 smart-glasses app (`app/app.json` v0.2.11).

Repository: https://github.com/biyy2/g2-webchat-bridge (formerly `even-voice-web-text`).

**Voice in on Even G2 glasses → local Whisper or optional cloud STT → prompt typed into any website open in the PC bridge browser → live streaming reply hooked from the DOM → cleaned, paginated text shown on the G2 HUD (576×288).**

The phone's Even Hub WebView acts as the control panel: QR/manual bridge pairing, URL bar, editable bookmarks, multi-tab site switching, site profile selector, visual mirror picker for custom profiles, live SSE status & streaming preview, screenshot preview with zoom/pan, typed prompt box, settings (prompt mode, recent history scope, STT engine, keep-alive, language), history viewer, and a one-time login/2FA input relay.

---

## Architecture

```text
[G2 glasses mic] --BLE--> [Phone Even App WebView: app/]
                                |
                                | HTTP(S) + SSE over Tailscale or LAN (Bearer token)
                                v
                          [PC bridge/]
                            |-- local Whisper STT (whisper.cpp / faster-whisper / openai-whisper)
                            |-- Patchright or loopback-only CDP browser (127.0.0.1)
                            '-- 2-tier DOM hook profiles (profiles/*.json)
                                |
                                v
[PC bridge] --cleaned pages--> [app/] --Even Hub SDK 0.0.16--> [G2 HUD 576x288]
```

## Repository Layout

- `app/` — Even G2 app (Vite + TypeScript + `@evenrealities/even_hub_sdk` 0.0.16 + `jsqr` + `@evenrealities/evenhub-cli`)
- `bridge/` — Local PC bridge server (Node.js + TypeScript + Patchright + `qrcode`)
- `profiles/` — Built-in DOM hook profiles (`generic.json`, `chatgpt.json`, `claude.json`, `gemini.json`, `perplexity.json`) and `custom/` for user overrides
- `scripts/` — Manual launchers (`start-bridge.bat`, `start-bridge.ps1`, `start-bridge.sh`), pack script (`pack.mjs`), and secret scanner (`secret-scan.mjs`)
- `.env.example` — Environment template (copy to `.env`, which is gitignored)

## Prerequisites

- **Node.js** `>= 20`
- **Google Chrome** or **Microsoft Edge** (Patchright uses installed Chrome/Edge automatically, or falls back to bundled Chromium)
- **Local Whisper engine** (optional to start the bridge; required for voice prompts — text prompts work without Whisper)
- **Tailscale** (recommended for connecting your phone to your PC outside your LAN)

## Quick Start

### 1. Install dependencies

From the repository root:

```sh
npm run install:all
```

### 2. Create `.env`

Copy `.env.example` to `.env` and customize as needed (`.env` is gitignored):

- **Windows (PowerShell):** `Copy-Item .env.example .env`
- **macOS / Linux:** `cp .env.example .env`

Leave `PAIRING_TOKEN=` empty to auto-generate a cryptographically random token on first run (saved to gitignored `bridge/.pairing-token`).

### 3. Build & start the bridge (manual launchers)

No OS startup persistence (no Startup shortcuts, registry Run keys, Scheduled Tasks, launchd, or systemd units) is installed. Start the bridge manually when needed:

- **Windows (PowerShell):** `.\scripts\start-bridge.ps1`
- **Windows (CMD):** `scripts\start-bridge.bat`
- **macOS / Linux:** `./scripts/start-bridge.sh`
- **Or via npm:** `npm run build` then `npm start`

On startup, the bridge prints the detected URL, pairing URI (`evwt://pair?url=...&token=...`), token, and an ASCII QR code directly in your terminal. Do not share or commit that output.

## Tailscale, HTTPS, and Even Hub Origin Whitelist

The phone WebView runs inside the Even Realities App and restricts outbound network origins via `permissions[].whitelist` in `app/app.json` (this is an allowlist, not a CORS bypass; the bridge also sends CORS headers and handles `OPTIONS` preflight).

Because every user has a different bridge origin, the committed `app/app.json` keeps `"whitelist": []` with no personal hosts or IPs.

### Setting `BRIDGE_ORIGINS` for packaging

In `.env`, set comma-separated full origins that your phone WebView should be allowed to call:

```env
BRIDGE_ORIGINS=http://<your-tailscale-ip>:8788
PUBLIC_BRIDGE_URL=http://<your-tailscale-ip>:8788
```

When you run `npm run pack`, `scripts/pack.mjs` merges `BRIDGE_ORIGINS` into a gitignored `app/app.local.json` and packages with that manifest instead of modifying `app/app.json`.

### Optional HTTPS via `tailscale serve`

If you prefer HTTPS on your tailnet, proxy the local bridge with Tailscale Serve:

```sh
tailscale serve --bg 8788
```

Then put the resulting `https://<your-magicdns-host>` origin in both `PUBLIC_BRIDGE_URL` and `BRIDGE_ORIGINS` before running `npm run pack`.

### Honest whitelist limitation

The Even Hub manifest whitelist must be declared at package time inside `app.json` / `app.local.json`. A single generic `.ehpk` built with an empty whitelist cannot dynamically add arbitrary LAN or Tailscale origins at runtime in WebView builds that enforce the whitelist. For personal testing, set `BRIDGE_ORIGINS` in `.env` and rebuild your own `.ehpk` locally.

### Note on SSE authentication

Standard browser `EventSource` cannot send custom `Authorization` headers. All `/api/*` routes (except `/api/health`) require `Authorization: Bearer <token>` verified with constant-time comparison; only `GET /api/events` (SSE) additionally accepts `?token=<token>` as a query parameter. Use Tailscale/HTTPS so tokens stay encrypted in transit.

## Browser Modes (`persistent`, `chrome-cdp`, `cdp`)

- **`BROWSER_MODE=chrome-cdp` (recommended):** Starts your **normal installed Google Chrome** with only `--remote-debugging-port`, `--remote-debugging-address=127.0.0.1`, `--user-data-dir`, `--no-first-run`, and `--no-default-browser-check` (no automation switches) and connects via Patchright to avoid CDP `Runtime.enable` bot-check triggers. If something is already listening on the loopback CDP port from `CDP_URL`, the bridge reuses it. Use a Chrome-only `BROWSER_PROFILE_DIR` such as `./browser-profile-chrome` (keeping any earlier `./browser-profile` directory as a backup). On bridge shutdown the Chrome window stays open so a restarted bridge can reconnect. Set `CHROME_PATH` if Chrome is not in a standard install location.
- **`BROWSER_MODE=persistent`:** Launches a persistent Patchright context stored in `BROWSER_PROFILE_DIR`. Tries `BROWSER_CHANNEL` if set (`chrome`, `msedge`, `chromium`), otherwise tries installed Chrome, then Edge, then bundled Chromium. Patchright may still add launch flags that differ from a normal user Chrome window.
- **`BROWSER_MODE=cdp`:** Attaches only — you must start Chrome yourself. **Loopback only:** the bridge refuses any CDP URL whose host is not `127.0.0.1`, `localhost`, or `::1`. Never bind remote debugging to `0.0.0.0`.

Example manual browser launch for attach-only `cdp` mode (replace `<profile-dir>` with your own local path):

- **Windows (PowerShell):**
  ```powershell
  & "C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1 --user-data-dir="<profile-dir>"
  ```
- **macOS:**
  ```sh
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1 --user-data-dir="<profile-dir>"
  ```
- **Linux:**
  ```sh
  google-chrome --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1 --user-data-dir="<profile-dir>"
  ```

## What's New in v0.2.0

- **Streaming answers & waiting indicator:** Partial replies stream to the phone WebView and G2 HUD as the site generates them (with elapsed-second waiting feedback before the first tokens appear).
- **Recent history scope:** Choose between **All sites** or **Current site only** when browsing recent Q&A history on the phone and G2 HUD.
- **Multi-site tab sessions & Switch Site menu:** Keep up to 4 live browser tabs open with LRU eviction, switch between them from the G2 HUD or phone WebView, and preserve bookmark/site labels across SSO redirects.
- **Mirror zoom & visual DOM picker:** Inspect the live PC browser screenshot with zoom/pan, tap to pick input or answer elements on any website, and save custom selectors into `profiles/custom/`.
- **Flexible STT engines:** Use local Whisper CLI (`whisper-cli`, `main`, `faster-whisper`, `whisper`), a loopback Whisper HTTP server (`WHISPER_URL`), or optional cloud STT providers (Gemini, OpenAI, Groq, ElevenLabs Scribe v3, Naver CLOVA Speech) with optional STT timing display.
- **Internationalization (i18n):** Phone WebView localized in 8 languages (`en`, `ko`, `ja`, `zh`, `de`, `fr`, `es`, `pt`).
- **Keep-alive options:** Optional periodic keep-alive interval and page reload settings to prevent idle session expiry.

## Local Whisper & Optional Cloud STT Setup

The bridge writes a 16 kHz mono s16le WAV header itself (no `ffmpeg` needed for raw PCM input) and deletes temporary WAV files after transcription.

When `STT_ADAPTER=auto` (default) and `WHISPER_CMD` is empty, the bridge auto-detects in this order:
1. `whisper-cli` (whisper.cpp)
2. `main` (whisper.cpp legacy binary, verified via `--help`)
3. `faster-whisper`
4. `whisper` (openai-whisper)

If no engine is found, the bridge still starts: `/api/status` reports `whisper: unavailable`, text prompts keep working, and voice requests return HTTP 503 with setup instructions.

You can also point the bridge at a loopback-only Whisper HTTP server by setting `WHISPER_URL` (host must be `127.0.0.1`, `localhost`, or `::1`), or configure optional cloud STT providers (**Gemini**, **OpenAI**, **Groq**, **ElevenLabs (Scribe v3)**, or **Naver CLOVA Speech**) in **STT Engine Settings** on the phone UI or via `.env`.

### Optional Cloud STT Environment Variables

Add API keys only to the repo-root `.env` file (or save them via **STT Engine Settings** in the phone UI, which stores them in gitignored `data/stt-secrets.json`):

```env
STT_PROVIDER=local
GEMINI_STT_MODEL=gemini-transcribe-1
GEMINI_API_KEY=
OPENAI_STT_MODEL=gpt-transcribe
OPENAI_API_KEY=
ELEVENLABS_STT_MODEL=scribe_v3
ELEVENLABS_API_KEY=
CLOVA_SPEECH_SECRET_KEY=
CLOVA_SPEECH_INVOKE_URL=
CLOVA_SPEECH_BOOSTINGS=
CLOVA_CSR_CLIENT_ID=
CLOVA_CSR_CLIENT_SECRET=
```

For **ElevenLabs (Scribe v3)**, set `ELEVENLABS_API_KEY` in the repo-root `.env` (or in **STT Engine Settings** in the phone UI) and optionally override `ELEVENLABS_STT_MODEL` (default `scribe_v3`).

For **Naver CLOVA Speech**, short-form recognition is the default mode of provider `clova`:
- Set `CLOVA_SPEECH_SECRET_KEY` in the repo-root `.env` (or in **STT Engine Settings** in the phone UI).
- Optionally set `CLOVA_SPEECH_INVOKE_URL` to your domain's Invoke URL from the CLOVA Speech domain builder (`Settings > Integration information`). It defaults to `https://clovaspeech-gw.ncloud.com` and must be an `https://` URL without username/password, query string, or fragment.
- Optionally set `CLOVA_SPEECH_BOOSTINGS` (or enter comma-separated words in **STT Engine Settings**). Keywords are trimmed, words shorter than 3 characters are dropped, and remaining words are tab-joined up to 512 characters total (dropping whole trailing keywords). Boostings are sent only in CLOVA Speech mode and only when the mapped language is `Kor`.
- Supported languages are Korean (`Kor`), English (`Eng`), Japanese (`Jpn`), and Simplified Chinese (`Chn`); `auto`, empty, or other values default to `Kor`. Supported audio formats: MP3, AAC, AC3, OGG, FLAC, WAV. Max duration: 60 seconds.
- **Legacy CSR fallback:** If `CLOVA_SPEECH_SECRET_KEY` is not set, setting both `CLOVA_CSR_CLIENT_ID` and `CLOVA_CSR_CLIENT_SECRET` selects the legacy CSR API (`max 3 MB`, `max 60 seconds`, `> 400 ms`; ensure CSR is enabled in the NAVER Cloud console). Selection is configuration-only — failed CLOVA Speech requests do not retry against CSR.

### Option A: `whisper.cpp` (recommended for speed & low memory)

- **Windows:** Download a prebuilt release from the official `ggml-org/whisper.cpp` releases page (or build with CMake), put `whisper-cli.exe` on `PATH`, and download a GGML model file (e.g. `ggml-base.bin`).
- **macOS:** `brew install whisper-cpp` and download a GGML model file (e.g. `ggml-base.bin`).
- **Linux:** Build `whisper.cpp` with CMake, put `whisper-cli` on `PATH`, and download a GGML model file.

Set in `.env`:
```env
WHISPER_MODEL=/path/to/ggml-base.bin
```

### Option B: `faster-whisper`

```sh
pip install faster-whisper
```

If using a CLI wrapper or custom invocation, configure `WHISPER_CMD` with placeholders `{input}`, `{model}`, `{lang}`, `{outdir}`:

```env
WHISPER_CMD=faster-whisper {input} --model {model} --language {lang} --output_dir {outdir} --output_format txt
WHISPER_MODEL=base
```

### Option C: `openai-whisper`

```sh
pip install openai-whisper
```

On Windows/macOS/Linux, ensure the `whisper` executable is on `PATH`. Set `WHISPER_MODEL=base` (or `small`, etc.) and `WHISPER_LANG=auto` (or `ko`, `en`, `ja`, `de`).

### Whisper Mode (Quiet Voice Boost)

Toggle **Whisper mode** (`속삭임 모드`, setting key `quietVoiceBoost`, default OFF) in the phone WebView settings above **STT Engine Settings**. Changes apply immediately and persist locally in app storage without requiring a bridge restart.

When enabled for a voice request, the bridge preprocesses 16-bit PCM WAV audio before passing it to any local or cloud STT provider:
1. Removes DC offset per channel.
2. Applies a first-order ~90 Hz high-pass filter using the WAV's actual sample rate to cut low-frequency rumble.
3. Normalizes quiet speech toward RMS ~0.1 (capped at 20× / +26.02 dB; normal/loud audio is never attenuated below 1×).
4. Applies a smooth soft limiter (linear below 0.75, `tanh` knee ceiling 0.95) to prevent int16 clipping.
5. Leaves near-silent clips (post-DC RMS < 0.003), non-16-bit PCM WAVs, and disabled requests byte-identical.

*Note:* Boosting quiet speech also amplifies background noise and may reduce recognition accuracy in noisy environments.

Per-request control is sent on every `POST /api/voice-prompt` call via `?boost=1` or `?boost=0` (optional header `X-Evwt-Boost: 1|0`; query takes precedence). Explicit per-request values always override the bridge's `quietVoiceBoost` fallback setting in `data/settings.json`.

## DOM Hook Profiles (`profiles/*.json`)

Built-in profiles:
- `generic.json` — universal auto-hook (visible `textarea`, `[contenteditable="true"]`, form text inputs, open Shadow DOM, same-origin iframes, diff-based reply extraction)
- `chatgpt.json` — `chatgpt.com` / `chat.openai.com`
- `claude.json` — `claude.ai`
- `gemini.json` — `gemini.google.com`
- `perplexity.json` — `perplexity.ai` / `www.perplexity.ai`

Default bookmarks are **ChatGPT**, **Claude**, **Gemini**, and **Perplexity**. You can edit bookmarks or add your own sites in the phone WebView.

Every preset falls back to generic heuristics if its selectors are not found. Place custom JSON profiles in `profiles/custom/` (contents are gitignored except `.gitkeep`), or create them interactively via the WebView's visual mirror picker. Custom profiles override same-named built-ins and take priority on URL match.

### Profile Schema

```json
{
  "name": "my-site",
  "displayName": "My Site",
  "urlPatterns": ["*://my-site.example/*"],
  "frame": "#optional-iframe-selector",
  "shadow": true,
  "input": ["textarea", "[contenteditable=\"true\"]"],
  "submit": ["button[type=\"submit\"]"],
  "submitKey": "Enter",
  "newChat": "a.new-chat",
  "response": [".assistant-message"],
  "streamingIndicator": ["button[aria-label*=\"Stop\" i]"],
  "ignore": ["button", "svg", ".sr-only"],
  "quietMs": 1500,
  "timeoutMs": 120000,
  "auth": []
}
```

- `urlPatterns`: glob list (`*` wildcards) or regex strings prefixed with `re:`.
- `frame`: optional iframe selector; supports nested selectors joined with `>>`.
- `newChat`: CSS selector to click, or a full `http(s)://` URL to navigate to (falls back to page reload).
- `quietMs` / `timeoutMs`: reply completes once text is unchanged for `quietMs` and no `streamingIndicator` is visible.

## 2FA / Login Zero-Persistence Relay

The bridge scans the active page, same-origin iframes, and open shadow roots for password inputs, OTP fields (`autocomplete="one-time-code"`, numeric short maxlength, OTP/TOTP/MFA names), login forms, CAPTCHAs (reCAPTCHA, hCaptcha, Turnstile), and common auth URL paths.

- When detected, status changes to `auth_required` and the phone UI displays a screenshot plus a one-time form generated from field descriptors (never values).
- Phone inputs use `autocomplete="off"` and are cleared immediately upon submit. They are never saved to `localStorage` or SDK storage.
- `POST /api/auth/submit` disables request-body logging, scrubs local references immediately after filling the browser, and never writes values to disk, history, or SSE events.
- Logger redacts keys matching `/pass|pwd|otp|totp|code|token|secret|pin|authorization|cookie/i` and `Bearer` strings.
- **CAPTCHAs** cannot be solved automatically: complete them directly in the PC browser window and tap **Done** on the phone.

## G2 HUD Controls

- **Idle:** shows active site, connection status, mic source, prompt mode, and `Tap to talk`.
- **Tap:** starts recording via `bridge.audioControl(true, source)` (glasses mic by default, phone fallback selectable). Tap again to stop, or wait for auto-stop (~1.5 s silence / 30 s max).
- **Swipe down / up:** next / previous reply page (`p/n`, optional `Sources: N`).
- **Tap on reply:** start a follow-up voice prompt.
- **Double-tap on root:** opens the system exit dialog (`shutDownPageContainer(1)`).
- **Contextual menu (tap then long-press or double-tap):** New Chat, Recent History (filtered by `All sites` / `Current site only`), Switch Site (live tabs + bookmarks), Toggle Concise/Full, Mic Source, Exit.

## Development, Testing, and Packaging

```sh
# Typecheck bridge and app
npm run typecheck

# Build bridge and app
npm run build

# Run unit + offline integration tests (mock STT + headless browser + local HTML fixtures)
npm test

# Scan files for accidental secrets or personal info
npm run scan

# Build app and package into g2-webchat-bridge.ehpk
npm run pack
```

### Private Testing on Even G2

1. Configure `BRIDGE_ORIGINS` in `.env` (if needed for your WebView origin whitelist).
2. Run `npm run pack` to generate `g2-webchat-bridge.ehpk` in the repository root.
3. Sideload / upload `g2-webchat-bridge.ehpk` through Even Hub **Private Testing** (do not commit `.ehpk` files; they are gitignored).
4. Start the bridge on your PC, open **G2 WebChat Bridge** in the Even Realities App, scan the pairing QR code (or paste the URL + token manually), and tap the glasses to talk.

## Disclaimer / Site compatibility

- **Per-site JSON profiles:** Site-specific behavior—such as DOM selectors, iframe and shadow DOM handling, submit key, completion detection, and timeouts—is kept in per-site JSON profiles rather than hardcoded in the bridge. Built-in profiles live under `profiles/`, and user profiles live under `profiles/custom/` (which is gitignored).
- **Adjust profiles first:** If the bridge does not work on a particular site, the fix is usually to tailor that site's JSON profile rather than changing the bridge code.
- **No warranty on third-party sites:** Users are responsible for building and maintaining their own site profiles—ideally with help from their own coding agent. Third-party websites change their UI without notice, so this project provides no warranty that any third-party site will work.

## License

MIT — see [LICENSE](LICENSE).
