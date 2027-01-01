# wiretrace

[![Live Demo](https://img.shields.io/badge/Live%20Demo-GitHub%20Pages-22d3ee?style=flat-square)](https://omakasekim.github.io/wiretrace/)
[![License: MIT](https://img.shields.io/badge/License-MIT-10b981?style=flat-square)](LICENSE)

> **Interactive 3-mode protocol workbench:** SSE & LLM token stream debugger, webhook payload editor & signer, and JWT / OAuth / `Set-Cookie` security X-Ray.

## Modes
1. **SSE & Token Stream Lab** — Frame-by-frame playback scrubber, inter-event latency waterfall, assembled token preview, malformed JSON highlighting, and auto-repair of JSON that was cut off at any point (an item that was cut before its value is complete is dropped). Token text is read from `delta` / `token` / `text` strings, OpenAI Responses text deltas, Anthropic Messages `delta.text`, OpenAI Chat `choices[0].delta.content`, completions `choices[0].text`, and Gemini `candidates[0].content.parts[].text`; blocks with only comments, `id`, `retry` or unknown fields (a pasted response head) are not counted as frames, and LF, CRLF and bare CR line endings are accepted. Inter-event timing comes from `: <n>ms` comments. Frames without one get a synthetic delay so they can be played back, and the toolbar says so: the latency figures are then not measurements. Throughput counts frames with text per second, not model tokens.
2. **Webhook Signing & Replay** — Three sample deliveries (Stripe, GitHub, Clerk). Edit the JSON payload and the page signs it with your secret in the provider's own scheme: `Stripe-Signature`, `X-Hub-Signature-256` or the Svix headers Clerk uses. The page itself sends nothing: "Mutate" adds a dry run to the list, and "Copy curl Replay" gives a command that delivers it to `localhost:3000` with the provider's other headers, signed at the moment you copy it (Stripe and Svix refuse signatures older than five minutes).
3. **Auth, JWT & Cookie X-Ray** — Client-side JWT header/claim decoding, token lifecycle bar (share of the `iat`-to-`exp` lifetime left; without a usable `iat` it shows only the time left until `exp` and says the issue time is unknown; without `exp` it says the token never expires), and automated checks for `alg:none`, a stripped signature, symmetric HS256/384/512, unregistered algorithms, missing, non-numeric, expired or millisecond `exp`, characters outside base64url, `nbf` in the future, `HttpOnly`, `Secure`, `SameSite`, and the `__Host-` / `__Secure-` name prefixes. It does **not** verify token signatures. "Re-Sign" makes a test token with a throwaway RSA key and shows the public key; "Harden Cookie" adds the missing flags and keeps `Path`, `Domain` and the lifetime; only a `__Host-` cookie gets `Path=/` and no `Domain`, because browsers refuse it otherwise. An exported report holds the decoded claims, but only the start of the signature.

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
