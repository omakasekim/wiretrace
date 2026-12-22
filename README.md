# wiretrace

[![Live Demo](https://img.shields.io/badge/Live%20Demo-GitHub%20Pages-22d3ee?style=flat-square)](https://omakasekim.github.io/wiretrace/)
[![License: MIT](https://img.shields.io/badge/License-MIT-10b981?style=flat-square)](LICENSE)

> **Interactive 3-mode protocol workbench:** SSE & LLM token stream debugger, Webhook payload mutator & replay lab, and JWT / OAuth / `Set-Cookie` security X-Ray.

## Modes
1. **SSE & Token Stream Lab** — Frame-by-frame playback scrubber, inter-event latency waterfall, assembled token preview, and malformed JSON chunk highlighting. Token text is read from `delta` / `token` / `text` strings, Anthropic Messages `delta.text`, and OpenAI Chat `choices[0].delta.content`; comment-only keep-alive blocks (`: ping`) are not counted as frames, and LF, CRLF and bare CR line endings are accepted. Inter-event timing comes from `: <n>ms` comments when present, otherwise from a fixed synthetic pattern.
2. **Webhook Capture & Replay** — Inspect captured webhook headers, query parameters, HMAC status, mutate JSON payloads inline, and simulate replay deliveries.
3. **Auth, JWT & Cookie X-Ray** — Client-side JWT header/claim decoding, token lifecycle bar (share of the `iat`-to-`exp` lifetime left; without a usable `iat` it shows only the time left until `exp` and says the issue time is unknown; without `exp` it says the token never expires), and automated checks for `alg:none`, symmetric HS256/384/512, unregistered algorithms, missing/expired `exp`, `HttpOnly`, `Secure`, and `SameSite`.

## Quickstart

```bash
npm install
npm run dev
npm test && npm run build   # Node 22.12 or newer
```

Release notes: [CHANGELOG.md](CHANGELOG.md).

## Architecture
- Pure TypeScript wire parsers & security auditors in `src/core/wireEngine.ts` (zero backend, zero external API keys).
- Dark engineering workbench UI built with React 18, TypeScript, Tailwind CSS, and Vite (`base: './'` for static GitHub Pages deployment).
