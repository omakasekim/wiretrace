# Changelog

## 1.2.0 - 2026-12-22

### Changed
- JWT lifecycle bar: a token without `iat` showed "75% TTL REMAINING" from a hardcoded 25% used, and a token without `exp` showed the same. Now the bar reports what the claims support: with `iat` and `exp`, the share of the lifetime left plus the time left ("75% TTL REMAINING (45m left)"); without a usable `iat` (missing, not a number, or not before `exp`), only the time left from `exp` ("1h 30m LEFT"), a hatched bar and the note "Issue time unknown"; without `exp`, "NO EXPIRY"; once expired, "EXPIRED 2h ago". The audit result's `lifecyclePct` is replaced by `lifecycle` (`state`, `remainingSec`, `pctUsed` or null, `issuedAtKnown`). 6 new tests, written failing first.
- SKILL.md listed URL-hash sharing, a Cmd/Ctrl+K palette and Markdown/config exports that the app does not have; it now lists what the app does.

## 1.1.0 - 2026-12-22

### Fixed
- JWT X-Ray: only HS256 was flagged as symmetric; HS384 and HS512, and any unknown or non-string `alg` (for example `"foo"` or `{}`), were reported as a "Strong asymmetric algorithm" pass. HMAC algorithms are now all warnings, unregistered algorithms get an "Unrecognized Algorithm" warning, and only RS/PS/ES/EdDSA/Ed25519/Ed448 pass.
- JWT X-Ray: a header or claims segment that decoded to a JSON array, string or number was accepted as a header/claims object; it is now reported as malformed.
- SSE Lab: Anthropic Messages streams (`content_block_delta` with `delta.text`) assembled no text; they now do. A non-string token field (e.g. `choices[0].delta.content` set to an object) was appended as `[object Object]`; only strings are assembled now.
- SSE Lab: comment-only keep-alive blocks (`: ping`) were counted as malformed "empty payload" frames and skewed latency stats; they are skipped, and any `: <n>ms` timing on them carries over to the next frame.
- SSE Lab: bare CR line endings (allowed by the SSE spec) were not split into lines.

### Changed
- Toolchain: Vite 5 -> 8, @vitejs/plugin-react 4 -> 6, Vitest 2 -> 5. `npm audit`: 6 findings (3 critical) -> 0. JS 181.37 -> 175.47 kB (gzip 56.65 -> 56.16), CSS 15.85 -> 14.38 kB.
- Pages workflow uses Node 24.
- Tests: 7 -> 14.

## 1.0.0

- SSE and token stream lab, webhook capture and replay studio, JWT / OAuth / Set-Cookie security X-Ray.
